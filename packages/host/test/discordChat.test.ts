import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgentHost, type AgentHostRuntime } from '../src/service.js';
import { connectDiscord, DiscordRest } from '../src/gateway/discordTransport.js';
import { useTempDirs } from './helpers.js';

const temp = useTempDirs();
const opened: AgentHostRuntime[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (opened.length) await opened.pop()!.close();
});

const token = 'synthetic-bot-credential';
const user = '99', bot = '88', guild = '77', channel = '66', thread = '55';
const parent = { guild_id: guild, id: channel, type: 0, name: '📁-sample', parent_id: '10' };
type Button = { custom_id: string; options?: { label: string; value: string; description?: string }[] };
interface Payload {
  username?: string; content: string; data?: Payload; flags?: number; type?: number;
  components?: { components: Button[] }[]; allowed_mentions?: { parse: string[] };
}

class Socket {
  readyState = 1;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  close = vi.fn();
  frames: { op: number; d: { intents?: number; seq?: number } }[] = [];
  send(value: string) { this.frames.push(JSON.parse(value)); }
  frame(op: number, d: unknown, t?: string, s?: number) { this.onmessage?.({ data: JSON.stringify({ op, t, s, d }) }); }
  ready() {
    this.frame(10, { heartbeat_interval: 45000 });
    this.frame(0, { user: { id: bot }, session_id: 'example', resume_gateway_url: 'wss://gateway.discord.gg' }, 'READY', 1);
  }
}

async function setup(workerCount = 0, hooks = true, echo = false) {
  const root = await temp(), home = path.join(root, 'home'), project = path.join(root, 'sample');
  const data = path.join(root, 'data'), base = path.join(root, 'main');
  await Promise.all([home, project, base].map(dir => mkdir(dir)));
  const sent: { route: string; body: Payload }[] = [];
  const requests: string[] = [];
  const sockets: Socket[] = [];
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
        const latest = body.messages.filter(item => item.role === 'user').at(-1)?.content;
        const answer = echo ? 'Reply ' + JSON.stringify(latest ?? '').match(/case-\d+/)?.[0] : 'Final answer.';
        const call = workerCount && !worker && !body.messages.some(msg => msg.role === 'tool');
        const delta = call ? { tool_calls: members.map((member, index) => ({
          index, id: 'call-' + index, function: { name: 'delegate_task', arguments: JSON.stringify({ member: member.id, task: 'Review this example.' }) },
        })) } : { content: worker ? 'Worker findings.' : answer };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } });
      },
      discordTransport: {
        socket: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; },
        fetch: async (url, init) => {
          const route = url.replace('https://discord.com/api/v10', '');
          if (route === '/users/@me') return Response.json({ id: bot, username: 'Example', bot: true });
          if (route.startsWith('/users/@me/guilds')) return Response.json([{ id: guild, name: 'Example server' }]);
          if (route === `/guilds/${guild}/channels`) return Response.json([
            { id: '10', type: 4, name: 'Projects' }, parent, { id: '11', type: 2, name: 'Voice' },
          ]);
          if (route === `/channels/${channel}`) return Response.json(parent);
          if (route === `/channels/${thread}`) return Response.json({ id: thread, type: 11, guild_id: guild, parent_id: channel });
          if (route === `/channels/${channel}/webhooks`) {
            if (!hooks) return new Response(null, { status: 403 });
            return Response.json(init?.method === 'GET' ? [] : {
              type: 1, id: '42', channel_id: channel, name: 'Extalia Agent Presenter', user: { id: bot }, token: 'synthetic',
            });
          }
          if (route.startsWith('/webhooks/') || route.startsWith('/interactions/')) expect(new Headers(init?.headers).has('authorization')).toBe(false);
          sent.push({ route, body: JSON.parse(String(init?.body)) });
          return Response.json({ id: '100' });
        },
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
  const mapping = { guildId: guild, channelId: channel, workspaceId: workspace.id, projectLocation: workspace.additionalProjectLocations![0]!, operatingProfileId: profile.id };
  expect((await runtime.host.discordOverview!()).configured).toBe(false);
  expect(sockets).toHaveLength(0);
  await runtime.host.configureDiscord!({ enabled: true, botToken: token, allowedUserIds: [user] });
  sockets.at(-1)!.ready();
  const send = (id: string, target = thread, data = {}) => sockets.at(-1)!.frame(0, {
    id, channel_id: target, guild_id: guild, author: { id: user }, content: `<@${bot}> Review this example${echo ? ' case-' + id : ''}`, type: 0, ...data,
  }, 'MESSAGE_CREATE');
  return {
    data, sent, requests, sockets, send, mapping, members, get host() { return runtime.host; },
    restart: async () => {
      await runtime.close();
      runtime = await open();
      await vi.waitFor(() => expect(sockets.length).toBe(2));
      sockets.at(-1)!.ready();
    },
    async wait(count: number) {
      await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(count), { timeout: 5000, interval: 20 });
      return sent[count - 1]!.body;
    },
  };
}

