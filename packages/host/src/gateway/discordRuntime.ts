/**
 * Live Discord Gateway v10 WebSocket + REST Runner & Host Secret Bridge
 * for Universal Gateway v2.
 *
 * Bridges `DiscordGatewayAdapter` to Discord's real Gateway WebSocket,
 * Application Command registration, `#general` channel inbound messages/replies,
 * and outbound session response delivery while keeping raw Bot Tokens strictly
 * in the Host `SecretStore` (OS Keychain / encrypted store).
 */
import {
  GATEWAY_UNASSIGNED_WORKSPACE_ID,
  sanitizeGatewayText,
  type GatewayConnectorLiveState,
  type GatewayConnectorView,
  type GatewayLiveChannelSummary,
  type GatewayLiveGuildSummary,
  type GatewayOverview,
} from '@extalia/platform';
import type { ExtaliaEvent } from '@extalia/protocol';
import { createHash, randomBytes } from 'node:crypto';
import { checkSecret, type SecretStore } from '../secrets.js';
import {
  buildDiscordSlashCommandDefinition,
  DISCORD_API_BASE_URL,
  DISCORD_MAX_MESSAGE_LENGTH,
  DiscordGatewayAdapter,
  type DiscordFetchFn,
  type DiscordHostDelegate,
  type DiscordInteractionPayload,
  type DiscordSecretStore,
} from './discord.js';
import type { GatewayHostBridge } from './hostBridge.js';
import { GatewayPortraitService } from './portraits.js';
import {
  isInternalCuratorSubagent,
  isPrimaryLeadAgent,
  isSafeGatewayWebSocketUrl,
  scrubGatewayError,
  setBoundedMapEntry,
} from './security.js';
import { assertOpaqueSecretRef, type GatewayConnectorRecord } from './store.js';
import type { GatewayLiveTestProbeResult } from './whatsappRuntime.js';

/** Full live intents including `MESSAGE_CONTENT` (1 << 15) so channel messages in `#general` work naturally. */
export const DISCORD_LIVE_FULL_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
/** Minimal fallback intents (`GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES`) used automatically on WS close 4014. */
export const DISCORD_LIVE_MINIMAL_INTENTS = (1 << 0) | (1 << 9) | (1 << 12);

const DISCORD_CHUNK_LIMIT = 1850;
const OUTBOX_DRAIN_INTERVAL_MS = 5000;
const RECONCILE_INTERVAL_MS = 60_000;
const NOTICE_COOLDOWN_MS = 30_000;
const MAX_GUILDS_SUMMARY = 10;
const MAX_CHANNELS_PER_GUILD = 30;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30_000;
/** Discord allows about five edits per five seconds per channel; stay well below that. */
const PROGRESS_EDIT_INTERVAL_MS = 1500;
const PROGRESS_VISIBLE_LINES = 12;
const PROGRESS_MAX_LINES = 200;
/** Discord shows "is typing…" for about ten seconds per request. */
const TYPING_INTERVAL_MS = 8000;

export interface DiscordWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void;
  removeEventListener?(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
  onerror?: ((event: unknown) => void) | null;
}

export type DiscordWebSocketFactory = (url: string) => DiscordWebSocketLike;

/** Maps opaque gateway `secretRef` pointers to Host `SecretStore` entries (never persisted in SQLite). */
export class HostGatewaySecretStore implements DiscordSecretStore {
  constructor(private readonly secretStore: SecretStore) {}

  static toKey(secretRef: string): string {
    assertOpaqueSecretRef(secretRef);
    const trimmed = secretRef.trim();
    if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(trimmed)) {
      return trimmed;
    }
    return `gw-ref:${createHash('sha256').update(trimmed).digest('hex').slice(0, 32)}`;
  }

  async put(secretRef: string, secretValue: string): Promise<void> {
    const key = HostGatewaySecretStore.toKey(secretRef);
    const normalized = checkSecret(secretValue);
    await this.secretStore.set(key, normalized);
  }

  async get(secretRef: string): Promise<string | undefined> {
    const key = HostGatewaySecretStore.toKey(secretRef);
    return this.secretStore.get(key);
  }

  async delete(secretRef: string): Promise<void> {
    const key = HostGatewaySecretStore.toKey(secretRef);
    await this.secretStore.delete(key);
  }

  async has(secretRef: string): Promise<boolean> {
    try {
      const value = await this.get(secretRef);
      return typeof value === 'string' && value.length > 0;
    } catch {
      return false;
    }
  }
}

export function chunkDiscordReplyText(rawText: string, maxChunkLength = DISCORD_CHUNK_LIMIT): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChunkLength) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > maxChunkLength) {
    const slice = remaining.slice(0, maxChunkLength);
    let splitAt = slice.lastIndexOf('\n\n');
    if (splitAt < Math.floor(maxChunkLength * 0.4)) splitAt = slice.lastIndexOf('\n');
    if (splitAt < Math.floor(maxChunkLength * 0.4)) splitAt = slice.lastIndexOf(' ');
    if (splitAt < Math.floor(maxChunkLength * 0.25)) splitAt = maxChunkLength;
    const head = remaining.slice(0, splitAt).trimEnd();
    if (head) chunks.push(head);
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function sanitizeShortLabel(value: unknown, fallback: string, maxLen = 64): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\r\n\t\p{Cc}]+/gu, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function stripBotMentionPrefix(content: string, botUserId: string): { text: string; mentionedBot: boolean } {
  const escapedId = botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionPattern = new RegExp(`^<@!?${escapedId}>\\s*`);
  const anyMentionPattern = new RegExp(`<@!?${escapedId}>`);
  const mentionedBot = anyMentionPattern.test(content);
  const text = content.replace(mentionPattern, '').trim();
  return { text, mentionedBot };
}

function decodeWsMessageData(event: unknown): string | undefined {
  const raw = (event && typeof event === 'object' && 'data' in event)
    ? (event as { data: unknown }).data
    : event;
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  return undefined;
}

interface DiscordRunnerOptions {
  connector: GatewayConnectorRecord;
  bridge: GatewayHostBridge;
  secrets: HostGatewaySecretStore;
  host: DiscordHostDelegate;
  now: () => string;
  hostId: string;
  fetchImpl: DiscordFetchFn;
  webSocketFactory: DiscordWebSocketFactory;
  apiBaseUrl?: string;
}

interface BufferedReply {
  text: string;
  eventId: string;
  agentId?: string;
}

interface ProgressLine {
  id?: string;
  text: string;
  /** Icon and label without the status mark, reused when the call completes. */
  label?: string;
  startedAt?: number;
  /** The shell command this step ran, sanitized, shown under the step like a terminal prompt. */
  command?: string;
  exitCode?: number;
}

/** Sanitized one-line command for gateway display: no secrets, no private paths, bounded length. */
export function gatewayCommandText(command: string, maxLength = 300): string {
  return sanitizeGatewayText(command, { maxLength }).text.replace(/\s+/g, ' ').trim();
}

/** Exit code suffix for a finished command step. */
export const gatewayExitSuffix = (line: { exitCode?: number }): string => (line.exitCode === undefined ? '' : ` · exit ${line.exitCode}`);

/** Icon per activity kind, so steps read like a CLI agent's tool log. */
export const GATEWAY_STEP_ICON: Record<string, string> = {
  command: '💻', test: '🧪', edit: '✏️', read: '📖', search: '🔍', web: '🌐',
  delegate: '👥', knowledge: '📚', think: '💭', tool: '🔧',
};

/**
 * Live steps for a running turn. Each block is one Discord message edited in place. An interim message from
 * the lead closes the block, is posted as its own message, and the next steps start a new block below it.
 */
interface ProgressState {
  channels: string[];
  /** The current block's message per channel. A new block gets fresh targets. */
  targets: Array<{ channelId: string; messageId?: string }>;
  header: string;
  lines: ProgressLine[];
  startedAt: number;
  lastEditAt: number;
  timer?: ReturnType<typeof setTimeout>;
  typing?: ReturnType<typeof setInterval>;
  chain: Promise<void>;
  finished: boolean;
  /** The lead's latest text. Posted as a message only when a tool call follows; the last one is the final reply. */
  pendingText?: string;
  /** Waiting for an approval: no typing indicator. */
  waiting?: boolean;
}

