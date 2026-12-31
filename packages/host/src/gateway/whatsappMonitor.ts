import type { WhatsAppConfigInput, WhatsAppOverview, WorkspaceSystemReport } from '@extalia/platform';
import { randomBytes, randomUUID } from 'node:crypto';
import { checkSecret, type SecretStore } from '../secrets.js';
import { shouldSuppressExternalReportFanout } from './autonomousReports.js';
import type { GatewayStore } from './store.js';
import {
  evaluateWhatsAppSendPolicy, isWhatsAppOptOutText, isWhatsAppServiceWindowOpen,
  reconcileWhatsAppStatusWebhook, sendWhatsAppCloudMessage, type WhatsAppDeliveryState,
  type WhatsAppFetch, type WhatsAppSendPolicyInput, type WhatsAppWebhookStatusEvent,
} from './whatsapp.js';
import { listenWhatsApp, WA_CALLBACK, whatsAppHandler } from './whatsappEdge.js';

export interface WhatsAppTransport { fetch?: WhatsAppFetch; listen?: typeof listenWhatsApp }
type Setup = Extract<WhatsAppConfigInput, { enabled: true }>;
type Credentials = Pick<Setup, 'recipient' | 'appSecret' | 'accessToken' | 'verifyToken'>;
type Monitor = Omit<Setup, keyof Credentials> & {
  ref: string; boundary: string; suffix: string; since: number;
  consentAt?: number; revoked?: boolean; lastInbound?: string;
};
type Receipt = WhatsAppOverview['receipts'][number];
const version = 'v25.0';
const address = 'https://graph.facebook.com/' + version;
const invalid = () => new Error('Review the WhatsApp account, opt-in, workspace and budget settings.');
const code = () => randomBytes(6).toString('hex').toUpperCase();
const validString = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value);
const amount = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000_000;

function settings(input: Setup, boundary: string): { monitor: Monitor; credentials: Credentials } {
  if (input.enabled !== true || !boundary || input.consent !== true
    || !validString(input.businessAccountId, /^\d{1,24}$/) || !validString(input.phoneNumberId, /^\d{1,24}$/)
    || !validString(input.recipient, /^[1-9]\d{6,14}$/)
    || !validString(input.complianceSignOffId, /^[a-zA-Z0-9._-]{1,96}$/)
    || !Number.isInteger(input.port) || input.port < 1024 || input.port > 65535
    || ![input.estimatedCost, input.monthlyBudgetLimit, input.workspaceBudgetLimit].every(amount)
    || input.estimatedCost > Math.min(input.monthlyBudgetLimit, input.workspaceBudgetLimit)
    || (input.template !== undefined && (!validString(input.template?.name, /^[a-z0-9_]{1,128}$/)
      || !validString(input.template?.language, /^[a-z]{2,3}(_[A-Z]{2})?$/)))) throw invalid();

  const { workspaceId, businessAccountId, phoneNumberId, recipient, port, complianceSignOffId,
    monthlyBudgetLimit, workspaceBudgetLimit, estimatedCost, template } = input;
  const credentials = {
    recipient, appSecret: checkSecret(input.appSecret), accessToken: checkSecret(input.accessToken),
    verifyToken: checkSecret(input.verifyToken),
  };
  if (credentials.verifyToken.length < 16 || credentials.verifyToken === credentials.appSecret
    || credentials.verifyToken === credentials.accessToken) throw invalid();
  return {
    credentials,
    monitor: {
      enabled: true, consent: true, workspaceId, businessAccountId, phoneNumberId, port, complianceSignOffId,
      monthlyBudgetLimit, workspaceBudgetLimit, estimatedCost, ref: 'whatsapp.' + randomUUID(),
      boundary, since: Date.now(), suffix: recipient.slice(-4),
      ...(template ? { template: { name: template.name, language: template.language } } : {}),
    },
  };
}