it('discovers categories, rejects unregistered roots, isolates each thread and resumes only its own binding after restart', async () => {
  const h = await setup(0, true, true);
  expect(await h.host.discordChannels!(guild)).toEqual([{ id: channel, name: parent.name, category: 'Projects', categoryId: '10' }]);
  await expect(h.host.mapDiscordChannel!({ ...h.mapping, projectLocation: '/outside' })).rejects.toThrow();
  await expect(h.host.mapDiscordChannel!({ ...h.mapping, channelId: thread })).rejects.toThrow();
  const settings = await h.host.mapDiscordChannel!(h.mapping);
  expect(settings.status).toBe('connected');
  expect(JSON.stringify(settings)).not.toContain(token);
  h.send('100', thread, { author: { id: '500' } });
  h.send('101', thread, { webhook_id: '44' });
  h.send('102', thread, { content: 'No mention' });
  h.send('103');
  h.send('103');
  expect((await h.wait(1)).content).toBe('Reply case-103');
  expect(h.requests).toEqual(['lead-model']);
  h.send('104', channel);
  expect((await h.wait(2)).content).toBe('Reply case-104');
  expect(h.requests).toEqual(['lead-model', 'lead-model']);
  expect(h.sent.map(s => s.route)).toEqual([`/channels/${thread}/messages`, `/channels/${channel}/messages`]);
  const sessions = (await h.host.getState()).sessions;
  expect(sessions).toHaveLength(2);
  expect(sessions.every(session => !session.running)).toBe(true);
  for (const item of sessions) expect(item).toMatchObject({ discordOrigin: true, workspaceId: h.mapping.workspaceId,
    projectLocation: h.mapping.projectLocation, operatingProfile: { id: h.mapping.operatingProfileId } });
  await h.restart();
  h.send('103');
  h.send('105');
  expect((await h.wait(3)).content).toBe('Reply case-105');
  expect(h.requests).toHaveLength(3);
  expect((await h.host.getState()).sessions.map(s => s.id).sort()).toEqual(sessions.map(s => s.id).sort());
  const db = await readFile(path.join(h.data, 'state', 'gateway.sqlite'));
  expect(db.includes(token)).toBe(false);
  await h.host.unmapDiscordChannel!(guild, channel);
  h.send('106');
  expect((await h.wait(4)).components).toBeDefined();
  await h.host.configureDiscord!({ enabled: false, allowedUserIds: [] });
  expect(h.sockets.at(-1)!.close).toHaveBeenCalled();
});

it('rolls back batch conflicts and leaves existing channels untouched', async () => {
  const h = await setup();
  const assign = (rows: typeof h.mapping[]) => h.host.assignDiscordChannels!(rows);
  await expect(assign([h.mapping, h.mapping])).rejects.toThrow();
  await expect(assign([h.mapping, { ...h.mapping, guildId: '112' }])).rejects.toThrow();
  await expect(assign([h.mapping, { ...h.mapping, channelId: thread }])).rejects.toThrow();
  expect((await h.host.discordOverview!()).mappings).toEqual([]);
  expect((await assign([h.mapping])).mappings).toEqual([h.mapping]);
  await expect(assign([h.mapping])).rejects.toThrow();
  expect((await h.host.discordOverview!()).mappings).toEqual([h.mapping]);
});

it('runs channel commands without inference and resets just the current thread', async () => {
  const h = await setup();
  await h.host.mapDiscordChannel!(h.mapping);
  h.send('110', thread, { content: `<@${bot}> !help` });
  expect((await h.wait(1)).content).toContain('!new');
  h.send('111', thread, { content: `<@${bot}> !team` });
  expect((await h.wait(2)).components).toBeDefined();
  expect(h.requests).toHaveLength(0);
  h.send('112');
  await h.wait(3);
  h.send('113', channel);
  await h.wait(4);
  h.send('114', thread, { content: `<@${bot}> !new` });
  expect((await h.wait(5)).content).toContain('next prompt');
  h.send('115', channel);
  await h.wait(6);
  expect((await h.host.getState()).sessions).toHaveLength(2);
  h.send('116');
  await h.wait(7);
  expect((await h.host.getState()).sessions).toHaveLength(3);
  expect(h.requests).toHaveLength(4);
});

