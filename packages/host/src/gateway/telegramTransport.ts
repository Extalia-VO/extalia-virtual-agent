import { setTimeout as delay } from 'node:timers/promises';
import type { TelegramOverview } from '@extalia/platform';
import {
  TelegramApiError, TelegramBotApi, formatTelegramText, isTelegramAnonymousAdmin, isTelegramForwardedMessage,
  type TelegramFetch, type TelegramMessage, type TelegramUpdate, type TelegramUser,
} from './telegram.js';

interface OwnerConfig { botId: string; botName: string; allowedUserIds: string[] }
export interface TelegramPrompt {
  chatId: string;
  title: string;
  kind: TelegramOverview['chats'][number]['kind'];
  actor: string;
  topic?: number;
  command: 'ask' | 'new' | 'help' | 'status' | 'start';
  text: string;
}

/** Private messages accept plain text. Groups require an explicit slash
 * command addressed to this bot, even when Telegram privacy mode is off. */
export function telegramPrompt(m: TelegramMessage | undefined, bot: OwnerConfig): TelegramPrompt | undefined {
  if (!m?.from || m.from.is_bot !== false || !Number.isSafeInteger(m.from.id) || !bot.allowedUserIds.includes(String(m.from.id))
    || !Number.isSafeInteger(m.chat?.id) || !m.chat.id || !['private', 'group', 'supergroup'].includes(m.chat.type)
    || isTelegramAnonymousAdmin(m) || isTelegramForwardedMessage(m) || 'via_bot' in m || 'business_connection_id' in m
    || typeof m.text !== 'string' || m.text.length > 8192 || !m.text.trim()) return;
  const direct = m.chat.type === 'private';
  if (direct ? m.chat.id !== m.from.id : m.chat.id > 0) return;
  const topic = m.is_topic_message ? m.message_thread_id : undefined;
  if (m.is_topic_message && (!Number.isSafeInteger(topic) || !topic || topic < 1)) return;
  const message = m.text.trim();
  const match = /^\/(ask|new|start|status|help)(?:@([a-z0-9_]+))?(?:\s+([\s\S]+))?$/iu.exec(message);
  if (!match && (!direct || message.startsWith('/'))) return;
  if ((!direct || match?.[2]) && match?.[2]?.toLowerCase() !== bot.botName.toLowerCase()) return;
  const command = (match?.[1]?.toLowerCase() ?? 'ask') as TelegramPrompt['command'];
  const text = match ? match[3]?.trim() ?? '' : message;
  if (command === 'new' && text) return;
  const title = (direct ? m.from.first_name : m.chat.title)?.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 128);
  return { chatId: String(m.chat.id), actor: String(m.from.id), title: title || String(m.chat.id),
    kind: direct ? 'private' : m.chat.is_forum ? 'forum' : 'group', topic, command, text };
}

export class TelegramTransport {
  private controller = new AbortController();
  private api: TelegramBotApi;
  constructor(private token: string, fetchImpl?: TelegramFetch) {
    if (!/^[1-9]\d{0,15}:[a-zA-Z0-9_-]{16,256}$/u.test(token)) throw new Error('Invalid Telegram bot credential.');
    this.api = new TelegramBotApi((url, init) => {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(url.endsWith('/getUpdates') ? 35_000 : 12_000)]);
      return fetchImpl ? fetchImpl(url, { ...init, signal }) : fetch(url, { ...init, signal, redirect: 'error' });
    });
  }

  close() { this.controller.abort(); }

  async verify() {
    const me = await this.api.call<TelegramUser>(this.token, 'getMe');
    if (!me?.is_bot || !Number.isSafeInteger(me.id) || String(me.id) !== this.token.split(':')[0]
      || !me.username || !/^[a-zA-Z0-9_]{3,64}$/u.test(me.username)) throw new Error('Invalid Telegram identity.');
    // Never delete or replace another application's webhook.
    const hook = await this.api.call<{ url: string }>(this.token, 'getWebhookInfo');
    if (hook?.url !== '') throw new TelegramApiError('permanent-blocked', 'Telegram webhook in use.', 409);
    return { botName: me.username, botId: String(me.id) };
  }

  async poll(offset: () => number, receive: (update: TelegramUpdate) => Promise<void>,
    status: (state: TelegramOverview['status']) => void) {
    const { signal } = this.controller;
    let backoff = 1;
    while (!signal.aborted) {
      try {
        const updates = await this.api.call<TelegramUpdate[]>(this.token, 'getUpdates', {
          timeout: 25, limit: 25, allowed_updates: ['message', 'my_chat_member'], offset: offset(),
        });
        if (signal.aborted) return;
        if (!Array.isArray(updates)) throw new Error('Invalid updates.');
        status('connected');
        for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
          if (signal.aborted) return;
          if (Number.isSafeInteger(update?.update_id) && update.update_id >= offset()) await receive(update);
        }
        backoff = 1;
        if (!updates.length) await delay(250, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TelegramApiError && [401, 403, 409].includes(error.httpStatus ?? 0)) {
          status(error.httpStatus === 409 ? 'conflict' : 'error');
          this.close();
          return;
        }
        status('retrying');
        const seconds = error instanceof TelegramApiError ? error.retryAfterSeconds ?? backoff : backoff;
        await delay(Math.min(seconds, 86400) * 1000, undefined, { signal }).catch(() => undefined);
        backoff = Math.min(backoff * 2, 60);
      }
    }
  }

  async send(to: TelegramPrompt, answer: string, current: () => boolean, worker?: string) {
    const clean = (s: string) => s.replaceAll(this.token, '[redacted]')
      .replace(/<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/giu, '[internal-reasoning-omitted]');
    const label = worker && formatTelegramText(clean(worker).replace(/[\p{Cc}\p{Cf}]/gu, ' '), { maxLength: 80 }).chunks[0];
    const { signal } = this.controller;
    for (const content of formatTelegramText(clean(answer), { maxLength: 3900 }).chunks) {
      if (!content.trim()) continue;
      for (let attempt = 0; ; attempt++) {
        if (!current() || signal.aborted) return;
        try {
          await this.api.call(this.token, 'sendMessage', {
            chat_id: to.chatId, message_thread_id: to.topic, text: label ? `[${label}]\n${content}` : content,
            link_preview_options: { is_disabled: true },
          });
          break;
        } catch (error) {
          // Retry a known 429 once, never a timeout with an ambiguous send result.
          if (attempt || !(error instanceof TelegramApiError) || !error.retryAfterSeconds || error.retryAfterSeconds > 60) throw error;
          await delay(error.retryAfterSeconds * 1000, undefined, { signal });
        }
      }
    }
  }
}
