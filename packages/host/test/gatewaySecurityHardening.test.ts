import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EventBody, ExtaliaEvent } from '@extalia/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { DiscordGatewayAdapter } from '../src/gateway/discord.js';
import { DiscordLiveConnectorRunner, HostGatewaySecretStore, type DiscordWebSocketLike } from '../src/gateway/discordRuntime.js';
import { GatewayHostBridge } from '../src/gateway/hostBridge.js';
import { GatewayPortraitService } from '../src/gateway/portraits.js';
import {
  isInternalCuratorSubagent,
  isPrimaryLeadAgent,
  isSafeGatewayWebSocketUrl,
  scrubGatewayError,
  setBoundedMapEntry,
} from '../src/gateway/security.js';
import { TelegramLiveConnectorRunner, TelegramLiveManager } from '../src/gateway/telegramRuntime.js';
import { WhatsAppLiveConnectorRunner } from '../src/gateway/whatsappRuntime.js';
import { MemorySecretStore } from '../src/secrets.js';

const pause = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await pause(15);
  }
  throw new Error('Timed out waiting for condition.');
}

describe('Gateway Security & Reliability Hardening', () => {
  it('scrubs Telegram URL bot tokens, raw secrets, Bearer/Bot headers, and local paths from errors', async () => {
    const rawTgToken = '987654321:mock_secret_token_never_leak_999';
    const rawMsg = `request to https://api.telegram.org/bot${encodeURIComponent(rawTgToken)}/getMe failed; Authorization: Bot super_secret_discord_token_123 in /Users/example/extalia/file.ts`;
    const scrubbed = scrubGatewayError(new Error(rawMsg), [rawTgToken]);

    expect(scrubbed).not.toContain(rawTgToken);
    expect(scrubbed).not.toContain('987654321');
    expect(scrubbed).not.toContain('super_secret_discord_token_123');
    expect(scrubbed).not.toContain('/Users/example/extalia/file.ts');
    expect(scrubbed).toContain('[redacted-secret]');

    // TelegramLiveManager.testConnector must scrub URL token when fetch rejects with URL in error message
    const dir = await makeTempDir('extalia-sec-tg-probe-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-sec']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-sec-tg', rawTgToken);
      bridge.saveConnector({
        id: 'conn-sec-tg',
        provider: 'telegram',
        providerAccountId: 'tg-sec',
        secretRef: 'keychain:extalia-sec-tg',
        status: 'connected',
      });
      const manager = new TelegramLiveManager({
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-sec']) },
        now: () => '2026-11-30T10:00:00.000Z',
        hostId: 'sec-host',
        fetchImpl: async url => {
          throw new Error(`ENOTFOUND while requesting ${url}`);
        },
      });
      const result = await manager.testConnector('conn-sec-tg');
      expect(result.ok).toBe(false);
      expect(result.detail).not.toContain(rawTgToken);
      expect(result.detail).not.toContain('987654321');
      manager.close();
    } finally {
      bridge.close();
    }
  });

  it('enforces encrypted wss:// (or loopback ws://) for Discord Gateway URLs and fails closed on downgraded ws://', async () => {
    expect(isSafeGatewayWebSocketUrl('wss://gateway.discord.gg')).toBe(true);
    expect(isSafeGatewayWebSocketUrl('ws://127.0.0.1:9999/ws')).toBe(true);
    expect(isSafeGatewayWebSocketUrl('ws://localhost:8080')).toBe(true);
    expect(isSafeGatewayWebSocketUrl('ws://gateway.discord.gg')).toBe(false);
    expect(isSafeGatewayWebSocketUrl('https://gateway.discord.gg')).toBe(false);
    expect(isSafeGatewayWebSocketUrl('not-a-url')).toBe(false);

    const dir = await makeTempDir('extalia-sec-dc-ws-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-sec']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-sec-dc', 'mock_discord_bot_token_sec');
      bridge.saveConnector({
        id: 'conn-sec-dc',
        provider: 'discord',
        providerAccountId: 'guild-sec-1',
        secretRef: 'keychain:extalia-sec-dc',
        status: 'connected',
      });

      let wsOpened = false;
      const runner = new DiscordLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-sec-dc')!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-sec']) },
        now: () => '2026-11-30T10:00:00.000Z',
        hostId: 'sec-host',
        webSocketFactory: () => {
          wsOpened = true;
          throw new Error('Should not open insecure remote ws:// socket');
        },
        fetchImpl: async input => {
          const url = String(input);
          if (url.endsWith('/gateway/bot')) {
            return Response.json({ url: 'ws://attacker.example.com/downgrade' });
          }
          return Response.json({});
        },
      });

      await runner.start();
      expect(wsOpened).toBe(false);
      expect(runner.getSnapshot().state).toBe('error');
      expect(runner.getSnapshot().lastError).toContain('Refusing insecure Discord Gateway WebSocket URL');
      runner.close();
    } finally {
      bridge.close();
    }
  });

  it('refuses /extalia ask on inboundEnabled: false and paused bindings fail-closed without creating sessions', async () => {
    const dir = await makeTempDir('extalia-sec-dc-acl-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-sec']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-sec-dc-acl', 'mock_dc_acl_token');
      bridge.saveConnector({
        id: 'conn-dc-acl',
        provider: 'discord',
        providerAccountId: 'guild-acl-1',
        secretRef: 'keychain:extalia-sec-dc-acl',
        status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-dc-acl',
        providerAccountId: 'guild-acl-1',
        channelId: 'ch-acl-1',
        workspaceId: 'ws-sec',
        mode: 'reuse-pinned',
        audience: 'private',
        inboundEnabled: false,
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });
      const challenge = bridge.issueLinkChallenge({
        connectorId: 'conn-dc-acl',
        extaliaPrincipalId: 'principal-1',
      }, '2026-11-30T10:00:00.000Z');
      bridge.confirmPrincipalLink({
        challengeId: challenge.challengeId,
        providerAccountId: 'guild-acl-1',
        externalActorId: 'user-acl-1',
        permissionBands: ['read_status', 'submit_prompt', 'manage_own_session'],
      }, '2026-11-30T10:00:00.000Z');

      let createSessionCalled = false;
      const adapter = new DiscordGatewayAdapter({
        connectorId: 'conn-dc-acl',
        applicationId: 'app-acl-1',
        botUserId: 'bot-acl-1',
        botTokenSecretRef: 'keychain:extalia-sec-dc-acl',
        verifyGatewayWsReceipt: () => true,
        store: bridge.store,
        routing: bridge.routing,
        outbox: bridge.outbox,
        portraits: new GatewayPortraitService(bridge.store),
        reports: bridge.reports,
        secrets,
        fetchImpl: async () => new Response(null, { status: 200 }),
        host: {
          getRegisteredWorkspaceIds: () => new Set(['ws-sec']),
          createManagedSession: async () => {
            createSessionCalled = true;
            return { ok: true, sessionId: 'sess-should-not-exist' };
          },
        },
        clock: () => '2026-11-30T10:01:00.000Z',
      });

      const disabledAsk = await adapter.executeSlashCommand({
        id: 'ix-1',
        type: 2,
        application_id: 'app-acl-1',
        token: 'tok-1',
        guild_id: 'guild-acl-1',
        channel_id: 'ch-acl-1',
        member: { user: { id: 'user-acl-1', bot: false } },
        data: { name: 'extalia', options: [{ name: 'ask', options: [{ name: 'prompt', value: 'run task' }] }] },
      }, '2026-11-30T10:01:00.000Z');
      expect(disabledAsk.ok).toBe(false);
      expect(disabledAsk.code).toBe('INBOUND_DISABLED');
      expect(createSessionCalled).toBe(false);

      // Re-enable inbound but pause binding -> must still refuse before ask
      bridge.saveRoute({
        id: route.id,
        connectorId: 'conn-dc-acl',
        providerAccountId: 'guild-acl-1',
        channelId: 'ch-acl-1',
        workspaceId: 'ws-sec',
        inboundEnabled: true,
      }, '2026-11-30T10:02:00.000Z');
      const binding = bridge.routing.createBinding({
        routeId: route.id,
        routeRevision: route.policyRevision + 1,
        channelId: 'ch-acl-1',
        sessionId: 'sess-paused-1',
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:02:00.000Z',
      });
      bridge.store.database
        .prepare("UPDATE gateway_bindings SET state = 'paused' WHERE id = ?")
        .run(binding.id);

      const pausedAsk = await adapter.executeSlashCommand({
        id: 'ix-2',
        type: 2,
        application_id: 'app-acl-1',
        token: 'tok-2',
        guild_id: 'guild-acl-1',
        channel_id: 'ch-acl-1',
        member: { user: { id: 'user-acl-1', bot: false } },
        data: { name: 'extalia', options: [{ name: 'ask', options: [{ name: 'prompt', value: 'run task' }] }] },
      }, '2026-11-30T10:03:00.000Z');
      expect(pausedAsk.ok).toBe(false);
      expect(pausedAsk.code).toBe('BINDING_PAUSED');
    } finally {
      bridge.close();
    }
  });

  it('enforces manage_own_session on Telegram /new and blocks inboundEnabled: false without session creation', async () => {
    const dir = await makeTempDir('extalia-sec-tg-acl-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-sec']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-sec-tg-acl', '111222333:mock_tg_acl_token_abc');
      bridge.saveConnector({
        id: 'conn-tg-acl',
        provider: 'telegram',
        providerAccountId: 'tg-acl',
        secretRef: 'keychain:extalia-sec-tg-acl',
        status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-tg-acl',
        providerAccountId: 'tg-acl',
        channelId: '55500',
        workspaceId: 'ws-sec',
        mode: 'reuse-pinned',
        audience: 'private',
        inboundEnabled: true,
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });
      const chal = bridge.issueLinkChallenge({
        connectorId: 'conn-tg-acl',
        extaliaPrincipalId: 'tg-op-no-manage',
      }, '2026-11-30T10:00:00.000Z');
      bridge.confirmPrincipalLink({
        challengeId: chal.challengeId,
        providerAccountId: 'tg-acl',
        externalActorId: '7001',
        // Has submit_prompt, lacks manage_own_session
        permissionBands: ['read_status', 'submit_prompt'],
      }, '2026-11-30T10:00:00.000Z');

      const pendingUpdates: Array<Record<string, unknown>> = [
        {
          update_id: 1,
          message: { message_id: 1, from: { id: 7001, is_bot: false }, chat: { id: 55500, type: 'private' }, text: '/new' },
        },
      ];
      let createdSession = false;
      const replies: string[] = [];

      const runner = new TelegramLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-tg-acl')!,
        bridge,
        secrets,
        host: {
          getRegisteredWorkspaceIds: () => new Set(['ws-sec']),
          createManagedSession: async () => {
            createdSession = true;
            return { ok: true, sessionId: 'sess-nope' };
          },
        },
        now: () => '2026-11-30T10:01:00.000Z',
        hostId: 'sec-host',
        pollTimeoutSeconds: 0,
        pollIntervalMs: 20,
        fetchImpl: async (input, init) => {
          const url = String(input);
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
          if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { id: 99, username: 'sec_tg_bot' } });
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
      await waitFor(() => replies.some(r => r.includes('manage_own_session')));

      // Now disable inbound on route -> plain prompt fails closed cleanly
      bridge.saveRoute({
        id: route.id,
        connectorId: 'conn-tg-acl',
        providerAccountId: 'tg-acl',
        channelId: '55500',
        workspaceId: 'ws-sec',
        inboundEnabled: false,
      }, '2026-11-30T10:02:00.000Z');
      pendingUpdates.push({
        update_id: 2,
        message: { message_id: 2, from: { id: 7001, is_bot: false }, chat: { id: 55500, type: 'private' }, text: 'hello' },
      });

      await waitFor(() => replies.some(r => r.includes('Inbound prompts are disabled')));
      expect(createdSession).toBe(false);
      runner.close();
    } finally {
      bridge.close();
    }
  });

  it('rejects cross-phone WhatsApp webhooks, prevents revoked connector reactivation, and bounds caches / turn.cancelled', async () => {
    const dir = await makeTempDir('extalia-sec-wa-rev-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-sec']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-sec-wa', 'mock_wa_token_sec');
      bridge.saveConnector({
        id: 'conn-sec-wa',
        provider: 'whatsapp',
        providerAccountId: 'phone-owned-1',
        secretRef: 'keychain:extalia-sec-wa',
        status: 'connected',
      });

      // Mismatched phone_number_id in webhook must be ignored without opting out local recipient
      const runner = new WhatsAppLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-sec-wa')!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-sec']) },
        now: () => '2026-11-30T10:00:00.000Z',
        hostId: 'sec-host',
        fetchImpl: async () => Response.json({ id: 'phone-owned-1', display_phone_number: '+1 555 010 0001' }),
      });
      await runner.start();
      runner.setRecipientState('+15550100088', {
        optInStatus: 'opted_in',
        lastInboundAtIso: '2026-11-30T09:50:00.000Z',
      });

      const appSecret = 'wa-app-secret-sec';
      const foreignWebhook = JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: 'phone-foreign-999' },
                  statuses: [{ id: 'wamid.foreign', status: 'failed', recipient_id: '+15550100088', timestamp: '1796032980' }],
                  messages: [{ from: '+15550100088', text: { body: 'STOP' } }],
                },
              },
            ],
          },
        ],
      });
      const sig = `sha256=${createHmac('sha256', appSecret).update(foreignWebhook).digest('hex')}`;
      const res = runner.handleWebhookPost(foreignWebhook, sig, appSecret);
      expect(res.ok).toBe(true);
      expect(res.reconciledStatuses).toBe(0);
      expect(res.optOutsProcessed).toBe(0);
      expect(runner.getRecipientState('+15550100088')?.optInStatus).toBe('opted_in');
      runner.close();

      // HostBridge forbids provider mutation & revoked-connector reactivation
      expect(() => bridge.saveConnector({
        id: 'conn-sec-wa',
        provider: 'discord',
        providerAccountId: 'phone-owned-1',
        secretRef: 'keychain:extalia-sec-wa',
        status: 'connected',
      })).toThrow(/Cannot change the provider/i);

      bridge.setConnectorStatus('conn-sec-wa', 'revoked');
      expect(() => bridge.setConnectorStatus('conn-sec-wa', 'connected')).toThrow(/cannot be re-enabled/i);
      expect(() => bridge.saveConnector({
        id: 'conn-sec-wa',
        provider: 'whatsapp',
        providerAccountId: 'phone-owned-1',
        secretRef: 'keychain:extalia-sec-wa',
        status: 'connected',
      })).toThrow(/cannot be re-enabled/i);

      // Bounded cache utility evicts oldest entries cleanly
      const m = new Map<string, number>();
      setBoundedMapEntry(m, 'a', 1, 2);
      setBoundedMapEntry(m, 'b', 2, 2);
      setBoundedMapEntry(m, 'c', 3, 2);
      expect([...m.keys()]).toEqual(['b', 'c']);
    } finally {
      bridge.close();
    }
  });

  it('isolates primary lead replies from subagent/curator events across Discord, Telegram, and WhatsApp', async () => {
    expect(isPrimaryLeadAgent(undefined)).toBe(true);
    expect(isPrimaryLeadAgent('primary')).toBe(true);
    expect(isPrimaryLeadAgent('worker-backend')).toBe(false);
    expect(isInternalCuratorSubagent({ subagentId: 'learning-1', role: 'Skills curator' })).toBe(true);
    expect(isInternalCuratorSubagent({ subagentId: 'knowledge-curator-1', role: 'Project Knowledge curator' })).toBe(true);
    expect(isInternalCuratorSubagent({ subagentId: 'worker-backend', role: 'Backend' })).toBe(false);

    const dir = await makeTempDir('extalia-sec-orch-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-sec']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-orch-dc', 'mock_discord_bot_token_orch');
      await secrets.put('keychain:extalia-orch-tg', '987654321:mock_tg_bot_token_orch_12345');
      await secrets.put('keychain:extalia-orch-wa', 'EAA_mock_wa_token_orch_1234567890');

      const dcConn = bridge.saveConnector({
        id: 'conn-orch-dc',
        provider: 'discord',
        providerAccountId: 'app-orch-dc',
        secretRef: 'keychain:extalia-orch-dc',
        status: 'connected',
      }).connectors.find(c => c.id === 'conn-orch-dc')!;
      const tgConn = bridge.saveConnector({
        id: 'conn-orch-tg',
        provider: 'telegram',
        providerAccountId: 'tg-orch',
        secretRef: 'keychain:extalia-orch-tg',
        status: 'connected',
      }).connectors.find(c => c.id === 'conn-orch-tg')!;
      const waConn = bridge.saveConnector({
        id: 'conn-orch-wa',
        provider: 'whatsapp',
        providerAccountId: 'wa-phone-orch',
        secretRef: 'keychain:extalia-orch-wa',
        status: 'connected',
      }).connectors.find(c => c.id === 'conn-orch-wa')!;

      const dcRoute = bridge.routing.createRoute({
        connectorId: dcConn.id,
        providerAccountId: 'guild-orch-1',
        channelId: 'chan-orch-1',
        workspaceId: 'ws-sec',
        mode: 'reuse-pinned',
        audience: 'private',
        inboundEnabled: true,
        outboundEnabled: true,
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: dcRoute.id,
        routeRevision: dcRoute.policyRevision,
        channelId: 'chan-orch-1',
        sessionId: 'sess-orch-1',
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });

      const tgRoute = bridge.routing.createRoute({
        connectorId: tgConn.id,
        providerAccountId: 'tg-orch',
        channelId: '555111',
        workspaceId: 'ws-sec',
        mode: 'reuse-pinned',
        audience: 'private',
        inboundEnabled: true,
        outboundEnabled: true,
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: tgRoute.id,
        routeRevision: tgRoute.policyRevision,
        channelId: '555111',
        sessionId: 'sess-orch-1',
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });

      const waRoute = bridge.routing.createRoute({
        connectorId: waConn.id,
        providerAccountId: 'wa-phone-orch',
        channelId: '+15550100099',
        workspaceId: 'ws-sec',
        mode: 'reuse-pinned',
        audience: 'private',
        inboundEnabled: true,
        outboundEnabled: true,
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });
      bridge.routing.createBinding({
        routeId: waRoute.id,
        routeRevision: waRoute.policyRevision,
        channelId: '+15550100099',
        sessionId: 'sess-orch-1',
        registeredWorkspaceIds: new Set(['ws-sec']),
        now: '2026-11-30T10:00:00.000Z',
      });

      class MockWs implements DiscordWebSocketLike {
        readyState = 1;
        onopen: ((event: unknown) => void) | null = null;
        onmessage: ((event: unknown) => void) | null = null;
        onclose: ((event: unknown) => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void {
          this[`on${type}` as const] = listener;
        }
        removeEventListener(): void {}
        send(): void {}
        close(): void { this.readyState = 3; }
      }

      const ws = new MockWs();
      const dcRunner = new DiscordLiveConnectorRunner({
        connector: bridge.store.getConnector(dcConn.id)!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-sec']) },
        now: () => '2026-11-30T10:05:00.000Z',
        hostId: 'sec-host',
        webSocketFactory: () => {
          queueMicrotask(() => {
            ws.onopen?.({});
            ws.onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }) });
            ws.onmessage?.({
              data: JSON.stringify({
                op: 0,
                t: 'READY',
                s: 1,
                d: { user: { id: 'bot-orch-dc', username: 'extalia_bot' }, guilds: [{ id: 'guild-orch-1' }] },
              }),
            });
          });
          return ws;
        },
        fetchImpl: async input => {
          const url = String(input);
          if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://gateway.discord.gg' });
          if (url.endsWith('/users/@me')) return Response.json({ id: 'bot-orch-dc', username: 'extalia_bot' });
          if (url.endsWith('/oauth2/applications/@me')) return Response.json({ id: 'app-orch-dc' });
          if (url.endsWith('/guilds/guild-orch-1')) return Response.json({ id: 'guild-orch-1', name: 'Orch Guild' });
          if (url.endsWith('/guilds/guild-orch-1/channels')) return Response.json([{ id: 'chan-orch-1', name: 'general', type: 0 }]);
          return Response.json({ id: 'msg-1' });
        },
      });
      await dcRunner.start();
      await waitFor(() => dcRunner.getSnapshot().state === 'connected');

      const tgRunner = new TelegramLiveConnectorRunner({
        connector: bridge.store.getConnector(tgConn.id)!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-sec']) },
        now: () => '2026-11-30T10:05:00.000Z',
        hostId: 'sec-host',
        pollTimeoutSeconds: 0,
        pollIntervalMs: 5000,
        fetchImpl: async input => {
          const url = String(input);
          if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { id: 88, username: 'orch_tg_bot' } });
          if (url.endsWith('/getUpdates')) return Response.json({ ok: true, result: [] });
          if (url.endsWith('/setMyCommands')) return Response.json({ ok: true, result: true });
          return Response.json({ ok: true, result: { message_id: 1 } });
        },
      });
      await tgRunner.start();

      const waRunner = new WhatsAppLiveConnectorRunner({
        connector: bridge.store.getConnector(waConn.id)!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-sec']) },
        now: () => '2026-11-30T10:05:00.000Z',
        hostId: 'sec-host',
        fetchImpl: async () => Response.json({ id: 'wa-phone-orch', display_phone_number: '+1 555 010 0099' }),
      });
      await waRunner.start();
      waRunner.setRecipientState('+15550100099', {
        optInStatus: 'opted_in',
        lastInboundAtIso: '2026-11-30T10:00:00.000Z',
      });

      let eventSeq = 1;
      const emitAll = (body: EventBody, agentId = 'primary') => {
        const evt: ExtaliaEvent = {
          v: 'extalia.v0',
          id: `evt-orch-${eventSeq++}`,
          at: '2026-11-30T10:05:00.000Z',
          sessionId: 'sess-orch-1',
          agentId,
          source: { runtime: 'extalia-native', channel: 'stream' },
          body,
        };
        dcRunner.handleHostEvent(evt);
        tgRunner.handleHostEvent(evt);
        waRunner.handleHostEvent(evt);
      };

      // Stale previous buffer must be cleared on new primary prompt submission
      emitAll({ type: 'model.completed', text: 'Stale reply from prior turn' }, 'primary');
      emitAll({ type: 'prompt.submitted', text: 'New task', via: 'extalia' }, 'primary');

      // Subagents & internal curators
      emitAll({ type: 'subagent.spawned', subagentId: 'worker-backend', role: 'Backend', label: 'Backend' }, 'primary');
      emitAll({ type: 'subagent.spawned', subagentId: 'learning-1', role: 'Skills curator', label: 'Post-task learning' }, 'primary');
      emitAll({ type: 'subagent.spawned', subagentId: 'knowledge-curator-1', role: 'Project Knowledge curator', label: 'Knowledge' }, 'primary');

      // Primary answer arrives, then non-primary curator/worker events attempt interference
      emitAll({ type: 'model.completed', text: 'Lead final synthesis' }, 'primary');
      emitAll({ type: 'model.completed', text: 'Post-task model response processed by the Rust curator.' }, 'learning-1');
      emitAll({ type: 'turn.completed', summary: 'Curator done' }, 'learning-1');
      emitAll({ type: 'turn.failed', error: 'Transient worker failure' }, 'worker-backend');

      const outboxBeforePrimaryTurn = bridge.store.database
        .prepare('SELECT connector_id, safe_text FROM gateway_outbox')
        .all() as Array<{ connector_id: string; safe_text: string }>;
      expect(outboxBeforePrimaryTurn).toHaveLength(0);

      // Now primary turn completes — each connector gets 1 clean reply with Backend team header only
      emitAll({ type: 'turn.completed' }, 'primary');

      const outboxRows = bridge.store.database
        .prepare('SELECT connector_id, safe_text FROM gateway_outbox ORDER BY connector_id')
        .all() as Array<{ connector_id: string; safe_text: string }>;
      expect(outboxRows).toHaveLength(3);
      for (const row of outboxRows) {
        expect(row.safe_text).toContain('[Team: Backend]');
        expect(row.safe_text).toContain('Lead final synthesis');
        expect(row.safe_text).not.toContain('Skills curator');
        expect(row.safe_text).not.toContain('Rust curator');
        expect(row.safe_text).not.toContain('Transient worker failure');
      }

      dcRunner.close();
      tgRunner.close();
      waRunner.close();
    } finally {
      bridge.close();
    }
  });

  it('keeps unbound Discord channels silent on chatter but sends setup guidance on @mention', async () => {
    const dir = await makeTempDir('extalia-sec-dc-unbound-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-sec']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-dc-unbound', 'mock_discord_bot_token_unbound');
      const dcConn = bridge.saveConnector({
        id: 'conn-dc-unbound',
        provider: 'discord',
        providerAccountId: 'app-dc-unbound',
        secretRef: 'keychain:extalia-dc-unbound',
        status: 'connected',
      }).connectors.find(c => c.id === 'conn-dc-unbound')!;

      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const ws: DiscordWebSocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        addEventListener(type, listener) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(listener);
        },
        removeEventListener() {},
        send() {},
        close() {},
      };
      const postedMessages: string[] = [];

      const runner = new DiscordLiveConnectorRunner({
        connector: bridge.store.getConnector(dcConn.id)!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-sec']) },
        now: () => '2026-11-30T10:10:00.000Z',
        hostId: 'sec-host',
        webSocketFactory: () => {
          queueMicrotask(() => {
            for (const fn of listeners.get('open') ?? []) fn({});
            for (const fn of listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }) });
              fn({
                data: JSON.stringify({
                  op: 0,
                  t: 'READY',
                  s: 1,
                  d: { user: { id: 'bot-dc-u1', username: 'extalia_bot' }, guilds: [{ id: 'guild-unbound-1' }] },
                }),
              });
            }
          });
          return ws;
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/gateway/bot')) return Response.json({ url: 'wss://gateway.discord.gg' });
          if (url.endsWith('/users/@me')) return Response.json({ id: 'bot-dc-u1', username: 'extalia_bot' });
          if (url.endsWith('/oauth2/applications/@me')) return Response.json({ id: 'app-dc-unbound' });
          if (url.endsWith('/guilds/guild-unbound-1')) return Response.json({ id: 'guild-unbound-1', name: 'Unbound Guild' });
          if (url.endsWith('/guilds/guild-unbound-1/channels')) return Response.json([{ id: 'chan-u1', name: 'general', type: 0 }]);
          if (url.includes('/channels/chan-u1/messages') && init?.method === 'POST') {
            const payload = JSON.parse(String(init.body ?? '{}')) as { content?: string };
            postedMessages.push(payload.content ?? '');
            return Response.json({ id: `notice-${postedMessages.length}` });
          }
          return Response.json({});
        },
      });
      await runner.start();
      await waitFor(() => runner.getSnapshot().state === 'connected');

      // 1. Plain chatter in unbound channel stays silent
      for (const fn of listeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            op: 0,
            t: 'MESSAGE_CREATE',
            s: 2,
            d: {
              id: 'msg-chatter-1',
              guild_id: 'guild-unbound-1',
              channel_id: 'chan-u1',
              author: { id: 'user-u-123', bot: false },
              content: 'just chatting without mention',
            },
          }),
        });
      }
      await pause(40);
      expect(postedMessages).toHaveLength(0);

      // 2. Explicit @mention receives helpful IDs to complete Step 2 & Step 3
      for (const fn of listeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            op: 0,
            t: 'MESSAGE_CREATE',
            s: 3,
            d: {
              id: 'msg-mention-1',
              guild_id: 'guild-unbound-1',
              channel_id: 'chan-u1',
              author: { id: 'user-u-123', bot: false },
              content: '<@bot-dc-u1> halo',
            },
          }),
        });
      }
      await waitFor(() => postedMessages.length === 1);
      expect(postedMessages[0]).toContain('guild-unbound-1');
      expect(postedMessages[0]).toContain('chan-u1');
      expect(postedMessages[0]).toContain('user-u-123');

      runner.close();
    } finally {
      bridge.close();
    }
  });
});
