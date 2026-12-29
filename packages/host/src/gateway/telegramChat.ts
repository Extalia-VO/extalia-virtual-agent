import { randomUUID } from 'node:crypto';
import type { TelegramConfigInput, TelegramMapping, TelegramOverview } from '@extalia/platform';
import type { SecretStore } from '../secrets.js';
import type { GatewayStore } from './store.js';
import { NativeChat, nativeChatBoundary, type NativeChatHost } from './nativeChat.js';
import { TelegramApiError, type TelegramFetch, type TelegramUpdate } from './telegram.js';
import { TelegramTransport, telegramPrompt } from './telegramTransport.js';

interface Bot {
  botId: string;
  botName: string;
  enabled: boolean;
  allowedUserIds: string[];
  since: number;
}
interface Route { mapping: TelegramMapping; revision: string; boundary: string; since: number }
const ref = (id: string) => 'telegram.bot.' + id;
const userId = (id: unknown) => typeof id === 'string' && /^[1-9]\d{0,15}$/u.test(id) && Number.isSafeInteger(Number(id));
const unavailable = () => Object.assign(new Error('Check Telegram settings, owner IDs and bot access.'), { name: 'UserError' });
const missing = () => Object.assign(new Error('Choose a discovered chat and an available team and folder.'), { name: 'UserError' });

/** Dedicated, opt-in Bot API polling. No public endpoint or automatic exposure
 * of the local team directory to Telegram groups. */
export class TelegramChat {
  private readonly native: NativeChat;
  private config?: Bot;
  private transport?: TelegramTransport;
  private status: TelegramOverview['status'] = 'disabled';
  private closed = false;
  private editing = false;

  constructor(private store: GatewayStore, private secrets: SecretStore, private host: NativeChatHost, private fetch?: TelegramFetch) {
    this.native = new NativeChat('telegram', store, host);
    store.database.exec(`
      CREATE TABLE IF NOT EXISTS telegram_chat_config (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), settings TEXT NOT NULL,
        next_update INTEGER NOT NULL DEFAULT 0, last_update INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_chat_directory (
        chat TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_chat_routes (
        chat TEXT PRIMARY KEY REFERENCES telegram_chat_directory(chat) ON DELETE CASCADE,
        revision TEXT UNIQUE NOT NULL, mapping TEXT NOT NULL, boundary TEXT NOT NULL, since INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_chat_sessions (
        revision TEXT NOT NULL REFERENCES telegram_chat_routes(revision) ON DELETE CASCADE,
        target TEXT NOT NULL, session TEXT NOT NULL UNIQUE, PRIMARY KEY(revision, target)
      ) STRICT;
    `);
    const row = store.database.prepare('SELECT settings FROM telegram_chat_config WHERE singleton = 1').get();
    if (row) {
      const bot = JSON.parse(String(row.settings)) as Bot;
      if (!userId(bot.botId) || typeof bot.enabled !== 'boolean' || !Number.isSafeInteger(bot.since)
        || !Array.isArray(bot.allowedUserIds) || !bot.allowedUserIds.every(userId)) throw unavailable();
      this.config = bot;
    }
  }

  isCreating(id?: string) { return this.native.isCreating(id); }
  admission(id?: string) { return this.native.admission(id); }

  private stop() {
    this.transport?.close();
    this.transport = undefined;
    this.status = 'disabled';
  }
  close() { this.closed = true; this.stop(); }

  private audit(action: string, resource: string, outcome: string, actor = 'telegram') {
    if (!this.closed) this.store.recordAudit({ actor, action: 'telegram.chat.' + action, resource, outcome, at: new Date().toISOString() });
  }

  overview(): TelegramOverview {
    const bot = this.config;
    const rows = this.store.database.prepare('SELECT * FROM telegram_chat_directory ORDER BY title,chat').all();
    return {
      configured: !!bot, enabled: !!bot?.enabled, status: this.status, botName: bot?.botName,
      allowedUserIds: [...bot?.allowedUserIds ?? []],
      chats: rows.map(row => {
        const id = String(row.chat), route = this.route(id);
        return { id, title: String(row.title), kind: row.kind as TelegramOverview['chats'][number]['kind'],
          ...(route ? { mapping: route.mapping, needsReview: !this.valid(route) } : {}) };
      }),
    };
  }