function progressContent(state: ProgressState): string {
  const hidden = Math.max(0, state.lines.length - PROGRESS_VISIBLE_LINES);
  // Backticks inside a command would break Discord's inline code, so they are shown as plain quotes.
  const rows = state.lines.slice(-PROGRESS_VISIBLE_LINES).map(line => line.command
    ? `${line.text}\n> \`$ ${line.command.replace(/`/g, "'")}\``
    : line.text);
  const text = [state.header, ...(hidden > 0 ? [`… ${hidden} earlier steps`] : []), ...rows].join('\n');
  return text.slice(0, DISCORD_MAX_MESSAGE_LENGTH);
}

interface ActiveBindingRow {
  id: string;
  route_id: string;
  channel_id: string;
  thread_key: string;
  workspace_id: string;
  policy_revision: number;
  audience: string;
}

export class DiscordLiveConnectorRunner {
  private readonly apiBaseUrl: string;
  private readonly wsReceiptNonce = randomBytes(16).toString('hex');
  private readonly threadParents = new Map<string, string>();
  private readonly registeredGuildCommands = new Set<string>();
  private readonly guildsById = new Map<string, GatewayLiveGuildSummary>();
  private readonly noticeCooldowns = new Map<string, number>();
  private readonly bufferedReplies = new Map<string, BufferedReply>();
  private readonly orchestrationWorkers = new Map<string, Set<string>>();
  private readonly progress = new Map<string, ProgressState>();
  /** Pending step and interim sends of a finished turn; the final reply waits for them to keep message order. */
  private readonly progressSettled = new Map<string, Promise<void>>();

  private connector: GatewayConnectorRecord;
  private adapter?: DiscordGatewayAdapter;
  private ws?: DiscordWebSocketLike;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private outboxTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempts = 0;
  private lastSeq: number | null = null;
  private sessionId?: string;
  private resumeGatewayUrl?: string;
  private intentsMode: 'full' | 'minimal' = 'full';
  private closed = false;
  private drainingOutbox = false;
  private drainQueued = false;
  private heartbeatAckReceived = true;
  private botToken?: string;
  private globalCommandsRegistered = false;
  private liveState: GatewayConnectorLiveState = { state: 'idle' };

  constructor(private readonly options: DiscordRunnerOptions) {
    this.connector = options.connector;
    this.apiBaseUrl = (options.apiBaseUrl ?? DISCORD_API_BASE_URL).replace(/\/+$/, '');
  }

  getSnapshot(): GatewayConnectorLiveState {
    return {
      ...this.liveState,
      ...(this.guildsById.size > 0
        ? { guilds: [...this.guildsById.values()].slice(0, MAX_GUILDS_SUMMARY) }
        : {}),
    };
  }

  updateConnector(next: GatewayConnectorRecord): void {
    this.connector = next;
  }

  getConnectorRecord(): GatewayConnectorRecord {
    return this.connector;
  }

  private isAutoConnectAllowedForGuild(guildId: string): boolean {
    if (!this.connector.autoConnectChannels || !guildId || guildId === 'dm') return false;
    if (this.guildsById.size > 1 && this.guildsById.has(this.connector.providerAccountId)) {
      return this.connector.providerAccountId === guildId;
    }
    return true;
  }

  private ensureAutoConnectRouteAndPrincipal(input: {
    guildId: string;
    channelId: string;
    authorId: string;
    registeredWorkspaceIds: ReadonlySet<string>;
    nowIso: string;
  }): void {
    if (!this.isAutoConnectAllowedForGuild(input.guildId)) return;

    const existingRoute = this.options.bridge.store.database.prepare(
      `SELECT id FROM gateway_routes
       WHERE connector_id = ? AND provider_account_id = ? AND channel_id = ? AND thread_key = ''
       LIMIT 1`,
    ).get(this.connector.id, input.guildId, input.channelId) as { id?: string } | undefined;

    if (!existingRoute) {
      // The connector's destination: its registered workspace (so the session inherits that workspace's default
      // team, project folder and permissions) or unassigned Extalia Native sessions when none is set.
      const destination = this.connector.autoConnectWorkspaceId ?? GATEWAY_UNASSIGNED_WORKSPACE_ID;
      this.options.bridge.routing.createRoute({
        connectorId: this.connector.id,
        providerAccountId: input.guildId,
        channelId: input.channelId,
        workspaceId: destination,
        mode: 'reuse-pinned',
        audience: 'private',
        inboundEnabled: true,
        outboundEnabled: true,
        registeredWorkspaceIds: input.registeredWorkspaceIds,
        now: input.nowIso,
      });
      this.options.bridge.store.recordAudit({
        actor: `connector:${this.connector.id}`,
        action: 'discord.auto_connect.route_created',
        resource: `channel:${input.channelId}`,
        outcome: 'allowed',
        metadata: { guildId: input.guildId, workspaceId: destination },
        at: input.nowIso,
      });
    }

    const existingLink = this.options.bridge.store.database.prepare(
      `SELECT id FROM gateway_principal_links
       WHERE connector_id = ? AND provider_account_id = ? AND external_actor_id = ?
       LIMIT 1`,
    ).get(this.connector.id, input.guildId, input.authorId) as { id?: string } | undefined;

    if (!existingLink) {
      const challenge = this.options.bridge.issueLinkChallenge({
        connectorId: this.connector.id,
      }, input.nowIso);
      this.options.bridge.confirmPrincipalLink({
        challengeId: challenge.challengeId,
        providerAccountId: input.guildId,
        externalActorId: input.authorId,
        permissionBands: ['read_status', 'view_reports', 'submit_prompt', 'manage_own_session'],
      }, input.nowIso);
      this.options.bridge.store.recordAudit({
        actor: `external:${input.authorId}`,
        action: 'discord.auto_connect.principal_linked',
        resource: `guild:${input.guildId}`,
        outcome: 'allowed',
        metadata: { connectorId: this.connector.id },
        at: input.nowIso,
      });
    }
  }

  async start(): Promise<void> {
    if (this.closed) return;
    if (this.connector.status !== 'connected' && this.connector.status !== 'degraded') {
      this.stopTransport('idle');
      return;
    }

    const token = await this.options.secrets.get(this.connector.secretRef);
    if (!token) {
      this.stopTransport('idle');
      return;
    }
    this.botToken = token;
    this.setLiveState({ state: 'connecting', intentsMode: this.intentsMode, lastError: undefined });

    let gatewayUrl = 'wss://gateway.discord.gg';
    let botUserId: string | undefined;
    let botTag: string | undefined;
    let applicationId: string | undefined;

    try {
      const gatewayInfo = await this.restJson<{ url?: string }>('GET', '/gateway/bot', token);
      if (gatewayInfo.url) {
        const candidateUrl = gatewayInfo.url.replace(/\/+$/, '');
        if (!isSafeGatewayWebSocketUrl(candidateUrl)) {
          throw new Error(`Refusing insecure Discord Gateway WebSocket URL: ${candidateUrl}`);
        }
        gatewayUrl = candidateUrl;
      }

      const me = await this.restJson<{ id?: string; username?: string; discriminator?: string }>(
        'GET',
        '/users/@me',
        token,
      );
      botUserId = me.id;
      if (me.username) {
        botTag = me.discriminator && me.discriminator !== '0'
          ? `${me.username}#${me.discriminator}`
          : me.username;
      }

      const app = await this.restJson<{ id?: string }>('GET', '/oauth2/applications/@me', token);
      applicationId = app.id;
    } catch (error) {
      const message = scrubGatewayError(error, [token]);
      this.setLiveState({
        state: 'error',
        lastError: message,
      });
      this.options.bridge.store.recordAudit({
        actor: `connector:${this.connector.id}`,
        action: 'discord.live.bootstrap_failed',
        resource: `connector:${this.connector.id}`,
        outcome: 'error',
        reason: message,
        at: this.options.now(),
      });
      return;
    }

    if (this.closed) return;
    if (!botUserId || !applicationId) {
      this.setLiveState({
        state: 'error',
        lastError: 'Discord API did not return bot user ID or application ID.',
      });
      return;
    }

    this.adapter = new DiscordGatewayAdapter({
      connectorId: this.connector.id,
      applicationId,
      botUserId,
      botTokenSecretRef: this.connector.secretRef,
      verifyGatewayWsReceipt: req => req.headers['x-extalia-ws-nonce'] === this.wsReceiptNonce,
      store: this.options.bridge.store,
      routing: this.options.bridge.routing,
      outbox: this.options.bridge.outbox,
      portraits: new GatewayPortraitService(this.options.bridge.store),
      reports: this.options.bridge.reports,
      secrets: this.options.secrets,
      host: this.options.host,
      fetchImpl: this.options.fetchImpl,
      apiBaseUrl: this.apiBaseUrl,
      clock: this.options.now,
    });

    this.setLiveState({
      state: 'connecting',
      botUserId,
      botTag,
      applicationId,
      intentsMode: this.intentsMode,
    });

    this.openSocket(gatewayUrl);
  }