it('prompts privately for profile, workspace and suggested folder and runs the held prompt only after owner confirmation', async () => {
  const h = await setup();
  h.send('200');
  const invite = await h.wait(1);
  expect(JSON.stringify(invite)).not.toContain('Example team');
  const click = (body: Payload, index?: number, actor = user) => {
    const control = body.components![0]!.components[0]!;
    h.sockets[0]!.frame(0, { id: '300', type: 3, token: 'synthetic', guild_id: guild, channel_id: thread,
      member: { user: { id: actor } }, data: { custom_id: control.custom_id, values: index === undefined ? undefined : [String(index)] },
    }, 'INTERACTION_CREATE');
  };
  click(invite, undefined, '500');
  expect((await h.wait(2)).data?.content).toContain('unavailable');
  click(invite);
  const profiles = (await h.wait(3)).data!;
  expect(profiles.flags).toBe(64);
  expect(JSON.stringify(profiles)).toContain('Example team');
  click(profiles, 0);
  const workspaces = (await h.wait(4)).data!;
  expect(JSON.stringify(workspaces)).toContain('Suggested');
  click(workspaces, 1);
  const projects = (await h.wait(5)).data!;
  expect(projects.components![0]!.components[0]!.options![2]).toMatchObject({ label: 'sample', description: 'Suggested by the channel name' });
  click(projects, 2);
  const confirm = (await h.wait(6)).data!;
  expect(h.requests).toHaveLength(0);
  click(confirm);
  await h.wait(8);
  expect(h.requests).toHaveLength(1);
  expect((await h.host.discordOverview!()).mappings).toEqual([h.mapping]);
  expect(h.sent.at(-1)?.body.content).toBe('Final answer.');
});

it('publishes five actual worker results in the thread using the session names, then the bot reply, with no local chat echo', async () => {
  const h = await setup(5);
  await h.host.mapDiscordChannel!(h.mapping);
  h.send('300');
  await h.wait(6);
  const session = (await h.host.getState()).sessions[0]!;
  expect(h.sent.slice(0, 5).map(s => s.body.username).sort()).toEqual((await h.host.getSessionTeam(session.id))!.members.map(m => m.name).sort());
  expect(h.sent.slice(0, 5).every(s => s.route === `/webhooks/42/synthetic?wait=true&thread_id=${thread}` && s.body.content === 'Worker findings.')).toBe(true);
  expect(h.sent[5]!.body.content).toBe('Final answer.');
  await vi.waitFor(async () => expect((await h.host.getState()).sessions[0]?.running).toBe(false));
  await h.host.sendPrompt(session.id, 'Local conversation.');
  await vi.waitFor(async () => expect((await h.host.getState()).sessions[0]?.running).toBe(false));
  expect(h.sent).toHaveLength(6);
});

it('allows a no-project channel and labels real workers when webhooks are forbidden', async () => {
  const h = await setup(1, false);
  const { guildId, channelId, operatingProfileId } = h.mapping;
  await h.host.mapDiscordChannel!({ guildId, channelId, operatingProfileId });
  h.send('400', channel);
  const first = await h.wait(1);
  expect(first.content).toContain('**Example Reviewer 0**');
  await h.wait(2);
  expect((await h.host.getState()).sessions[0]?.workspaceId).toBeNull();
});

it('scopes output to completed, sanitized replies and splits long messages safely', async () => {
  const messages: Payload[] = [];
  const rest = new DiscordRest(token, async (_url, init) => {
    messages.push(JSON.parse(String(init?.body)));
    return Response.json({ id: '100' });
  });
  await rest.reply({ target: thread, channelId: channel, guildId: guild, channelName: 'Project' }, bot,
    `<think>omitted</think> ${token} @everyone ${'a'.repeat(2090)}`, () => true);
  expect(messages).toHaveLength(2);
  expect(messages.every(m => m.allowed_mentions?.parse.length === 0 && m.content.length <= 2000)).toBe(true);
  expect(JSON.stringify(messages)).not.toContain(token);
  expect(JSON.stringify(messages)).not.toContain('<think>');
});

it('uses non-privileged mentions by default, resumes on disconnect and stops on disallowed intents', () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [], status = vi.fn();
  const stop = connectDiscord({ token, botId: bot, readAll: false, status, dispatch: vi.fn(),
    socket: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; } });
  sockets[0]!.ready();
  expect(sockets[0]!.frames[0]).toMatchObject({ op: 2, d: { intents: 513 } });
  sockets[0]!.onclose?.({ code: 1006 });
  vi.advanceTimersByTime(6500);
  sockets[1]!.frame(10, { heartbeat_interval: 45000 });
  expect(sockets[1]!.frames[0]).toMatchObject({ op: 6, d: { seq: 1 } });
  sockets[1]!.onclose?.({ code: 4014 });
  expect(status).toHaveBeenLastCalledWith('error');
  vi.advanceTimersByTime(60_000);
  expect(sockets).toHaveLength(2);
  stop();
});