  async configure(input: TelegramConfigInput) {
    if (this.editing || this.closed || typeof input?.enabled !== 'boolean'
      || (input.botToken !== undefined && typeof input.botToken !== 'string')
      || !Array.isArray(input.allowedUserIds) || input.allowedUserIds.length > 100
      || !input.allowedUserIds.every(userId) || (input.enabled && !input.allowedUserIds.length)) throw unavailable();
    const previous = this.config;
    if (!input.enabled && !previous) return this.overview();
    const allowedUserIds = [...new Set(input.allowedUserIds)];
    this.editing = true;
    let verified: TelegramTransport | undefined;
    try {
      let identity = previous && { botId: previous.botId, botName: previous.botName };
      if (input.enabled) {
        const token = input.botToken?.trim() || (previous && await this.secrets.get(ref(previous.botId)));
        if (!token || this.closed) throw unavailable();
        verified = new TelegramTransport(token, this.fetch);
        identity = await verified.verify();
        if (this.closed || (!input.botToken?.trim() && identity.botId !== previous?.botId)) throw unavailable();
        if (input.botToken?.trim()) await this.secrets.set(ref(identity.botId), token);
      }
      if (!identity || this.closed) throw unavailable();
      const switched = previous && previous.botId !== identity.botId;
      const bot = { ...identity, enabled: input.enabled, allowedUserIds, since: Math.floor(Date.now() / 1000) };
      this.store.transaction(() => {
        if (switched) {
          this.store.database.exec('DELETE FROM telegram_chat_directory; DELETE FROM telegram_chat_config;');
        }
        this.store.database.prepare(`INSERT INTO telegram_chat_config(singleton, settings) VALUES(1, ?)
          ON CONFLICT(singleton) DO UPDATE SET settings = excluded.settings`).run(JSON.stringify(bot));
        this.audit('configure', bot.botId, bot.enabled ? 'enabled' : 'disabled', 'local');
      });
      this.stop();
      this.config = bot;
      if (verified) this.connect(verified, bot);
      if (switched && previous) await this.secrets.delete(ref(previous.botId)).catch(() => undefined);
      return this.overview();
    } catch (e) {
      if (verified !== this.transport) verified?.close();
      if (e instanceof TelegramApiError && e.httpStatus === 409) {
        throw Object.assign(new Error('Telegram webhook in use.'), { name: 'UserError' });
      }
      throw unavailable();
    } finally { this.editing = false; }
  }

  async start() {
    const bot = this.config;
    if (this.closed || !bot?.enabled) return;
    this.status = 'connecting';
    try {
      const token = await this.secrets.get(ref(bot.botId));
      if (this.closed || this.config !== bot) return;
      if (!token || token.split(':')[0] !== bot.botId) throw unavailable();
      // Identity and webhook ownership were verified at configuration. A newly
      // installed webhook or competing poller yields 409 and stops the loop.
      this.connect(new TelegramTransport(token, this.fetch), bot);
    } catch { if (!this.closed && this.config === bot) this.status = 'error'; }
  }

  private connect(transport: TelegramTransport, bot: Bot) {
    this.transport = transport;
    const db = this.store.database;
    const cursor = db.prepare('SELECT next_update,last_update FROM telegram_chat_config WHERE singleton = 1').get()!;
    // Telegram may pick a new random update identifier after a week of inactivity.
    let offset = Date.now() - Number(cursor.last_update) < 7 * 86400_000 ? Number(cursor.next_update) : 0;
    this.status = 'connected';
    void transport.poll(() => offset, async update => {
      if (this.transport !== transport) return;
      // Claim before asynchronous admission. Duplicate updates after reconnect
      // cannot create a second paid request. No prompt content is journaled here.
      db.prepare('UPDATE telegram_chat_config SET next_update = ?, last_update = ? WHERE singleton = 1')
        .run(update.update_id + 1, Date.now());
      offset = update.update_id + 1;
      try { await this.receive(bot, transport, update); }
      catch { this.audit('receive', bot.botId, 'failed'); }
    }, state => {
      if (this.transport !== transport) return;
      this.status = state;
      if (state === 'conflict' || state === 'error') this.transport = undefined;
    }).catch(() => { if (this.transport === transport) this.status = 'error'; });
  }

  private route(chat: string): Route | undefined {
    const row = this.store.database.prepare('SELECT * FROM telegram_chat_routes WHERE chat = ?').get(chat);
    if (row) return { revision: String(row.revision), boundary: String(row.boundary),
      since: Number(row.since), mapping: JSON.parse(String(row.mapping)) };
  }

  private valid(route: Route) {
    try { return nativeChatBoundary(this.host, route.mapping, missing) === route.boundary; }
    catch { return false; }
  }

  map(input: TelegramMapping) {
    if (!this.config?.enabled || this.editing || !input || typeof input.chatId !== 'string'
      || !this.store.database.prepare('SELECT 1 FROM telegram_chat_directory WHERE chat = ?').get(input.chatId)) throw missing();
    const { chatId, operatingProfileId, workspaceId, projectLocation } = input;
    const mapping = JSON.stringify({ chatId, operatingProfileId, workspaceId, projectLocation });
    const boundary = nativeChatBoundary(this.host, input, missing);
    const current = this.route(chatId);
    if (!current || JSON.stringify(current.mapping) !== mapping || current.boundary !== boundary) {
      this.store.transaction(() => {
        this.store.database.prepare('DELETE FROM telegram_chat_routes WHERE chat = ?').run(chatId);
        this.store.database.prepare('INSERT INTO telegram_chat_routes VALUES(?,?,?,?,?)')
          .run(chatId, randomUUID(), mapping, boundary, Math.floor(Date.now() / 1000));
        this.audit('map', chatId, 'saved', 'local');
      });
    }
    return this.overview();
  }