  close(): void {
    this.closed = true;
    for (const state of this.progress.values()) {
      if (state.timer) clearTimeout(state.timer);
      if (state.typing) clearInterval(state.typing);
    }
    this.progress.clear();
    this.stopTransport('idle');
  }

  private stopTransport(nextState: GatewayConnectorLiveState['state']): void {
    this.clearTimers();
    if (this.ws) {
      const sock = this.ws;
      this.ws = undefined;
      try {
        sock.close(1000, 'Host stopped');
      } catch {
        /* socket already closed */
      }
    }
    this.setLiveState({ state: nextState });
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private setLiveState(patch: Partial<GatewayConnectorLiveState>): void {
    this.liveState = {
      ...this.liveState,
      ...patch,
      updatedAt: this.options.now(),
    };
  }

  private openSocket(baseUrl: string): void {
    if (this.closed) return;
    this.clearTimers();
    const cleanBase = baseUrl.replace(/\/+$/, '');
    if (!isSafeGatewayWebSocketUrl(cleanBase)) {
      this.setLiveState({
        state: 'error',
        lastError: 'Refused insecure Discord Gateway WebSocket URL.',
      });
      return;
    }
    this.heartbeatAckReceived = true;
    const wsUrl = cleanBase.includes('?') ? cleanBase : `${cleanBase}/?v=10&encoding=json`;

    let socket: DiscordWebSocketLike;
    try {
      socket = this.options.webSocketFactory(wsUrl);
    } catch (error) {
      this.setLiveState({
        state: 'error',
        lastError: scrubGatewayError(error, [this.botToken]),
      });
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;
    const attach = (event: 'open' | 'message' | 'close' | 'error', handler: (ev: unknown) => void) => {
      if (typeof socket.addEventListener === 'function') {
        socket.addEventListener(event, handler);
      } else {
        const prop = `on${event}` as 'onopen' | 'onmessage' | 'onclose' | 'onerror';
        socket[prop] = handler;
      }
    };

    attach('message', ev => {
      if (this.closed || this.ws !== socket) return;
      const text = decodeWsMessageData(ev);
      if (!text) return;
      void this.onGatewayPayload(text).catch(error => {
        if (this.closed) return;
        this.options.bridge.store.recordAudit({
          actor: `connector:${this.connector.id}`,
          action: 'discord.ws.dispatch_error',
          resource: `connector:${this.connector.id}`,
          outcome: 'error',
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 240),
          at: this.options.now(),
        });
      });
    });

    attach('error', () => {
      if (this.closed || this.ws !== socket) return;
      this.setLiveState({
        state: this.liveState.state === 'connected' ? 'degraded' : 'connecting',
        lastError: this.liveState.lastError ?? 'Discord WebSocket connection error.',
      });
    });

    attach('close', ev => {
      if (this.ws === socket) this.ws = undefined;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = undefined;
      }
      if (this.outboxTimer) {
        clearInterval(this.outboxTimer);
        this.outboxTimer = undefined;
      }
      if (this.closed) return;

      const code = (ev && typeof ev === 'object' && 'code' in ev && typeof (ev as { code: unknown }).code === 'number')
        ? (ev as { code: number }).code
        : 1006;

      if (code === 4004) {
        this.setLiveState({
          state: 'error',
          lastError: 'Discord rejected the Bot Token (4004 Authentication failed).',
        });
        return;
      }

      if (code === 4014 && this.intentsMode === 'full') {
        this.intentsMode = 'minimal';
        this.sessionId = undefined;
        this.lastSeq = null;
        this.setLiveState({
          state: 'connecting',
          intentsMode: 'minimal',
          lastError: 'Message Content Intent is disabled in Discord Developer Portal; using minimal mode (/extalia or @mention).',
        });
        this.options.bridge.store.recordAudit({
          actor: `connector:${this.connector.id}`,
          action: 'discord.ws.intents_fallback',
          resource: `connector:${this.connector.id}`,
          outcome: 'degraded',
          reason: 'Discord closed WS with 4014 (disallowed intents); falling back to minimal intents.',
          at: this.options.now(),
        });
        this.openSocket(this.resumeGatewayUrl ?? 'wss://gateway.discord.gg');
        return;
      }

      if (code === 4014) {
        this.setLiveState({
          state: 'error',
          lastError: 'Discord rejected gateway intents (4014). Check Bot settings in Discord Developer Portal.',
        });
        return;
      }

      this.setLiveState({ state: 'connecting' });
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delayMs = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * (2 ** Math.min(this.reconnectAttempts, 4)));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      this.openSocket(this.resumeGatewayUrl ?? 'wss://gateway.discord.gg');
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private sendGatewayFrame(frame: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch {
      /* close event handles reconnect */
    }
  }

  private async onGatewayPayload(raw: string): Promise<void> {
    let payload: { op?: number; t?: string | null; s?: number | null; d?: unknown };
    try {
      payload = JSON.parse(raw) as typeof payload;
    } catch {
      return;
    }

    if (typeof payload.s === 'number') {
      this.lastSeq = payload.s;
    }

    switch (payload.op) {
      case 10: {
        // HELLO
        const hello = (payload.d && typeof payload.d === 'object')
          ? payload.d as { heartbeat_interval?: number }
          : {};
        const intervalMs = Math.max(5_000, Math.min(60_000, hello.heartbeat_interval ?? 41_250));
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatAckReceived = true;
        this.heartbeatTimer = setInterval(() => {
          if (!this.heartbeatAckReceived) {
            this.ws?.close(4000, 'Heartbeat ACK timeout');
            return;
          }
          this.heartbeatAckReceived = false;
          this.sendGatewayFrame({ op: 1, d: this.lastSeq });
        }, intervalMs);
        this.heartbeatTimer.unref?.();

        if (this.sessionId && this.lastSeq !== null && this.botToken) {
          this.sendGatewayFrame({
            op: 6,
            d: { token: this.botToken, session_id: this.sessionId, seq: this.lastSeq },
          });
        } else if (this.botToken) {
          const intents = this.intentsMode === 'full' ? DISCORD_LIVE_FULL_INTENTS : DISCORD_LIVE_MINIMAL_INTENTS;
          this.sendGatewayFrame({
            op: 2,
            d: {
              token: this.botToken,
              intents,
              properties: { os: process.platform, browser: 'extalia', device: 'extalia' },
            },
          });
        }
        break;
      }

      case 1:
        this.sendGatewayFrame({ op: 1, d: this.lastSeq });
        break;

      case 11:
        this.heartbeatAckReceived = true;
        break;

      case 7:
        // RECONNECT
        this.ws?.close(4000, 'Discord requested reconnect');
        break;

      case 9:
        // INVALID_SESSION
        if (payload.d === false) {
          this.sessionId = undefined;
          this.lastSeq = null;
        }
        this.ws?.close(4000, 'Invalid Discord session');
        break;

      case 0:
        if (typeof payload.t === 'string') {
          await this.onDispatch(payload.t, payload.d);
        }
        break;

      default:
        break;
    }
  }

  private async onDispatch(eventType: string, data: unknown): Promise<void> {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const d = data as Record<string, unknown>;

    switch (eventType) {
      case 'READY':
      case 'RESUMED': {
        this.reconnectAttempts = 0;
        if (typeof d.session_id === 'string') this.sessionId = d.session_id;
        if (typeof d.resume_gateway_url === 'string' && isSafeGatewayWebSocketUrl(d.resume_gateway_url)) {
          this.resumeGatewayUrl = d.resume_gateway_url;
        }
        const user = (d.user && typeof d.user === 'object') ? d.user as { id?: string; username?: string } : undefined;
        const app = (d.application && typeof d.application === 'object') ? d.application as { id?: string } : undefined;
        if (Array.isArray(d.guilds)) {
          for (const g of d.guilds) {
            if (g && typeof g === 'object' && typeof (g as { id?: unknown }).id === 'string') {
              const id = (g as { id: string }).id;
              if (!this.guildsById.has(id)) {
                this.guildsById.set(id, { id });
              }
            }
          }
        }
        this.setLiveState({
          state: this.intentsMode === 'minimal' ? 'degraded' : 'connected',
          ...(user?.id ? { botUserId: user.id } : {}),
          ...(user?.username ? { botTag: user.username } : {}),
          ...(app?.id ? { applicationId: app.id } : {}),
          intentsMode: this.intentsMode,
          ...(this.intentsMode === 'full' ? { lastError: undefined } : {}),
        });
        if (!this.outboxTimer) {
          this.outboxTimer = setInterval(() => {
            void this.drainOutbox();
          }, OUTBOX_DRAIN_INTERVAL_MS);
          this.outboxTimer.unref?.();
        }
        void this.ensureGlobalCommandRegistered();
        void this.drainOutbox();
        break;
      }

      case 'GUILD_CREATE': {
        const guildId = typeof d.id === 'string' ? d.id : undefined;
        if (!guildId) break;
        const channels: GatewayLiveChannelSummary[] = [];
        if (Array.isArray(d.channels)) {
          for (const ch of d.channels) {
            if (!ch || typeof ch !== 'object') continue;
            const rec = ch as { id?: unknown; name?: unknown; type?: unknown };
            if (typeof rec.id === 'string' && (rec.type === 0 || rec.type === 5)) {
              channels.push({
                id: rec.id,
                name: sanitizeShortLabel(rec.name, rec.id, 48),
              });
              if (channels.length >= MAX_CHANNELS_PER_GUILD) break;
            }
          }
        }
        if (Array.isArray(d.threads)) {
          for (const th of d.threads) {
            if (!th || typeof th !== 'object') continue;
            const rec = th as { id?: unknown; parent_id?: unknown };
            if (typeof rec.id === 'string' && typeof rec.parent_id === 'string') {
              setBoundedMapEntry(this.threadParents, rec.id, rec.parent_id, 2000);
            }
          }
        }
        this.guildsById.set(guildId, {
          id: guildId,
          name: sanitizeShortLabel(d.name, guildId, 64),
          channels,
        });
        this.setLiveState({ updatedAt: this.options.now() });
        void this.ensureGuildCommandRegistered(guildId);
        break;
      }

      case 'GUILD_DELETE': {
        const guildId = typeof d.id === 'string' ? d.id : undefined;
        if (!guildId) break;
        this.guildsById.delete(guildId);
        this.adapter?.handleGuildRemoved({ guildId, now: this.options.now() });
        break;
      }

      case 'THREAD_CREATE': {
        const threadId = typeof d.id === 'string' ? d.id : undefined;
        const parentId = typeof d.parent_id === 'string' ? d.parent_id : undefined;
        const guildId = typeof d.guild_id === 'string' ? d.guild_id : undefined;
        if (threadId && parentId) {
          this.threadParents.set(threadId, parentId);
          if (guildId && this.adapter) {
            await this.adapter.handleThreadCreated({
              eventId: `ws:thread_create:${threadId}`,
              guildId,
              parentChannelId: parentId,
              threadId,
              ownerExternalActorId: typeof d.owner_id === 'string' ? d.owner_id : undefined,
              now: this.options.now(),
            });
          }
        }
        break;
      }

      case 'THREAD_UPDATE': {
        const threadId = typeof d.id === 'string' ? d.id : undefined;
        const parentId = typeof d.parent_id === 'string' ? d.parent_id : undefined;
        const guildId = typeof d.guild_id === 'string' ? d.guild_id : undefined;
        const meta = (d.thread_metadata && typeof d.thread_metadata === 'object')
          ? d.thread_metadata as { archived?: boolean; locked?: boolean }
          : undefined;
        if (threadId && parentId) {
          this.threadParents.set(threadId, parentId);
          if (guildId && this.adapter) {
            this.adapter.handleThreadUpdated({
              eventId: `ws:thread_update:${threadId}`,
              guildId,
              parentChannelId: parentId,
              threadId,
              archived: meta?.archived,
              locked: meta?.locked,
              now: this.options.now(),
            });
          }
        }
        break;
      }

      case 'THREAD_DELETE': {
        const threadId = typeof d.id === 'string' ? d.id : undefined;
        const parentId = typeof d.parent_id === 'string' ? d.parent_id : undefined;
        const guildId = typeof d.guild_id === 'string' ? d.guild_id : undefined;
        if (threadId) {
          const resolvedParent = parentId ?? this.threadParents.get(threadId);
          this.threadParents.delete(threadId);
          if (guildId && resolvedParent && this.adapter) {
            this.adapter.handleThreadDeleted({
              eventId: `ws:thread_delete:${threadId}`,
              guildId,
              parentChannelId: resolvedParent,
              threadId,
              now: this.options.now(),
            });
          }
        }
        break;
      }

      case 'INTERACTION_CREATE':
        await this.onInteractionCreate(d as unknown as DiscordInteractionPayload);
        break;

      case 'MESSAGE_CREATE':
        await this.onMessageCreate(d);
        break;

      default:
        break;
    }
  }

  private async ensureGlobalCommandRegistered(): Promise<void> {
    if (this.globalCommandsRegistered || !this.botToken || !this.liveState.applicationId) return;
    this.globalCommandsRegistered = true;
    try {
      await this.restJson(
        'PUT',
        `/applications/${encodeURIComponent(this.liveState.applicationId)}/commands`,
        this.botToken,
        [buildDiscordSlashCommandDefinition()],
      );
    } catch {
      /* guild registration still succeeds for immediate server use */
    }
  }

  private async ensureGuildCommandRegistered(guildId: string): Promise<void> {
    if (this.registeredGuildCommands.has(guildId) || !this.botToken || !this.liveState.applicationId) return;
    this.registeredGuildCommands.add(guildId);
    try {
      await this.restJson(
        'PUT',
        `/applications/${encodeURIComponent(this.liveState.applicationId)}/guilds/${encodeURIComponent(guildId)}/commands`,
        this.botToken,
        [buildDiscordSlashCommandDefinition()],
      );
    } catch {
      /* non-fatal if guild lacks applications.commands scope */
    }
  }

  private async onInteractionCreate(interaction: DiscordInteractionPayload): Promise<void> {
    if (!this.adapter || !interaction?.id || !interaction?.token) return;
    const nowIso = this.options.now();
    const interactionGuildId = typeof interaction.guild_id === 'string' ? interaction.guild_id : undefined;
    const interactionChannelId = typeof interaction.channel_id === 'string' ? interaction.channel_id : undefined;
    const interactionActorId = interaction.member?.user?.id ?? interaction.user?.id;
    if (interactionGuildId && interactionChannelId && interactionActorId) {
      const parentId = this.threadParents.get(interactionChannelId) ?? interactionChannelId;
      this.ensureAutoConnectRouteAndPrincipal({
        guildId: interactionGuildId,
        channelId: parentId,
        authorId: interactionActorId,
        registeredWorkspaceIds: this.options.host.getRegisteredWorkspaceIds(),
        nowIso,
      });
    }
    const handled = this.adapter.handleInteraction(interaction, nowIso);
    try {
      await this.restJson(
        'POST',
        `/interactions/${encodeURIComponent(interaction.id)}/${encodeURIComponent(interaction.token)}/callback`,
        undefined,
        handled.ack as unknown as Record<string, unknown>,
      );
      if (handled.followupPromise) {
        await handled.followupPromise;
      }
    } catch (error) {
      this.options.bridge.store.recordAudit({
        actor: `connector:${this.connector.id}`,
        action: 'discord.interaction.failed',
        resource: `interaction:${interaction.id}`,
        outcome: 'error',
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 240),
        at: this.options.now(),
      });
    }
  }

  private async onMessageCreate(d: Record<string, unknown>): Promise<void> {
    if (!this.adapter || !this.liveState.botUserId) return;
    const author = (d.author && typeof d.author === 'object' && !Array.isArray(d.author))
      ? d.author as { id?: string; bot?: boolean }
      : undefined;
    const authorId = typeof author?.id === 'string' ? author.id : undefined;
    const messageId = typeof d.id === 'string' ? d.id : undefined;
    const rawChannelId = typeof d.channel_id === 'string' ? d.channel_id : undefined;
    if (!authorId || !messageId || !rawChannelId) return;
    if (author?.bot === true || authorId === this.liveState.botUserId || typeof d.webhook_id === 'string') {
      return;
    }

    const rawContent = typeof d.content === 'string' ? d.content : '';
    const { text: strippedText, mentionedBot } = stripBotMentionPrefix(rawContent, this.liveState.botUserId);
    if (!strippedText) return;

    const guildId = typeof d.guild_id === 'string' ? d.guild_id : 'dm';
    const cachedParent = this.threadParents.get(rawChannelId);
    const parentChannelId = cachedParent ?? rawChannelId;
    const threadId = cachedParent ? rawChannelId : undefined;
    const nowIso = this.options.now();
    const registeredWorkspaceIds = this.options.host.getRegisteredWorkspaceIds();

    let routeRes = this.options.bridge.routing.resolveRoute({
      connectorId: this.connector.id,
      providerAccountId: guildId,
      channelId: parentChannelId,
      threadId,
      registeredWorkspaceIds,
    });

    // If a thread predates bot startup, resolve its parent_id once via REST and retry route match.
    if (!routeRes.ok && !cachedParent && guildId !== 'dm' && this.botToken) {
      try {
        const ch = await this.restJson<{ id?: string; parent_id?: string | null; type?: number }>(
          'GET',
          `/channels/${encodeURIComponent(rawChannelId)}`,
          this.botToken,
        );
        if (ch.parent_id && (ch.type === 10 || ch.type === 11 || ch.type === 12)) {
          setBoundedMapEntry(this.threadParents, rawChannelId, ch.parent_id, 2000);
          routeRes = this.options.bridge.routing.resolveRoute({
            connectorId: this.connector.id,
            providerAccountId: guildId,
            channelId: ch.parent_id,
            threadId: rawChannelId,
            registeredWorkspaceIds,
          });
        }
      } catch {
        /* ignore lookup failure and fail closed below */
      }
    }

    if (!routeRes.ok && routeRes.code === 'NO_ROUTE' && this.isAutoConnectAllowedForGuild(guildId)) {
      const effectiveChannelForAuto = this.threadParents.get(rawChannelId) ?? parentChannelId;
      this.ensureAutoConnectRouteAndPrincipal({
        guildId,
        channelId: effectiveChannelForAuto,
        authorId,
        registeredWorkspaceIds,
        nowIso,
      });
      routeRes = this.options.bridge.routing.resolveRoute({
        connectorId: this.connector.id,
        providerAccountId: guildId,
        channelId: effectiveChannelForAuto,
        threadId: this.threadParents.has(rawChannelId) ? rawChannelId : threadId,
        registeredWorkspaceIds,
      });
    }

    if (!routeRes.ok) {
      const deniedAction = routeRes.code === 'INBOUND_DISABLED'
        ? 'discord.inbound.disabled'
        : routeRes.code === 'BINDING_PAUSED'
          ? 'discord.inbound.paused'
          : 'discord.inbound.no_route';
      this.options.bridge.store.recordAudit({
        actor: `external:${authorId}`,
        action: deniedAction,
        resource: `channel:${rawChannelId}`,
        outcome: routeRes.code === 'NO_ROUTE' ? 'ignored' : 'denied',
        reason: `Unbound Discord channel (${guildId}/${rawChannelId}): ${routeRes.code}`,
        at: nowIso,
      });
      if (mentionedBot || guildId === 'dm') {
        const noticeText = routeRes.code === 'BINDING_PAUSED'
          ? 'This Discord channel binding is paused. Resume it with `/extalia resume` or in **Extalia → System → Gateway**.'
          : routeRes.code === 'INBOUND_DISABLED'
            ? 'Inbound prompts are disabled on this Discord route. Enable inbound in **Extalia → System → Gateway**.'
            : `This channel is not bound to an Extalia workspace yet.\nServer ID: \`${guildId}\`\nChannel ID: \`${rawChannelId}\`\nYour User ID: \`${authorId}\`\nBind it in **Extalia → System → Gateway → Discord**.`;
        await this.sendRateLimitedChannelNotice(rawChannelId, noticeText);
      }
      return;
    }

    if (!routeRes.route.inboundEnabled) {
      this.options.bridge.store.recordAudit({
        actor: `external:${authorId}`,
        action: 'discord.inbound.disabled',
        resource: `route:${routeRes.route.id}`,
        outcome: 'denied',
        reason: 'Inbound submissions are disabled on this Discord route.',
        at: nowIso,
      });
      if (mentionedBot || guildId === 'dm') {
        await this.sendRateLimitedChannelNotice(
          rawChannelId,
          'Inbound prompts are disabled on this Discord route. Enable inbound in **Extalia → System → Gateway**.',
        );
      }
      return;
    }

    if (routeRes.binding?.state === 'paused') {
      this.options.bridge.store.recordAudit({
        actor: `external:${authorId}`,
        action: 'discord.inbound.paused',
        resource: `binding:${routeRes.binding.id}`,
        outcome: 'denied',
        reason: 'Channel binding is paused.',
        at: nowIso,
      });
      if (mentionedBot || guildId === 'dm') {
        await this.sendRateLimitedChannelNotice(
          rawChannelId,
          'This Discord channel binding is paused. Resume it with `/extalia resume` or in **Extalia → System → Gateway**.',
        );
      }
      return;
    }

    const effectiveParentChannelId = this.threadParents.get(rawChannelId) ?? parentChannelId;
    const effectiveThreadId = this.threadParents.has(rawChannelId) ? rawChannelId : threadId;
    const replyTargetChannel = effectiveThreadId ?? effectiveParentChannelId;

    let principal = this.options.bridge.routing.principalLinks.resolveActivePrincipal({
      connectorId: this.connector.id,
      providerAccountId: guildId,
      externalActorId: authorId,
      now: nowIso,
    });
    if (!principal && this.isAutoConnectAllowedForGuild(guildId)) {
      this.ensureAutoConnectRouteAndPrincipal({
        guildId,
        channelId: effectiveParentChannelId,
        authorId,
        registeredWorkspaceIds,
        nowIso,
      });
      principal = this.options.bridge.routing.principalLinks.resolveActivePrincipal({
        connectorId: this.connector.id,
        providerAccountId: guildId,
        externalActorId: authorId,
        now: nowIso,
      });
    }

    const msgRef = (d.message_reference && typeof d.message_reference === 'object')
      ? d.message_reference as { message_id?: string }
      : undefined;
    const explicitlyAddressed = mentionedBot || Boolean(msgRef?.message_id);

    if (!principal || !principal.permissionBands.includes('submit_prompt')) {
      this.options.bridge.store.recordAudit({
        actor: `external:${authorId}`,
        action: 'discord.inbound.unlinked_or_denied',
        resource: `channel:${replyTargetChannel}`,
        outcome: 'denied',
        reason: !principal
          ? 'External Discord user is not linked to an Extalia principal.'
          : 'Linked principal lacks submit_prompt permission.',
        at: nowIso,
      });
      if (explicitlyAddressed) {
        await this.sendRateLimitedChannelNotice(
          replyTargetChannel,
          `Your Discord account (\`${authorId}\`) is not linked with **submit_prompt** permission for server \`${guildId}\`. Link it in **Extalia → System → Gateway**.`,
        );
      }
      return;
    }

    let binding = routeRes.binding;
    if (binding?.sessionId && this.options.host.listWorkspaceSessions) {
      const existing = await this.options.host.listWorkspaceSessions({
        workspaceId: routeRes.route.workspaceId,
        principalId: principal.extaliaPrincipalId,
      }).catch(() => []);
      if (!existing.some(item => item.sessionId === binding!.sessionId)) {
        this.options.bridge.store.database
          .prepare("UPDATE gateway_bindings SET state = 'destination-lost', updated_at = ? WHERE id = ?")
          .run(nowIso, binding.id);
        binding = undefined;
      }
    }

    if (!binding || !binding.sessionId) {
      if (routeRes.route.mode === 'explicit-only') {
        if (explicitlyAddressed) {
          await this.sendRateLimitedChannelNotice(
            replyTargetChannel,
            'This channel route is set to **explicit-only** and has no bound session yet. Run `/extalia new` or change route mode in Extalia Settings.',
          );
        }
        return;
      }
      if (!this.options.host.createManagedSession) {
        await this.sendRateLimitedChannelNotice(
          replyTargetChannel,
          'Cannot start a session automatically: Host managed session creation is unavailable.',
        );
        return;
      }
      const channelName = this.guildsById
        .get(guildId)
        ?.channels
        ?.find(ch => ch.id === effectiveParentChannelId)
        ?.name;
      const created = await this.options.host.createManagedSession({
        workspaceId: routeRes.route.workspaceId,
        principalId: principal.extaliaPrincipalId,
        channelId: effectiveParentChannelId,
        threadId: effectiveThreadId,
        ...(channelName ? { channelName } : {}),
      });
      if (!created.ok) {
        await this.sendRateLimitedChannelNotice(
          replyTargetChannel,
          `Could not start Extalia session: ${created.reason}`,
        );
        return;
      }
      binding = this.options.bridge.routing.createBinding({
        routeId: routeRes.route.id,
        routeRevision: routeRes.route.policyRevision,
        channelId: effectiveParentChannelId,
        threadId: effectiveThreadId,
        sessionId: created.sessionId,
        registeredWorkspaceIds,
        now: nowIso,
      });
    }

    const normalizedPayload: Record<string, unknown> = {
      ...d,
      content: strippedText,
      ...(effectiveThreadId ? { parent_channel_id: effectiveParentChannelId } : {}),
    };

    const batch = await this.adapter.authenticateInbound({
      connectorId: this.connector.id,
      provider: 'discord',
      headers: { 'x-extalia-ws-nonce': this.wsReceiptNonce },
      rawBody: JSON.stringify(normalizedPayload),
      receivedAt: nowIso,
      authenticatedTransportReceipt: `discord-ws:${messageId}`,
    });

    const events = this.adapter.normalize(batch);
    const event = events[0];
    if (!event) return;

    const admitted = await this.adapter.handleInboundReply({
      event,
      verifyTransportReceipt: candidate => candidate.authenticatedTransportReceipt === batch.authenticatedTransportReceipt,
      now: nowIso,
    });

    if (admitted.ok && admitted.status === 'admitted') {
      void this.triggerTyping(replyTargetChannel);
    } else if (!admitted.ok) {
      await this.sendRateLimitedChannelNotice(
        replyTargetChannel,
        `Could not process message: ${admitted.reason}`,
      );
    }
  }

  handleHostEvent(event: ExtaliaEvent): void {
    if (this.closed || !this.adapter) return;
    if (event.source.channel === 'import' || event.source.channel === 'transcript') return;

    const activeBindings = this.findActiveOutboundBindings(event.sessionId);
    if (activeBindings.length === 0) return;

    this.trackProgress(event, activeBindings);

    if (event.body.type === 'prompt.submitted') {
      if (isPrimaryLeadAgent(event.agentId)) {
        this.clearSessionReplies(event.sessionId);
      }
      return;
    }

    if (event.body.type === 'subagent.spawned') {
      if (isInternalCuratorSubagent(event.body)) return;
      const label = sanitizeShortLabel(
        event.body.label || event.body.role || event.body.subagentId,
        event.body.subagentId,
        48,
      );
      let workers = this.orchestrationWorkers.get(event.sessionId);
      if (!workers) {
        workers = new Set<string>();
      }
      workers.add(label);
      setBoundedMapEntry(this.orchestrationWorkers, event.sessionId, workers, 500);
      return;
    }

    if (event.body.type === 'approval.requested') {
      const nowIso = this.options.now();
      const detail = event.body.detail ? ` — ${event.body.detail}` : '';
      const approvalText = `⏳ Approval required (\`${event.body.approvalId}\`): ${event.body.action}${detail} — run \`/extalia approve\` or \`/extalia deny\``;
      for (const binding of activeBindings) {
        this.options.bridge.outbox.enqueue({
          connectorId: this.connector.id,
          targetBindingId: binding.id,
          targetBindingRevision: binding.policy_revision,
          reportOrSourceEventId: `${event.id}:approval`,
          sourceEventId: event.id,
          senderKind: 'gateway-system',
          format: 'milestone',
          messageClass: 'attention',
          audience: binding.audience,
          rawText: approvalText,
          maxMessageLength: DISCORD_MAX_MESSAGE_LENGTH,
          now: nowIso,
        });
      }
      void this.drainOutbox();
      return;
    }

    const replyKey = `${event.sessionId}:${event.agentId ?? 'primary'}`;
    if (event.body.type === 'model.completed') {
      if (!isPrimaryLeadAgent(event.agentId)) return;
      const text = event.body.text.trim();
      if (text) {
        setBoundedMapEntry(this.bufferedReplies, replyKey, {
          text,
          eventId: event.id,
          agentId: event.agentId,
        }, 500);
      }
      return;
    }

    if (event.body.type === 'session.ended') {
      this.clearSessionReplies(event.sessionId);
      return;
    }

    if (event.body.type === 'turn.completed') {
      if (!isPrimaryLeadAgent(event.agentId)) return;
      const buffered = this.bufferedReplies.get(replyKey) ?? this.bufferedReplies.get(`${event.sessionId}:primary`);
      const workers = this.orchestrationWorkers.get(event.sessionId);
      const teamHeader = workers && workers.size > 0 ? `[Team: ${[...workers].join(', ')}]\n\n` : '';
      this.clearSessionReplies(event.sessionId);
      const replyText = buffered?.text?.trim() || event.body.summary?.trim();
      if (!replyText) return;

      const chunks = chunkDiscordReplyText(`${teamHeader}${replyText}`);
      const nowIso = this.options.now();
      for (const binding of activeBindings) {
        for (let idx = 0; idx < chunks.length; idx += 1) {
          this.options.bridge.outbox.enqueue({
            connectorId: this.connector.id,
            targetBindingId: binding.id,
            targetBindingRevision: binding.policy_revision,
            reportOrSourceEventId: `${buffered?.eventId ?? event.id}:chunk:${idx}`,
            sourceEventId: buffered?.eventId ?? event.id,
            senderKind: 'gateway-system',
            format: 'detailed',
            messageClass: 'terminal',
            audience: binding.audience,
            rawText: chunks[idx]!,
            maxMessageLength: DISCORD_MAX_MESSAGE_LENGTH,
            now: nowIso,
          });
        }
      }
      this.drainAfterProgress(event.sessionId);
      return;
    }

    if (event.body.type === 'turn.failed') {
      if (!isPrimaryLeadAgent(event.agentId)) return;
      this.clearSessionReplies(event.sessionId);
      const nowIso = this.options.now();
      const errorText = `Agent turn failed: ${event.body.error}`;
      for (const binding of activeBindings) {
        this.options.bridge.outbox.enqueue({
          connectorId: this.connector.id,
          targetBindingId: binding.id,
          targetBindingRevision: binding.policy_revision,
          reportOrSourceEventId: `${event.id}:failed`,
          sourceEventId: event.id,
          senderKind: 'gateway-system',
          format: 'milestone',
          messageClass: 'attention',
          audience: binding.audience,
          rawText: errorText,
          maxMessageLength: DISCORD_MAX_MESSAGE_LENGTH,
          now: nowIso,
        });
      }
      this.drainAfterProgress(event.sessionId);
    }
  }

  /** The final reply is the last message: send it after the turn's step and interim messages. */
  private drainAfterProgress(sessionId: string): void {
    const settled = this.progressSettled.get(sessionId);
    if (!settled) { void this.drainOutbox(); return; }
    void settled.then(() => this.drainOutbox(), () => this.drainOutbox());
  }

  /**
   * Live steps, mirroring the Chat timeline. Tool calls and helpers go into a step block: one Discord message
   * edited in place. An interim message from the lead closes the block and is posted as its own message, so it
   * is never edited away; later steps start a new block below it. Tool output is never shown. While the turn
   * runs, the bot shows "is typing…".
   */
  private trackProgress(event: ExtaliaEvent, bindings: ActiveBindingRow[]): void {
    if (!this.botToken || this.closed) return;
    const body = event.body;
    if (body.type === 'prompt.submitted') {
      if (!isPrimaryLeadAgent(event.agentId)) return;
      const previous = this.progress.get(event.sessionId);
      if (previous) { if (previous.timer) clearTimeout(previous.timer); this.stopTyping(previous); }
      const channels = [...new Set(bindings.map(binding => binding.thread_key || binding.channel_id))];
      const state: ProgressState = {
        channels, targets: channels.map(channelId => ({ channelId })),
        header: '💭 Working…', lines: [], startedAt: Date.now(), lastEditAt: 0,
        chain: Promise.resolve(), finished: false,
      };
      setBoundedMapEntry(this.progress, event.sessionId, state, 200);
      this.startTyping(state);
      return;
    }
    const state = this.progress.get(event.sessionId);
    if (!state || state.finished) return;
    switch (body.type) {
      case 'agent.state':
        // Waiting and blocked turn states stop the typing indicator: the bot is paused, not working.
        state.waiting = body.state === 'waiting' || body.state === 'blocked';
        if (body.state === 'waiting') state.header = '⏸ Waiting for approval';
        else if (body.state === 'thinking' || body.state === 'working') state.header = `💭 ${sanitizeShortLabel(body.summary, 'Working…', 80)}`;
        break;
      case 'model.completed': {
        // Hold the text until a tool call shows it was an interim message; the last one is the final reply.
        if (!isPrimaryLeadAgent(event.agentId)) return;
        const text = sanitizeGatewayText(body.text, { maxLength: 4000 }).text.trim();
        if (text) state.pendingText = text;
        return;
      }
      case 'tool.started': {
        if (body.tool === 'automatic_learning') return;
        if (state.pendingText) this.postInterim(state);
        const label = `${GATEWAY_STEP_ICON[body.kind] ?? '🔧'} ${sanitizeShortLabel(body.label, body.tool, 90)}`;
        state.lines.push({ ...(body.toolCallId ? { id: body.toolCallId } : {}), label, text: `⏳ ${label}`, startedAt: Date.now() });
        break;
      }
      case 'tool.completed': {
        if (body.tool === 'automatic_learning') return;
        // One row per tool call, like the Chat timeline: the running row becomes its result, with its duration.
        const existing = body.toolCallId ? state.lines.find(line => line.id === body.toolCallId) : undefined;
        const label = existing?.label ?? `${GATEWAY_STEP_ICON[body.kind] ?? '🔧'} ${sanitizeShortLabel(body.label, body.tool, 90)}`;
        const duration = existing?.startedAt !== undefined ? ` · ${((Date.now() - existing.startedAt) / 1000).toFixed(1)}s` : '';
        const text = `${body.ok ? '✅' : '❌'} ${label}${duration}${existing ? gatewayExitSuffix(existing) : ''}`;
        if (existing) existing.text = text;
        else state.lines.push({ text });
        break;
      }
      case 'command.started': {
        // The script the step runs, shown under its row. Output itself never leaves the host.
        const line = body.commandId ? state.lines.find(item => item.id === body.commandId) : undefined;
        if (!line) return;
        const command = gatewayCommandText(body.command);
        if (command) line.command = command;
        break;
      }
      case 'command.completed': {
        const line = body.commandId ? state.lines.find(item => item.id === body.commandId) : undefined;
        if (!line) return;
        line.exitCode = body.exitCode;
        return;
      }
      case 'subagent.spawned':
        if (isInternalCuratorSubagent(body)) return;
        if (state.pendingText) this.postInterim(state);
        state.lines.push({ text: `👥 ${sanitizeShortLabel(body.label || body.role || body.subagentId, body.subagentId, 60)}` });
        break;
      case 'turn.completed':
      case 'turn.failed':
      case 'session.ended': {
        if (body.type !== 'session.ended' && !isPrimaryLeadAgent(event.agentId)) return;
        const seconds = Math.max(1, Math.round((Date.now() - state.startedAt) / 1000));
        state.finished = true;
        state.header = body.type === 'turn.completed' ? `✅ Done in ${seconds}s`
          : body.type === 'turn.failed' ? `❌ Failed after ${seconds}s` : `⏹ Ended after ${seconds}s`;
        this.progress.delete(event.sessionId);
        this.stopTyping(state);
        if (state.lines.length) this.flushProgress(state);
        else if (state.timer) { clearTimeout(state.timer); state.timer = undefined; }
        // The final reply goes through the outbox; it waits for these sends so it stays the last message.
        const settled = state.chain;
        setBoundedMapEntry(this.progressSettled, event.sessionId, settled, 200);
        void settled.then(() => { if (this.progressSettled.get(event.sessionId) === settled) this.progressSettled.delete(event.sessionId); });
        return;
      }
      default:
        return;
    }
    if (state.lines.length > PROGRESS_MAX_LINES) state.lines.splice(0, state.lines.length - PROGRESS_MAX_LINES);
    // A block is posted only once it has a step; typing covers the time before that.
    if (state.lines.length) this.scheduleProgress(state);
  }

  /** Close the current step block, post the held interim text as its own message, and start a new block. */
  private postInterim(state: ProgressState): void {
    const text = state.pendingText;
    state.pendingText = undefined;
    if (!text) return;
    if (state.lines.length) {
      state.header = '🔧 Steps';
      this.flushProgress(state);
    }
    state.chain = state.chain.then(async () => {
      const token = this.botToken;
      if (!token || this.closed) return;
      for (const channel of state.channels) for (const chunk of chunkDiscordReplyText(text)) {
        try {
          await this.restJson('POST', `/channels/${encodeURIComponent(channel)}/messages`, token, { content: chunk, allowed_mentions: { parse: [] } });
        } catch { /* Best effort, like the step blocks. */ }
      }
    }).catch(() => undefined);
    state.targets = state.channels.map(channelId => ({ channelId }));
    state.lines = [];
    state.header = '💭 Working…';
    state.lastEditAt = 0;
  }

  private startTyping(state: ProgressState): void {
    const tick = () => {
      if (this.closed || state.finished || state.waiting) return;
      for (const channel of state.channels) void this.triggerTyping(channel);
    };
    tick();
    state.typing = setInterval(tick, TYPING_INTERVAL_MS);
    state.typing.unref?.();
  }

  private stopTyping(state: ProgressState): void {
    if (state.typing) { clearInterval(state.typing); state.typing = undefined; }
  }

  private scheduleProgress(state: ProgressState): void {
    if (state.timer || this.closed) return;
    const delay = Math.max(0, state.lastEditAt + PROGRESS_EDIT_INTERVAL_MS - Date.now());
    state.timer = setTimeout(() => {
      state.timer = undefined;
      this.flushProgress(state);
    }, delay);
    state.timer.unref?.();
  }

  /** Snapshot the block now; a queued send must not pick up a later block's targets or lines. */
  private flushProgress(state: ProgressState): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.lastEditAt = Date.now();
    const targets = state.targets, content = progressContent(state);
    state.chain = state.chain.then(() => this.sendProgress(targets, content)).catch(() => undefined);
  }

