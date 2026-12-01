import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EventBody } from '@extalia/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentHost, type AgentHostRuntime } from '../src/service.js';

const pause = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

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

describe('TelegramLiveManager & Host Telegram Gateway runtime', () => {
  it('connects via getMe, handles /start + getUpdates, routes chat messages with orchestration, and stops cleanly on 401/close', async () => {
    const root = await makeTempDir('extalia-tg-live-');
    const projectDir = path.join(root, 'project-alpha');
    const homeDir = path.join(root, 'home');
    const extaliaHome = path.join(root, 'extalia-home');
    await mkdir(projectDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const pendingUpdates: Array<Record<string, unknown>> = [];
    const sentMessages: Array<{ chat_id: string | number; text: string; message_thread_id?: number }> = [];
    let msgSeq = 0;
    let rejectWith401 = false;
    const syntheticToken = '123456789:mock_telegram_bot_token_secret_abc';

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
      telegramGateway: {
        pollTimeoutSeconds: 0,
        pollIntervalMs: 25,
      },
      fetch: async (input, init) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;

        if (url.startsWith('https://api.telegram.org/bot')) {
          if (rejectWith401) {
            return Response.json({ ok: false, description: 'Unauthorized' }, { status: 401 });
          }
          if (url.endsWith('/getMe')) {
            return Response.json({ ok: true, result: { id: 777001, username: 'extalia_tg_bot' } });
          }
          if (url.endsWith('/setMyCommands') || url.endsWith('/sendChatAction')) {
            return Response.json({ ok: true, result: true });
          }
          if (url.endsWith('/getUpdates')) {
            const batch = pendingUpdates.splice(0, pendingUpdates.length);
            return Response.json({ ok: true, result: batch });
          }
          if (url.endsWith('/sendMessage')) {
            msgSeq += 1;
            sentMessages.push({
              chat_id: body?.chat_id as string | number,
              text: String(body?.text ?? ''),
              ...(typeof body?.message_thread_id === 'number' ? { message_thread_id: body.message_thread_id } : {}),
            });
            return Response.json({ ok: true, result: { message_id: 900 + msgSeq } });
          }
          return Response.json({ ok: true, result: {} });
        }

        return Response.json({
          model: 'mock-agent',
          choices: [{ message: { content: 'Balasan agen Extalia untuk Telegram!' }, finish_reason: 'stop' }],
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

    // 1. Save Telegram connector with Bot Token stored via Keychain SecretStore
    const afterSave = await runtime.host.saveGatewayConnector!({
      id: 'conn-tg-live',
      provider: 'telegram',
      providerAccountId: 'tg-main',
      secretRef: 'keychain:extalia-gateway-telegram-1',
      status: 'connected',
    }, syntheticToken);

    const tgConn = afterSave.connectors.find(item => item.id === 'conn-tg-live')!;
    expect(tgConn.credentialStored).toBe(true);
    expect(tgConn.liveState?.state).toBe('connected');
    expect(tgConn.liveState?.botTag).toBe('extalia_tg_bot');
    expect(JSON.stringify(afterSave)).not.toContain(syntheticToken);

    // 2. Receive /start -> bot replies with User ID & Chat ID and records detected chat
    pendingUpdates.push({
      update_id: 1001,
      message: {
        message_id: 10,
        from: { id: 55501, is_bot: false, username: 'operator' },
        chat: { id: 88801, type: 'private', username: 'operator' },
        text: '/start',
      },
    });

    await waitFor(() => sentMessages.some(m => m.text.includes('Telegram User ID: 55501')));
    const detectedOverview = await runtime.host.gatewayOverview!();
    const detectedTg = detectedOverview.connectors.find(item => item.id === 'conn-tg-live')!;
    expect(detectedTg.liveState?.guilds?.[0]?.id).toBe('88801');

    // 3. Unbound chat message from stranger fails closed (no model reply)
    pendingUpdates.push({
      update_id: 1002,
      message: {
        message_id: 11,
        from: { id: 99999, is_bot: false },
        chat: { id: 77777, type: 'group', title: 'Unbound Group' },
        text: 'hello unbound',
      },
    });
    await pause(60);
    expect(sentMessages.some(m => m.text.includes('Balasan agen Extalia untuk Telegram!'))).toBe(false);

    // 4. Link user + bind Telegram chat route
    const challenge = await runtime.host.issueGatewayLinkChallenge!({ connectorId: 'conn-tg-live' });
    await runtime.host.confirmGatewayPrincipalLink!({
      challengeId: challenge.challengeId,
      providerAccountId: 'tg-main',
      externalActorId: '55501',
      permissionBands: ['read_status', 'view_reports', 'submit_prompt', 'manage_own_session'],
    });
    await runtime.host.saveGatewayRoute!({
      connectorId: 'conn-tg-live',
      providerAccountId: 'tg-main',
      channelId: '88801',
      workspaceId: workspace.id,
      mode: 'reuse-pinned',
      audience: 'private',
      inboundEnabled: true,
      outboundEnabled: true,
    });

    // 5. Send chat message -> agent replies to Telegram chat 88801
    pendingUpdates.push({
      update_id: 1003,
      message: {
        message_id: 12,
        from: { id: 55501, is_bot: false },
        chat: { id: 88801, type: 'private' },
        text: 'cek proyek sekarang',
      },
    });

    await waitFor(() => sentMessages.some(m => m.chat_id === '88801' && m.text.includes('Balasan agen Extalia untuk Telegram!')));
    await waitFor(() => !runtime.isBusy());

    // 6. Token revocation (401) transitions liveState to error and stops polling
    rejectWith401 = true;
    await waitFor(async () => {
      const ov = await runtime.host.gatewayOverview!();
      return ov.connectors.find(c => c.id === 'conn-tg-live')?.liveState?.state === 'error';
    });

    // 7. testGatewayConnector verifies failure truthfully and recovers once token works again
    const failedProbe = await runtime.host.testGatewayConnector!('conn-tg-live');
    expect(failedProbe.ok).toBe(false);
    expect(failedProbe.state).toBe('error');

    rejectWith401 = false;
    const recoveredProbe = await runtime.host.testGatewayConnector!('conn-tg-live');
    expect(recoveredProbe.ok).toBe(true);
    expect(recoveredProbe.identity).toBe('@extalia_tg_bot');

    const dbBytes = await readFile(path.join(extaliaHome, 'state', 'gateway.sqlite'));
    expect(dbBytes.includes(syntheticToken)).toBe(false);
  });

  it('enforces approve_sensitive_action on Telegram /approve and /deny commands', async () => {
    const root = await makeTempDir('extalia-tg-appr-');
    const bridgeMod = await import('../src/gateway/hostBridge.js');
    const secMod = await import('../src/gateway/discordRuntime.js');
    const secBaseMod = await import('../src/secrets.js');
    const tgMod = await import('../src/gateway/telegramRuntime.js');

    const bridge = await bridgeMod.GatewayHostBridge.open({
      dbPath: path.join(root, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-tg-appr']),
    });
    try {
      const secrets = new secMod.HostGatewaySecretStore(new secBaseMod.MemorySecretStore());
      await secrets.put('keychain:extalia-tg-appr', '123456:mock_tg_appr_token');
      bridge.saveConnector({
        id: 'conn-tg-appr',
        provider: 'telegram',
        providerAccountId: 'tg-appr',
        secretRef: 'keychain:extalia-tg-appr',
        status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-tg-appr',
        providerAccountId: 'tg-appr',
        channelId: '99100',
        workspaceId: 'ws-tg-appr',
        mode: 'reuse-pinned',
        audience: 'private',
        registeredWorkspaceIds: new Set(['ws-tg-appr']),
        now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: route.id,
        routeRevision: route.policyRevision,
        channelId: '99100',
        sessionId: 'sess-tg-appr',
        registeredWorkspaceIds: new Set(['ws-tg-appr']),
        now: '2026-11-30T10:00:00.000Z',
      });

      const opChal = bridge.issueLinkChallenge({
        connectorId: 'conn-tg-appr',
        extaliaPrincipalId: 'tg-op',
      }, '2026-11-30T10:00:00.000Z');
      bridge.confirmPrincipalLink({
        challengeId: opChal.challengeId,
        providerAccountId: 'tg-appr',
        externalActorId: '1001',
        permissionBands: ['read_status', 'submit_prompt'],
      }, '2026-11-30T10:00:00.000Z');

      const adminChal = bridge.issueLinkChallenge({
        connectorId: 'conn-tg-appr',
        extaliaPrincipalId: 'tg-admin',
      }, '2026-11-30T10:00:00.000Z');
      bridge.confirmPrincipalLink({
        challengeId: adminChal.challengeId,
        providerAccountId: 'tg-appr',
        externalActorId: '1002',
        permissionBands: ['read_status', 'approve_sensitive_action'],
      }, '2026-11-30T10:00:00.000Z');

      const pendingUpdates: Array<Record<string, unknown>> = [
        {
          update_id: 1,
          message: {
            message_id: 10,
            from: { id: 1001, is_bot: false },
            chat: { id: 99100, type: 'private' },
            text: '/approve',
          },
        },
        {
          update_id: 2,
          message: {
            message_id: 11,
            from: { id: 1002, is_bot: false },
            chat: { id: 99100, type: 'private' },
            text: '/deny apr-99',
          },
        },
      ];
      const replies: string[] = [];
      const decisions: Array<{ approvalId?: string; decision: 'allow' | 'deny' }> = [];

      const runner = new tgMod.TelegramLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-tg-appr')!,
        bridge,
        secrets,
        host: {
          getRegisteredWorkspaceIds: () => new Set(['ws-tg-appr']),
          resolveApproval: async ({ approvalId, decision }) => {
            decisions.push({ approvalId, decision });
            return { ok: true, approvalId: approvalId ?? 'apr-99', detail: `Resolved as ${decision}.` };
          },
        },
        now: () => '2026-11-30T10:01:00.000Z',
        hostId: 'test-host',
        pollTimeoutSeconds: 0,
        pollIntervalMs: 20,
        fetchImpl: async (input, init) => {
          const url = String(input);
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
          if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { id: 888, username: 'tg_appr_bot' } });
          if (url.endsWith('/setMyCommands')) return Response.json({ ok: true, result: true });
          if (url.endsWith('/getUpdates')) return Response.json({ ok: true, result: pendingUpdates.splice(0, 10) });
          if (url.endsWith('/sendMessage')) {
            replies.push(String(body?.text ?? ''));
            return Response.json({ ok: true, result: { message_id: replies.length } });
          }
          return Response.json({ ok: true, result: {} });
        },
      });

      await runner.start();
      await waitFor(() => replies.some(r => r.includes('approve_sensitive_action')) && replies.some(r => r.includes('Resolved as deny.')));
      expect(decisions).toEqual([{ approvalId: 'apr-99', decision: 'deny' }]);
      runner.close();
    } finally {
      bridge.close();
    }
  });

  it('shows live steps as an edited message, posts interim text separately, types while working and keeps the reply last', async () => {
    const root = await makeTempDir('extalia-tg-progress-');
    const bridgeMod = await import('../src/gateway/hostBridge.js');
    const secMod = await import('../src/gateway/discordRuntime.js');
    const secBaseMod = await import('../src/secrets.js');
    const tgMod = await import('../src/gateway/telegramRuntime.js');

    const bridge = await bridgeMod.GatewayHostBridge.open({
      dbPath: path.join(root, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-tg-prog']),
    });
    try {
      const secrets = new secMod.HostGatewaySecretStore(new secBaseMod.MemorySecretStore());
      await secrets.put('keychain:extalia-tg-prog', '123456:mock_tg_prog_token');
      bridge.saveConnector({
        id: 'conn-tg-prog', provider: 'telegram', providerAccountId: 'tg-prog',
        secretRef: 'keychain:extalia-tg-prog', status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-tg-prog', providerAccountId: 'tg-prog', channelId: '99200', workspaceId: 'ws-tg-prog',
        mode: 'reuse-pinned', audience: 'private', registeredWorkspaceIds: new Set(['ws-tg-prog']),
        now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: route.id, routeRevision: route.policyRevision, channelId: '99200', sessionId: 'sess-tg-prog',
        registeredWorkspaceIds: new Set(['ws-tg-prog']), now: '2026-11-30T10:00:00.000Z',
      });

      const calls: Array<{ method: string; text: string; messageId?: number; action?: string }> = [];
      let sent = 0;
      const runner = new tgMod.TelegramLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-tg-prog')!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-tg-prog']) },
        now: () => '2026-11-30T10:01:00.000Z',
        hostId: 'test-host',
        pollTimeoutSeconds: 0,
        pollIntervalMs: 20,
        fetchImpl: async (input, init) => {
          const url = String(input);
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
          if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { id: 888, username: 'tg_prog_bot' } });
          if (url.endsWith('/getUpdates')) return Response.json({ ok: true, result: [] });
          if (url.endsWith('/sendMessage') || url.endsWith('/editMessageText') || url.endsWith('/sendChatAction')) {
            const method = url.slice(url.lastIndexOf('/') + 1);
            calls.push({
              method, text: String(body?.text ?? ''),
              ...(typeof body?.message_id === 'number' ? { messageId: body.message_id } : {}),
              ...(typeof body?.action === 'string' ? { action: body.action } : {}),
            });
            if (method === 'sendMessage') { sent += 1; return Response.json({ ok: true, result: { message_id: 500 + sent } }); }
          }
          return Response.json({ ok: true, result: {} });
        },
      });
      await runner.start();

      const source = { runtime: 'extalia-native', channel: 'stream' as const };
      let seq = 0;
      const emit = (body: EventBody) => runner.handleHostEvent({
        v: 'extalia.v0', id: `tp${seq++}`, at: '2026-11-30T10:00:02.000Z', sessionId: 'sess-tg-prog', source, body,
      });

      emit({ type: 'prompt.submitted', text: 'Check the repo', via: 'extalia' });
      await waitFor(() => calls.some(call => call.method === 'sendChatAction' && call.action === 'typing'));
      emit({ type: 'model.completed', text: 'Let me run the tests\nfirst.' });
      emit({ type: 'tool.started', toolCallId: 'call-1', tool: 'run_command', kind: 'command', label: 'Running pnpm test' });
      emit({ type: 'command.started', commandId: 'call-1', command: 'pnpm vitest run packages/host/test/gatewayTelegramRuntime.test.ts' });
      await waitFor(() => calls.some(call => call.method === 'sendMessage' && call.text.includes('Running pnpm test')));

      emit({ type: 'command.completed', commandId: 'call-1', exitCode: 0, durationMs: 9100 });
      emit({ type: 'tool.completed', toolCallId: 'call-1', tool: 'run_command', kind: 'command', label: 'Running pnpm test', ok: true, output: 'SECRET-TOOL-OUTPUT' });
      emit({ type: 'model.completed', text: 'All tests pass.' });
      emit({ type: 'turn.completed' });
      await waitFor(() => calls.some(call => call.method === 'sendMessage' && call.text === 'All tests pass.'));

      const edit = calls.find(call => call.method === 'editMessageText' && call.text.includes('Done in'))!;
      expect(edit.text).toMatch(/✅ 💻 Running pnpm test · \d+\.\ds · exit 0/);
      expect(edit.text).toContain('    $ pnpm vitest run packages/host/test/gatewayTelegramRuntime.test.ts');
      const blockMessage = calls.find(call => call.method === 'sendMessage' && call.text.includes('Running pnpm test'));
      expect(blockMessage).toBeDefined();
      // The step block is one message edited in place, never re-posted.
      expect(calls.filter(call => call.method === 'sendMessage' && call.text.includes('Running pnpm test'))).toHaveLength(1);
      // The interim message is its own message, posted before the block and never edited.
      const interimIndex = calls.findIndex(call => call.method === 'sendMessage' && call.text === 'Let me run the tests\nfirst.');
      const blockIndex = calls.findIndex(call => call.method === 'sendMessage' && call.text.includes('Running pnpm test'));
      expect(interimIndex).toBeGreaterThan(-1);
      expect(interimIndex).toBeLessThan(blockIndex);
      expect(calls.some(call => call.method === 'editMessageText' && call.text.includes('Let me run the tests'))).toBe(false);
      // Tool output and the final answer stay out of the steps; the final reply is the last message sent.
      expect(calls.some(call => call.text.includes('SECRET-TOOL-OUTPUT'))).toBe(false);
      expect(edit.text).not.toContain('All tests pass.');
      const sendMessages = calls.filter(call => call.method === 'sendMessage');
      expect(sendMessages.at(-1)!.text).toBe('All tests pass.');
      runner.close();
    } finally {
      bridge.close();
    }
  });
});
