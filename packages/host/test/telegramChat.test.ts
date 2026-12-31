import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgentHost, type AgentHostRuntime } from '../src/service.js';
import { formatTelegramText, type TelegramMessage, type TelegramUpdate } from '../src/gateway/telegram.js';
import { TelegramTransport, telegramPrompt } from '../src/gateway/telegramTransport.js';
import { useTempDirs } from './helpers.js';

const temp = useTempDirs();
const opened: AgentHostRuntime[] = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

const token = '88:' + 'synthetic-bot-credential';
const config = { enabled: true, botToken: token, allowedUserIds: ['99'] };
const bot = { botId: '88', botName: 'ExampleBot', allowedUserIds: ['99'] };
const ok = (result: unknown) => Response.json({ ok: true, result });

function event(update_id: number, text: string, topic = 42, fields: Partial<TelegramMessage> = {}): TelegramUpdate {
  return { update_id, message: {
    message_id: update_id, text, date: Math.floor(Date.now() / 1000), from: { id: 99, is_bot: false },
    chat: { id: -777, type: 'supergroup', is_forum: true, title: 'Sample' },
    is_topic_message: true, message_thread_id: topic, ...fields,
  } };
}

async function setup(workerCount = 0) {
  const root = await temp(), home = path.join(root, 'home'), project = path.join(root, 'sample');
  const data = path.join(root, 'data'), base = path.join(root, 'main');
  await Promise.all([home, project, base].map(dir => mkdir(dir)));
  const sent: { text: string; chat_id: string; message_thread_id?: number }[] = [];
  const requests: string[] = [];
  const offsets: number[] = [];
  let pull: ((updates: TelegramUpdate[]) => void) | undefined;
  const members = Array.from({ length: workerCount }, (_, i) => ({
    id: `reviewer-${i}`, role: 'Reviewer', name: `Example Reviewer ${i}`, models: ['worker-model'],
  }));
  const open = async () => {
    const result = await createAgentHost({
      kind: 'bridge', version: 'test', dataDirectory: data, importHome: home, homeDirectory: home,
      env: { EXTALIA_SECRET_STORE: 'file', PATH: '', HERMES_MANAGED_DIR: path.join(root, 'absent') },
      modelDiscovery: async () => ['lead-model', 'worker-model'],
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string; messages: { role: string; content: string }[] };
        requests.push(body.model);
        const worker = body.model === 'worker-model';
        const call = workerCount && !worker && !body.messages.some(msg => msg.role === 'tool');
        const delta = call ? { tool_calls: members.map((member, index) => ({
          index, id: 'call-' + index, function: { name: 'delegate_task', arguments: JSON.stringify({ member: member.id, task: 'Review this example.' }) },
        })) } : { content: worker ? 'Worker findings.' : 'Final answer.' };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } });
      },
      telegramFetch: async (url, init) => {
        if (url.endsWith('/getMe')) return ok({ id: 88, is_bot: true, username: bot.botName });
        if (url.endsWith('/getWebhookInfo')) return ok({ url: '' });
        const body = JSON.parse(String(init?.body));
        if (url.endsWith('/getUpdates')) {
          offsets.push(body.offset);
          return new Promise<Response>((resolve, reject) => {
            const abort = () => { pull = undefined; reject(new Error('Stopped')); };
            init?.signal?.addEventListener('abort', abort, { once: true });
            pull = updates => {
              init?.signal?.removeEventListener('abort', abort);
              pull = undefined;
              resolve(ok(updates));
            };
          });
        }
        if (!url.endsWith('/sendMessage')) throw new Error('Unexpected method');
        sent.push(body);
        return ok({ message_id: sent.length });
      },
    });
    opened.push(result);
    return result;
  };
  let runtime = await open();
  const state = await runtime.host.saveConnection({
    name: 'Router', preset: 'custom', api: 'openai-chat', baseUrl: 'https://example.com/v1', model: 'lead-model',
    credential: { kind: 'none' }, features: { memory: 'off', skills: 'off', history: true },
  });
  const connectionId = state.connections[0]!.id;
  const workspace = (await runtime.host.saveWorkspace({
    name: 'Projects', projectLocation: base, additionalProjectLocations: [project], connectionId, crossWorkspaceAccess: 'isolated',
    permissions: { fileWrite: 'ask', commands: 'ask' },
  })).workspaces[0]!;
  const profile = await runtime.host.saveOperatingProfile!({ name: 'Example team', defaults: {
    connectionId, ...(workerCount ? { team: { enabled: true, allowedModels: ['worker-model'], members } } : {}),
  } });
  const mapping = { chatId: '-777', workspaceId: workspace.id, projectLocation: workspace.additionalProjectLocations![0]!, operatingProfileId: profile.id };
  expect((await runtime.host.telegramOverview!()).configured).toBe(false);
  expect(offsets).toHaveLength(0);
  await expect(runtime.host.configureTelegram!({ ...config, allowedUserIds: [] })).rejects.toThrow();
  const view = await runtime.host.configureTelegram!(config);
  expect(JSON.stringify(view)).not.toContain(token);
  expect(view).toMatchObject({ status: 'connected', botName: bot.botName, chats: [] });
  const waitPoll = () => vi.waitFor(() => expect(pull).toBeDefined(), { timeout: 5000, interval: 10 });
  return {
    data, sent, requests, offsets, mapping, members, get host() { return runtime.host; },
    async send(...updates: TelegramUpdate[]) {
      await waitPoll();
      pull!(updates);
      await waitPoll();
    },
    async restart() {
      await runtime.close();
      runtime = await open();
      await waitPoll();
    },
    async wait(count: number) {
      await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(count), { timeout: 5000, interval: 20 });
      return sent[count - 1]!;
    },
  };
}

