/**
 * Live Telegram Bot API Long-Polling Runner for Universal Gateway v2.
 *
 * Connects active `telegram` connectors whose Bot Tokens are stored in
 * `HostGatewaySecretStore` (OS Keychain / encrypted SecretStore), tracks
 * detected chats/topics, executes `/start`, `/help`, `/new`, `/ask`, `/status`,
 * `/team`, `/tasks`, `/cancel`, routes inbound messages into Extalia managed
 * sessions, and forwards orchestration approvals and replies back to Telegram.
 */
import {
  GATEWAY_UNASSIGNED_WORKSPACE_ID,
  sanitizeGatewayText,
  type GatewayConnectorLiveState,
  type GatewayConnectorView,
  type GatewayLiveGuildSummary,
  type GatewayOverview,
} from '@extalia/platform';
import type { ExtaliaEvent } from '@extalia/protocol';
import { createHash } from 'node:crypto';
import type { DiscordFetchFn, DiscordHostDelegate } from './discord.js';
import { chunkDiscordReplyText, GATEWAY_STEP_ICON, gatewayCommandText, gatewayExitSuffix, type HostGatewaySecretStore } from './discordRuntime.js';
import type { GatewayHostBridge } from './hostBridge.js';
import {
  isInternalCuratorSubagent,
  isPrimaryLeadAgent,
  scrubGatewayError,
  setBoundedMapEntry,
} from './security.js';
import type { GatewayConnectorRecord } from './store.js';
import { TELEGRAM_ANONYMOUS_ADMIN_BOT_ID, TELEGRAM_MAX_MESSAGE_LENGTH } from './telegram.js';
import type { GatewayLiveTestProbeResult } from './whatsappRuntime.js';

export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
const TELEGRAM_CHUNK_LIMIT = 3900;
const OUTBOX_DRAIN_INTERVAL_MS = 5000;
const RECONCILE_INTERVAL_MS = 60_000;
const DEFAULT_POLL_TIMEOUT_SECONDS = 25;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_CHATS_SUMMARY = 10;
/** Telegram shows a typing indicator for about five seconds per request. */
const TYPING_INTERVAL_MS = 4000;
/** Telegram rate-limits edits per chat; stay well below the documented limit. */
const PROGRESS_EDIT_INTERVAL_MS = 2000;

interface TelegramRawUpdate {
  update_id: number;
  message?: {
    message_id: number;
    message_thread_id?: number;
    from?: {
      id: number;
      is_bot?: boolean;
      username?: string;
      first_name?: string;
    };
    chat: {
      id: number;
      type: 'private' | 'group' | 'supergroup' | 'channel';
      title?: string;
      username?: string;
      is_forum?: boolean;
    };
    text?: string;
    reply_to_message?: {
      message_id: number;
    };
  };
}

interface ActiveTelegramBindingRow {
  id: string;
  route_id: string;
  channel_id: string;
  thread_key: string;
  workspace_id: string;
  policy_revision: number;
  audience: string;
}

interface BufferedTelegramReply {
  text: string;
  eventId: string;
  agentId?: string;
}

interface TelegramProgressLine {
  id?: string;
  text: string;
  label?: string;
  startedAt?: number;
  /** Sanitized shell command shown under the step. */
  command?: string;
  exitCode?: number;
}

/** Live steps for one running Telegram turn, edited in place like the Discord step block. */
interface TelegramProgressState {
  chats: Array<{ chatId: string; threadId?: string; messageId?: number }>;
  header: string;
  lines: TelegramProgressLine[];
  startedAt: number;
  lastEditAt: number;
  timer?: ReturnType<typeof setTimeout>;
  typing?: ReturnType<typeof setInterval>;
  chain: Promise<void>;
  finished: boolean;
  pendingText?: string;
  waiting?: boolean;
}

function telegramProgressText(state: TelegramProgressState): string {
  const hidden = Math.max(0, state.lines.length - 12);
  const rows = state.lines.slice(-12).map(line => (line.command ? `${line.text}\n    $ ${line.command}` : line.text));
  return [state.header, ...(hidden > 0 ? [`… ${hidden} earlier steps`] : []), ...rows].join('\n').slice(0, TELEGRAM_MAX_MESSAGE_LENGTH);
}

function sanitizeChatLabel(value: unknown, fallback: string, maxLen = 64): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\r\n\t\p{Cc}]+/gu, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function parseTelegramSlashCommand(text: string): { command: string; args: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return undefined;
  const firstSpace = trimmed.search(/\s/);
  const head = firstSpace === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpace);
  const args = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();
  const cmdName = head.split('@')[0]?.toLowerCase() ?? '';
  if (!cmdName) return undefined;
  return { command: cmdName, args };
}

export interface TelegramLiveRunnerOptions {
  connector: GatewayConnectorRecord;
  bridge: GatewayHostBridge;
  secrets: HostGatewaySecretStore;
  host: DiscordHostDelegate;
  now: () => string;
  hostId: string;
  fetchImpl: DiscordFetchFn;
  apiBaseUrl?: string;
  pollTimeoutSeconds?: number;
  pollIntervalMs?: number;
}