  private async sendProgress(targets: ProgressState['targets'], content: string): Promise<void> {
    const token = this.botToken;
    if (!token || this.closed) return;
    const payload = { content, allowed_mentions: { parse: [] as string[] } };
    for (const target of targets) {
      const channel = encodeURIComponent(target.channelId);
      try {
        if (target.messageId) {
          await this.restJson('PATCH', `/channels/${channel}/messages/${encodeURIComponent(target.messageId)}`, token, payload);
        } else {
          const created = await this.restJson<{ id?: string }>('POST', `/channels/${channel}/messages`, token, payload);
          if (typeof created.id === 'string') target.messageId = created.id;
        }
      } catch (error) {
        // Progress is best effort. A deleted message is recreated on the next update.
        if (target.messageId && /\(404\)/.test(error instanceof Error ? error.message : '')) target.messageId = undefined;
      }
    }
  }

  async drainOutbox(): Promise<void> {
    if (this.closed || !this.adapter) return;
    if (this.drainingOutbox) {
      this.drainQueued = true;
      return;
    }
    this.drainingOutbox = true;
    try {
      do {
        this.drainQueued = false;
        for (let i = 0; i < 20; i += 1) {
          if (this.closed || !this.adapter) break;
          const res = await this.adapter.dispatchNextOutboxIntent({
            leaseOwner: `${this.options.hostId}:${this.connector.id}`,
            now: this.options.now(),
          });
          if (res.status === 'empty' || res.status === 'rate-limited') break;
        }
      } while (this.drainQueued && !this.closed);
    } catch {
      /* adapter records outbox/audit errors */
    } finally {
      this.drainingOutbox = false;
    }
  }