it('asks again when a profile disappears and never falls back to the most recent session', async () => {
  const h = await setup();
  await h.host.mapDiscordChannel!(h.mapping);
  h.send('700');
  await h.wait(1);
  await vi.waitFor(async () => expect((await h.host.getState()).sessions[0]?.running).toBe(false));
  await h.host.saveOperatingProfile!({ name: 'Replacement', defaults: {} });
  await h.host.deleteOperatingProfile!(h.mapping.operatingProfileId, 1);
  h.send('701');
  expect((await h.wait(2)).components).toBeDefined();
  expect(h.requests).toHaveLength(1);
});

it('does not post after unmapping during a rate-limit retry or fall back after uncertain delivery', async () => {
  let current = true;
  const limited = vi.fn(async () => {
    current = false;
    return Response.json({ retry_after: 0.01 }, { status: 429 });
  });
  const to = { target: thread, channelId: channel, guildId: guild, channelName: 'Example' };
  await expect(new DiscordRest(token, limited).reply(to, bot, 'Result', () => current)).rejects.toThrow();
  expect(limited).toHaveBeenCalledTimes(1);
  const uncertain = vi.fn(async (url: string) => {
    if (url.endsWith('/webhooks')) return Response.json([{
      type: 1, channel_id: channel, id: '42', token: 'synthetic', user: { id: bot }, name: 'Extalia Agent Presenter',
    }]);
    throw new Error('Unknown delivery outcome');
  });
  await expect(new DiscordRest(token, uncertain).reply(to, bot, 'Result', () => true, 'Example Worker')).rejects.toThrow();
  expect(uncertain).toHaveBeenCalledTimes(2);
});

it('uses the host language for the Discord picker and ignores untrusted ordinary messages in message-content mode', async () => {
  const h = await setup();
  await h.host.saveProfile({ preferences: { language: 'id' } });
  await h.host.configureDiscord!({ enabled: true, allowedUserIds: [user], readAllMessages: true });
  h.sockets.at(-1)!.ready();
  expect(h.sockets.at(-1)!.frames[0]?.d.intents).toBe(513 | (1 << 15));
  h.send('901', channel, { content: 'First', author: { id: '10' } });
  h.send('902', thread, { content: 'Second' });
  expect((await h.wait(1)).content).toContain('Tim Extalia');
  expect(h.sent[0]!.route).toBe(`/channels/${thread}/messages`);
  expect(h.requests).toHaveLength(0);
});

it('ignores system messages, retires superseded picker prompts permanently and isolates sessions after remapping', async () => {
  const h = await setup(0, true, true);
  h.send('910', thread, { author: { id: user, system: true } });
  h.send('911', thread);
  const invite = await h.wait(1);
  expect(h.sent).toHaveLength(1);
  const customId = invite.components![0]!.components[0]!.custom_id;
  const click = (actor = user, isBot = false) => h.sockets[0]!.frame(0, {
    id: '912', type: 3, token: 'synthetic', guild_id: guild, channel_id: thread,
    member: { user: { id: actor, ...(isBot ? { bot: true } : {}) } }, data: { custom_id: customId },
  }, 'INTERACTION_CREATE');
  click(user, true);
  expect((await h.wait(2)).data?.content).toContain('unavailable');
  await h.host.mapDiscordChannel!(h.mapping);
  click(user);
  expect((await h.wait(3)).data?.content).toContain('unavailable');
  await h.host.unmapDiscordChannel!(guild, channel);
  click(user);
  expect((await h.wait(4)).data?.content).toContain('unavailable');
  await h.host.mapDiscordChannel!(h.mapping);
  h.send('913', thread);
  expect((await h.wait(5)).content).toBe('Reply case-913');
  const firstSessionId = (await h.host.getState()).sessions[0]!.id;
  const secondProfile = await h.host.saveOperatingProfile!({ name: 'Second team', defaults: {} });
  await h.host.mapDiscordChannel!({ ...h.mapping, operatingProfileId: secondProfile.id });
  h.send('914', thread);
  expect((await h.wait(6)).content).toBe('Reply case-914');
  const sessions = (await h.host.getState()).sessions;
  expect(sessions).toHaveLength(2);
  expect(sessions.map(s => s.id)).toContain(firstSessionId);
  expect(sessions.find(s => s.id !== firstSessionId)?.operatingProfile?.id).toBe(secondProfile.id);
});
