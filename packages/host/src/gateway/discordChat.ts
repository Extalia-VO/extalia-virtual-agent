import type { OperatingProfile, Workspace } from '@extalia/core';
import type { AgentHostApi, DiscordConfigInput, DiscordMapping, DiscordOverview, SessionSummary } from '@extalia/platform';
import { randomUUID } from 'node:crypto';
import type { SecretStore } from '../secrets.js';
import type { GatewayStore } from './store.js';
import { containsDiscordWebhookUrl, type DiscordFetchFn } from './discord.js';
import { DiscordPicker, discordMessages, type IncomingPrompt } from './discordPicker.js';
import { connectDiscord, discordError, DiscordRest, snowflake, type DiscordSocketFactory } from './discordTransport.js';

export interface DiscordTransportOptions { fetch?: DiscordFetchFn; socket?: DiscordSocketFactory }
interface Host {
  api: Pick<AgentHostApi, 'createSession' | 'sendPrompt' | 'getProfile'>;
  session: (id: string) => Promise<SessionSummary | undefined>;
  profiles: () => readonly OperatingProfile[];
  workspaces: () => readonly Workspace[];
  /** Returns the authoritative host boundary including all folder grants. */
  boundary: (id: string) => string;
}
interface Bot {
  botId: string;
  botName: string;
  enabled: boolean;
  allowedUserIds: string[];
  readAllMessages: boolean;
}
interface Message {
  id: string;
  type: number;
  guild_id: string;
  channel_id: string;
  author?: { id: string; bot?: boolean };
  webhook_id?: string;
  content: string;
}
interface Route { mapping: DiscordMapping; revision: string; boundary: string }
interface Turn {
  copy: typeof discordMessages.en;
  check: (session: SessionSummary) => void;
  reply: (text: string, worker?: string) => void;
}

const tokenRef = (id: string) => `discord.bot.${id}`;
const missing = () => discordError('Choose a current Native workspace, registered folder and agent profile.');
const unavailable = () => discordError('Discord is unavailable. Check your bot token, connection and server permissions.');
const paused = () => discordError('Discord settings changed. Refresh before trying again.');

/** A per-host Discord chat connector. Keeps the route distinct from schedule
 * fanout and the personal bot credential distinct from model connections. */
export class DiscordChat {
  private config?: Bot;
  private status: DiscordOverview['status'] = 'disabled';
  private rest?: DiscordRest;
  private disconnect?: () => void;
  private generation = 0;
  private closed = false;
  private editing = false;
  private readonly creating = new Set<string>();
  private readonly admissions = new Map<string, Turn>();
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly deliveries = new Map<string, Promise<void>>();

  constructor(private store: GatewayStore, private secrets: SecretStore, private host: Host,
    private transport: DiscordTransportOptions = {}) {
    store.database.exec(`
      CREATE TABLE IF NOT EXISTS discord_chat_config (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), settings TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS discord_chat_channels (
        bot TEXT NOT NULL, guild TEXT NOT NULL, channel TEXT NOT NULL, revision TEXT NOT NULL UNIQUE,
        mapping TEXT NOT NULL, boundary TEXT NOT NULL, PRIMARY KEY(bot, guild, channel)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS discord_chat_sessions (
        revision TEXT NOT NULL REFERENCES discord_chat_channels(revision) ON DELETE CASCADE,
        target TEXT NOT NULL, session TEXT NOT NULL UNIQUE, PRIMARY KEY(revision, target)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS discord_chat_seen (
        bot TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY(bot, message)
      ) STRICT;
    `);
    const row = store.database.prepare('SELECT settings FROM discord_chat_config WHERE singleton = 1').get();
    if (row) {
      const bot = JSON.parse(String(row.settings)) as Bot;
      if (!snowflake(bot.botId) || !Array.isArray(bot.allowedUserIds) || !bot.allowedUserIds.every(snowflake)
        || typeof bot.enabled !== 'boolean' || typeof bot.readAllMessages !== 'boolean') throw unavailable();
      this.config = bot;
    }
  }

  isCreating(id?: string) { return !!id && this.creating.has(id); }
  admission(id?: string) { return id ? this.admissions.get(id) : undefined; }