export class TelegramLiveConnectorRunner {
  private readonly apiBaseUrl: string;
  private readonly pollTimeoutSeconds: number;
  private readonly pollIntervalMs: number;
  private readonly chatsById = new Map<string, GatewayLiveGuildSummary>();
  private readonly bufferedReplies = new Map<string, BufferedTelegramReply>();
  private readonly orchestrationWorkers = new Map<string, Set<string>>();
  private readonly progress = new Map<string, TelegramProgressState>();
  /** Pending step and interim sends of a finished turn; the final reply waits for them to keep message order. */
  private readonly progressSettled = new Map<string, Promise<void>>();

  private connector: GatewayConnectorRecord;
  private botToken?: string;
  private closed = false;
  private pollAbort?: AbortController;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private outboxTimer?: ReturnType<typeof setInterval>;
  private drainingOutbox = false;
  private drainQueued = false;
  private updateOffset = 0;
  private liveState: GatewayConnectorLiveState = { state: 'idle' };

  constructor(private readonly options: TelegramLiveRunnerOptions) {
    this.connector = options.connector;
    this.apiBaseUrl = (options.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, '');
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? DEFAULT_POLL_TIMEOUT_SECONDS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  getSnapshot(): GatewayConnectorLiveState {
    return {
      ...this.liveState,
      ...(this.chatsById.size > 0
        ? { guilds: [...this.chatsById.values()].slice(0, MAX_CHATS_SUMMARY) }
        : {}),
    };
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
    this.setLiveState({ state: 'connecting', lastError: undefined });

    try {
      const me = await this.telegramApi<{ id: number; username?: string }>('GET', 'getMe', token);
      if (this.closed) return;
      this.setLiveState({
        state: 'connected',
        botUserId: String(me.id),
        ...(me.username ? { botTag: me.username } : {}),
        lastError: undefined,
      });

      // Best-effort command registration
      void this.telegramApi('POST', 'setMyCommands', token, {
        commands: [
          { command: 'start', description: 'Show your Telegram User ID and Chat ID for linking' },
          { command: 'help', description: 'Show available Extalia commands' },
          { command: 'ask', description: 'Send a prompt to the bound Extalia workspace' },
          { command: 'new', description: 'Start a fresh Extalia session in this chat' },
          { command: 'status', description: 'Show current Extalia session status' },
          { command: 'team', description: 'Show orchestration team members' },
          { command: 'tasks', description: 'Show current mission tasks' },
          { command: 'approve', description: 'Approve the active pending Extalia action (once)' },
          { command: 'deny', description: 'Deny the active pending Extalia action' },
          { command: 'cancel', description: 'Cancel the active Extalia run' },
        ],
      }).catch(() => undefined);

      if (!this.outboxTimer) {
        this.outboxTimer = setInterval(() => {
          void this.drainOutbox();
        }, OUTBOX_DRAIN_INTERVAL_MS);
        this.outboxTimer.unref?.();
      }
      void this.drainOutbox();
      void this.pollLoop();
    } catch (error) {
      const message = scrubGatewayError(error, [token]);
      this.setLiveState({
        state: 'error',
        lastError: message,
      });
      this.options.bridge.store.recordAudit({
        actor: `connector:${this.connector.id}`,
        action: 'telegram.live.bootstrap_failed',
        resource: `connector:${this.connector.id}`,
        outcome: 'error',
        reason: message,
        at: this.options.now(),
      });
    }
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
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = undefined;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = undefined;
    }
    this.setLiveState({ state: nextState });
  }

  private setLiveState(patch: Partial<GatewayConnectorLiveState>): void {
    this.liveState = {
      ...this.liveState,
      ...patch,
      updatedAt: this.options.now(),
    };
  }

  private async pollLoop(): Promise<void> {
    let backoffMs = this.pollIntervalMs;
    while (!this.closed && this.botToken) {
      this.pollAbort = new AbortController();
      try {
        const updates = await this.telegramApi<TelegramRawUpdate[]>(
          'POST',
          'getUpdates',
          this.botToken,
          {
            offset: this.updateOffset,
            timeout: this.pollTimeoutSeconds,
            allowed_updates: ['message'],
          },
          this.pollAbort.signal,
        );
        if (this.closed) break;
        backoffMs = this.pollIntervalMs;
        if (this.liveState.state !== 'connected') {
          this.setLiveState({ state: 'connected', lastError: undefined });
        }
        if (Array.isArray(updates)) {
          for (const update of updates) {
            if (this.closed) break;
            try {
              await this.processUpdate(update);
            } catch (err) {
              this.options.bridge.store.recordAudit({
                actor: `connector:${this.connector.id}`,
                action: 'telegram.update.error',
                resource: `update:${String(update?.update_id ?? 'unknown')}`,
                outcome: 'error',
                reason: scrubGatewayError(err, [this.botToken]),
                at: this.options.now(),
              });
            }
            if (typeof update?.update_id === 'number' && update.update_id >= this.updateOffset) {
              this.updateOffset = update.update_id + 1;
            }
          }
        }
        await this.sleepAbortable(this.pollIntervalMs);
      } catch (error) {
        if (this.closed) break;
        const msg = scrubGatewayError(error, [this.botToken]);
        if (/abort/i.test(msg)) break;
        if (/\((401|403|409)\)/.test(msg)) {
          this.setLiveState({ state: 'error', lastError: msg });
          break;
        }
        this.setLiveState({ state: 'degraded', lastError: msg });
        await this.sleepAbortable(backoffMs);
        backoffMs = Math.min(10_000, backoffMs * 2);
      }
    }
  }