  private clearSessionReplies(sessionId: string): void {
    this.orchestrationWorkers.delete(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of this.bufferedReplies.keys()) {
      if (key.startsWith(prefix)) this.bufferedReplies.delete(key);
    }
  }

  private findActiveOutboundBindings(sessionId: string): ActiveBindingRow[] {
    return this.options.bridge.store.database.prepare(
      `SELECT b.id, b.route_id, b.channel_id, b.thread_key, b.workspace_id, b.policy_revision, b.audience
       FROM gateway_bindings b
       JOIN gateway_routes r ON r.id = b.route_id
       WHERE b.connector_id = ? AND b.session_id = ?
         AND b.state = 'active' AND r.state = 'active' AND r.outbound_enabled = 1`,
    ).all(this.connector.id, sessionId) as unknown as ActiveBindingRow[];
  }

  private async triggerTyping(channelId: string): Promise<void> {
    if (!this.botToken) return;
    try {
      await this.restJson('POST', `/channels/${encodeURIComponent(channelId)}/typing`, this.botToken);
    } catch {
      /* non-fatal */
    }
  }

  private async sendRateLimitedChannelNotice(channelId: string, content: string): Promise<void> {
    if (!this.botToken) return;
    const nowMs = Date.now();
    const lastSent = this.noticeCooldowns.get(channelId) ?? 0;
    if (nowMs - lastSent < NOTICE_COOLDOWN_MS) return;
    setBoundedMapEntry(this.noticeCooldowns, channelId, nowMs, 500);
    try {
      await this.restJson('POST', `/channels/${encodeURIComponent(channelId)}/messages`, this.botToken, {
        content: content.slice(0, DISCORD_MAX_MESSAGE_LENGTH),
        allowed_mentions: { parse: [] },
      });
    } catch {
      /* non-fatal */
    }
  }

