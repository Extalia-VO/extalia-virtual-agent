import type { DiscordChannel } from '@extalia/platform';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DISCORD_API_BASE_URL, DISCORD_MESSAGE_CONTENT_INTENT_BIT, DISCORD_MINIMAL_INTENTS,
  sanitizeDiscordContent, type DiscordFetchFn,
} from './discord.js';
import { sanitizeDiscordAgentDisplayName } from './portraits.js';

export interface DiscordDestination {
  guildId: string;
  channelId: string;
  /** Actual reply destination, which can be a thread. */
  target: string;
  channelName: string;
}

interface RemoteChannel {
  id: string;
  type: number;
  name: string;
  guild_id: string;
  position?: number;
  parent_id?: string;
}

export function snowflake(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9]\d{0,19}$/u.test(id);
}
export function discordError(message: string) {
  return Object.assign(new Error(message), { name: 'UserError' });
}

const parentTypes = new Set([0, 5, 15, 16]);
const threadTypes = new Set([10, 11, 12]);
const noMentions = { parse: [], replied_user: false };
const webhookName = 'Extalia Agent Presenter';
interface Hook { id: string; token: string; user?: { id: string }; channel_id: string; name: string; type: number }
class RestFailure extends Error {
  constructor(readonly status: number) { super('Discord request failed.'); }
}

/** All bot and webhook credentials stay inside this transport. No redirect or arbitrary URL. */
export class DiscordRest {
  private readonly hooks = new Map<string, Promise<Hook | undefined>>();
  private readonly abort = new AbortController();
  constructor(private readonly token: string, private readonly request: DiscordFetchFn = fetch) {}
  close() { this.abort.abort(); this.hooks.clear(); }