  private sleepAbortable(ms: number): Promise<void> {
    if (this.closed || ms <= 0) return Promise.resolve();
    return new Promise(resolve => {
      this.pollTimer = setTimeout(() => {
        this.pollTimer = undefined;
        resolve();
      }, ms);
      this.pollTimer.unref?.();
    });
  }

  private async processUpdate(update: TelegramRawUpdate): Promise<void> {
    const msg = update?.message;
    if (!msg || typeof msg.text !== 'string' || !msg.from) return;
    if (msg.from.is_bot || msg.from.id === TELEGRAM_ANONYMOUS_ADMIN_BOT_ID) return;

    const chatId = String(msg.chat.id);
    const threadId = msg.message_thread_id !== undefined ? String(msg.message_thread_id) : undefined;
    const externalActorId = String(msg.from.id);
    const nowIso = this.options.now();
    const providerAccountId = this.connector.providerAccountId;

    const chatName = sanitizeChatLabel(
      msg.chat.title ?? (msg.chat.username ? `@${msg.chat.username}` : `Chat ${chatId}`),
      chatId,
    );
    const channelLabel = threadId
      ? `topic-${threadId}`
      : msg.chat.type === 'private'
        ? 'DM'
        : chatName;
    setBoundedMapEntry(this.chatsById, chatId, {
      id: chatId,
      name: chatName,
      channels: [{ id: chatId, name: channelLabel }],
    }, 200);

    const parsedCmd = parseTelegramSlashCommand(msg.text);
    if (parsedCmd && (parsedCmd.command === 'start' || parsedCmd.command === 'help')) {
      const lines = [
        'Extalia Gateway Bot (Telegram)',
        `Telegram User ID: ${externalActorId}`,
        `Chat ID: ${chatId}`,
        ...(threadId ? [`Topic ID: ${threadId}`] : []),
        `Account ID: ${providerAccountId}`,
        '',
        '1. Link your Telegram User ID in Extalia -> Gateway -> Telegram.',
        '2. Bind this Chat ID to a managed workspace.',
        '3. Send a message or /ask <prompt> to chat with your Extalia agent & team.',
        '4. When an action requests approval, send /approve [id] or /deny [id].',
      ];
      await this.sendPlainReply(chatId, threadId, lines.join('\n'));
      return;
    }

    const registeredWorkspaceIds = this.options.host.getRegisteredWorkspaceIds();
    const routeRes = this.options.bridge.routing.resolveRoute({
      connectorId: this.connector.id,
      providerAccountId,
      channelId: chatId,
      threadId,
      registeredWorkspaceIds,
    });

    if (!routeRes.ok) {
      const deniedAction = routeRes.code === 'INBOUND_DISABLED'
        ? 'telegram.inbound.disabled'
        : routeRes.code === 'BINDING_PAUSED'
          ? 'telegram.inbound.paused'
          : 'telegram.inbound.no_route';
      this.options.bridge.store.recordAudit({
        actor: `external:${externalActorId}`,
        action: deniedAction,
        resource: `chat:${chatId}`,
        outcome: routeRes.code === 'NO_ROUTE' ? 'ignored' : 'denied',
        reason: `Telegram chat (${providerAccountId}/${chatId}): ${routeRes.code}`,
        at: nowIso,
      });
      if (parsedCmd || msg.chat.type === 'private') {
        const replyMsg = routeRes.code === 'INBOUND_DISABLED'
          ? 'Inbound prompts are disabled on this Telegram route.'
          : routeRes.code === 'BINDING_PAUSED'
            ? 'This Telegram binding is currently paused.'
            : `This chat is not bound to an Extalia workspace yet.\nChat ID: ${chatId}\nAccount ID: ${providerAccountId}`;
        await this.sendPlainReply(chatId, threadId, replyMsg);
      }
      return;
    }

    const principal = this.options.bridge.routing.principalLinks.resolveActivePrincipal({
      connectorId: this.connector.id,
      providerAccountId,
      externalActorId,
      now: nowIso,
    });

    const requiredBand = parsedCmd && ['status', 'team', 'tasks'].includes(parsedCmd.command)
      ? 'read_status'
      : parsedCmd?.command === 'approve' || parsedCmd?.command === 'deny'
        ? 'approve_sensitive_action'
        : parsedCmd?.command === 'cancel' || parsedCmd?.command === 'new'
          ? 'manage_own_session'
          : 'submit_prompt';

    if (!principal || !principal.permissionBands.includes(requiredBand)) {
      this.options.bridge.store.recordAudit({
        actor: `external:${externalActorId}`,
        action: 'telegram.inbound.unlinked_or_denied',
        resource: `chat:${chatId}`,
        outcome: 'denied',
        reason: !principal
          ? 'External Telegram user is not linked to an Extalia principal.'
          : `Linked principal lacks ${requiredBand} permission.`,
        at: nowIso,
      });
      if (parsedCmd || msg.chat.type === 'private') {
        await this.sendPlainReply(
          chatId,
          threadId,
          `Unauthorized: link Telegram User ID ${externalActorId} (Account ID: ${providerAccountId}) with "${requiredBand}" permission in Extalia -> Gateway.`,
        );
      }
      return;
    }

    // Handle read-only & control slash commands first; inbound submissions require inboundEnabled + active binding.
    if (parsedCmd?.command === 'status') {
      if (!routeRes.binding?.sessionId || !this.options.host.getSessionStatus) {
        await this.sendPlainReply(chatId, threadId, 'No active session bound to this chat yet. Send a prompt or /new.');
        return;
      }
      const status = await this.options.host.getSessionStatus({
        workspaceId: routeRes.route.workspaceId,
        sessionId: routeRes.binding.sessionId,
      });
      await this.sendPlainReply(
        chatId,
        threadId,
        `Session: ${routeRes.binding.sessionId}\nState: ${status.state}\nActive workers: ${status.activeWorkers}\nTasks: ${status.totalTasks}`,
      );
      return;
    }

    if (parsedCmd?.command === 'team') {
      if (!routeRes.binding?.sessionId || !this.options.host.getSessionTeam) {
        await this.sendPlainReply(chatId, threadId, 'No active session bound to this chat yet.');
        return;
      }
      const members = await this.options.host.getSessionTeam({
        workspaceId: routeRes.route.workspaceId,
        sessionId: routeRes.binding.sessionId,
      });
      const text = members.length > 0
        ? members.map(m => `- ${m.name} (${m.role}) [${m.state}]`).join('\n')
        : 'No orchestration team members configured for this session.';
      await this.sendPlainReply(chatId, threadId, `Team roster:\n${text}`);
      return;
    }

    if (parsedCmd?.command === 'tasks') {
      if (!routeRes.binding?.sessionId || !this.options.host.getSessionTasks) {
        await this.sendPlainReply(chatId, threadId, 'No active session bound to this chat yet.');
        return;
      }
      const tasks = await this.options.host.getSessionTasks({
        workspaceId: routeRes.route.workspaceId,
        sessionId: routeRes.binding.sessionId,
      });
      const text = tasks.length > 0
        ? tasks.slice(0, 15).map(t => `- [${t.status}] ${t.title}`).join('\n')
        : 'No mission tasks recorded for this session.';
      await this.sendPlainReply(chatId, threadId, `Tasks:\n${text}`);
      return;
    }

    if (parsedCmd?.command === 'approve' || parsedCmd?.command === 'deny') {
      if (!routeRes.binding?.sessionId || !this.options.host.resolveApproval) {
        await this.sendPlainReply(chatId, threadId, 'No active session bound to this chat.');
        return;
      }
      const optionalId = parsedCmd.args.trim() || undefined;
      const res = await this.options.host.resolveApproval({
        workspaceId: routeRes.route.workspaceId,
        sessionId: routeRes.binding.sessionId,
        ...(optionalId ? { approvalId: optionalId } : {}),
        decision: parsedCmd.command === 'approve' ? 'allow' : 'deny',
        principalId: principal.extaliaPrincipalId,
      });
      this.options.bridge.store.recordAudit({
        actor: principal.extaliaPrincipalId,
        action: 'telegram.approval.resolved',
        resource: `session:${routeRes.binding.sessionId}`,
        outcome: res.ok ? 'allowed' : 'denied',
        reason: res.detail,
        at: nowIso,
      });
      await this.sendPlainReply(chatId, threadId, res.detail);
      return;
    }

    if (parsedCmd?.command === 'cancel') {
      if (!routeRes.binding?.sessionId || !this.options.host.requestCancelTurn) {
        await this.sendPlainReply(chatId, threadId, 'No active session bound to this chat.');
        return;
      }
      const res = await this.options.host.requestCancelTurn({
        workspaceId: routeRes.route.workspaceId,
        sessionId: routeRes.binding.sessionId,
        principalId: principal.extaliaPrincipalId,
      });
      await this.sendPlainReply(chatId, threadId, `Cancel request: ${res.status}`);
      return;
    }

    if (!routeRes.route.inboundEnabled) {
      this.options.bridge.store.recordAudit({
        actor: `external:${externalActorId}`,
        action: 'telegram.inbound.disabled',
        resource: `route:${routeRes.route.id}`,
        outcome: 'denied',
        reason: 'Inbound submissions are disabled on this Telegram route.',
        at: nowIso,
      });
      if (parsedCmd || msg.chat.type === 'private') {
        await this.sendPlainReply(chatId, threadId, 'Inbound prompts are disabled on this Telegram route.');
      }
      return;
    }

    if (routeRes.binding?.state === 'paused') {
      this.options.bridge.store.recordAudit({
        actor: `external:${externalActorId}`,
        action: 'telegram.inbound.paused',
        resource: `binding:${routeRes.binding.id}`,
        outcome: 'denied',
        reason: 'Chat binding is paused.',
        at: nowIso,
      });
      if (parsedCmd || msg.chat.type === 'private') {
        await this.sendPlainReply(chatId, threadId, 'This Telegram binding is currently paused.');
      }
      return;
    }

    if (parsedCmd?.command === 'new') {
      if (!this.options.host.createManagedSession) {
        await this.sendPlainReply(chatId, threadId, 'Session creation is unavailable on this Host.');
        return;
      }
      const created = await this.options.host.createManagedSession({
        workspaceId: routeRes.route.workspaceId,
        principalId: principal.extaliaPrincipalId,
        channelId: chatId,
        threadId,
      });
      if (!created.ok) {
        await this.sendPlainReply(chatId, threadId, `Could not create session: ${created.reason}`);
        return;
      }
      this.options.bridge.routing.createBinding({
        routeId: routeRes.route.id,
        routeRevision: routeRes.route.policyRevision,
        channelId: chatId,
        threadId,
        sessionId: created.sessionId,
        registeredWorkspaceIds,
        now: nowIso,
      });
      await this.sendPlainReply(
        chatId,
        threadId,
        `Created and bound session ${created.sessionId} in workspace ${routeRes.route.workspaceId}.`,
      );
      return;
    }

    const promptText = parsedCmd?.command === 'ask' ? parsedCmd.args : (parsedCmd ? '' : msg.text.trim());
    if (!promptText) {
      if (parsedCmd?.command === 'ask') {
        await this.sendPlainReply(chatId, threadId, 'Usage: /ask <your message>');
      }
      return;
    }

    // Ensure active session binding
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
        await this.sendPlainReply(
          chatId,
          threadId,
          'This route is set to explicit-only and has no bound session. Send /new first or switch route mode to reuse-pinned.',
        );
        return;
      }
      if (!this.options.host.createManagedSession) {
        await this.sendPlainReply(chatId, threadId, 'Managed session creation is unavailable on this Host.');
        return;
      }
      const created = await this.options.host.createManagedSession({
        workspaceId: routeRes.route.workspaceId,
        principalId: principal.extaliaPrincipalId,
        channelId: chatId,
        threadId,
      });
      if (!created.ok) {
        await this.sendPlainReply(chatId, threadId, `Could not start Extalia session: ${created.reason}`);
        return;
      }
      binding = this.options.bridge.routing.createBinding({
        routeId: routeRes.route.id,
        routeRevision: routeRes.route.policyRevision,
        channelId: chatId,
        threadId,
        sessionId: created.sessionId,
        registeredWorkspaceIds,
        now: nowIso,
      });
    }

    const receiptHash = createHash('sha256')
      .update(`${this.connector.id}:${update.update_id}:${nowIso}`)
      .digest('hex')
      .slice(0, 24);
    const transportReceipt = `tg-poll:${receiptHash}`;
    const replyToId = msg.reply_to_message?.message_id !== undefined ? String(msg.reply_to_message.message_id) : undefined;

    const admitted = this.options.bridge.routing.admitInboundEvent({
      rawEvent: {
        schema: 'extalia.gateway.inbound.v1',
        connectorId: this.connector.id,
        provider: 'telegram',
        providerEventId: `tg:${update.update_id}`,
        providerAccountId,
        channelId: chatId,
        ...(threadId ? { threadId } : {}),
        externalActorId,
        actorKind: 'human',
        remoteMessageId: String(msg.message_id),
        ...(replyToId ? { replyToRemoteMessageId: replyToId } : {}),
        kind: 'text',
        text: promptText,
        receivedAt: nowIso,
        authenticatedTransportReceipt: transportReceipt,
      },
      verifyTransportReceipt: ev => ev.authenticatedTransportReceipt === transportReceipt,
      registeredWorkspaceIds,
      requiredPermission: 'submit_prompt',
      requestedAction: replyToId ? 'reply-via-lead' : 'prompt',
      resolvedSessionId: binding.sessionId,
      now: nowIso,
    });

    if (!admitted.ok) {
      await this.sendPlainReply(chatId, threadId, `Could not accept prompt: ${admitted.reason}`);
      return;
    }
    if (admitted.status !== 'admitted' || !admitted.actionId) return;

    if (this.botToken) {
      void this.telegramApi('POST', 'sendChatAction', this.botToken, {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        action: 'typing',
      }).catch(() => undefined);
    }

    if (this.options.host.submitLeadTurn) {
      const submitted = await this.options.host.submitLeadTurn({
        workspaceId: routeRes.route.workspaceId,
        sessionId: binding.sessionId!,
        principalId: principal.extaliaPrincipalId,
        actionId: admitted.actionId,
        text: promptText,
      });
      if (!submitted.ok) {
        await this.sendPlainReply(chatId, threadId, `Prompt dispatch failed: ${submitted.reason}`);
      }
    }
  }

  handleHostEvent(event: ExtaliaEvent): void {
    if (this.closed || !this.botToken) return;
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
      const label = sanitizeChatLabel(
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
      const approvalText = `⏳ Approval required (${event.body.approvalId}): ${event.body.action}${detail} — send /approve or /deny`;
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
          maxMessageLength: TELEGRAM_MAX_MESSAGE_LENGTH,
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

      const chunks = chunkDiscordReplyText(`${teamHeader}${replyText}`, TELEGRAM_CHUNK_LIMIT);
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
            maxMessageLength: TELEGRAM_MAX_MESSAGE_LENGTH,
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
          maxMessageLength: TELEGRAM_MAX_MESSAGE_LENGTH,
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
   * Live steps, mirroring the Chat timeline: one Telegram message per block edited in place. An interim lead
   * message closes the block, is posted as its own message, and later steps start a new block below it. Tool
   * output is never shown. While the turn runs, the bot shows the Telegram "typing…" action.
   */
  private trackProgress(event: ExtaliaEvent, bindings: ActiveTelegramBindingRow[]): void {
    if (!this.botToken || this.closed) return;
    const body = event.body;
    if (body.type === 'prompt.submitted') {
      if (!isPrimaryLeadAgent(event.agentId)) return;
      const previous = this.progress.get(event.sessionId);
      if (previous) { if (previous.timer) clearTimeout(previous.timer); this.stopTyping(previous); }
      const chats = [...new Set(bindings.map(binding => JSON.stringify([binding.channel_id, binding.thread_key])))]
        .map(key => { const [chatId, threadKey] = JSON.parse(key) as [string, string]; return { chatId, ...(threadKey ? { threadId: threadKey } : {}) }; });
      const state: TelegramProgressState = {
        chats, header: '💭 Working…', lines: [], startedAt: Date.now(), lastEditAt: 0,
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
        state.waiting = body.state === 'waiting' || body.state === 'blocked';
        if (body.state === 'waiting') state.header = '⏸ Waiting for approval';
        else if (body.state === 'thinking' || body.state === 'working') state.header = `💭 ${sanitizeChatLabel(body.summary, 'Working…', 80)}`;
        break;
      case 'model.completed': {
        if (!isPrimaryLeadAgent(event.agentId)) return;
        const text = sanitizeGatewayText(body.text, { maxLength: 4000 }).text.trim();
        if (text) state.pendingText = text;
        return;
      }
      case 'tool.started': {
        if (body.tool === 'automatic_learning') return;
        if (state.pendingText) this.postInterim(state);
        const label = `${GATEWAY_STEP_ICON[body.kind] ?? '🔧'} ${sanitizeChatLabel(body.label, body.tool, 90)}`;
        state.lines.push({ ...(body.toolCallId ? { id: body.toolCallId } : {}), label, text: `⏳ ${label}`, startedAt: Date.now() });
        break;
      }
      case 'tool.completed': {
        if (body.tool === 'automatic_learning') return;
        const existing = body.toolCallId ? state.lines.find(line => line.id === body.toolCallId) : undefined;
        const label = existing?.label ?? `${GATEWAY_STEP_ICON[body.kind] ?? '🔧'} ${sanitizeChatLabel(body.label, body.tool, 90)}`;
        const duration = existing?.startedAt !== undefined ? ` · ${((Date.now() - existing.startedAt) / 1000).toFixed(1)}s` : '';
        const text = `${body.ok ? '✅' : '❌'} ${label}${duration}${existing ? gatewayExitSuffix(existing) : ''}`;
        if (existing) existing.text = text;
        else state.lines.push({ text });
        break;
      }
      case 'command.started': {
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
        state.lines.push({ text: `👥 ${sanitizeChatLabel(body.label || body.role || body.subagentId, body.subagentId, 60)}` });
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
        const settled = state.chain;
        setBoundedMapEntry(this.progressSettled, event.sessionId, settled, 200);
        void settled.then(() => { if (this.progressSettled.get(event.sessionId) === settled) this.progressSettled.delete(event.sessionId); });
        return;
      }
      default:
        return;
    }
    if (state.lines.length > 200) state.lines.splice(0, state.lines.length - 200);
    if (state.lines.length) this.scheduleProgress(state);
  }

  /** Close the current step block, post the held interim text as its own message, and start a new block. */
  private postInterim(state: TelegramProgressState): void {
    const text = state.pendingText;
    state.pendingText = undefined;
    if (!text) return;
    if (state.lines.length) this.flushProgress(state);
    const chats = state.chats;
    state.chain = state.chain.then(async () => {
      const token = this.botToken;
      if (!token || this.closed) return;
      for (const target of chats) for (const chunk of chunkDiscordReplyText(text, TELEGRAM_CHUNK_LIMIT)) {
        try {
          await this.telegramApi('POST', 'sendMessage', token, {
            chat_id: target.chatId,
            ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
            text: chunk,
          });
        } catch { /* Best effort, like the step blocks. */ }
      }
    }).catch(() => undefined);
    state.chats = state.chats.map(({ chatId, threadId }) => ({ chatId, threadId }));
    state.lines = [];
    state.header = '💭 Working…';
    state.lastEditAt = 0;
  }

  private startTyping(state: TelegramProgressState): void {
    const tick = () => {
      if (this.closed || state.finished || state.waiting || !this.botToken) return;
      for (const target of state.chats) {
        void this.telegramApi('POST', 'sendChatAction', this.botToken, {
          chat_id: target.chatId,
          ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
          action: 'typing',
        }).catch(() => undefined);
      }
    };
    tick();
    state.typing = setInterval(tick, TYPING_INTERVAL_MS);
    state.typing.unref?.();
  }

  private stopTyping(state: TelegramProgressState): void {
    if (state.typing) { clearInterval(state.typing); state.typing = undefined; }
  }

  private scheduleProgress(state: TelegramProgressState): void {
    if (state.timer || this.closed) return;
    const delay = Math.max(0, state.lastEditAt + PROGRESS_EDIT_INTERVAL_MS - Date.now());
    state.timer = setTimeout(() => {
      state.timer = undefined;
      this.flushProgress(state);
    }, delay);
    state.timer.unref?.();
  }

  /** Snapshot the block now; a queued send must not pick up a later block's chats or lines. */
  private flushProgress(state: TelegramProgressState): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.lastEditAt = Date.now();
    const chats = state.chats, content = telegramProgressText(state);
    state.chain = state.chain.then(() => this.sendProgress(chats, content)).catch(() => undefined);
  }

  private async sendProgress(chats: TelegramProgressState['chats'], content: string): Promise<void> {
    if (!this.botToken || this.closed) return;
    for (const target of chats) {
      try {
        if (target.messageId) {
          await this.telegramApi('POST', 'editMessageText', this.botToken, {
            chat_id: target.chatId,
            message_id: target.messageId,
            text: content,
          });
        } else {
          const created = await this.telegramApi<{ message_id: number }>('POST', 'sendMessage', this.botToken, {
            chat_id: target.chatId,
            ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
            text: content,
          });
          target.messageId = created.message_id;
        }
      } catch (error) {
        // Progress is best effort. A deleted message is recreated on the next update.
        if (target.messageId && /\(400\)/.test(error instanceof Error ? error.message : '')) target.messageId = undefined;
      }
    }
  }

  async drainOutbox(): Promise<void> {
    if (this.closed || !this.botToken) return;
    if (this.drainingOutbox) {
      this.drainQueued = true;
      return;
    }
    this.drainingOutbox = true;
    try {
      do {
        this.drainQueued = false;
        for (let i = 0; i < 20; i += 1) {
          if (this.closed || !this.botToken) break;
          const nowIso = this.options.now();
          const claimed = this.options.bridge.outbox.claimNextReady({
            leaseOwner: `${this.options.hostId}:${this.connector.id}`,
            connectorId: this.connector.id,
            now: nowIso,
          });
          if (!claimed) break;

          const bindingRow = this.options.bridge.store.database.prepare(
            `SELECT b.id, b.route_id, b.channel_id, b.thread_key, b.workspace_id, b.session_id, b.policy_revision, b.state
             FROM gateway_bindings b WHERE b.id = ?`,
          ).get(claimed.intent.targetBindingId) as {
            id: string;
            route_id: string;
            channel_id: string;
            thread_key: string;
            workspace_id: string;
            session_id: string;
            policy_revision: number;
            state: string;
          } | undefined;
          const route = bindingRow ? this.options.bridge.routing.getRoute(bindingRow.route_id) : undefined;
          const isAuthorized = Boolean(
            bindingRow
            && bindingRow.state === 'active'
            && route
            && route.state === 'active'
            && route.outboundEnabled
            && (bindingRow.workspace_id === GATEWAY_UNASSIGNED_WORKSPACE_ID || this.options.host.getRegisteredWorkspaceIds().has(bindingRow.workspace_id)),
          );

          const reval = this.options.bridge.outbox.revalidateBeforeSend({
            intentId: claimed.intent.id,
            isAuthorized,
            currentBindingRevision: route?.policyRevision,
            reason: 'Telegram binding or route is inactive.',
            now: nowIso,
          });
          if (!reval.ok) continue;

          try {
            const sent = await this.telegramApi<{ message_id: number }>(
              'POST',
              'sendMessage',
              this.botToken,
              {
                chat_id: bindingRow!.channel_id,
                ...(bindingRow!.thread_key ? { message_thread_id: Number(bindingRow!.thread_key) } : {}),
                text: claimed.approved.safeText.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH),
              },
            );
            const remoteMessageId = String(sent.message_id);
            this.options.bridge.outbox.recordSendResult({
              kind: 'accepted',
              intentId: claimed.intent.id,
              fencingToken: claimed.approved.fencingToken,
              leaseOwner: `${this.options.hostId}:${this.connector.id}`,
              providerRequestKey: claimed.approved.providerRequestKey,
              remoteMessageId,
              httpStatus: 200,
              now: nowIso,
            });
            this.options.bridge.routing.recordRemoteReceipt({
              provider: 'telegram',
              connectorId: this.connector.id,
              remoteMessageId,
              providerAccountId: this.connector.providerAccountId,
              channelId: bindingRow!.channel_id,
              ...(bindingRow!.thread_key ? { threadId: bindingRow!.thread_key } : {}),
              workspaceId: bindingRow!.workspace_id,
              sessionId: bindingRow!.session_id,
              sourceEventId: claimed.intent.sourceEventId,
              senderSnapshot: { senderKind: claimed.intent.senderKind, name: this.liveState.botTag ?? 'Extalia Bot' },
              deliveryState: 'accepted',
              acceptedAt: nowIso,
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (/\(429\)/.test(msg)) {
              this.options.bridge.outbox.recordSendResult({
                kind: 'rate-limited',
                intentId: claimed.intent.id,
                fencingToken: claimed.approved.fencingToken,
                leaseOwner: `${this.options.hostId}:${this.connector.id}`,
                providerRequestKey: claimed.approved.providerRequestKey,
                httpStatus: 429,
                retryAfterSeconds: 5,
                errorMessage: msg,
                now: nowIso,
              });
              break;
            }
            if (/\((401|403|400)\)/.test(msg)) {
              this.options.bridge.outbox.recordSendResult({
                kind: 'permanent-blocked',
                intentId: claimed.intent.id,
                fencingToken: claimed.approved.fencingToken,
                leaseOwner: `${this.options.hostId}:${this.connector.id}`,
                providerRequestKey: claimed.approved.providerRequestKey,
                httpStatus: 403,
                errorMessage: msg,
                now: nowIso,
              });
            } else {
              this.options.bridge.outbox.recordSendResult({
                kind: 'ambiguous-timeout',
                intentId: claimed.intent.id,
                fencingToken: claimed.approved.fencingToken,
                leaseOwner: `${this.options.hostId}:${this.connector.id}`,
                providerRequestKey: claimed.approved.providerRequestKey,
                errorMessage: msg,
                now: nowIso,
              });
            }
          }
        }
      } while (this.drainQueued && !this.closed);
    } catch {
      /* errors recorded in outbox */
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

  private findActiveOutboundBindings(sessionId: string): ActiveTelegramBindingRow[] {
    return this.options.bridge.store.database.prepare(
      `SELECT b.id, b.route_id, b.channel_id, b.thread_key, b.workspace_id, b.policy_revision, b.audience
       FROM gateway_bindings b
       JOIN gateway_routes r ON r.id = b.route_id
       WHERE b.connector_id = ? AND b.session_id = ?
         AND b.state = 'active' AND r.state = 'active' AND r.outbound_enabled = 1`,
    ).all(this.connector.id, sessionId) as unknown as ActiveTelegramBindingRow[];
  }

  private async sendPlainReply(chatId: string, threadId: string | undefined, text: string): Promise<void> {
    if (!this.botToken) return;
    try {
      await this.telegramApi('POST', 'sendMessage', this.botToken, {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        text: text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH),
      });
    } catch {
      /* non-fatal */
    }
  }

  private async telegramApi<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    botToken: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.apiBaseUrl}/bot${encodeURIComponent(botToken)}/${endpoint}`;
    const response = await this.options.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });

    const text = await response.text();
    let parsed: { ok?: boolean; result?: T; description?: string } | undefined;
    if (text) {
      try {
        parsed = JSON.parse(text) as { ok?: boolean; result?: T; description?: string };
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok || parsed?.ok === false) {
      const detail = parsed?.description ?? `HTTP ${response.status}`;
      throw new Error(`Telegram API ${endpoint} failed (${response.status}): ${detail}`);
    }
    return (parsed?.result ?? {}) as T;
  }
}

export interface TelegramLiveManagerOptions {
  bridge: GatewayHostBridge;
  secrets: HostGatewaySecretStore;
  host: DiscordHostDelegate;
  now: () => string;
  hostId: string;
  fetchImpl?: DiscordFetchFn;
  apiBaseUrl?: string;
  pollTimeoutSeconds?: number;
  pollIntervalMs?: number;
}

export class TelegramLiveManager {
  private readonly runners = new Map<string, TelegramLiveConnectorRunner>();
  private readonly fetchImpl: DiscordFetchFn;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly options: TelegramLiveManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.reconcileTimer = setInterval(() => {
      void this.reconcileDegraded();
    }, RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref?.();
  }

  async syncAll(): Promise<void> {
    if (this.closed) return;
    for (const connector of this.options.bridge.store.listConnectors()) {
      if (connector.provider === 'telegram') {
        await this.syncConnector(connector.id);
      }
    }
  }

  async syncConnector(connectorId: string): Promise<void> {
    if (this.closed) return;
    const connector = this.options.bridge.store.getConnector(connectorId);
    const existing = this.runners.get(connectorId);

    if (!connector || connector.provider !== 'telegram') {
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
      existing.close();
      this.runners.delete(connectorId);
    }

    const runner = new TelegramLiveConnectorRunner({
      connector,
      bridge: this.options.bridge,
      secrets: this.options.secrets,
      host: this.options.host,
      now: this.options.now,
      hostId: this.options.hostId,
      fetchImpl: this.fetchImpl,
      apiBaseUrl: this.options.apiBaseUrl,
      pollTimeoutSeconds: this.options.pollTimeoutSeconds,
      pollIntervalMs: this.options.pollIntervalMs,
    });
    this.runners.set(connector.id, runner);
    await runner.start();
  }

  async reconnectConnector(connectorId?: string): Promise<void> {
    if (this.closed) return;
    if (connectorId) {
      await this.syncConnector(connectorId);
      return;
    }
    await this.syncAll();
  }

  async testConnector(connectorId: string): Promise<GatewayLiveTestProbeResult> {
    const started = Date.now();
    const connector = this.options.bridge.store.getConnector(connectorId);
    if (!connector || connector.provider !== 'telegram') {
      return {
        ok: false,
        state: 'error',
        latencyMs: Date.now() - started,
        detail: `Telegram connector "${connectorId}" not found.`,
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

    const base = (this.options.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, '');
    try {
      const response = await this.fetchImpl(`${base}/bot${encodeURIComponent(token)}/getMe`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      const text = await response.text();
      let parsed: { ok?: boolean; result?: { id?: number; username?: string }; description?: string } | undefined;
      if (text) {
        try {
          parsed = JSON.parse(text) as { ok?: boolean; result?: { id?: number; username?: string }; description?: string };
        } catch {
          parsed = undefined;
        }
      }
      if (!response.ok || parsed?.ok === false) {
        const detail = typeof parsed?.description === 'string'
          ? parsed.description.slice(0, 220)
          : `Telegram API HTTP ${response.status}`;
        return {
          ok: false,
          state: response.status === 401 || response.status === 403 ? 'error' : 'degraded',
          latencyMs: Date.now() - started,
          detail,
        };
      }

      const identity = parsed?.result?.username
        ? `@${parsed.result.username}`
        : String(parsed?.result?.id ?? connector.providerAccountId);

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
        detail: `Telegram bot verified (${identity}).`,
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
      if (connector.provider !== 'telegram') continue;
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
        if (connector.provider !== 'telegram') return connector;
        const credentialStored = await this.options.secrets.has(connector.secretRef);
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
