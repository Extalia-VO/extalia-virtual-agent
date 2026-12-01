/**
 * Official WhatsApp Business Cloud API Runtime & Live Manager (ADR 0101).
 *
 * Connects enabled `whatsapp` connectors whose Meta System User / Cloud API access token is
 * stored in `HostGatewaySecretStore`, probes the configured Phone Number ID via pinned Graph API
 * `v21.0`, drains authorized outbox monitoring signals through `evaluateWhatsAppSendPolicy` +
 * `sendWhatsAppCloudMessage` (strictly fail-closed on compliance, opt-in, 24h window / utility
 * template, 4-signal allowlist, and hard budgets), and reconciles verified Meta delivery webhooks.
 */
import {
  GATEWAY_UNASSIGNED_WORKSPACE_ID,
  type GatewayConnectorLiveState,
  type GatewayConnectorView,
  type GatewayOverview,
} from '@extalia/platform';
import type { ExtaliaEvent } from '@extalia/protocol';
import type { DiscordFetchFn, DiscordHostDelegate } from './discord.js';
import type { HostGatewaySecretStore } from './discordRuntime.js';
import type { GatewayHostBridge } from './hostBridge.js';
import {
  isInternalCuratorSubagent,
  isPrimaryLeadAgent,
  scrubGatewayError,
  setBoundedMapEntry,
} from './security.js';
import type { GatewayConnectorRecord } from './store.js';
import {
  isWhatsAppOptOutText,
  parseWhatsAppStatusWebhooks,
  reconcileWhatsAppStatusWebhook,
  sanitizeWhatsAppSignalText,
  sendWhatsAppCloudMessage,
  verifyWhatsAppWebhookChallenge,
  verifyWhatsAppWebhookSignature,
  WHATSAPP_MAX_MESSAGE_LENGTH,
  WHATSAPP_PINNED_GRAPH_VERSION,
  type WhatsAppDeliveryState,
  type WhatsAppFetch,
  type WhatsAppOptInStatus,
  type WhatsAppRegisteredTemplate,
  type WhatsAppTemplateSelection,
} from './whatsapp.js';

export const WHATSAPP_GRAPH_API_BASE_URL = 'https://graph.facebook.com';
const OUTBOX_DRAIN_INTERVAL_MS = 5000;
const RECONCILE_INTERVAL_MS = 60_000;

interface ActiveWhatsAppBindingRow {
  id: string;
  route_id: string;
  channel_id: string;
  thread_key: string;
  workspace_id: string;
  policy_revision: number;
  audience: string;
}

export interface WhatsAppRecipientState {
  optInStatus: WhatsAppOptInStatus;
  lastInboundAtIso?: string;
}

export interface WhatsAppGatewayHostOptions {
  apiBaseUrl?: string;
  graphVersion?: string;
  complianceSignOffId?: string;
  monthlyBudgetLimit?: number;
  workspaceBudgetLimit?: number;
  estimatedMessageCost?: number;
  templateRegistry?: readonly WhatsAppRegisteredTemplate[];
  defaultTemplate?: WhatsAppTemplateSelection;
}

export interface GatewayLiveTestProbeResult {
  ok: boolean;
  state: GatewayConnectorLiveState['state'];
  latencyMs: number;
  identity?: string;
  detail: string;
}

export interface WhatsAppLiveRunnerOptions {
  connector: GatewayConnectorRecord;
  bridge: GatewayHostBridge;
  secrets: HostGatewaySecretStore;
  host: DiscordHostDelegate;
  now: () => string;
  hostId: string;
  fetchImpl: DiscordFetchFn;
  apiBaseUrl?: string;
  graphVersion?: string;
  complianceSignOffId?: string;
  monthlyBudgetLimit?: number;
  workspaceBudgetLimit?: number;
  estimatedMessageCost?: number;
  templateRegistry?: readonly WhatsAppRegisteredTemplate[];
  defaultTemplate?: WhatsAppTemplateSelection;
}

interface GraphPhoneProfile {
  id?: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  error?: { message?: string; code?: number };
}

function sanitizeBrief(value: string, maxLen = 240): string {
  return sanitizeWhatsAppSignalText(value, maxLen);
}

