import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayHostBridge } from '../src/gateway/hostBridge.js';
import { HostGatewaySecretStore } from '../src/gateway/discordRuntime.js';
import { WhatsAppLiveConnectorRunner } from '../src/gateway/whatsappRuntime.js';
import { MemorySecretStore } from '../src/secrets.js';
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

describe('WhatsAppLiveManager & ADR 0101 fail-closed runtime', () => {
  it('stays offline without secrets, verifies Cloud API phone profile, and tests/reconnects via host RPCs', async () => {
    const root = await makeTempDir('extalia-wa-host-');
    const homeDir = path.join(root, 'home');
    const extaliaHome = path.join(root, 'extalia-home');
    await mkdir(homeDir, { recursive: true });

    const fetchCalls: string[] = [];
    const syntheticToken = 'mock_whatsapp_cloud_access_token_xyz';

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
      fetch: async input => {
        const url = String(input);
        fetchCalls.push(url);
        if (url.includes('graph.facebook.com/v21.0/phone-demo-001')) {
          return Response.json({
            id: 'phone-demo-001',
            display_phone_number: '+1 555 010 0099',
            verified_name: 'Extalia Operations',
          });
        }
        return Response.json({}, { status: 404 });
      },
    });
    runtimes.push(runtime);

    // 1. Save WhatsApp connector without secret -> zero network calls, transport unchanged
    const noSecretOverview = await runtime.host.saveGatewayConnector!({
      id: 'conn-wa-live',
      provider: 'whatsapp',
      providerAccountId: 'phone-demo-001',
      secretRef: 'keychain:extalia-gateway-whatsapp-1',
      status: 'connected',
    });
    expect(fetchCalls).toHaveLength(0);
    const noSecretConn = noSecretOverview.connectors.find(c => c.id === 'conn-wa-live')!;
    expect(noSecretConn.credentialStored).toBe(false);
    expect(noSecretConn.liveState?.state).toBe('idle');

    // 2. Save with token -> probes Meta Graph API v21.0 and connects cleanly
    const liveOverview = await runtime.host.saveGatewayConnector!({
      id: 'conn-wa-live',
      provider: 'whatsapp',
      providerAccountId: 'phone-demo-001',
      secretRef: 'keychain:extalia-gateway-whatsapp-1',
      status: 'connected',
    }, syntheticToken);
    const liveConn = liveOverview.connectors.find(c => c.id === 'conn-wa-live')!;
    expect(liveConn.credentialStored).toBe(true);
    expect(liveConn.liveState?.state).toBe('connected');
    expect(liveConn.liveState?.botTag).toBe('+1 555 010 0099');
    expect(JSON.stringify(liveOverview)).not.toContain(syntheticToken);

    // 3. Host RPC testGatewayConnector, reconnectGatewayConnector, and gatewayServiceStatus work end-to-end
    const probeResult = await runtime.host.testGatewayConnector!('conn-wa-live');
    expect(probeResult.ok).toBe(true);
    expect(probeResult.provider).toBe('whatsapp');
    expect(probeResult.identity).toBe('+1 555 010 0099');

    const reconnected = await runtime.host.reconnectGatewayConnector!('conn-wa-live');
    expect(reconnected.connectors.find(c => c.id === 'conn-wa-live')?.liveState?.state).toBe('connected');

    const serviceView = await runtime.host.gatewayServiceStatus!();
    expect(serviceView.autoStartGatewaysOnLaunch).toBe(true);
    expect(serviceView.connectedCount).toBe(1);
    expect(serviceView.enabledCount).toBe(1);
    expect(serviceView.standaloneGatewayCommand).toBe('extalia gateway start');
    expect(serviceView.installGatewayOnlyCommand).toBe('extalia service install --gateway-only');
  });

  it('enforces ADR 0101 fail-closed policy on outbox sends and reconciles STOP opt-out + delivery webhooks', async () => {
    const dir = await makeTempDir('extalia-wa-adr0101-');
    const bridge = await GatewayHostBridge.open({
      dbPath: path.join(dir, 'gateway.sqlite'),
      validateWorkspace: () => undefined,
      listRegisteredWorkspaceIds: () => new Set(['ws-wa']),
    });
    try {
      const secrets = new HostGatewaySecretStore(new MemorySecretStore());
      await secrets.put('keychain:extalia-wa-unit', 'mock_wa_token_unit');
      bridge.saveConnector({
        id: 'conn-wa-unit',
        provider: 'whatsapp',
        providerAccountId: 'phone-unit-1',
        secretRef: 'keychain:extalia-wa-unit',
        status: 'connected',
      });
      const route = bridge.routing.createRoute({
        connectorId: 'conn-wa-unit',
        providerAccountId: 'phone-unit-1',
        channelId: '+15550100088',
        workspaceId: 'ws-wa',
        mode: 'reuse-pinned',
        audience: 'private',
        registeredWorkspaceIds: new Set(['ws-wa']),
        now: '2026-11-30T10:00:00.000Z',
      });
      const binding = bridge.routing.createBinding({
        routeId: route.id,
        routeRevision: route.policyRevision,
        channelId: '+15550100088',
        sessionId: 'sess-wa-1',
        registeredWorkspaceIds: new Set(['ws-wa']),
        now: '2026-11-30T10:00:00.000Z',
      });

      const sentPayloads: Array<Record<string, unknown>> = [];
      let wamidSeq = 0;

      // Runner WITHOUT complianceSignOffId must block fail-closed and make ZERO POST /messages requests
      const blockedRunner = new WhatsAppLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-wa-unit')!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-wa']) },
        now: () => '2026-11-30T10:01:00.000Z',
        hostId: 'test-host',
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('?fields=')) {
            return Response.json({ id: 'phone-unit-1', display_phone_number: '+1 555 010 0001' });
          }
          if (url.endsWith('/messages')) {
            sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          }
          return Response.json({ messages: [{ id: `wamid.${++wamidSeq}` }] });
        },
      });
      await blockedRunner.start();
      blockedRunner.setRecipientState('+15550100088', {
        optInStatus: 'opted_in',
        lastInboundAtIso: '2026-11-30T09:30:00.000Z',
      });
      bridge.outbox.enqueue({
        connectorId: 'conn-wa-unit',
        targetBindingId: binding.id,
        targetBindingRevision: binding.policyRevision,
        reportOrSourceEventId: 'evt-blocked-1',
        senderKind: 'gateway-system',
        format: 'milestone',
        messageClass: 'attention',
        audience: 'private',
        recipientId: '+15550100088',
        consentVerified: true,
        rawText: 'Approval needed',
        now: '2026-11-30T10:01:00.000Z',
      });
      await blockedRunner.drainOutbox();
      expect(sentPayloads).toHaveLength(0);
      const blockedRow = bridge.store.database
        .prepare("SELECT state, last_provider_error FROM gateway_outbox WHERE connector_id = 'conn-wa-unit'")
        .get() as { state: string; last_provider_error: string };
      expect(blockedRow.state).toBe('blocked');
      expect(blockedRow.last_provider_error).toContain('complianceSignOffId');
      blockedRunner.close();

      // Runner WITH complianceSignOffId, opted-in recipient & open 24h window dispatches permitted signal
      const compliantRunner = new WhatsAppLiveConnectorRunner({
        connector: bridge.store.getConnector('conn-wa-unit')!,
        bridge,
        secrets,
        host: { getRegisteredWorkspaceIds: () => new Set(['ws-wa']) },
        now: () => '2026-11-30T10:02:00.000Z',
        hostId: 'test-host',
        complianceSignOffId: 'meta-compliance-signoff-001',
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('?fields=')) {
            return Response.json({ id: 'phone-unit-1', display_phone_number: '+1 555 010 0001' });
          }
          if (url.endsWith('/messages')) {
            sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          }
          return Response.json({ messages: [{ id: `wamid.${++wamidSeq}` }] });
        },
      });
      await compliantRunner.start();
      compliantRunner.setRecipientState('+15550100088', {
        optInStatus: 'opted_in',
        lastInboundAtIso: '2026-11-30T09:30:00.000Z',
      });
      bridge.outbox.enqueue({
        connectorId: 'conn-wa-unit',
        targetBindingId: binding.id,
        targetBindingRevision: binding.policyRevision,
        reportOrSourceEventId: 'evt-ok-1',
        senderKind: 'gateway-system',
        format: 'milestone',
        messageClass: 'terminal',
        audience: 'private',
        recipientId: '+15550100088',
        consentVerified: true,
        rawText: 'Run completed successfully.',
        now: '2026-11-30T10:02:00.000Z',
      });
      await compliantRunner.drainOutbox();
      expect(sentPayloads).toHaveLength(1);
      expect(compliantRunner.getDeliveryState('wamid.1')).toBe('accepted');

      // Verified Meta webhook updates delivery state monotonically and processes STOP opt-out
      const appSecret = 'mock-meta-app-secret';
      const webhookPayload = JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [
                    { id: 'wamid.1', status: 'delivered', recipient_id: '+15550100088', timestamp: '1796032980' },
                  ],
                  messages: [
                    { from: '+15550100088', text: { body: 'BERHENTI' } },
                  ],
                },
              },
            ],
          },
        ],
      });
      const sig = `sha256=${createHmac('sha256', appSecret).update(webhookPayload).digest('hex')}`;
      const webhookRes = compliantRunner.handleWebhookPost(webhookPayload, sig, appSecret);
      expect(webhookRes.ok).toBe(true);
      expect(webhookRes.reconciledStatuses).toBe(1);
      expect(webhookRes.optOutsProcessed).toBe(1);
      expect(compliantRunner.getDeliveryState('wamid.1')).toBe('delivered');
      expect(compliantRunner.getRecipientState('+15550100088')?.optInStatus).toBe('opted_out');

      await pause(10);
      compliantRunner.close();
    } finally {
      bridge.close();
    }
  });
});