  private async api<T>(route: string, body?: unknown, authenticated = true, retry = true, current?: () => boolean): Promise<T> {
    if (current && !current()) throw discordError('Discord destination changed.');
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(12_000)]);
    const response = await this.request(DISCORD_API_BASE_URL + route, {
      signal, redirect: 'error', method: body === undefined ? 'GET' : 'POST',
      headers: { ...(authenticated ? { Authorization: `Bot ${this.token}` } : {}), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => { throw new RestFailure(0); });
    if (response.status === 429 && retry) {
      const delay = Number((await response.json() as { retry_after: number }).retry_after);
      if (delay > 0 && delay <= 10) {
        await sleep(Math.ceil(delay * 1000), undefined, { signal: this.abort.signal });
        return this.api(route, body, authenticated, false, current);
      }
    }
    if (!response.ok) throw new RestFailure(response.status);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  async identity() {
    const me = await this.api<{ id: string; username: string; bot: boolean }>('/users/@me');
    if (!me.bot || !snowflake(me.id)) throw discordError('Use a Discord bot token.');
    return { botId: me.id, botName: me.username };
  }

  async guilds() {
    const items: { id: string; name: string }[] = [];
    for (;;) {
      const after = items.at(-1)?.id;
      const page = await this.api<typeof items>(`/users/@me/guilds?limit=200${after ? '&after=' + after : ''}`);
      if (!page.every(item => snowflake(item.id)) || (page.length && page.at(-1)?.id === after)) throw new RestFailure(0);
      items.push(...page.map(({ id, name }) => ({ id, name })));
      if (page.length < 200) return items;
    }
  }

  async channels(guildId: string): Promise<DiscordChannel[]> {
    if (!snowflake(guildId)) throw discordError('Choose a Discord server.');
    const rows = await this.api<RemoteChannel[]>(`/guilds/${guildId}/channels`);
    const categories = new Map(rows.filter(row => row.type === 4).map(row => [row.id, row]));
    return rows.filter(row => snowflake(row.id) && parentTypes.has(row.type) && (!row.guild_id || row.guild_id === guildId))
      .sort((a, b) => (categories.get(a.parent_id ?? '')?.position ?? -1) - (categories.get(b.parent_id ?? '')?.position ?? -1)
        || (a.position ?? 0) - (b.position ?? 0))
      .map(({ id, name, parent_id }) => ({ id, name, category: categories.get(parent_id ?? '')?.name, categoryId: parent_id }));
  }

  async destination(guildId: string, target: string): Promise<DiscordDestination> {
    if (!snowflake(guildId) || !snowflake(target)) throw new RestFailure(0);
    const current = await this.api<RemoteChannel>(`/channels/${target}`);
    if (current.guild_id !== guildId || current.id !== target) throw new RestFailure(0);
    const id = threadTypes.has(current.type) ? current.parent_id : target;
    if (!snowflake(id)) throw new RestFailure(0);
    const parent = id === target ? current : await this.api<RemoteChannel>(`/channels/${id}`);
    if (parent.guild_id !== guildId || parent.id !== id || !parentTypes.has(parent.type)) throw new RestFailure(0);
    return { guildId, target, channelId: id, channelName: parent.name };
  }

  async respond(id: string, token: string, content: string, components: unknown[], update: boolean) {
    if (!snowflake(id) || !/^[\w.-]+$/u.test(token)) throw new RestFailure(0);
    await this.api(`/interactions/${id}/${token}/callback`, {
      type: update ? 7 : 4,
      data: { content, components, allowed_mentions: noMentions, ...(update ? {} : { flags: 64 }) },
    }, false, false);
  }

  async bot(target: string, content: string, components?: unknown[], current?: () => boolean) {
    if (!snowflake(target)) throw new RestFailure(0);
    await this.api(`/channels/${target}/messages`, { content, allowed_mentions: noMentions, components, flags: 4 }, true, true, current);
  }

  private async presenter(channel: string, botId: string, current: () => boolean) {
    const hooks = await this.api<Hook[]>(`/channels/${channel}/webhooks`);
    const owned = (hook: Hook) => hook.type === 1 && hook.channel_id === channel && hook.user?.id === botId && hook.name === webhookName;
    const hook = hooks.find(owned) ?? await this.api<Hook>(`/channels/${channel}/webhooks`, { name: webhookName }, true, true, current);
    return owned(hook) && snowflake(hook.id) && /^[\w.-]+$/u.test(hook.token ?? '') ? hook : undefined;
  }

  async reply(to: DiscordDestination, botId: string, answer: string, current: () => boolean, worker?: string) {
    if (!current()) return;
    const text = sanitizeDiscordContent(answer.replaceAll(this.token, '[redacted]')
      .replace(/<think(?:ing)?>(?:(?!<\/think(?:ing)?>)[\s\S])*$/iu, '[internal-reasoning-omitted]'), 16_000).trim();
    if (!text) return;
    const name = worker ? sanitizeDiscordAgentDisplayName(worker).displayName : undefined;
    const channel = to.channelId;
    if (name && !this.hooks.has(channel)) {
      // Share concurrent discovery only. Webhooks can be moved or revoked between sends.
      const lookup = this.presenter(channel, botId, current).catch(() => undefined)
        .finally(() => { this.hooks.delete(channel); });
      this.hooks.set(channel, lookup);
    }
    let hook = name ? await this.hooks.get(channel) : undefined;
    const thread = to.target === channel ? '' : `&thread_id=${to.target}`;
    for (let offset = 0; offset < text.length && current();) {
      let end = Math.min(offset + 1850, text.length);
      if (/[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
      const content = text.slice(offset, end);
      offset = end;
      if (hook) {
        try {
          await this.api(`/webhooks/${hook.id}/${hook.token}?wait=true${thread}`, {
            content, username: name, allowed_mentions: noMentions, flags: 4,
          }, false, true, current);
          continue;
        } catch (error) {
          // A timeout can mean the remote write succeeded. Never duplicate an uncertain delivery.
          if (!(error instanceof RestFailure) || ![400, 401, 403, 404].includes(error.status)) throw error;
          hook = undefined;
        }
      }
      if (current()) await this.bot(to.target, name ? `**${name}**\n${content}` : content, undefined, current);
    }
  }
}

export type DiscordDispatch = (event: string, payload: unknown) => void;
export type DiscordSocketFactory = (url: string) => WebSocket;

/** One authenticated gateway stream per Host, with heartbeat watchdog and session resumption. */
export function connectDiscord(input: {
  token: string; botId: string; readAll: boolean; socket?: DiscordSocketFactory;
  status: (state: 'connecting' | 'connected' | 'error') => void; dispatch: DiscordDispatch;
}) {
  let ws: WebSocket | undefined;
  let stopped = false, failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sequence: number | null = null;
  let resume: { url: string; id: string } | undefined;
  function disconnect() {
    clearTimeout(timer);
    const previous = ws;
    ws = undefined;
    previous?.close(4000);
  }
  function retry(reset = false) {
    disconnect();
    if (stopped) return;
    if (reset) { resume = undefined; sequence = null; }
    input.status('connecting');
    timer = setTimeout(open, Math.min(60_000, 5_000 * 2 ** failures++) + Math.random() * 1000);
    timer.unref?.();
  }
  function open() {
    if (stopped) return;
    const address = (resume?.url ?? 'wss://gateway.discord.gg') + '/?v=10&encoding=json';
    let socket: WebSocket;
    try { socket = ws = input.socket ? input.socket(address) : new WebSocket(address); }
    catch { retry(); return; }
    let waiting = false, interval = 0, ready = false;
    const send = (op: number, d: unknown) => socket.send(JSON.stringify({ op, d }));
    const heartbeat = () => {
      if (socket !== ws) return;
      if (waiting || socket.readyState !== 1) { retry(); return; }
      waiting = true;
      send(1, sequence);
      timer = setTimeout(heartbeat, interval);
    };
    timer = setTimeout(() => retry(), 20_000);
    socket.onclose = event => {
      if (socket !== ws) return;
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(event.code)) {
        disconnect();
        input.status('error');
      } else retry([4007, 4009].includes(event.code));
    };
    socket.onerror = () => { if (socket === ws) retry(); };
    socket.onmessage = event => {
      if (socket !== ws) return;
      try {
        const { op, t, s, d } = JSON.parse(String(event.data));
        if (op === 10 && !interval) {
          interval = Number(d.heartbeat_interval);
          if (!Number.isFinite(interval) || interval < 1000) return retry();
          clearTimeout(timer);
          timer = setTimeout(heartbeat, interval * Math.random());
          if (resume && sequence !== null) send(6, { token: input.token, session_id: resume.id, seq: sequence });
          else send(2, {
            token: input.token, properties: { os: process.platform, browser: 'Extalia', device: 'Extalia' },
            intents: DISCORD_MINIMAL_INTENTS | (1 << 9) | (input.readAll ? DISCORD_MESSAGE_CONTENT_INTENT_BIT : 0),
          });
        } else if (op === 1) send(1, sequence);
        else if (op === 11) waiting = false;
        else if (op === 7 || op === 9) retry(op === 9 && !d);
        else if (op === 0) {
          if (typeof s === 'number') sequence = s;
          if (t === 'READY') {
            if (d.user.id !== input.botId || !/^wss:\/\/[\w.-]+\.discord\.gg$/u.test(d.resume_gateway_url)) return retry(true);
            resume = { url: d.resume_gateway_url, id: d.session_id };
          }
          if (t === 'READY' || (t === 'RESUMED' && resume)) {
            ready = true;
            failures = 0;
            input.status('connected');
          }
          if ((ready || resume) && (t === 'MESSAGE_CREATE' || t === 'INTERACTION_CREATE')) input.dispatch(t, d);
        }
      } catch { retry(); }
    };
  }
  open();
  return () => { stopped = true; disconnect(); };
}