/** Wraps Meta Graph API requests so relative URLs support local test servers cleanly. */
function buildGraphFetch(fetchImpl: DiscordFetchFn, apiBaseUrl: string): WhatsAppFetch {
  const base = apiBaseUrl.replace(/\/+$/, '');
  return async (url, init) => {
    const rewritten = url.startsWith(WHATSAPP_GRAPH_API_BASE_URL)
      ? `${base}${url.slice(WHATSAPP_GRAPH_API_BASE_URL.length)}`
      : url;
    return await fetchImpl(rewritten, init);
  };
}

export class WhatsAppLiveConnectorRunner {
  private readonly apiBaseUrl: string;
  private readonly graphVersion: string;
  private readonly whatsappFetch: WhatsAppFetch;
  private readonly recipientStates = new Map<string, WhatsAppRecipientState>();
  private readonly deliveryStates = new Map<string, WhatsAppDeliveryState>();
  private readonly orchestrationWorkers = new Map<string, Set<string>>();
  private readonly bufferedReplies = new Map<string, { text: string; eventId: string }>();

  private connector: GatewayConnectorRecord;
  private accessToken?: string;
  private closed = false;
  private outboxTimer?: ReturnType<typeof setInterval>;
  private drainingOutbox = false;
  private drainQueued = false;
  private monthlySpent = 0;
  private readonly workspaceSpent = new Map<string, number>();
  private liveState: GatewayConnectorLiveState = { state: 'idle' };

  constructor(private readonly options: WhatsAppLiveRunnerOptions) {
    this.connector = options.connector;
    this.apiBaseUrl = (options.apiBaseUrl ?? WHATSAPP_GRAPH_API_BASE_URL).replace(/\/+$/, '');
    this.graphVersion = (options.graphVersion ?? WHATSAPP_PINNED_GRAPH_VERSION).trim() || WHATSAPP_PINNED_GRAPH_VERSION;
    this.whatsappFetch = buildGraphFetch(options.fetchImpl, this.apiBaseUrl);
  }

  getSnapshot(): GatewayConnectorLiveState {
    return { ...this.liveState };
  }

  /** Record or update explicit consent + 24h customer-service window metadata for a recipient. */
  setRecipientState(recipientPhone: string, state: WhatsAppRecipientState): void {
    setBoundedMapEntry(this.recipientStates, recipientPhone.trim(), { ...state }, 2000);
  }

  getRecipientState(recipientPhone: string): WhatsAppRecipientState | undefined {
    return this.recipientStates.get(recipientPhone.trim());
  }

  getDeliveryState(wamid: string): WhatsAppDeliveryState | undefined {
    return this.deliveryStates.get(wamid);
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
    this.accessToken = token;
    this.setLiveState({ state: 'connecting', lastError: undefined });

    const probe = await this.probePhoneProfile(token);
    if (this.closed) return;

    if (!probe.ok) {
      this.setLiveState({
        state: probe.state,
        lastError: probe.detail,
      });
      this.options.bridge.store.recordAudit({
        actor: `connector:${this.connector.id}`,
        action: 'whatsapp.live.probe_failed',
        resource: `connector:${this.connector.id}`,
        outcome: 'error',
        reason: probe.detail,
        at: this.options.now(),
      });
      // Continue draining timer when transiently degraded so recovery can succeed without app restart.
      if (probe.state === 'error') {
        return;
      }
    } else {
      const displayName = probe.identity || this.connector.providerAccountId;
      this.setLiveState({
        state: 'connected',
        botUserId: this.connector.providerAccountId,
        botTag: displayName,
        guilds: [{ id: this.connector.providerAccountId, name: displayName }],
        lastError: undefined,
      });
    }

    if (!this.outboxTimer) {
      this.outboxTimer = setInterval(() => {
        void this.drainOutbox();
      }, OUTBOX_DRAIN_INTERVAL_MS);
      this.outboxTimer.unref?.();
    }
    void this.drainOutbox();
  }

  close(): void {
    this.closed = true;
    this.stopTransport('idle');
  }