  unmap(chatId: string) {
    if (this.editing || typeof chatId !== 'string') throw missing();
    this.store.database.prepare('DELETE FROM telegram_chat_routes WHERE chat = ?').run(chatId);
    this.audit('unmap', chatId, 'removed', 'local');
    return this.overview();
  }

  private async receive(bot: Bot, transport: TelegramTransport, update: TelegramUpdate) {
    const db = this.store.database;
    const membership = update.my_chat_member;
    if (membership && String(membership.new_chat_member.user.id) === bot.botId
      && ['left', 'kicked'].includes(membership.new_chat_member.status)) {
      db.prepare('DELETE FROM telegram_chat_directory WHERE chat = ?').run(String(membership.chat.id));
      return;
    }
    const m = update.message;
    const now = Math.floor(Date.now() / 1000);
    if (!m || !Number.isSafeInteger(m.date) || m.date < Math.max(bot.since, now - 300) || m.date > now + 60) return;
    const prompt = telegramPrompt(m, bot);
    if (!prompt) return;
    const { chatId, actor, command, title, kind, topic, text } = prompt;
    db.prepare(`INSERT INTO telegram_chat_directory VALUES(?,?,?)
      ON CONFLICT(chat) DO UPDATE SET title=excluded.title,kind=excluded.kind`).run(chatId, title, kind);
    const route = this.route(chatId);
    const target = chatId + ':' + (topic ?? 0);
    const active = () => this.transport === transport && bot.allowedUserIds.includes(actor)
      && this.route(chatId)?.revision === route?.revision;
    const copy = botMessages[(await this.host.api.getProfile()).preferences.language === 'id' ? 'id' : 'en'];
    if (!active()) return;
    const respond = (answer: string) => transport.send(prompt, answer, active);
    if (command === 'help') return respond(copy.help);
    if (!route || !this.valid(route) || m.date < route.since) return respond(copy.review);
    const { revision, mapping } = route;
    if (command === 'start') return respond(copy.help);
    if (command === 'status' || command === 'new') {
      const row = db.prepare('SELECT session FROM telegram_chat_sessions WHERE revision = ? AND target = ?').get(revision, target);
      const session = row && await this.host.session(String(row.session));
      if (!active()) return;
      if (session?.running) return respond(copy.busy);
      if (command === 'status') return respond(copy.ready);
      db.prepare('DELETE FROM telegram_chat_sessions WHERE revision = ? AND target = ?').run(revision, target);
      this.audit('reset', target, 'removed', actor);
      return respond(copy.fresh);
    }
    if (!text) return respond(copy.help);
    await this.native.submit({
      revision, mapping, actor, target, text, copy, metadata: { chatId },
      authorized: () => active() && this.valid(route),
      deliver: (answer, current, worker) => transport.send(prompt, answer, current, worker),
      failure: action => this.audit(action, target, 'failed'),
    });
  }
}

const botMessages = {
  en: {
    help: 'Send a private message or use /ask with a prompt. /status checks the session. /new starts fresh on the next prompt. In groups, address each command to this bot.',
    review: 'Choose a team for this chat in Extalia → Settings → Gateway & channels → Telegram, then resend the prompt.',
    ready: 'Ready for a prompt.', fresh: 'The next prompt will start a new session. Previous history remains in Extalia.',
    busy: 'A task is running. Try again when it finishes.', error: 'Check the session and Telegram settings in Extalia.',
    approval: 'This action needs your approval in Extalia.', done: 'Task complete. Review the session in Extalia.',
    failed: 'Task stopped. Review the session in Extalia.',
  },
  id: {
    help: 'Kirim pesan pribadi atau gunakan /ask diikuti tugas. /status memeriksa sesi. /new memulai sesi baru pada pesan berikutnya. Di grup, tujukan setiap perintah ke bot ini.',
    review: 'Pilih tim untuk chat ini di Extalia → Pengaturan → Gateway & kanal → Telegram, lalu kirim ulang pesan Anda.',
    ready: 'Siap menerima pesan.', fresh: 'Pesan berikutnya akan memulai sesi baru. Riwayat sebelumnya tetap ada di Extalia.',
    busy: 'Tugas sedang berjalan. Coba lagi setelah selesai.', error: 'Periksa sesi dan pengaturan Telegram di Extalia.',
    approval: 'Tindakan ini memerlukan persetujuan Anda di Extalia.', done: 'Tugas selesai. Periksa sesi di Extalia.',
    failed: 'Tugas terhenti. Periksa sesi di Extalia.',
  },
};