/** Recheck approval at send time. An operator-entered name alone never authorizes a template. */
async function approved(monitor: Monitor, accessToken: string, api: WhatsAppFetch, signal: AbortSignal) {
  const selected = monitor.template;
  if (!selected) return false;
  const query = new URLSearchParams({ name: selected.name, fields: 'name,language,status,category' });
  try {
    const response = await api(`${address}/${monitor.businessAccountId}/message_templates?${query}`, {
      headers: { authorization: 'Bearer ' + accessToken }, redirect: 'error', signal,
    });
    if (!response.ok) return false;
    const { data } = await response.json() as { data?: Record<string, unknown>[] };
    return Array.isArray(data) && data.some(item => item?.name === selected.name
      && item.language === selected.language && item.category === 'UTILITY' && item.status === 'APPROVED');
  } catch { return false; }
}

/** One explicitly bound recipient. Never traverses workspace content or accepts a chat command. */
export class WhatsAppMonitor {
  private config?: Monitor;
  private credentials?: Credentials;
  private stop?: () => void;
  private closed = false;
  private editing = false;
  private failed = false;
  private challenge = code();
  private requests = new AbortController();
  private readonly api: WhatsAppFetch;

  constructor(private store: GatewayStore, private secrets: SecretStore,
    private boundary: (workspaceId: string) => string, private transport: WhatsAppTransport = {}) {
    this.api = transport.fetch ?? globalThis.fetch;
    store.database.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_monitor (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), config TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS whatsapp_receipts (
        report TEXT PRIMARY KEY, ref TEXT NOT NULL, workspace TEXT NOT NULL,
        at TEXT NOT NULL, month TEXT NOT NULL, cost INTEGER NOT NULL, state TEXT NOT NULL,
        reason TEXT, callback TEXT UNIQUE, wamid TEXT UNIQUE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS whatsapp_month ON whatsapp_receipts(month, workspace);
    `);
    const row = store.database.prepare('SELECT config FROM whatsapp_monitor WHERE singleton = 1').get();
    if (row) this.config = JSON.parse(String(row.config)) as Monitor;
  }

  private current(config: Monitor) {
    if (this.closed || !this.stop || this.failed || this.config !== config) return false;
    try { return this.boundary(config.workspaceId) === config.boundary; } catch { return false; }
  }

  async configure(input: WhatsAppConfigInput) {
    if (this.closed || this.editing || !input || typeof input.enabled !== 'boolean') throw invalid();
    this.editing = true;
    try {
      if (!input.enabled) {
        const previous = this.config;
        this.shutdown();
        this.store.database.exec('DELETE FROM whatsapp_monitor');
        this.config = undefined;
        if (previous) await this.secrets.delete(previous.ref);
      } else {
        if (this.config || typeof input.workspaceId !== 'string') throw invalid();
        const { monitor, credentials } = settings(input, this.boundary(input.workspaceId));
        await this.secrets.set(monitor.ref, Buffer.from(JSON.stringify(credentials)).toString('base64'));
        try {
          if (this.closed || monitor.boundary !== this.boundary(monitor.workspaceId)) throw invalid();
          this.store.database.prepare('INSERT INTO whatsapp_monitor VALUES (1, ?)').run(JSON.stringify(monitor));
          this.config = monitor;
        } catch (error) {
          await this.secrets.delete(monitor.ref);
          throw error;
        }
        this.challenge = code();
        await this.start(credentials);
      }
      return this.overview();
    } finally { this.editing = false; }
  }

  async start(credentials?: Credentials) {
    const config = this.config;
    if (!config || this.closed || this.stop) return;
    this.failed = false;
    this.requests = new AbortController();
    try {
      const keys = credentials ?? JSON.parse(Buffer.from(await this.secrets.get(config.ref) ?? '', 'base64').toString()) as Credentials;
      if (this.closed || this.config !== config) return;
      settings({ ...config, ...keys }, config.boundary);
      this.credentials = keys;
      const handle = whatsAppHandler({
        ...config, ...keys,
        message: (text, timestamp, changed) => this.inbound(config, text, timestamp, changed),
        receipt: (event, callbackId) => this.receipt(config, event, callbackId),
      });
      const stop = await (this.transport.listen ?? listenWhatsApp)(config.port, handle, () => {
        if (this.config === config) this.failed = true;
      });
      if (this.closed || this.config !== config) stop();
      else this.stop = stop;
    } catch { if (this.config === config) this.failed = true; }
  }

  private shutdown() {
    this.requests.abort();
    this.stop?.();
    this.stop = undefined;
    this.credentials = undefined;
  }

  close() {
    this.closed = true;
    this.shutdown();
  }

  private inbound(config: Monitor, text: string, timestamp: number, changed: boolean) {
    if (this.closed || this.config !== config || config.revoked) return;
    const before = JSON.stringify(config);
    if (changed || isWhatsAppOptOutText(text)) {
      config.revoked = true;
      delete config.consentAt;
      delete config.lastInbound;
      this.requests.abort();
    } else {
      if (!Number.isSafeInteger(timestamp) || timestamp < Math.floor(config.since / 1000) * 1000
        || timestamp > Date.now() || Date.now() - timestamp >= 86_400_000) return;
      if (!config.consentAt) {
        if (text !== 'START ' + this.challenge) return;
        config.consentAt = Date.now();
      }
      const at = new Date(timestamp).toISOString();
      if (config.lastInbound && config.lastInbound >= at) return;
      config.lastInbound = at;
    }
    try {
      const updated = this.store.database.prepare('UPDATE whatsapp_monitor SET config = ? WHERE config = ?')
        .run(JSON.stringify(config), before);
      if (!updated.changes) throw invalid();
    } catch {
      this.failed = true;
      throw invalid();
    }
  }

  private receipt(config: Monitor, event: WhatsAppWebhookStatusEvent, callback?: string) {
    if (this.closed || this.config !== config) return;
    const db = this.store.database;
    const row = db.prepare('SELECT report, state FROM whatsapp_receipts WHERE ref = ? AND wamid = ?')
      .get(config.ref, event.wamid)
      ?? (callback ? db.prepare(`SELECT report, state FROM whatsapp_receipts
        WHERE ref = ? AND wamid IS NULL AND callback = ? AND state = 'unknown'
        AND NOT EXISTS (SELECT 1 FROM whatsapp_receipts WHERE wamid = ?)`)
        .get(config.ref, callback, event.wamid) : undefined);
    if (!row) return;
    const change = reconcileWhatsAppStatusWebhook(row.state as WhatsAppDeliveryState, event);
    if (change.updated) db.prepare('UPDATE whatsapp_receipts SET state = ?, wamid = ? WHERE report = ?')
      .run(change.state, event.wamid, String(row.report));
  }

  private spent(config: Monitor, nowIso: string) {
    const row = this.store.database.prepare(`SELECT sum(cost) AS total, sum(cost) FILTER(WHERE workspace = ?) AS local
      FROM whatsapp_receipts WHERE month = ?`).get(config.workspaceId, nowIso.slice(0, 7));
    return { monthlySpent: Number(row?.total ?? 0), workspaceSpent: Number(row?.local ?? 0) };
  }

  overview(): WhatsAppOverview {
    const config = this.config;
    if (!config) return { status: 'disabled', receipts: [] };
    const status = this.failed ? 'error' : !this.stop ? 'starting' : config.revoked ? 'revoked'
      : !this.current(config) ? 'stale' : config.consentAt ? 'active' : 'pending';
    const nowIso = new Date().toISOString();
    const spent = this.spent(config, nowIso);
    const rows = this.store.database.prepare(`SELECT at, state, reason FROM whatsapp_receipts
      WHERE ref = ? ORDER BY rowid DESC LIMIT 5`).all(config.ref);
    return {
      status, workspaceId: config.workspaceId, recipientSuffix: config.suffix,
      callback: `http://127.0.0.1:${config.port}${WA_CALLBACK}`,
      challenge: status === 'pending' ? 'START ' + this.challenge : undefined,
      windowOpen: isWhatsAppServiceWindowOpen(config.lastInbound, nowIso),
      template: config.template && config.template.name + ' · ' + config.template.language,
      monthlyReserved: spent.monthlySpent, monthlyLimit: config.monthlyBudgetLimit,
      workspaceReserved: spent.workspaceSpent, workspaceLimit: config.workspaceBudgetLimit,
      receipts: rows.map(row => ({ at: String(row.at), state: row.state as Receipt['state'], reason: row.reason as Receipt['reason'] })),
    };
  }