  /** Probe Meta Cloud API for the configured WhatsApp Phone Number ID without leaking secrets. */
  async probePhoneProfile(tokenOverride?: string): Promise<GatewayLiveTestProbeResult> {
    const started = Date.now();
    const token = tokenOverride ?? this.accessToken ?? (await this.options.secrets.get(this.connector.secretRef));
    if (!token) {
      return {
        ok: false,
        state: 'idle',
        latencyMs: Date.now() - started,
        detail: 'No credential stored in Keychain/SecretStore for this connector.',
      };
    }

    const phoneId = this.connector.providerAccountId.trim();
    const url = `${this.apiBaseUrl}/${encodeURIComponent(this.graphVersion)}/${encodeURIComponent(phoneId)}?fields=id,display_phone_number,verified_name,quality_rating`;
    try {
      const response = await this.options.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const text = await response.text();
      let parsed: GraphPhoneProfile | undefined;
      if (text) {
        try {
          parsed = JSON.parse(text) as GraphPhoneProfile;
        } catch {
          parsed = undefined;
        }
      }
      if (!response.ok) {
        const errMsg = parsed?.error?.message
          ? sanitizeBrief(parsed.error.message, 220)
          : `Meta Cloud API HTTP ${response.status}`;
        const state = response.status === 401 || response.status === 403 || response.status === 404
          ? 'error'
          : 'degraded';
        return {
          ok: false,
          state,
          latencyMs: Date.now() - started,
          detail: errMsg,
        };
      }
      const identity = parsed?.display_phone_number || parsed?.verified_name || parsed?.id || phoneId;
      return {
        ok: true,
        state: 'connected',
        latencyMs: Date.now() - started,
        identity,
        detail: `Verified Meta Cloud API phone number (${identity}) on ${this.graphVersion}.`,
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

  /** Verify Meta webhook GET subscription challenge. */
  verifyWebhookChallenge(query: Record<string, string | undefined>, verifyToken: string) {
    return verifyWhatsAppWebhookChallenge(query, verifyToken);
  }

  /** Verify `X-Hub-Signature-256`, record recipient opt-out / 24h window, and reconcile statuses. */
  handleWebhookPost(
    rawBody: Buffer | string,
    signatureHeader: string | undefined,
    appSecret: string,
  ): {
    ok: boolean;
    status: number;
    reason?: string;
    reconciledStatuses: number;
    optOutsProcessed: number;
    inboundWindowsUpdated: number;
  } {
    if (!verifyWhatsAppWebhookSignature(rawBody, signatureHeader, appSecret)) {
      return {
        ok: false,
        status: 401,
        reason: 'Invalid X-Hub-Signature-256.',
        reconciledStatuses: 0,
        optOutsProcessed: 0,
        inboundWindowsUpdated: 0,
      };
    }

    let payload: unknown;
    try {
      const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
      payload = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status: 400,
        reason: 'Malformed JSON webhook body.',
        reconciledStatuses: 0,
        optOutsProcessed: 0,
        inboundWindowsUpdated: 0,
      };
    }

    const nowIso = this.options.now();
    const expectedPhoneId = this.connector.providerAccountId.trim();
    let reconciledStatuses = 0;
    for (const statusEvent of parseWhatsAppStatusWebhooks(payload)) {
      if (statusEvent.phoneNumberId && statusEvent.phoneNumberId.trim() !== expectedPhoneId) {
        this.options.bridge.store.recordAudit({
          actor: `connector:${this.connector.id}`,
          action: 'whatsapp.webhook.phone_mismatch',
          resource: `connector:${this.connector.id}`,
          outcome: 'ignored',
          reason: `Ignored status webhook for phone_number_id=${statusEvent.phoneNumberId}`,
          at: nowIso,
        });
        continue;
      }
      const current = this.deliveryStates.get(statusEvent.wamid) ?? 'accepted';
      const reconciled = reconcileWhatsAppStatusWebhook(current, statusEvent);
      if (reconciled.updated) {
        setBoundedMapEntry(this.deliveryStates, statusEvent.wamid, reconciled.state, 5000);
        reconciledStatuses += 1;
      }
    }

    let optOutsProcessed = 0;
    let inboundWindowsUpdated = 0;
    const entries = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).entry : undefined;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const changes = (entry as Record<string, unknown>).changes;
        if (!Array.isArray(changes)) continue;
        for (const change of changes) {
          if (!change || typeof change !== 'object') continue;
          const value = (change as Record<string, unknown>).value;
          if (!value || typeof value !== 'object') continue;
          const valueObj = value as Record<string, unknown>;
          const metadata = valueObj.metadata && typeof valueObj.metadata === 'object'
            ? (valueObj.metadata as Record<string, unknown>)
            : undefined;
          const metaPhoneId = typeof metadata?.phone_number_id === 'string' ? metadata.phone_number_id.trim() : '';
          if (metaPhoneId && metaPhoneId !== expectedPhoneId) {
            this.options.bridge.store.recordAudit({
              actor: `connector:${this.connector.id}`,
              action: 'whatsapp.webhook.phone_mismatch',
              resource: `connector:${this.connector.id}`,
              outcome: 'ignored',
              reason: `Ignored inbound webhook for phone_number_id=${metaPhoneId}`,
              at: nowIso,
            });
            continue;
          }
          const messages = valueObj.messages;
          if (!Array.isArray(messages)) continue;
          for (const item of messages) {
            if (!item || typeof item !== 'object') continue;
            const msg = item as Record<string, unknown>;
            const from = typeof msg.from === 'string' ? msg.from.trim() : '';
            if (!from) continue;
            const textObj = msg.text && typeof msg.text === 'object' ? msg.text as Record<string, unknown> : undefined;
            const body = typeof textObj?.body === 'string' ? textObj.body : '';
            const prev = this.recipientStates.get(from);
            if (isWhatsAppOptOutText(body)) {
              setBoundedMapEntry(this.recipientStates, from, {
                optInStatus: 'opted_out',
                lastInboundAtIso: nowIso,
              }, 2000);
              optOutsProcessed += 1;
              this.options.bridge.store.recordAudit({
                actor: `external:${from}`,
                action: 'whatsapp.recipient.opted_out',
                resource: `connector:${this.connector.id}`,
                outcome: 'updated',
                at: nowIso,
              });
            } else if (prev?.optInStatus === 'opted_in') {
              setBoundedMapEntry(this.recipientStates, from, {
                optInStatus: 'opted_in',
                lastInboundAtIso: nowIso,
              }, 2000);
              inboundWindowsUpdated += 1;
            }
          }
        }
      }
    }