it('accepts only explicitly addressed trusted group messages and authentic direct chats', () => {
  const parse = (text: string, fields: Partial<TelegramMessage> = {}) => telegramPrompt(event(1, text, 42, fields).message, bot);
  for (const text of ['Hello', '/ask hello', '/ask@OtherBot hi', '/new@ExampleBot extra', '/unknown@ExampleBot']) {
    expect(parse(text)).toBeUndefined();
  }
  const prompt = '/ask@EXAMPLEBOT hello';
  expect(parse(prompt)).toMatchObject({ text: 'hello', command: 'ask', topic: 42 });
  expect(parse(prompt, { forward_origin: {} })).toBeUndefined();
  expect(parse(prompt, { sender_chat: { id: -777, type: 'group' } })).toBeUndefined();
  expect(parse(prompt, { from: { id: 99, is_bot: true } })).toBeUndefined();
  expect(parse(prompt, { from: { id: 100, is_bot: false } })).toBeUndefined();
  expect(parse(prompt, { message_thread_id: undefined })).toBeUndefined();
  expect(parse('hello', { chat: { type: 'private', id: 99 }, is_topic_message: false })).toMatchObject({ kind: 'private', text: 'hello' });
  expect(parse('hello', { chat: { type: 'private', id: 100 } })).toBeUndefined();
});

it('discovers addressed chats, shares the mapping across topics and resumes the correct history after restart', async () => {
  const h = await setup();
  await expect(h.host.mapTelegramChat!(h.mapping)).rejects.toThrow();
  await h.send(event(1, 'Ignored'), event(2, '/ask@ExampleBot ignored', 42, { date: 1 }), event(3, '/start@ExampleBot'));
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]!.text).not.toContain('Example team');
  expect(h.requests).toHaveLength(0);
  const view = await h.host.telegramOverview!();
  expect(view.chats).toMatchObject([{ id: '-777', title: 'Sample', kind: 'forum' }]);
  await expect(h.host.mapTelegramChat!({ ...h.mapping, projectLocation: '/outside' })).rejects.toThrow();
  await h.host.mapTelegramChat!(h.mapping);
  const ask = '/ask@ExampleBot review this';
  await h.send(event(4, ask), event(4, ask));
  expect(await h.wait(2)).toMatchObject({ chat_id: '-777', message_thread_id: 42, text: 'Final answer.' });
  await h.send(event(5, ask, 55));
  expect(await h.wait(3)).toMatchObject({ message_thread_id: 55 });
  const sessions = (await h.host.getState()).sessions;
  expect(sessions).toHaveLength(2);
  for (const item of sessions) expect(item).toMatchObject({ telegramOrigin: true, workspaceId: h.mapping.workspaceId,
    projectLocation: h.mapping.projectLocation, operatingProfile: { id: h.mapping.operatingProfileId } });
  await h.restart();
  expect(h.offsets.at(-1)).toBe(6);
  await h.send(event(5, ask), event(6, ask));
  await h.wait(4);
  expect(h.requests).toHaveLength(3);
  expect((await h.host.getState()).sessions.map(s => s.id).sort()).toEqual(sessions.map(s => s.id).sort());
  await h.send(event(7, '/new@ExampleBot'));
  await h.send(event(8, ask));
  await h.wait(6);
  expect((await h.host.getState()).sessions).toHaveLength(3);
  expect((await readFile(path.join(h.data, 'state', 'gateway.sqlite'))).includes(token)).toBe(false);
  await h.host.unmapTelegramChat!(h.mapping.chatId);
  await h.send(event(9, ask));
  expect(h.requests).toHaveLength(4);
  expect((await h.host.configureTelegram!({ enabled: false, allowedUserIds: [] })).status).toBe('disabled');
});