  private budget(config: Monitor, nowIso: string) {
    const { monthlySpent, workspaceSpent } = this.spent(config, nowIso);
    return { monthlySpent, workspaceSpent, within: monthlySpent + config.estimatedCost <= config.monthlyBudgetLimit
      && workspaceSpent + config.estimatedCost <= config.workspaceBudgetLimit };
  }

  /** Atomic deduplication and hard reservations survive disconnect, timeout, crash and restart. */
  private reserve(config: Monitor, report: string, callback: string, templateApproved: boolean) {
    return this.store.transaction(() => {
      const db = this.store.database;
      if (!db.prepare('SELECT 1 FROM whatsapp_monitor WHERE config = ?').get(JSON.stringify(config))) return;
      const { template, estimatedCost, monthlyBudgetLimit, workspaceBudgetLimit, complianceSignOffId } = config;
      const nowIso = new Date().toISOString();
      const { monthlySpent, workspaceSpent, within } = this.budget(config, nowIso);
      const utility = template && templateApproved ? { ...template, category: 'utility' as const } : undefined;
      const policy: WhatsAppSendPolicyInput = {
        waEnabled: this.current(config), complianceSignOffId, signalClass: 'terminal',
        optInStatus: config.consentAt && !config.revoked ? 'opted_in' : 'opted_out',
        lastInboundAtIso: config.lastInbound, nowIso, template: utility,
        templateRegistry: utility ? [{ ...utility, approved: true }] : [],
        monthlySpent, workspaceSpent, estimatedCost, monthlyBudgetLimit, workspaceBudgetLimit,
      };
      const decision = evaluateWhatsAppSendPolicy(policy);
      const reason = decision.allowed ? null : !within ? 'budget' : template ? 'template' : 'window';
      const row = db.prepare(`INSERT INTO whatsapp_receipts
        (report, ref, workspace, at, month, cost, state, reason, callback)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(report) DO NOTHING`)
        .run(report, config.ref, config.workspaceId, nowIso, nowIso.slice(0, 7), decision.allowed ? estimatedCost : 0,
          decision.allowed ? 'unknown' : 'blocked', reason, callback);
      return row.changes && decision.allowed ? policy : undefined;
    });
  }