    return {
      ok: true,
      status: 200,
      reconciledStatuses,
      optOutsProcessed,
      inboundWindowsUpdated,
    };
  }

  /** Forward only ADR 0101 monitoring-eligible host events to active outbound WhatsApp routes. */
  handleHostEvent(event: ExtaliaEvent): void {
    if (this.closed || !this.accessToken) return;
    if (event.source.channel === 'import' || event.source.channel === 'transcript') return;

    const activeBindings = this.findActiveOutboundBindings(event.sessionId);
    if (activeBindings.length === 0) return;

    if (event.body.type === 'prompt.submitted') {
      if (isPrimaryLeadAgent(event.agentId)) {
        this.clearSessionReplies(event.sessionId);
      }
      return;
    }

    if (event.body.type === 'subagent.spawned') {
      if (isInternalCuratorSubagent(event.body)) return;
      const label = sanitizeBrief(event.body.label || event.body.role || event.body.subagentId, 48);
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
      const rawText = sanitizeWhatsAppSignalText(`Approval required in Extalia: ${event.body.action}${detail}`);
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
          recipientId: binding.channel_id,
          consentVerified: this.recipientStates.get(binding.channel_id)?.optInStatus === 'opted_in',
          rawText,
          maxMessageLength: WHATSAPP_MAX_MESSAGE_LENGTH,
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
        setBoundedMapEntry(this.bufferedReplies, replyKey, { text, eventId: event.id }, 500);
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
      const teamPrefix = workers && workers.size > 0 ? `[Team: ${[...workers].join(', ')}] ` : '';
      this.clearSessionReplies(event.sessionId);
      const summary = buffered?.text?.trim() || event.body.summary?.trim();
      if (!summary) return;
      const safeText = sanitizeWhatsAppSignalText(`${teamPrefix}${summary}`);
      const nowIso = this.options.now();
      for (const binding of activeBindings) {
        this.options.bridge.outbox.enqueue({
          connectorId: this.connector.id,
          targetBindingId: binding.id,
          targetBindingRevision: binding.policy_revision,
          reportOrSourceEventId: buffered?.eventId ?? event.id,
          sourceEventId: buffered?.eventId ?? event.id,
          senderKind: 'gateway-system',
          format: 'milestone',
          messageClass: 'terminal',
          audience: binding.audience,
          recipientId: binding.channel_id,
          consentVerified: this.recipientStates.get(binding.channel_id)?.optInStatus === 'opted_in',
          rawText: safeText,
          maxMessageLength: WHATSAPP_MAX_MESSAGE_LENGTH,
          now: nowIso,
        });
      }
      void this.drainOutbox();
      return;
    }

    if (event.body.type === 'turn.failed') {
      if (!isPrimaryLeadAgent(event.agentId)) return;
      this.clearSessionReplies(event.sessionId);
      const safeText = sanitizeWhatsAppSignalText(`Extalia run attention required: ${event.body.error}`);
      const nowIso = this.options.now();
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
          recipientId: binding.channel_id,
          consentVerified: this.recipientStates.get(binding.channel_id)?.optInStatus === 'opted_in',
          rawText: safeText,
          maxMessageLength: WHATSAPP_MAX_MESSAGE_LENGTH,
          now: nowIso,
        });
      }
      void this.drainOutbox();
    }
  }

  /** Drain queued outbound notifications through strict ADR 0101 fail-closed policy enforcement. */
  async drainOutbox(): Promise<void> {
    if (this.closed || !this.accessToken) return;
    if (this.drainingOutbox) {
      this.drainQueued = true;
      return;
    }
    this.drainingOutbox = true;
    try {
      do {
        this.drainQueued = false;
        for (let i = 0; i < 20; i += 1) {
          if (this.closed || !this.accessToken) break;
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
            reason: 'WhatsApp binding or route is inactive.',
            now: nowIso,
          });
          if (!reval.ok) continue;

          const recipientPhone = (claimed.intent.recipientId ?? bindingRow!.channel_id).trim();
          const recipientState = this.recipientStates.get(recipientPhone);
          const estimatedCost = this.options.estimatedMessageCost ?? 0;
          const workspaceSpent = this.workspaceSpent.get(bindingRow!.workspace_id) ?? 0;

          const result = await sendWhatsAppCloudMessage({
            policy: {
              waEnabled: this.connector.status === 'connected' || this.connector.status === 'degraded',
              complianceSignOffId: this.options.complianceSignOffId ?? '',
              optInStatus: recipientState?.optInStatus ?? 'unknown',
              signalClass: claimed.intent.messageClass,
              ...(recipientState?.lastInboundAtIso ? { lastInboundAtIso: recipientState.lastInboundAtIso } : {}),
              nowIso,
              ...(this.options.defaultTemplate ? { template: this.options.defaultTemplate } : {}),
              ...(this.options.templateRegistry ? { templateRegistry: this.options.templateRegistry } : {}),
              estimatedCost,
              monthlySpent: this.monthlySpent,
              monthlyBudgetLimit: this.options.monthlyBudgetLimit ?? 0,
              workspaceSpent,
              workspaceBudgetLimit: this.options.workspaceBudgetLimit ?? 0,
            },
            phoneNumberId: this.connector.providerAccountId,
            accessToken: this.accessToken,
            recipientPhone,
            messageText: claimed.approved.safeText,
            ...(this.options.defaultTemplate ? { template: this.options.defaultTemplate } : {}),
            graphVersion: this.graphVersion,
            fetchImpl: this.whatsappFetch,
          });

          const leaseOwner = `${this.options.hostId}:${this.connector.id}`;
          if (result.kind === 'accepted') {
            this.monthlySpent += estimatedCost;
            this.workspaceSpent.set(bindingRow!.workspace_id, workspaceSpent + estimatedCost);
            setBoundedMapEntry(this.deliveryStates, result.wamid, 'accepted', 5000);
            this.options.bridge.outbox.recordSendResult({
              kind: 'accepted',
              intentId: claimed.intent.id,
              fencingToken: claimed.approved.fencingToken,
              leaseOwner,
              providerRequestKey: claimed.approved.providerRequestKey,
              remoteMessageId: result.wamid,
              httpStatus: result.httpStatus,
              now: nowIso,
            });
            this.options.bridge.routing.recordRemoteReceipt({
              provider: 'whatsapp',
              connectorId: this.connector.id,
              remoteMessageId: result.wamid,
              providerAccountId: this.connector.providerAccountId,
              channelId: bindingRow!.channel_id,
              workspaceId: bindingRow!.workspace_id,
              sessionId: bindingRow!.session_id,
              sourceEventId: claimed.intent.sourceEventId,
              senderSnapshot: {
                senderKind: claimed.intent.senderKind,
                name: this.liveState.botTag ?? 'WhatsApp Cloud API',
              },
              deliveryState: 'accepted',
              acceptedAt: nowIso,
            });
          } else if (result.kind === 'rate-limited') {
            this.options.bridge.outbox.recordSendResult({
              kind: 'rate-limited',
              intentId: claimed.intent.id,
              fencingToken: claimed.approved.fencingToken,
              leaseOwner,
              providerRequestKey: claimed.approved.providerRequestKey,
              httpStatus: result.httpStatus,
              retryAfterSeconds: result.retryAfterSeconds,
              errorMessage: result.errorMessage,
              now: nowIso,
            });
            break;
          } else if (result.kind === 'retryable') {
            this.options.bridge.outbox.recordSendResult({
              kind: 'retryable',
              intentId: claimed.intent.id,
              fencingToken: claimed.approved.fencingToken,
              leaseOwner,
              providerRequestKey: claimed.approved.providerRequestKey,
              httpStatus: result.httpStatus,
              errorMessage: result.errorMessage,
              now: nowIso,
            });
          } else if (result.kind === 'permanent-blocked') {
            this.options.bridge.outbox.recordSendResult({
              kind: 'permanent-blocked',
              intentId: claimed.intent.id,
              fencingToken: claimed.approved.fencingToken,
              leaseOwner,
              providerRequestKey: claimed.approved.providerRequestKey,
              httpStatus: result.httpStatus ?? 403,
              errorMessage: result.errorMessage ?? result.reason ?? 'Blocked by WhatsApp compliance policy.',
              now: nowIso,
            });
          } else {
            this.options.bridge.outbox.recordSendResult({
              kind: 'ambiguous-timeout',
              intentId: claimed.intent.id,
              fencingToken: claimed.approved.fencingToken,
              leaseOwner,
              providerRequestKey: claimed.approved.providerRequestKey,
              errorMessage: result.errorMessage,
              now: nowIso,
            });
          }
        }
      } while (this.drainQueued && !this.closed);
    } catch {
      /* errors recorded in outbox */
    } finally {
      this.drainingOutbox = false;
    }
  }

  private stopTransport(nextState: GatewayConnectorLiveState['state']): void {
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

  private clearSessionReplies(sessionId: string): void {
    this.orchestrationWorkers.delete(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of this.bufferedReplies.keys()) {
      if (key.startsWith(prefix)) this.bufferedReplies.delete(key);
    }
  }

  private findActiveOutboundBindings(sessionId: string): ActiveWhatsAppBindingRow[] {
    return this.options.bridge.store.database.prepare(
      `SELECT b.id, b.route_id, b.channel_id, b.thread_key, b.workspace_id, b.policy_revision, b.audience
       FROM gateway_bindings b
       JOIN gateway_routes r ON r.id = b.route_id
       WHERE b.connector_id = ? AND b.session_id = ?
         AND b.state = 'active' AND r.state = 'active' AND r.outbound_enabled = 1`,
    ).all(this.connector.id, sessionId) as unknown as ActiveWhatsAppBindingRow[];
  }
}