  private async restJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    endpointPath: string,
    botToken?: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'ExtaliaGateway/2.0',
    };
    if (botToken) headers.Authorization = `Bot ${botToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await this.options.fetchImpl(`${this.apiBaseUrl}${endpointPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const text = await response.text();
    let parsed: Record<string, unknown> | undefined;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      const detail = typeof parsed?.message === 'string' ? parsed.message : `HTTP ${response.status}`;
      throw new Error(`Discord API ${method} ${endpointPath} failed (${response.status}): ${detail}`);
    }
    return (parsed ?? {}) as T;
  }
}

export interface DiscordLiveManagerOptions {
  bridge: GatewayHostBridge;
  secrets: HostGatewaySecretStore;
  host: DiscordHostDelegate;
  now: () => string;
  hostId: string;
  fetchImpl?: DiscordFetchFn;
  webSocketFactory?: DiscordWebSocketFactory;
  apiBaseUrl?: string;
}

export class DiscordLiveManager {
  private readonly runners = new Map<string, DiscordLiveConnectorRunner>();
  private readonly fetchImpl: DiscordFetchFn;
  private readonly webSocketFactory: DiscordWebSocketFactory;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly options: DiscordLiveManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketFactory = options.webSocketFactory ?? (url => new WebSocket(url) as unknown as DiscordWebSocketLike);
    this.reconcileTimer = setInterval(() => {
      void this.reconcileDegraded();
    }, RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref?.();
  }