it('relays the actual worker name and supervisor answer into the requesting topic without a project', async () => {
  const h = await setup(1);
  await h.send(event(1, '/start@ExampleBot'));
  await h.host.mapTelegramChat!({ chatId: h.mapping.chatId, operatingProfileId: h.mapping.operatingProfileId });
  await h.send(event(2, '/ask@ExampleBot review this'));
  expect((await h.wait(2)).text).toContain(h.members[0]!.name);
  expect((await h.wait(3)).text).toBe('Final answer.');
  expect(h.sent.every(s => s.message_thread_id === 42)).toBe(true);
  expect((await h.host.getState()).sessions[0]).toMatchObject({ telegramOrigin: true, workspaceId: null });
});

it('refuses webhook takeover, never retries ambiguous sends and splits Unicode text safely', async () => {
  let sends = 0;
  const transport = new TelegramTransport(token, async url => {
    if (url.endsWith('/getMe')) return ok({ id: 88, is_bot: true, username: bot.botName });
    if (url.endsWith('/getWebhookInfo')) return ok({ url: 'https://example.com/webhook' });
    sends++;
    throw new Error(url);
  });
  await expect(transport.verify()).rejects.toMatchObject({ httpStatus: 409 });
  const prompt = telegramPrompt(event(1, '/ask@ExampleBot hi').message, bot)!;
  await expect(transport.send(prompt, 'Test', () => true)).rejects.toMatchObject({ classification: 'ambiguous-timeout' });
  expect(sends).toBe(1);
  const { chunks } = formatTelegramText('a'.repeat(63) + '✅🚀'.repeat(8), { maxLength: 65 });
  expect(chunks.every(chunk => chunk.length <= 65 && !/[\uD800-\uDBFF]$/u.test(chunk))).toBe(true);
  transport.close();
});

it('removes chat routes on bot kick and blocks revoked senders after access changes', async () => {
  const h = await setup();
  await h.send(event(1, '/start@ExampleBot'));
  await h.host.mapTelegramChat!(h.mapping);
  await h.send(event(2, '/ask@ExampleBot first check'));
  expect((await h.wait(2)).text).toBe('Final answer.');
  expect(h.requests).toHaveLength(1);
  await h.send({
    update_id: 3,
    my_chat_member: {
      chat: { id: -777, type: 'supergroup', is_forum: true, title: 'Sample' },
      from: { id: 99, is_bot: false },
      date: Math.floor(Date.now() / 1000),
      new_chat_member: { user: { id: 88, is_bot: true }, status: 'kicked' },
    },
  });
  expect((await h.host.telegramOverview!()).chats).toEqual([]);
  await h.send(event(4, '/ask@ExampleBot after kick'));
  expect((await h.wait(3)).text).toContain('Telegram');
  expect(h.requests).toHaveLength(1);
  await h.host.mapTelegramChat!(h.mapping);
  await h.host.configureTelegram!({ enabled: true, allowedUserIds: ['100'] });
  await h.send(event(5, '/ask@ExampleBot revoked sender'));
  expect(h.sent).toHaveLength(3);
  expect(h.requests).toHaveLength(1);
});