  private invalidate() {
    this.generation++;
    this.disconnect?.();
    this.rest?.close();
    this.rest = undefined;
    this.status = 'disabled';
  }
  close() { this.closed = true; this.invalidate(); }

  async start(token?: string) {
    this.invalidate();
    const config = this.config, generation = this.generation;
    if (this.closed || !config?.enabled) return;
    this.status = 'connecting';
    try {
      token ??= await this.secrets.get(tokenRef(config.botId));
      if (!token) throw unavailable();
      if (this.generation !== generation) return;
      const rest = this.rest = new DiscordRest(token, this.transport.fetch);
      const authorized = (id: string) => generation === this.generation && config.allowedUserIds.includes(id);
      const picker = new DiscordPicker(rest, this.host.profiles, this.host.workspaces,
        prompt => prompt.priorRevision !== this.route(prompt)?.revision, async (prompt, mapping) => {
          if (!authorized(prompt.userId) || prompt.priorRevision !== this.route(prompt)?.revision) return;
          this.save(mapping, prompt.userId);
          const revision = this.route(prompt)?.revision;
          await this.enqueue(prompt.target, async () => {
            if (this.route(prompt)?.revision === revision) await this.submit(prompt, rest);
          });
        });
      this.disconnect = connectDiscord({
        token, botId: config.botId, readAll: config.readAllMessages, socket: this.transport.socket,
        status: state => { if (generation === this.generation) this.status = state; },
        dispatch: (event, data) => {
          if (generation !== this.generation) return;
          const task = event === 'INTERACTION_CREATE'
            ? picker.handle(data, authorized)
            : this.message(data as Message, config, rest, picker);
          void task.catch(() => this.auditFailure('receive', generation));
        },
      });
    } catch { if (this.generation === generation) this.status = 'error'; }
  }

  private auditFailure(action: string, generation: number) {
    if (this.generation !== generation) return;
    try {
      this.store.recordAudit({ actor: 'discord', action: 'discord.chat.' + action, resource: 'discord',
        outcome: 'failed', at: new Date().toISOString() });
    } catch { /* A disconnected provider must not affect the local turn. */ }
  }

  private settings(): DiscordOverview {
    const bot = this.config;
    const mappings = bot ? this.store.database.prepare('SELECT mapping FROM discord_chat_channels WHERE bot = ?')
      .all(bot.botId).map(row => JSON.parse(String(row.mapping)) as DiscordMapping) : [];
    return { enabled: !!bot?.enabled, configured: !!bot, status: this.status, botName: bot?.botName,
      allowedUserIds: [...bot?.allowedUserIds ?? []], readAllMessages: !!bot?.readAllMessages, guilds: [], mappings };
  }

  async overview(): Promise<DiscordOverview> {
    const rest = this.rest;
    if (!rest) return this.settings();
    try {
      const guilds = await rest.guilds();
      return rest === this.rest ? { ...this.settings(), guilds } : this.settings();
    } catch { return { ...this.settings(), status: rest === this.rest ? 'error' : this.status }; }
  }

  async configure(input: DiscordConfigInput): Promise<DiscordOverview> {
    if (this.closed || this.editing) throw paused();
    if (typeof input?.enabled !== 'boolean' || (input.botToken !== undefined && typeof input.botToken !== 'string')
      || (input.readAllMessages !== undefined && typeof input.readAllMessages !== 'boolean')
      || !Array.isArray(input.allowedUserIds) || input.allowedUserIds.length > 100 || !input.allowedUserIds.every(snowflake)
      || (input.enabled && !input.allowedUserIds.length)) throw discordError('Enter trusted Discord user IDs.');
    const token = input.botToken?.trim();
    const allowedUserIds = [...new Set(input.allowedUserIds)];
    this.editing = true;
    try {
      if (!input.enabled && !token && !this.config) return this.settings();
      const previous = this.config;
      let identity = previous && { botId: previous.botId, botName: previous.botName };
      if (token) {
        if (!/^[\w.-]{8,512}$/u.test(token)) throw unavailable();
        identity = await new DiscordRest(token, this.transport.fetch).identity().catch(() => { throw unavailable(); });
        if (this.closed) throw paused();
        await this.secrets.set(tokenRef(identity.botId), token);
      }
      if (!identity) throw unavailable();
      if (this.closed) throw paused();
      const next: Bot = { ...identity, enabled: input.enabled, readAllMessages: input.readAllMessages === true, allowedUserIds };
      this.store.transaction(() => {
        if (previous && previous.botId !== next.botId) this.store.database.prepare('DELETE FROM discord_chat_channels WHERE bot = ?').run(previous.botId);
        this.store.database.prepare('INSERT OR REPLACE INTO discord_chat_config VALUES(1, ?)').run(JSON.stringify(next));
      });
      this.config = next;
      await this.start(token);
      if (previous && previous.botId !== next.botId) await this.secrets.delete(tokenRef(previous.botId)).catch(() => undefined);
      return this.overview();
    } finally { this.editing = false; }
  }