export interface WhatsAppLiveManagerOptions {
  bridge: GatewayHostBridge;
  secrets: HostGatewaySecretStore;
  host: DiscordHostDelegate;
  now: () => string;
  hostId: string;
  fetchImpl?: DiscordFetchFn;
  gatewayOptions?: WhatsAppGatewayHostOptions;
}

export class WhatsAppLiveManager {
  private readonly runners = new Map<string, WhatsAppLiveConnectorRunner>();
  private readonly fetchImpl: DiscordFetchFn;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly options: WhatsAppLiveManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.reconcileTimer = setInterval(() => {
      void this.reconcileDegraded();
    }, RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref?.();
  }

  getRunner(connectorId: string): WhatsAppLiveConnectorRunner | undefined {
    return this.runners.get(connectorId);
  }

  async syncAll(): Promise<void> {
    if (this.closed) return;
    for (const connector of this.options.bridge.store.listConnectors()) {
      if (connector.provider === 'whatsapp') {
        await this.syncConnector(connector.id);
      }
    }
  }

  async syncConnector(connectorId: string): Promise<void> {
    if (this.closed) return;
    const connector = this.options.bridge.store.getConnector(connectorId);
    const existing = this.runners.get(connectorId);

    if (!connector || connector.provider !== 'whatsapp') {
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

    const cfg = this.options.gatewayOptions;
    const runner = new WhatsAppLiveConnectorRunner({
      connector,
      bridge: this.options.bridge,
      secrets: this.options.secrets,
      host: this.options.host,
      now: this.options.now,
      hostId: this.options.hostId,
      fetchImpl: this.fetchImpl,
      ...(cfg?.apiBaseUrl ? { apiBaseUrl: cfg.apiBaseUrl } : {}),
      ...(cfg?.graphVersion ? { graphVersion: cfg.graphVersion } : {}),
      ...(cfg?.complianceSignOffId ? { complianceSignOffId: cfg.complianceSignOffId } : {}),
      ...(cfg?.monthlyBudgetLimit !== undefined ? { monthlyBudgetLimit: cfg.monthlyBudgetLimit } : {}),
      ...(cfg?.workspaceBudgetLimit !== undefined ? { workspaceBudgetLimit: cfg.workspaceBudgetLimit } : {}),
      ...(cfg?.estimatedMessageCost !== undefined ? { estimatedMessageCost: cfg.estimatedMessageCost } : {}),
      ...(cfg?.templateRegistry ? { templateRegistry: cfg.templateRegistry } : {}),
      ...(cfg?.defaultTemplate ? { defaultTemplate: cfg.defaultTemplate } : {}),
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
    if (!connector || connector.provider !== 'whatsapp') {
      return {
        ok: false,
        state: 'error',
        latencyMs: Date.now() - started,
        detail: `WhatsApp connector "${connectorId}" not found.`,
      };
    }

    const runner = this.runners.get(connectorId);
    const tempRunner = !runner
      ? new WhatsAppLiveConnectorRunner({
          connector,
          bridge: this.options.bridge,
          secrets: this.options.secrets,
          host: this.options.host,
          now: this.options.now,
          hostId: this.options.hostId,
          fetchImpl: this.fetchImpl,
          ...(this.options.gatewayOptions?.apiBaseUrl ? { apiBaseUrl: this.options.gatewayOptions.apiBaseUrl } : {}),
          ...(this.options.gatewayOptions?.graphVersion ? { graphVersion: this.options.gatewayOptions.graphVersion } : {}),
        })
      : undefined;

    const probe = await (runner ?? tempRunner)!.probePhoneProfile();
    if (probe.ok && (connector.status === 'connected' || connector.status === 'degraded')) {
      const currentState = runner?.getSnapshot().state;
      if (!runner || currentState === 'error' || currentState === 'degraded' || currentState === 'idle') {
        await this.syncConnector(connectorId);
      }
    }
    return probe;
  }

  private async reconcileDegraded(): Promise<void> {
    if (this.closed) return;
    for (const connector of this.options.bridge.store.listConnectors()) {
      if (connector.provider !== 'whatsapp') continue;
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
        if (connector.provider !== 'whatsapp') return connector;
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