  async notify(report: WorkspaceSystemReport) {
    const config = this.config, keys = this.credentials;
    if (!config || !keys || !this.current(config) || !config.consentAt || config.revoked
      || report.workspaceId !== config.workspaceId || Date.parse(report.committedAt) < config.consentAt
      || !Number.isFinite(Date.parse(report.committedAt)) || shouldSuppressExternalReportFanout(report, 'digest')) return;
    if (this.store.database.prepare('SELECT 1 FROM whatsapp_receipts WHERE report = ?').get(report.id)) return;
    const callback = randomUUID();
    const signal = AbortSignal.any([this.requests.signal, AbortSignal.timeout(12_000)]);
    const nowIso = new Date().toISOString();
    const needsTemplate = !isWhatsAppServiceWindowOpen(config.lastInbound, nowIso);
    const verified = needsTemplate && this.budget(config, nowIso).within
      && await approved(config, keys.accessToken, this.api, signal);
    if (!this.current(config) || config.revoked || !config.consentAt) return;
    const policy = this.reserve(config, report.id, callback, verified);
    if (!policy) return;
    const source = report.source === 'schedule-run' ? 'Scheduled task' : 'Workspace update';
    const summary = source + (report.outcome === 'completed' ? ' completed.' : ' needs review.');
    const result = await sendWhatsAppCloudMessage({
      policy, phoneNumberId: config.phoneNumberId, accessToken: keys.accessToken, recipientPhone: keys.recipient,
      messageText: 'Extalia · ' + summary + ' Open Workspace Reports for details. Reply STOP to opt out.',
      template: policy.template && { ...policy.template, parameters: [summary] },
      fetchImpl: this.api, graphVersion: version, signal, callbackId: callback,
    });
    if (this.closed) return;
    const state = result.kind === 'accepted' ? 'accepted' : result.kind === 'ambiguous-timeout' ? 'unknown' : 'failed';
    this.store.database.prepare(`UPDATE whatsapp_receipts SET state = ?, wamid = ?, reason = ?
      WHERE callback = ? AND state = 'unknown' AND wamid IS NULL`).run(state,
      result.kind === 'accepted' ? result.wamid : null, state === 'failed' ? 'provider' : null, callback);
  }
}