  async channels(guild: string) {
    const rest = this.rest;
    if (!rest) throw unavailable();
    const rows = await rest.channels(guild).catch(() => { throw unavailable(); });
    if (this.rest !== rest) throw paused();
    return rows;
  }

  private route(input: Pick<DiscordMapping, 'guildId' | 'channelId'>): Route | undefined {
    if (!this.config || this.closed) return;
    const row = this.store.database.prepare('SELECT * FROM discord_chat_channels WHERE bot = ? AND guild = ? AND channel = ?')
      .get(this.config.botId, input.guildId, input.channelId);
    if (row) return { revision: String(row.revision), boundary: String(row.boundary), mapping: JSON.parse(String(row.mapping)) };
  }

  private validate(m: DiscordMapping) {
    if (!snowflake(m?.guildId) || !snowflake(m.channelId) || !this.host.profiles().some(p => p.id === m.operatingProfileId)) throw missing();
    if (m.workspaceId === undefined) {
      if (m.projectLocation !== undefined) throw missing();
      return '';
    }
    const w = this.host.workspaces().find(w => w.id === m.workspaceId);
    if (!w || w.mode === 'observe' || w.runtimeId === 'hermes'
      || (m.projectLocation !== undefined && (!m.projectLocation || ![w.projectLocation, ...w.additionalProjectLocations ?? []].includes(m.projectLocation)))) throw missing();
    return this.host.boundary(w.id);
  }

  private valid(route: Route) {
    try { return this.validate(route.mapping) === route.boundary; }
    catch { return false; }
  }

  private remove(guild: string, channel: string) {
    if (!this.config || !snowflake(guild) || !snowflake(channel)) throw missing();
    this.store.database.prepare('DELETE FROM discord_chat_channels WHERE bot = ? AND guild = ? AND channel = ?')
      .run(this.config.botId, guild, channel);
  }

  private save(input: DiscordMapping, actor: string) {
    const boundary = this.validate(input);
    const { guildId, channelId, operatingProfileId, workspaceId, projectLocation } = input;
    const mapping = JSON.stringify({ guildId, channelId, operatingProfileId, workspaceId, projectLocation });
    const previous = this.route(input);
    if (previous && JSON.stringify(previous.mapping) === mapping && previous.boundary === boundary) return;
    this.store.transaction(() => {
      this.remove(guildId, channelId);
      this.store.database.prepare('INSERT INTO discord_chat_channels VALUES(?,?,?,?,?,?)')
        .run(this.config!.botId, guildId, channelId, randomUUID(), mapping, boundary);
      this.store.recordAudit({ actor, action: 'discord.chat.map', resource: channelId, outcome: 'saved', at: new Date().toISOString() });
    });
  }

  async map(input: DiscordMapping) {
    this.validate(input);
    const generation = this.generation;
    const channels = await this.channels(input.guildId);
    if (generation !== this.generation || !channels.some(row => row.id === input.channelId)) throw missing();
    this.save(input, 'local');
    return this.overview();
  }
  async unmap(guild: string, channel: string) {
    this.remove(guild, channel);
    return this.overview();
  }