  async syncAll(): Promise<void> {
    if (this.closed) return;
    const connectors = this.options.bridge.store.listConnectors();
    for (const connector of connectors) {
      if (connector.provider === 'discord') {
        await this.syncConnector(connector.id);
      }
    }
  }

  async syncConnector(connectorId: string, options: { forceRestart?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    const connector = this.options.bridge.store.getConnector(connectorId);
    const existing = this.runners.get(connectorId);

    if (!connector || connector.provider !== 'discord') {
      existing?.close();
      this.runners.delete(connectorId);
      return;
    }

    const hasToken = await this.options.secrets.has(connector.secretRef);
    const shouldRun = hasToken && (connector.status === 'connected' || connector.status === 'degraded');

    if (!shouldRun) {
      existing?.close();
      this.runners.delete(connectorId);
      return;
    }

    if (existing) {
      const prev = existing.getConnectorRecord();
      const canHotUpdate =
        !options.forceRestart
        && existing.getSnapshot().state === 'connected'
        && prev.secretRef === connector.secretRef
        && prev.providerAccountId === connector.providerAccountId
        && prev.status === connector.status;
      if (canHotUpdate) {
        existing.updateConnector(connector);
        return;
      }
      existing.close();
      this.runners.delete(connectorId);
    }

    const runner = new DiscordLiveConnectorRunner({
      connector,
      bridge: this.options.bridge,
      secrets: this.options.secrets,
      host: this.options.host,
      now: this.options.now,
      hostId: this.options.hostId,
      fetchImpl: this.fetchImpl,
      webSocketFactory: this.webSocketFactory,
      apiBaseUrl: this.options.apiBaseUrl,
    });
    this.runners.set(connector.id, runner);
    await runner.start();
  }

  async reconnectConnector(connectorId?: string): Promise<void> {
    if (this.closed) return;
    if (connectorId) {
      await this.syncConnector(connectorId, { forceRestart: true });
      return;
    }
    await this.syncAll();
  }

  async testConnector(connectorId: string): Promise<GatewayLiveTestProbeResult> {
    const started = Date.now();
    const connector = this.options.bridge.store.getConnector(connectorId);
    if (!connector || connector.provider !== 'discord') {
      return {
        ok: false,
        state: 'error',
        latencyMs: Date.now() - started,
        detail: `Discord connector "${connectorId}" not found.`,
      };
    }

    const token = await this.options.secrets.get(connector.secretRef);
    if (!token) {
      return {
        ok: false,
        state: 'idle',
        latencyMs: Date.now() - started,
        detail: 'No credential stored in Keychain/SecretStore for this connector.',
      };
    }

    const base = (this.options.apiBaseUrl ?? DISCORD_API_BASE_URL).replace(/\/+$/, '');
    try {
      const response = await this.fetchImpl(`${base}/users/@me`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bot ${token}`,
          'User-Agent': 'ExtaliaGateway/2.0',
        },
      });
      const text = await response.text();
      let parsed: { id?: string; username?: string; discriminator?: string; message?: string } | undefined;
      if (text) {
        try {
          parsed = JSON.parse(text) as { id?: string; username?: string; discriminator?: string; message?: string };
        } catch {
          parsed = undefined;
        }
      }
      if (!response.ok) {
        const detail = typeof parsed?.message === 'string'
          ? parsed.message.slice(0, 220)
          : `Discord API HTTP ${response.status}`;
        return {
          ok: false,
          state: response.status === 401 || response.status === 403 ? 'error' : 'degraded',
          latencyMs: Date.now() - started,
          detail,
        };
      }
      const identity = parsed?.username
        ? (parsed.discriminator && parsed.discriminator !== '0'
          ? `${parsed.username}#${parsed.discriminator}`
          : parsed.username)
        : parsed?.id ?? connector.providerAccountId;

      if (connector.status === 'connected' || connector.status === 'degraded') {
        const currentState = this.runners.get(connectorId)?.getSnapshot().state;
        if (!currentState || currentState === 'error' || currentState === 'degraded' || currentState === 'idle') {
          await this.syncConnector(connectorId);
        }
      }

      return {
        ok: true,
        state: this.runners.get(connectorId)?.getSnapshot().state ?? 'connected',
        latencyMs: Date.now() - started,
        identity,
        detail: `Discord bot verified (${identity}).`,
      };
    } catch (error) {
      return {
        ok: false,
        state: 'degraded',
        latencyMs: Date.now() - started,
        detail: scrubGatewayError(error, [token]),
      };
    }
  }

  private async reconcileDegraded(): Promise<void> {
    if (this.closed) return;
    for (const connector of this.options.bridge.store.listConnectors()) {
      if (connector.provider !== 'discord') continue;
      if (connector.status !== 'connected' && connector.status !== 'degraded') continue;
      const hasToken = await this.options.secrets.has(connector.secretRef);
      if (!hasToken) continue;
      const runnerState = this.runners.get(connector.id)?.getSnapshot().state;
      if (!runnerState || runnerState === 'error' || runnerState === 'degraded') {
        await this.syncConnector(connector.id).catch(() => undefined);
      }
    }
  }

  handleHostEvent(event: ExtaliaEvent): void {
    if (this.closed) return;
    for (const runner of this.runners.values()) {
      runner.handleHostEvent(event);
    }
  }

  async drainAllOutboxes(): Promise<void> {
    if (this.closed) return;
    await Promise.all([...this.runners.values()].map(runner => runner.drainOutbox()));
  }

  getLiveState(connectorId: string): GatewayConnectorLiveState | undefined {
    return this.runners.get(connectorId)?.getSnapshot();
  }

  async enrichOverview(overview: GatewayOverview): Promise<GatewayOverview> {
    const connectors: GatewayConnectorView[] = await Promise.all(
      overview.connectors.map(async connector => {
        const credentialStored = await this.options.secrets.has(connector.secretRef);
        if (connector.provider !== 'discord') {
          return { ...connector, credentialStored };
        }
        const liveState = this.getLiveState(connector.id) ?? { state: 'idle' };
        let health = connector.health;
        if (health && credentialStored && (connector.status === 'connected' || connector.status === 'degraded')) {
          const transportStatus =
            liveState.state === 'connected'
              ? 'healthy'
              : liveState.state === 'degraded'
                ? 'degraded'
                : liveState.state === 'error'
                  ? 'blocked'
                  : liveState.state === 'connecting'
                    ? 'unknown'
                    : 'disconnected';
          health = {
            ...health,
            transport: {
              status: transportStatus,
              observedAt: liveState.updatedAt ?? health.checkedAt,
              ...(liveState.lastError ? { detail: liveState.lastError } : {}),
            },
          };
        }
        return {
          ...connector,
          credentialStored,
          liveState,
          ...(health ? { health } : {}),
        };
      }),
    );

    return { ...overview, connectors };
  }

  close(): void {
    this.closed = true;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    for (const runner of this.runners.values()) {
      runner.close();
    }
    this.runners.clear();
  }
}
