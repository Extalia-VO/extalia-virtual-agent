import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DISCORD_LIVE_FULL_INTENTS,
  DISCORD_LIVE_MINIMAL_INTENTS,
  DiscordLiveConnectorRunner,
  GatewayHostBridge,
  HostGatewaySecretStore,
  type DiscordWebSocketLike,
} from '../src/gateway/index.js';
import type { EventBody } from '@extalia/protocol';
import { MemorySecretStore } from '../src/secrets.js';
import { createAgentHost, type AgentHostRuntime } from '../src/service.js';

const pause = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

class FakeDiscordWebSocket implements DiscordWebSocketLike {
  readyState = 1;
  readonly sentFrames: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(public readonly url: string) {}

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sentFrames.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  emitServerHello(intervalMs = 45_000): void {
    this.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: intervalMs } }) });
  }

  emitServerDispatch(t: string, d: Record<string, unknown>, s = 1): void {
    this.emit('message', { data: JSON.stringify({ op: 0, t, s, d }) });
  }

  emitServerClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  private emit(type: 'open' | 'message' | 'close' | 'error', event: unknown): void {
    const prop = `on${type}` as const;
    this[prop]?.(event);
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

const tempDirs: string[] = [];
const runtimes: AgentHostRuntime[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (runtimes.length) {
    await runtimes.pop()!.close();
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await pause(20);
  }
  throw new Error('Timed out waiting for condition.');
}

describe('DiscordLiveManager & Host Discord Gateway runtime', () => {
  it('maps opaque secretRefs safely in HostGatewaySecretStore without storing raw secrets', async () => {
    const mem = new MemorySecretStore();
    const gwSecrets = new HostGatewaySecretStore(mem);

    expect(HostGatewaySecretStore.toKey('keychain:extalia-gateway-discord-1')).toBe('keychain:extalia-gateway-discord-1');
    expect(HostGatewaySecretStore.toKey('keychain://extalia/gateway/discord/wh-1')).toMatch(/^gw-ref:[a-f0-9]{32}$/);

    await gwSecrets.put('keychain:extalia-gateway-discord-1', 'mock-discord-bot-token-value');
    expect(await gwSecrets.has('keychain:extalia-gateway-discord-1')).toBe(true);
    expect(await gwSecrets.get('keychain:extalia-gateway-discord-1')).toBe('mock-discord-bot-token-value');

    await gwSecrets.delete('keychain:extalia-gateway-discord-1');
    expect(await gwSecrets.has('keychain:extalia-gateway-discord-1')).toBe(false);
  });

  it('connects live WS, detects #general, handles inbound message + reply, slash commands, and intent fallback without leaking tokens', async () => {
    const root = await makeTempDir('extalia-dc-live-');
    const projectDir = path.join(root, 'project-alpha');
    const homeDir = path.join(root, 'home');
    const extaliaHome = path.join(root, 'extalia-home');
    await mkdir(projectDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const sockets: FakeDiscordWebSocket[] = [];
    const discordRestCalls: Array<{ method: string; url: string; body?: unknown; id?: string }> = [];
    let postedMessageSeq = 0;

    const syntheticBotToken = 'mock-discord-bot-token-secret-xyz';
    const runtime = await createAgentHost({
      kind: 'bridge',
      version: '0.0.0-test',
      homeDirectory: homeDir,
      importHome: homeDir,
      observationIntervalMs: 60_000,
      env: {
        EXTALIA_HOME: extaliaHome,
        EXTALIA_SECRET_STORE: 'memory',
        EXTALIA_HERMES_BIN: path.join(root, 'not-installed'),
      },
      discordGateway: {
        webSocketFactory: url => {
          const ws = new FakeDiscordWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      },
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;

        if (url.startsWith('https://discord.com/api/v10')) {
          discordRestCalls.push({ method, url, body: parsedBody });
          if (url.endsWith('/gateway/bot')) {
            return Response.json({ url: 'wss://gateway.discord.gg' });
          }
          if (url.endsWith('/users/@me')) {
            return Response.json({ id: 'bot-user-99', username: 'extalia-bot', discriminator: '0' });
          }
          if (url.endsWith('/oauth2/applications/@me')) {
            return Response.json({ id: 'app-demo-99' });
          }
          if (url.includes('/messages')) {
            postedMessageSeq += 1;
            const id = `discord-msg-${postedMessageSeq}`;
            discordRestCalls.at(-1)!.id = id;
            return Response.json({ id });
          }
          if (url.includes('/webhooks/app-demo-99/')) {
            postedMessageSeq += 1;
            return Response.json({ id: `discord-followup-${postedMessageSeq}` });
          }
          if (url.endsWith('/typing') || url.includes('/commands') || url.includes('/callback')) {
            return Response.json({});
          }
          return Response.json({});
        }

        // Mock OpenAI-compatible model endpoint
        return Response.json({
          model: 'mock-agent',
          choices: [{ message: { content: 'Halo dari agen Extalia di #general!' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 12 },
        });
      },
    });
    runtimes.push(runtime);

    const connState = await runtime.host.saveConnection({
      name: 'Mock Provider',
      preset: 'custom',
      api: 'openai-chat',
      baseUrl: 'https://api.example.com/v1',
      model: 'mock-agent',
      credential: { kind: 'none' },
      features: { memory: 'off', skills: 'off', history: true },
      orchestration: { enabled: false, maxDelegations: 0, tiers: {} },
    });
    const wsState = await runtime.host.saveWorkspace({
      name: 'Workspace Alpha',
      projectLocation: projectDir,
      connectionId: connState.connections[0]!.id,
      permissions: { fileWrite: 'ask', commands: 'ask' },
    });
    const workspace = wsState.workspaces[0]!;

    // 1. Save Discord connector + Bot Token stored in SecretStore
    const overviewAfterSave = await runtime.host.saveGatewayConnector!({
      id: 'conn-dc-live',
      provider: 'discord',
      providerAccountId: 'guild-demo-001',
      secretRef: 'keychain:extalia-gateway-discord-1',
      status: 'connected',
    }, syntheticBotToken);

    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0]!;
    expect(overviewAfterSave.connectors[0]!.credentialStored).toBe(true);
    expect(JSON.stringify(overviewAfterSave)).not.toContain(syntheticBotToken);

    // 2. Handshake HELLO -> IDENTIFY (full intents) -> READY -> GUILD_CREATE (#general)
    ws1.emitServerHello();
    await waitFor(() => ws1.sentFrames.some(f => f.op === 2));
    const identify1 = ws1.sentFrames.find(f => f.op === 2)!;
    expect((identify1.d as { intents: number }).intents).toBe(DISCORD_LIVE_FULL_INTENTS);

    ws1.emitServerDispatch('READY', {
      session_id: 'ws-sess-1',
      resume_gateway_url: 'wss://gateway.discord.gg',
      user: { id: 'bot-user-99', username: 'extalia-bot' },
      application: { id: 'app-demo-99' },
      guilds: [{ id: 'guild-demo-001' }],
    }, 1);

    ws1.emitServerDispatch('GUILD_CREATE', {
      id: 'guild-demo-001',
      name: 'Extalia Test Server',
      channels: [
        { id: 'channel-general-001', name: 'general', type: 0 },
        { id: 'channel-voice-001', name: 'Voice', type: 2 },
      ],
    }, 2);

    await waitFor(() => discordRestCalls.some(c => c.url.includes('/guilds/guild-demo-001/commands')));
    const overviewReady = await runtime.host.gatewayOverview!();
    const dcConn = overviewReady.connectors.find(c => c.id === 'conn-dc-live')!;
    expect(dcConn.liveState?.state).toBe('connected');
    expect(dcConn.liveState?.botTag).toBe('extalia-bot');
    expect(dcConn.liveState?.guilds?.[0]?.channels).toEqual([
      { id: 'channel-general-001', name: 'general' },
    ]);

    // 3. Link user + bind #general route
    const challenge = await runtime.host.issueGatewayLinkChallenge!({ connectorId: 'conn-dc-live' });
    await runtime.host.confirmGatewayPrincipalLink!({
      challengeId: challenge.challengeId,
      providerAccountId: 'guild-demo-001',
      externalActorId: 'discord-user-101',
      permissionBands: ['read_status', 'view_reports', 'submit_prompt'],
    });
    await runtime.host.saveGatewayRoute!({
      connectorId: 'conn-dc-live',
      providerAccountId: 'guild-demo-001',
      channelId: 'channel-general-001',
      workspaceId: workspace.id,
      mode: 'reuse-pinned',
      audience: 'private',
      inboundEnabled: true,
      outboundEnabled: true,
    });

    // 4. Fail-closed: unbound channel & unlinked user & bot echo must NOT trigger replies
    const countBeforeRejected = discordRestCalls.filter(c => c.url.includes('/messages')).length;
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-unbound-1',
      guild_id: 'guild-demo-001',
      channel_id: 'channel-other-999',
      author: { id: 'discord-user-101', bot: false },
      content: 'hello unbound',
    }, 3);
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-unlinked-1',
      guild_id: 'guild-demo-001',
      channel_id: 'channel-general-001',
      author: { id: 'discord-stranger-404', bot: false },
      content: 'hello stranger',
    }, 4);
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-bot-echo-1',
      guild_id: 'guild-demo-001',
      channel_id: 'channel-general-001',
      author: { id: 'bot-user-99', bot: true },
      content: 'echo',
    }, 5);
    await pause(80);
    expect(discordRestCalls.filter(c => c.url.includes('/messages')).length).toBe(countBeforeRejected);

    // 5. Linked user sends message in #general -> agent replies in #general!
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-general-1',
      guild_id: 'guild-demo-001',
      channel_id: 'channel-general-001',
      author: { id: 'discord-user-101', bot: false },
      content: 'cek status repo',
    }, 6);

    await waitFor(() =>
      discordRestCalls.some(
        c => c.method === 'POST'
          && c.url.endsWith('/channels/channel-general-001/messages')
          && String((c.body as { content?: string })?.content ?? '').includes('Halo dari agen Extalia di #general!'),
      ),
    );

    const botMsgCall = discordRestCalls.find(
      c => c.method === 'POST'
        && c.url.endsWith('/channels/channel-general-001/messages')
        && String((c.body as { content?: string })?.content ?? '').includes('Halo dari agen Extalia di #general!'),
    )!;
    expect(botMsgCall).toBeDefined();
    await waitFor(() => !runtime.isBusy());
    await pause(30);

    // 5b. Reply to the bot's message in #general -> routes to the same session and replies again
    // Count agent replies only: live progress also posts (and then edits) its own message in the channel.
    const beforeReplyPostCount = discordRestCalls.filter(
      c => c.method === 'POST'
        && c.url.endsWith('/channels/channel-general-001/messages')
        && String((c.body as { content?: string })?.content ?? '').includes('Halo dari agen Extalia di #general!'),
    ).length;
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-general-reply-1',
      guild_id: 'guild-demo-001',
      channel_id: 'channel-general-001',
      author: { id: 'discord-user-101', bot: false },
      content: 'lanjutkan pengecekan',
      // Reply to the agent's answer. The first channel message is now the live progress message.
      message_reference: { message_id: botMsgCall.id! },
    }, 7);

    await waitFor(() =>
      discordRestCalls.filter(
        c => c.method === 'POST'
          && c.url.endsWith('/channels/channel-general-001/messages')
          && String((c.body as { content?: string })?.content ?? '').includes('Halo dari agen Extalia di #general!'),
      ).length > beforeReplyPostCount,
    );
    await waitFor(() => !runtime.isBusy());
    await pause(30);

    // 6. Slash command /extalia help & /extalia ask
    ws1.emitServerDispatch('INTERACTION_CREATE', {
      id: 'ix-help-1',
      type: 2,
      application_id: 'app-demo-99',
      token: 'ix-tok-help-1',
      guild_id: 'guild-demo-001',
      channel_id: 'channel-general-001',
      member: { user: { id: 'discord-user-101', username: 'dev', bot: false } },
      data: { name: 'extalia', options: [{ name: 'help' }] },
    }, 8);

    await waitFor(() =>
      discordRestCalls.some(c => c.url.includes('/interactions/ix-help-1/ix-tok-help-1/callback'))
      && discordRestCalls.some(c => c.url.includes('/webhooks/app-demo-99/ix-tok-help-1')),
    );
    const helpFollowup = discordRestCalls.find(c => c.url.includes('/webhooks/app-demo-99/ix-tok-help-1'))!;
    expect((helpFollowup.body as { content: string }).content).toContain('discord-user-101');

    const beforeAskPostCount = discordRestCalls.filter(
      c => c.method === 'POST'
        && c.url.endsWith('/channels/channel-general-001/messages')
        && String((c.body as { content?: string })?.content ?? '').includes('Halo dari agen Extalia di #general!'),
    ).length;
    ws1.emitServerDispatch('INTERACTION_CREATE', {
      id: 'ix-ask-1',
      type: 2,
      application_id: 'app-demo-99',
      token: 'ix-tok-ask-1',
      guild_id: 'guild-demo-001',
      channel_id: 'channel-general-001',
      member: { user: { id: 'discord-user-101', username: 'dev', bot: false } },
      data: {
        name: 'extalia',
        options: [{ name: 'ask', options: [{ name: 'prompt', value: 'ringkas perubahan terbaru' }] }],
      },
    }, 9);

    await waitFor(() =>
      discordRestCalls.some(c => c.url.includes('/webhooks/app-demo-99/ix-tok-ask-1'))
      && discordRestCalls.filter(
        c => c.method === 'POST'
          && c.url.endsWith('/channels/channel-general-001/messages')
          && String((c.body as { content?: string })?.content ?? '').includes('Halo dari agen Extalia di #general!'),
      ).length > beforeAskPostCount,
    );

    // 7. Close code 4014 -> automatic fallback to minimal intents
    ws1.emitServerClose(4014, 'Disallowed intent(s)');
    await waitFor(() => sockets.length === 2);
    const ws2 = sockets[1]!;
    ws2.emitServerHello();
    await waitFor(() => ws2.sentFrames.some(f => f.op === 2));
    const identify2 = ws2.sentFrames.find(f => f.op === 2)!;
    expect((identify2.d as { intents: number }).intents).toBe(DISCORD_LIVE_MINIMAL_INTENTS);

    ws2.emitServerDispatch('READY', {
      session_id: 'ws-sess-2',
      resume_gateway_url: 'wss://gateway.discord.gg',
      user: { id: 'bot-user-99', username: 'extalia-bot' },
      application: { id: 'app-demo-99' },
    }, 1);
    await waitFor(async () => (await runtime.host.gatewayOverview!()).connectors[0]?.liveState?.intentsMode === 'minimal');

    // 8. Close code 4004 -> error state without reconnect loop
    ws2.emitServerClose(4004, 'Authentication failed');
    await pause(50);
    expect(sockets).toHaveLength(2);
    const errorOverview = await runtime.host.gatewayOverview!();
    expect(errorOverview.connectors[0]?.liveState?.state).toBe('error');

    // 9. Host RPC testGatewayConnector & reconnectGatewayConnector recover connection
    const testProbe = await runtime.host.testGatewayConnector!('conn-dc-live');
    expect(testProbe.ok).toBe(true);
    expect(testProbe.provider).toBe('discord');
    expect(testProbe.identity).toBe('extalia-bot');
    await waitFor(() => sockets.length === 3);

    const reconnectedOverview = await runtime.host.reconnectGatewayConnector!('conn-dc-live');
    expect(reconnectedOverview.connectors[0]?.id).toBe('conn-dc-live');
    await waitFor(() => sockets.length === 4);

    // Verify raw bot token is not persisted in gateway.sqlite
    const dbBytes = await readFile(path.join(extaliaHome, 'state', 'gateway.sqlite'));
    expect(dbBytes.includes(syntheticBotToken)).toBe(false);
  });

  it('forwards orchestration subagent participation and approval.requested notices to #general', async () => {
    const dir = await makeTempDir('extalia-dc-orch-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-orch']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-dc-orch', 'mock-discord-orch-token');
      bridge.saveConnector({
        id: 'conn-orch',
        provider: 'discord',
        providerAccountId: 'guild-orch-1',
        secretRef: 'keychain:extalia-dc-orch',
        status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-orch',
        providerAccountId: 'guild-orch-1',
        channelId: 'channel-general-orch',
        workspaceId: 'ws-orch',
        mode: 'reuse-pinned',
        audience: 'private',
        registeredWorkspaceIds: new Set(['ws-orch']),
        now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: route.id,
        routeRevision: route.policyRevision,
        channelId: 'channel-general-orch',
        sessionId: 'sess-orch-1',
        registeredWorkspaceIds: new Set(['ws-orch']),
        now: '2026-11-30T10:00:00.000Z',
      });

      const posted: string[] = [];
      let socket!: FakeDiscordWebSocket;
      const runner = new DiscordLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-orch')!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-orch']) },
        now: () => '2026-11-30T10:00:01.000Z',
        hostId: 'test-host',
        webSocketFactory: url => {
          socket = new FakeDiscordWebSocket(url);
          return socket;
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://gateway.discord.gg' });
          if (url.endsWith('/users/@me')) return Response.json({ id: 'bot-orch', username: 'orch_bot' });
          if (url.endsWith('/oauth2/applications/@me')) return Response.json({ id: 'app-orch' });
          if (url.includes('/messages')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
            posted.push(body.content ?? '');
            return Response.json({ id: `m-${posted.length}` });
          }
          return Response.json({});
        },
      });

      await runner.start();
      socket.emitServerHello();
      socket.emitServerDispatch('READY', {
        session_id: 's1',
        user: { id: 'bot-orch', username: 'orch_bot' },
        application: { id: 'app-orch' },
      }, 1);

      const source = { runtime: 'extalia-native', channel: 'stream' as const };
      runner.handleHostEvent({ v: 'extalia.v0', id: 'e1', at: '2026-11-30T10:00:01.000Z', sessionId: 'sess-orch-1', source, body: { type: 'subagent.spawned', subagentId: 'w1', label: 'Scout', role: 'Researcher' } });
      runner.handleHostEvent({ v: 'extalia.v0', id: 'e2', at: '2026-11-30T10:00:02.000Z', sessionId: 'sess-orch-1', source, body: { type: 'approval.requested', approvalId: 'apr-1', action: 'write_file', detail: 'Update config' } });
      runner.handleHostEvent({ v: 'extalia.v0', id: 'e3', at: '2026-11-30T10:00:03.000Z', sessionId: 'sess-orch-1', source, body: { type: 'model.completed', text: 'Completed orchestrated work.' } });
      runner.handleHostEvent({ v: 'extalia.v0', id: 'e4', at: '2026-11-30T10:00:04.000Z', sessionId: 'sess-orch-1', source, body: { type: 'turn.completed' } });

      await waitFor(() => posted.some(t => t.includes('Approval required')) && posted.some(t => t.includes('[Team: Scout]')));
      expect(posted.some(t => t.includes('write_file — Update config') && t.includes('apr-1') && t.includes('/extalia approve'))).toBe(true);
      expect(posted.some(t => t.includes('[Team: Scout]') && t.includes('Completed orchestrated work.'))).toBe(true);
      runner.close();
    } finally {
      bridge.close();
    }
  });

  it('shows live progress as one Discord message that is edited in place, without tool output', async () => {
    const dir = await makeTempDir('extalia-dc-progress-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-prog']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-dc-prog', 'mock-discord-prog-token');
      bridge.saveConnector({
        id: 'conn-prog', provider: 'discord', providerAccountId: 'guild-prog-1',
        secretRef: 'keychain:extalia-dc-prog', status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-prog', providerAccountId: 'guild-prog-1', channelId: 'channel-prog',
        workspaceId: 'ws-prog', mode: 'reuse-pinned', audience: 'private',
        registeredWorkspaceIds: new Set(['ws-prog']), now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: route.id, routeRevision: route.policyRevision, channelId: 'channel-prog',
        sessionId: 'sess-prog-1', registeredWorkspaceIds: new Set(['ws-prog']), now: '2026-11-30T10:00:00.000Z',
      });

      const calls: Array<{ method: string; url: string; content: string }> = [];
      let socket!: FakeDiscordWebSocket;
      const runner = new DiscordLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-prog')!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-prog']) },
        now: () => '2026-11-30T10:00:01.000Z',
        hostId: 'test-host',
        webSocketFactory: url => { socket = new FakeDiscordWebSocket(url); return socket; },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://gateway.discord.gg' });
          if (url.endsWith('/users/@me')) return Response.json({ id: 'bot-prog', username: 'prog_bot' });
          if (url.endsWith('/oauth2/applications/@me')) return Response.json({ id: 'app-prog' });
          if (url.includes('/messages')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
            calls.push({ method: init?.method ?? 'GET', url, content: body.content ?? '' });
            return Response.json({ id: 'progress-msg-1' });
          }
          return Response.json({});
        },
      });
      await runner.start();
      socket.emitServerHello();
      socket.emitServerDispatch('READY', {
        session_id: 's1', user: { id: 'bot-prog', username: 'prog_bot' }, application: { id: 'app-prog' },
      }, 1);

      const source = { runtime: 'extalia-native', channel: 'stream' as const };
      let seq = 0;
      const emit = (body: EventBody) => runner.handleHostEvent({
        v: 'extalia.v0', id: `p${seq++}`, at: '2026-11-30T10:00:02.000Z', sessionId: 'sess-prog-1', source, body,
      });

      emit({ type: 'prompt.submitted', text: 'Check the repo', via: 'extalia' });
      emit({ type: 'model.completed', text: 'Let me run the tests\nfirst.' });
      emit({ type: 'tool.started', toolCallId: 'call-1', tool: 'run_command', kind: 'command', label: 'Running pnpm test' });
      emit({ type: 'command.started', commandId: 'call-1', command: 'pnpm vitest run packages/host/test/gatewayDiscordRuntime.test.ts' });
      await waitFor(() => calls.some(call => call.method === 'POST' && call.content.includes('Running pnpm test')));

      emit({ type: 'command.completed', commandId: 'call-1', exitCode: 0, durationMs: 9100 });
      emit({ type: 'tool.completed', toolCallId: 'call-1', tool: 'run_command', kind: 'command', label: 'Running pnpm test', ok: true, output: 'SECRET-TOOL-OUTPUT' });
      emit({ type: 'model.completed', text: 'All tests pass.' });
      emit({ type: 'turn.completed' });
      await waitFor(() => calls.some(call => call.method === 'PATCH' && call.content.includes('Done in')));

      const edit = calls.find(call => call.method === 'PATCH' && call.content.includes('Done in'))!;
      expect(edit.url).toContain('/channels/channel-prog/messages/progress-msg-1');
      expect(edit.content).toMatch(/✅ 💻 Running pnpm test · \d+\.\ds · exit 0/);
      expect(edit.content).toContain('> `$ pnpm vitest run packages/host/test/gatewayDiscordRuntime.test.ts`');
      // The interim message is its own message, posted before the step block and never edited.
      const interim = calls.findIndex(call => call.method === 'POST' && call.content === 'Let me run the tests\nfirst.');
      const block = calls.findIndex(call => call.method === 'POST' && call.content.includes('Running pnpm test'));
      expect(interim).toBeGreaterThan(-1);
      expect(interim).toBeLessThan(block);
      expect(calls.some(call => call.method === 'PATCH' && call.content.includes('Let me run the tests'))).toBe(false);
      // The final answer stays out of the steps; it is the separate reply.
      expect(edit.content).not.toContain('All tests pass.');
      expect(calls.filter(call => call.method === 'POST' && call.content.includes('Running pnpm test'))).toHaveLength(1);
      expect(calls.some(call => call.content.includes('SECRET-TOOL-OUTPUT'))).toBe(false);
      runner.close();
    } finally {
      bridge.close();
    }
  });

  it('enforces approve_sensitive_action on /extalia approve and /extalia deny', async () => {
    const dir = await makeTempDir('extalia-dc-approval-cmd-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-appr']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-dc-appr', 'mock-discord-appr-token');
      bridge.saveConnector({
        id: 'conn-appr',
        provider: 'discord',
        providerAccountId: 'guild-appr-1',
        secretRef: 'keychain:extalia-dc-appr',
        status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-appr',
        providerAccountId: 'guild-appr-1',
        channelId: 'channel-appr-1',
        workspaceId: 'ws-appr',
        mode: 'reuse-pinned',
        audience: 'private',
        registeredWorkspaceIds: new Set(['ws-appr']),
        now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: route.id,
        routeRevision: route.policyRevision,
        channelId: 'channel-appr-1',
        sessionId: 'sess-appr-1',
        registeredWorkspaceIds: new Set(['ws-appr']),
        now: '2026-11-30T10:00:00.000Z',
      });

      const opChallenge = bridge.issueLinkChallenge({
        connectorId: 'conn-appr',
        extaliaPrincipalId: 'operator-readonly',
      }, '2026-11-30T10:00:00.000Z');
      bridge.confirmPrincipalLink({
        challengeId: opChallenge.challengeId,
        providerAccountId: 'guild-appr-1',
        externalActorId: 'discord-op-1',
        permissionBands: ['read_status', 'submit_prompt'],
      }, '2026-11-30T10:00:00.000Z');

      const adminChallenge = bridge.issueLinkChallenge({
        connectorId: 'conn-appr',
        extaliaPrincipalId: 'admin-approver',
      }, '2026-11-30T10:00:00.000Z');
      bridge.confirmPrincipalLink({
        challengeId: adminChallenge.challengeId,
        providerAccountId: 'guild-appr-1',
        externalActorId: 'discord-admin-1',
        permissionBands: ['read_status', 'approve_sensitive_action'],
      }, '2026-11-30T10:00:00.000Z');

      const decisions: Array<{ approvalId?: string; decision: 'allow' | 'deny' }> = [];
      const followups: Array<{ url: string; content: string }> = [];
      let socket!: FakeDiscordWebSocket;
      const runner = new DiscordLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-appr')!,
        bridge,
        secrets,
        host: {
          getRegisteredWorkspaceIds: () => new Set(['ws-appr']),
          resolveApproval: async ({ approvalId, decision }) => {
            decisions.push({ approvalId, decision });
            return { ok: true, approvalId: approvalId ?? 'apr-live-1', detail: `Resolved as ${decision}.` };
          },
        },
        now: () => '2026-11-30T10:00:01.000Z',
        hostId: 'test-host',
        webSocketFactory: url => {
          socket = new FakeDiscordWebSocket(url);
          return socket;
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://gateway.discord.gg' });
          if (url.endsWith('/users/@me')) return Response.json({ id: 'bot-appr', username: 'appr_bot' });
          if (url.endsWith('/oauth2/applications/@me')) return Response.json({ id: 'app-appr' });
          if (url.includes('/webhooks/app-appr/')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
            followups.push({ url, content: body.content ?? '' });
          }
          return Response.json({});
        },
      });

      await runner.start();
      socket.emitServerHello();
      socket.emitServerDispatch('READY', {
        session_id: 's1',
        user: { id: 'bot-appr', username: 'appr_bot' },
        application: { id: 'app-appr' },
      }, 1);

      // Operator without approve_sensitive_action is denied fail-closed
      socket.emitServerDispatch('INTERACTION_CREATE', {
        id: 'ix-appr-deny-perm',
        type: 2,
        application_id: 'app-appr',
        token: 'tok-perm',
        guild_id: 'guild-appr-1',
        channel_id: 'channel-appr-1',
        member: { user: { id: 'discord-op-1', bot: false } },
        data: { name: 'extalia', options: [{ name: 'approve' }] },
      }, 2);
      await waitFor(() => followups.some(f => f.url.endsWith('/tok-perm')));
      expect(followups.find(f => f.url.endsWith('/tok-perm'))?.content).toContain('approve_sensitive_action');
      expect(decisions).toHaveLength(0);

      // Admin with approve_sensitive_action succeeds
      socket.emitServerDispatch('INTERACTION_CREATE', {
        id: 'ix-appr-ok',
        type: 2,
        application_id: 'app-appr',
        token: 'tok-ok',
        guild_id: 'guild-appr-1',
        channel_id: 'channel-appr-1',
        member: { user: { id: 'discord-admin-1', bot: false } },
        data: { name: 'extalia', options: [{ name: 'approve', options: [{ name: 'id', value: 'apr-42' }] }] },
      }, 3);
      await waitFor(() => followups.some(f => f.url.endsWith('/tok-ok')));
      expect(decisions).toEqual([{ approvalId: 'apr-42', decision: 'allow' }]);
      runner.close();
    } finally {
      bridge.close();
    }
  });

  it('auto-connects Discord channels into movable unassigned sessions when autoConnectChannels is enabled and preserves fail-closed revocations', async () => {
    const root = await makeTempDir('extalia-dc-autoconnect-');
    const dataDir = path.join(root, 'extalia-home');
    const projectDir = path.join(root, 'repo');
    await mkdir(projectDir, { recursive: true });

    const sockets: FakeDiscordWebSocket[] = [];
    const postedMessages: Array<{ channelId: string; content: string }> = [];
    let postedSeq = 0;

    const runtime = await createAgentHost({
      kind: 'bridge',
      version: '0.4.380',
      homeDirectory: root,
      importHome: root,
      observationIntervalMs: 60_000,
      env: {
        ...process.env,
        EXTALIA_HOME: dataDir,
        EXTALIA_SECRET_STORE: 'memory',
        EXTALIA_HERMES_BIN: path.join(root, 'not-installed'),
      },
      discordGateway: {
        webSocketFactory: url => {
          const ws = new FakeDiscordWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      },
      fetch: async (input, init) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
        if (url.startsWith('https://discord.com/api/v10')) {
          if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://gateway.discord.gg' });
          if (url.endsWith('/users/@me')) return Response.json({ id: 'bot-auto-99', username: 'extalia-auto', discriminator: '0' });
          if (url.endsWith('/oauth2/applications/@me')) return Response.json({ id: 'app-auto-99' });
          const match = url.match(/\/channels\/([^/]+)\/messages/);
          if (match && init?.method === 'POST') {
            postedSeq += 1;
            postedMessages.push({ channelId: decodeURIComponent(match[1]!), content: String(body?.content ?? '') });
            return Response.json({ id: `dc-auto-msg-${postedSeq}` });
          }
          return Response.json({});
        }
        return Response.json({
          model: 'mock-agent',
          choices: [{ message: { content: 'Balasan otomatis dari Extalia!' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 8 },
        });
      },
    });
    runtimes.push(runtime);

    const connState = await runtime.host.saveConnection({
      name: 'Mock Provider',
      preset: 'custom',
      api: 'openai-chat',
      baseUrl: 'https://api.example.com/v1',
      model: 'mock-agent',
      credential: { kind: 'none' },
      features: { memory: 'off', skills: 'off', history: true },
      orchestration: { enabled: false, maxDelegations: 0, tiers: {} },
    });
    const wsState = await runtime.host.saveWorkspace({
      name: 'Workspace Alpha',
      projectLocation: projectDir,
      connectionId: connState.connections[0]!.id,
      permissions: { fileWrite: 'ask', commands: 'ask' },
    });
    const workspace = wsState.workspaces[0]!;

    // 1. Save Discord connector with 1-step autoConnectChannels: true and ZERO manual links or routes
    const savedOverview = await runtime.host.saveGatewayConnector!({
      id: 'conn-dc-auto',
      provider: 'discord',
      providerAccountId: 'discord-auto-1',
      secretRef: 'keychain:extalia-gateway-discord-1',
      status: 'connected',
      autoConnectChannels: true,
    }, 'synthetic-discord-bot-token-for-autoconnect-test');
    expect(savedOverview.connectors[0]?.autoConnectChannels).toBe(true);

    const ws1 = sockets[0]!;
    ws1.emitServerHello();
    await waitFor(() => ws1.sentFrames.some(f => f.op === 2));
    ws1.emitServerDispatch('READY', {
      session_id: 'ws-sess-auto',
      resume_gateway_url: 'wss://gateway.discord.gg',
      user: { id: 'bot-auto-99', username: 'extalia-auto' },
      application: { id: 'app-auto-99' },
      guilds: [{ id: 'guild-auto-1' }],
    }, 1);
    ws1.emitServerDispatch('GUILD_CREATE', {
      id: 'guild-auto-1',
      name: 'Auto Guild',
      channels: [
        { id: 'chan-general-auto', name: 'general', type: 0 },
        { id: 'chan-feature-x', name: 'feature-x', type: 0 },
      ],
    }, 2);
    await waitFor(async () => {
      const ov = await runtime.host.gatewayOverview!();
      const conn = ov.connectors.find(c => c.id === 'conn-dc-auto');
      return conn?.liveState?.state === 'connected'
        && (conn.liveState.guilds?.[0]?.channels?.length ?? 0) >= 2;
    });

    // 2. Chat directly in #general and #feature-x without Step 2/Step 3 setup
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-gen-1',
      guild_id: 'guild-auto-1',
      channel_id: 'chan-general-auto',
      author: { id: 'user-auto-1', bot: false },
      content: 'Halo di general!',
    }, 3);
    // One model connection runs one Native turn at a time ("still working in another session"),
    // so the second channel starts after the first reply instead of racing it.
    await waitFor(() => postedMessages.some(m => m.channelId === 'chan-general-auto' && m.content.includes('Balasan otomatis')));
    await waitFor(() => !runtime.isBusy());
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-fx-1',
      guild_id: 'guild-auto-1',
      channel_id: 'chan-feature-x',
      author: { id: 'user-auto-1', bot: false },
      content: 'Kerjakan fitur X di channel ini',
    }, 4);

    await waitFor(() =>
      postedMessages.some(m => m.channelId === 'chan-feature-x' && m.content.includes('Balasan otomatis')),
    ).catch(error => {
      // Refusal notices ("Could not start Extalia session: …", "Could not process message: …") are posted
      // through the same fetch mock, so the captured messages name the failing step.
      throw new Error(`${(error as Error).message} Posted Discord messages: ${JSON.stringify(postedMessages)}`);
    });

    const hostStateAfterChat = await runtime.host.getState();
    const generalSession = hostStateAfterChat.sessions.find(s => s.title === 'Discord · #general');
    const featureSession = hostStateAfterChat.sessions.find(s => s.title === 'Discord · #feature-x');
    expect(generalSession?.workspaceId).toBeNull();
    expect(featureSession?.workspaceId).toBeNull();

    // 3. Move #feature-x's unassigned session into Workspace Alpha & confirm gateway binding syncs
    const review = await runtime.host.previewSessionMove!(featureSession!.id, workspace.id);
    await runtime.host.moveSession!(featureSession!.id, {
      workspaceId: workspace.id,
      reviewId: review.reviewId,
    });
    const overviewAfterMove = await runtime.host.gatewayOverview!();
    const featureRoute = overviewAfterMove.routes.find(r => r.channelId === 'chan-feature-x');
    expect(featureRoute?.workspaceId).toBe(workspace.id);

    // 4. Subsequent message in #feature-x continues on that moved workspace session (no duplicate session created)
    const countBeforeFollowup = (await runtime.host.getState()).sessions.length;
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-fx-2',
      guild_id: 'guild-auto-1',
      channel_id: 'chan-feature-x',
      author: { id: 'user-auto-1', bot: false },
      content: 'Lanjutkan di Workspace Alpha',
    }, 5);
    await waitFor(() => postedMessages.filter(m => m.channelId === 'chan-feature-x' && m.content.includes('Balasan otomatis')).length >= 2);
    expect((await runtime.host.getState()).sessions.length).toBe(countBeforeFollowup);

    // 5. Revoking the auto-linked user must still fail closed even when autoConnectChannels is true
    const linkId = overviewAfterMove.links.find(l => l.externalActorId === 'user-auto-1')!.id;
    await runtime.host.revokeGatewayPrincipalLink!(linkId, 'manual revoke test');
    const fxCountBeforeRevoked = postedMessages.filter(m => m.channelId === 'chan-feature-x').length;
    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-fx-revoked',
      guild_id: 'guild-auto-1',
      channel_id: 'chan-feature-x',
      author: { id: 'user-auto-1', bot: false },
      content: '<@bot-auto-99> masih bisa?',
    }, 6);
    await waitFor(() => postedMessages.filter(m => m.channelId === 'chan-feature-x').length > fxCountBeforeRevoked);
    expect(postedMessages.slice(fxCountBeforeRevoked).some(m => m.channelId === 'chan-feature-x' && m.content.includes('submit_prompt'))).toBe(true);
  });

  it('routes auto-connected channels into a chosen workspace so the session inherits its default team', async () => {
    const root = await makeTempDir('extalia-dc-autoconnect-ws-');
    const dataDir = path.join(root, 'extalia-home');
    const projectDir = path.join(root, 'repo');
    await mkdir(projectDir, { recursive: true });

    const sockets: FakeDiscordWebSocket[] = [];
    const postedMessages: Array<{ channelId: string; content: string }> = [];
    let postedSeq = 0;
    const runtime = await createAgentHost({
      kind: 'bridge', version: '0.4.380', homeDirectory: root, importHome: root, observationIntervalMs: 60_000,
      env: { EXTALIA_HOME: dataDir, EXTALIA_SECRET_STORE: 'memory', EXTALIA_HERMES_BIN: path.join(root, 'not-installed') },
      discordGateway: { webSocketFactory: url => { const ws = new FakeDiscordWebSocket(url); sockets.push(ws); return ws; } },
      fetch: async (input, init) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
        if (url.startsWith('https://discord.com/api/v10')) {
          if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://gateway.discord.gg' });
          if (url.endsWith('/users/@me')) return Response.json({ id: 'bot-ws-99', username: 'extalia-ws', discriminator: '0' });
          if (url.endsWith('/oauth2/applications/@me')) return Response.json({ id: 'app-ws-99' });
          const match = url.match(/\/channels\/([^/]+)\/messages/);
          if (match && init?.method === 'POST') {
            postedSeq += 1;
            postedMessages.push({ channelId: decodeURIComponent(match[1]!), content: String(body?.content ?? '') });
            return Response.json({ id: `dc-ws-msg-${postedSeq}` });
          }
          return Response.json({});
        }
        return Response.json({
          model: 'mock-agent',
          choices: [{ message: { content: 'Balasan workspace!' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 4 },
        });
      },
    });
    runtimes.push(runtime);

    const connState = await runtime.host.saveConnection({
      name: 'Mock Provider', preset: 'custom', api: 'openai-chat', baseUrl: 'https://api.example.com/v1', model: 'mock-agent',
      credential: { kind: 'none' }, features: { memory: 'off', skills: 'off', history: true },
      orchestration: { enabled: false, maxDelegations: 0, tiers: {} },
    });
    const wsState = await runtime.host.saveWorkspace({
      name: 'Team Workspace', projectLocation: projectDir, connectionId: connState.connections[0]!.id,
      permissions: { fileWrite: 'ask', commands: 'ask' },
    });
    const workspace = wsState.workspaces[0]!;

    // Save the Discord connector with autoConnectChannels AND a registered destination workspace.
    await runtime.host.saveGatewayConnector!({
      id: 'conn-dc-ws', provider: 'discord', providerAccountId: 'guild-ws-1',
      secretRef: 'keychain:extalia-gateway-discord-ws', status: 'connected',
      autoConnectChannels: true, autoConnectWorkspaceId: workspace.id,
    }, 'synthetic-discord-bot-token-for-ws-route-test');

    // An unknown workspace id is refused.
    await expect(runtime.host.saveGatewayConnector!({
      id: 'conn-dc-ws', provider: 'discord', providerAccountId: 'guild-ws-1',
      secretRef: 'keychain:extalia-gateway-discord-ws', status: 'connected', autoConnectWorkspaceId: 'workspace-missing',
    })).rejects.toThrow(/workspace/i);

    const ws1 = sockets[0]!;
    ws1.emitServerHello();
    await waitFor(() => ws1.sentFrames.some(f => f.op === 2));
    ws1.emitServerDispatch('READY', {
      session_id: 'ws-sess-ws', resume_gateway_url: 'wss://gateway.discord.gg',
      user: { id: 'bot-ws-99', username: 'extalia-ws' }, application: { id: 'app-ws-99' },
      guilds: [{ id: 'guild-ws-1' }],
    }, 1);
    ws1.emitServerDispatch('GUILD_CREATE', {
      id: 'guild-ws-1', name: 'WS Guild',
      channels: [{ id: 'chan-team', name: 'team', type: 0 }],
    }, 2);
    await waitFor(async () => {
      const ov = await runtime.host.gatewayOverview!();
      const conn = ov.connectors.find(c => c.id === 'conn-dc-ws');
      return conn?.liveState?.state === 'connected';
    });

    ws1.emitServerDispatch('MESSAGE_CREATE', {
      id: 'msg-ws-1', guild_id: 'guild-ws-1', channel_id: 'chan-team',
      author: { id: 'user-ws-1', bot: false }, content: 'Halo dari channel team!',
    }, 3);
    await waitFor(() => postedMessages.some(m => m.channelId === 'chan-team' && m.content.includes('Balasan workspace!')));

    // The channel's session lives in the workspace, not as an unassigned session.
    const state = await runtime.host.getState();
    const session = state.sessions.find(s => s.title === 'Discord · #team');
    expect(session?.workspaceId).toBe(workspace.id);
    const overview = await runtime.host.gatewayOverview!();
    expect(overview.routes.find(r => r.channelId === 'chan-team')?.workspaceId).toBe(workspace.id);
  });
});
