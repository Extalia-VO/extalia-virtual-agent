import type { DiscordConfigInput, DiscordMapping, DiscordOverview } from '@extalia/platform';
import { NativeChat, nativeChatBoundary, type NativeChatHost } from './nativeChat.js';
import { randomUUID } from 'node:crypto';
import type { SecretStore } from '../secrets.js';
import type { GatewayStore } from './store.js';
import { containsDiscordWebhookUrl, type DiscordFetchFn } from './discord.js';
import { DiscordPicker, discordMessages, type IncomingPrompt } from './discordPicker.js';
import { connectDiscord, discordError, DiscordRest, snowflake, type DiscordSocketFactory } from './discordTransport.js';

export interface DiscordTransportOptions { fetch?: DiscordFetchFn; socket?: DiscordSocketFactory }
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
  author?: { id: string; bot?: boolean; system?: boolean };
  webhook_id?: string;
  content: string;
}
interface Route { mapping: DiscordMapping; revision: string; boundary: string }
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
  private readonly native: NativeChat;
  private readonly lanes = new Map<string, Promise<void>>();

  constructor(private store: GatewayStore, private secrets: SecretStore, private host: NativeChatHost,
    private transport: DiscordTransportOptions = {}) {
    this.native = new NativeChat('discord', store, host);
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
      if (!snowflake(bot.botId) || typeof bot.botName !== 'string' || !bot.botName
        || !Array.isArray(bot.allowedUserIds) || bot.allowedUserIds.length > 100 || !bot.allowedUserIds.every(snowflake)
        || typeof bot.enabled !== 'boolean' || typeof bot.readAllMessages !== 'boolean'
        || (bot.enabled && !bot.allowedUserIds.length)) throw unavailable();
      this.config = bot;
    }
  }

  isCreating(id?: string) { return this.native.isCreating(id); }
  admission(id?: string) { return this.native.admission(id); }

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
      const authorized = (id: string) => generation === this.generation && !this.closed && !this.editing
        && this.rest === rest && this.config === config && config.allowedUserIds.includes(id);
      const picker = new DiscordPicker(rest, this.host.profiles, this.host.workspaces,
        prompt => prompt.priorRevision !== this.route(prompt)?.revision, async (prompt, mapping) => {
          const canAct = () => authorized(prompt.userId);
          if (!canAct()) return;
          const copy = discordMessages[prompt.language];
          if (prompt.priorRevision !== this.route(prompt)?.revision) {
            await rest.bot(prompt.target, copy.changed, undefined, canAct).catch(() => this.auditFailure('send', generation));
            return;
          }
          try { this.save(mapping, prompt.userId); }
          catch {
            await rest.bot(prompt.target, copy.changed, undefined, canAct).catch(() => this.auditFailure('send', generation));
            return;
          }
          if (!prompt.text) return;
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
    const reviewChannelIds = mappings.filter(mapping => {
      const route = this.route(mapping);
      return !route || !this.valid(route);
    }).map(mapping => mapping.channelId);
    return { reviewChannelIds, enabled: !!bot?.enabled, configured: !!bot, status: this.status, botName: bot?.botName,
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
        if (previous && previous.botId !== next.botId) {
          this.store.database.prepare('DELETE FROM discord_chat_channels WHERE bot = ?').run(previous.botId);
          this.store.database.prepare('DELETE FROM discord_chat_seen WHERE bot = ?').run(previous.botId);
        }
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
    if (!snowflake(m?.guildId) || !snowflake(m.channelId)) throw missing();
    return nativeChatBoundary(this.host, m, missing);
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

  private save(input: DiscordMapping, actor: string, inTransaction = false) {
    const boundary = this.validate(input);
    const { guildId, channelId, operatingProfileId, workspaceId, projectLocation } = input;
    const mapping = JSON.stringify({ guildId, channelId, operatingProfileId, workspaceId, projectLocation });
    const previous = this.route(input);
    if (previous && JSON.stringify(previous.mapping) === mapping && previous.boundary === boundary) return;
    const write = () => {
      this.remove(guildId, channelId);
      this.store.database.prepare('INSERT INTO discord_chat_channels VALUES(?,?,?,?,?,?)')
        .run(this.config!.botId, guildId, channelId, randomUUID(), mapping, boundary);
      this.store.recordAudit({ actor, action: 'discord.chat.map', resource: channelId, outcome: 'saved', at: new Date().toISOString() });
    };
    if (inTransaction) write();
    else this.store.transaction(write);
  }

  async assign(rows: DiscordMapping[]) {
    if (this.closed || this.editing) throw paused();
    const guild = rows?.[0]?.guildId;
    if (!guild || !Array.isArray(rows) || rows.length > 500 || rows.some(row => row?.guildId !== guild)
      || new Set(rows.map(row => row.channelId)).size !== rows.length) throw missing();
    const generation = this.generation;
    const available = new Set((await this.channels(guild)).map(channel => channel.id));
    if (this.closed || this.editing || this.generation !== generation) throw paused();
    this.store.transaction(() => {
      for (const row of rows) {
        if (!available.has(row.channelId) || this.route(row)) throw paused();
        this.save(row, 'local', true);
      }
    });
    return this.overview();
  }

  async map(input: DiscordMapping) {
    if (this.closed || this.editing) throw paused();
    this.validate(input);
    const generation = this.generation;
    const channels = await this.channels(input.guildId);
    if (this.closed || this.editing || generation !== this.generation || !channels.some(row => row.id === input.channelId)) throw missing();
    this.save(input, 'local');
    return this.overview();
  }
  async unmap(guild: string, channel: string) {
    if (this.closed || this.editing) throw paused();
    this.remove(guild, channel);
    this.store.recordAudit({ actor: 'local', action: 'discord.chat.unmap', resource: channel, outcome: 'removed', at: new Date().toISOString() });
    return this.overview();
  }

  private async enqueue(target: string, work: () => Promise<void>) {
    const next = (this.lanes.get(target) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.lanes.set(target, next);
    try { await next; } finally { if (this.lanes.get(target) === next) this.lanes.delete(target); }
  }

  private async message(m: Message, config: Bot, rest: DiscordRest, picker: DiscordPicker) {
    if (!m?.author || m.author.bot || m.author.system || m.webhook_id || !config.allowedUserIds.includes(m.author.id)
      || ![0, 19].includes(m.type) || !snowflake(m.id) || !snowflake(m.guild_id) || !snowflake(m.channel_id)
      || typeof m.content !== 'string' || m.content.length > 4000) return;
    const mention = new RegExp(`<@!?${config.botId}>`, 'gu');
    const text = m.content.replace(mention, '').trim();
    if ((!config.readAllMessages && !mention.test(m.content)) || !text || containsDiscordWebhookUrl(text)) return;
    // Claim before any async operation. Reconnect/replay can never dispatch an accepted message twice.
    if (!this.store.database.prepare('INSERT OR IGNORE INTO discord_chat_seen VALUES(?,?)').run(config.botId, m.id).changes) return;
    const generation = this.generation;
    return this.enqueue(m.channel_id, async () => {
      const active = () => !this.closed && this.rest === rest && this.config === config && config.allowedUserIds.includes(m.author!.id);
      if (!active()) return;
      const [to, profile] = await Promise.all([rest.destination(m.guild_id, m.channel_id), this.host.api.getProfile()]);
      if (!active()) return;
      const route = this.route(to);
      const prompt: IncomingPrompt = { ...to, userId: m.author!.id, priorRevision: route?.revision, text,
        language: profile.preferences.language === 'id' ? 'id' : 'en' };
      const copy = discordMessages[prompt.language];
      const command = text.toLowerCase();
      const sendBot = (content: string, guard = active) =>
        rest.bot(prompt.target, content, undefined, guard).catch(() => this.auditFailure('send', generation));
      const askPicker = (item: IncomingPrompt) =>
        picker.ask(item).catch(() => this.auditFailure('send', generation));
      if (command === '!help') return sendBot(copy.help);
      if (command === '!team') return askPicker({ ...prompt, text: '' });
      if (command === '!new') {
        if (!route || !this.valid(route)) return askPicker({ ...prompt, text: '' });
        const db = this.store.database;
        const row = db.prepare('SELECT session FROM discord_chat_sessions WHERE revision = ? AND target = ?')
          .get(route.revision, to.target);
        if (row) {
          const session = await this.host.session(String(row.session));
          if (!active() || route.revision !== this.route(to)?.revision) return;
          if (!this.valid(route)) return askPicker({ ...prompt, text: '' });
          const routeValid = () => active() && this.route(to)?.revision === route.revision && this.valid(route);
          if (session?.running) return sendBot(copy.busy, routeValid);
          db.prepare('DELETE FROM discord_chat_sessions WHERE revision = ? AND target = ? AND session = ?')
            .run(route.revision, to.target, String(row.session));
          this.store.recordAudit({ actor: prompt.userId, action: 'discord.chat.reset', resource: to.target,
            outcome: 'saved', at: new Date().toISOString() });
        }
        const routeValid = () => active() && this.route(to)?.revision === route.revision && this.valid(route);
        return sendBot(copy.reset, routeValid);
      }
      if (!route || !this.valid(route)) return askPicker(prompt);
      return this.submit(prompt, rest);
    });
  }

  private async submit(prompt: IncomingPrompt, rest: DiscordRest) {
    const bot = this.config;
    if (this.closed || this.rest !== rest || !bot?.allowedUserIds.includes(prompt.userId)) return;
    const route = this.route(prompt);
    if (!route) return;
    const { revision, mapping } = route;
    const copy = discordMessages[prompt.language];
    const generation = this.generation;
    const active = () => !this.closed && this.rest === rest && this.config === bot && bot.allowedUserIds.includes(prompt.userId);
    const current = () => {
      if (!active()) return false;
      try { return this.route(prompt)?.revision === revision && this.valid(route); }
      catch { return false; }
    };
    if (!current()) {
      if (active() && this.route(prompt)?.revision === revision) {
        await rest.bot(prompt.target, copy.review, undefined, active).catch(() => this.auditFailure('send', generation));
      }
      return;
    }
    await this.native.submit({
      revision, mapping, copy, actor: prompt.userId, target: prompt.target, text: prompt.text,
      metadata: { guildId: prompt.guildId, channelId: prompt.channelId },
      authorized: current,
      deliver: (text, active, worker) => rest.reply(prompt, bot.botId, text, active, worker),
      failure: action => this.auditFailure(action, generation),
    });
  }
}