  private async enqueue(target: string, work: () => Promise<void>) {
    const next = (this.lanes.get(target) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.lanes.set(target, next);
    try { await next; } finally { if (this.lanes.get(target) === next) this.lanes.delete(target); }
  }

  private async message(m: Message, config: Bot, rest: DiscordRest, picker: DiscordPicker) {
    if (!m?.author || m.author.bot || m.webhook_id || !config.allowedUserIds.includes(m.author.id)
      || ![0, 19].includes(m.type) || !snowflake(m.id) || !snowflake(m.guild_id) || !snowflake(m.channel_id)
      || typeof m.content !== 'string' || m.content.length > 4000) return;
    const mention = new RegExp(`<@!?${config.botId}>`, 'gu');
    const text = m.content.replace(mention, '').trim();
    if ((!config.readAllMessages && !mention.test(m.content)) || !text || containsDiscordWebhookUrl(text)) return;
    // Claim before any async operation. Reconnect/replay can never dispatch an accepted message twice.
    if (!this.store.database.prepare('INSERT OR IGNORE INTO discord_chat_seen VALUES(?,?)').run(config.botId, m.id).changes) return;
    return this.enqueue(m.channel_id, async () => {
      if (this.rest !== rest) return;
      const [to, profile] = await Promise.all([rest.destination(m.guild_id, m.channel_id), this.host.api.getProfile()]);
      if (this.rest !== rest) return;
      const route = this.route(to);
      const prompt: IncomingPrompt = { ...to, userId: m.author!.id, priorRevision: route?.revision, text,
        language: profile.preferences.language === 'id' ? 'id' : 'en' };
      if (!route || !this.valid(route)) return picker.ask(prompt);
      return this.submit(prompt, rest);
    });
  }

  private async submit(prompt: IncomingPrompt, rest: DiscordRest) {
    if (this.rest !== rest) return;
    const route = this.route(prompt);
    if (!route) return;
    const { revision, mapping } = route;
    const copy = discordMessages[prompt.language];
    const generation = this.generation;
    const bot = this.config!;
    const current = () => {
      if (this.rest !== rest || !bot.allowedUserIds.includes(prompt.userId)) return false;
      try { return this.route(prompt)?.revision === revision && this.valid(route); }
      catch { return false; }
    };
    if (!current()) return rest.bot(prompt.target, copy.review);
    try {
      const db = this.store.database;
      const binding = db.prepare('SELECT session FROM discord_chat_sessions WHERE revision = ? AND target = ?').get(revision, prompt.target);
      const { workspaceId, projectLocation, operatingProfileId } = mapping;
      let session = binding ? await this.host.session(String(binding.session)) : undefined;
      if (!current()) return;
      if (!session) {
        const id = randomUUID();
        this.creating.add(id);
        try {
          session = await this.host.api.createSession(workspaceId ?? null, {
            operatingProfileId, projectLocation, clientRequestId: id, permissionMode: 'ask',
          });
        } finally { this.creating.delete(id); }
        if (!current()) return;
        db.prepare('INSERT OR REPLACE INTO discord_chat_sessions VALUES(?,?,?)').run(revision, prompt.target, session.id);
      }
      const sessionId = session.id;
      const check = (record: SessionSummary) => {
        if (!current() || record.id !== sessionId || !record.discordOrigin || record.workspaceId !== (workspaceId ?? null)
          || record.runtime || record.projectLocation !== projectLocation || record.workspaceReviewRequired
          || record.operatingProfile?.id !== operatingProfileId || record.options?.permissionMode !== 'ask') throw paused();
      };
      check(session);
      if (session.running) return rest.bot(prompt.target, copy.busy);
      const requestId = randomUUID();
      this.admissions.set(requestId, {
        check, copy,
        reply: (answer, worker) => {
          if (!current()) return;
          const next = (this.deliveries.get(sessionId) ?? Promise.resolve())
            .then(() => rest.reply(prompt, bot.botId, answer, current, worker))
            .catch(() => this.auditFailure('send', generation));
          this.deliveries.set(sessionId, next);
          void next.then(() => { if (this.deliveries.get(sessionId) === next) this.deliveries.delete(sessionId); });
        },
      });
      try {
        this.store.recordAudit({ actor: prompt.userId, action: 'discord.chat.submit', resource: prompt.target,
          metadata: { guildId: prompt.guildId, channelId: prompt.channelId, sessionId }, outcome: 'requested', at: new Date().toISOString() });
        await this.host.api.sendPrompt(sessionId, prompt.text, { clientRequestId: requestId });
      }
      finally { this.admissions.delete(requestId); }
    } catch {
      this.auditFailure('admission', generation);
      if (current()) await rest.bot(prompt.target, copy.error);
    }
  }
}
