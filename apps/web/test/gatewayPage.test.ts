import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GatewayPage } from '../src/gateway/GatewayPage';
import { createMockPlatform } from '../src/host/mockHost';
import { MESSAGES } from '../src/i18n';

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

describe('Dedicated GatewayPage (Discord, Telegram, WhatsApp & Orchestration)', () => {
  it('renders Discord, Telegram, WhatsApp, and Diagnostics tabs cleanly in EN and ID', async () => {
    const platform = createMockPlatform({ seed: 'ready', host: 'bridge' });
    const agents = platform.capabilities.agents!;
    const hostState = await agents.getState();
    const overview = await agents.gatewayOverview!();
    const inbox = await agents.listWorkspaceReports!(hostState.workspaces[0]!.id);
    const diagnostics = await agents.gatewayDiagnostics!();
    const serviceStatus = await agents.gatewayServiceStatus!();

    for (const lang of ['en', 'id'] as const) {
      const t = MESSAGES[lang];
      for (const tab of ['discord', 'telegram', 'whatsapp', 'diagnostics'] as const) {
        const html = renderToStaticMarkup(createElement(GatewayPage, {
          t,
          agents,
          state: hostState,
          initialTab: tab,
          initialOverview: overview,
          initialInbox: inbox,
          initialDiagnostics: diagnostics,
          initialServiceStatus: serviceStatus,
        }));
        expect(html).toContain(escapeHtml(t.gatewayPage.title));
        expect(html).toContain(escapeHtml(t.gatewayPage.tabs[tab]));
        expect(html).toContain(escapeHtml(t.gatewayPage.reconnectAll));
        expect(html).toContain(escapeHtml(t.gatewayPage.serviceCard.title));
        expect(html).toContain('extalia gateway start');
        expect(html).toContain('extalia service install --gateway-only');
        expect(html).toContain(escapeHtml(t.gatewayPage.serviceCard.installGatewayOnlyBtn));
        if (tab === 'discord') {
          expect(html).toContain(escapeHtml(t.gatewayPage.steps.step1Title));
          expect(html).toContain(escapeHtml(t.gatewayPage.steps.step2Title));
          expect(html).toContain(escapeHtml(t.gatewayPage.steps.step3Title));
          expect(html).toContain('#general');
          expect(html).toContain(escapeHtml(t.gatewayPage.testConnection));
          expect(html).toContain(escapeHtml(t.gatewayPage.orchestration.title));
        } else if (tab === 'telegram') {
          expect(html).toContain('@BotFather');
          expect(html).toContain('extalia_demo_bot');
        } else if (tab === 'whatsapp') {
          expect(html).toContain('ADR 0101');
        } else {
          expect(html).toContain(escapeHtml(t.gatewaySettings.diagnostics.title));
          expect(html).toContain(escapeHtml(t.gatewaySettings.inbox.title));
        }
      }
    }
  });

  it('supports one-click challenge + confirm principal linking with operator preset permissions via mockHost', async () => {
    const platform = createMockPlatform({ seed: 'ready', host: 'bridge' });
    const agents = platform.capabilities.agents!;
    const issueSpy = vi.spyOn(agents, 'issueGatewayLinkChallenge');
    const confirmSpy = vi.spyOn(agents, 'confirmGatewayPrincipalLink');

    const overview = await agents.gatewayOverview!();
    const tg = overview.connectors.find(c => c.provider === 'telegram')!;
    const challenge = await agents.issueGatewayLinkChallenge!({ connectorId: tg.id });
    const afterConfirm = await agents.confirmGatewayPrincipalLink!({
      challengeId: challenge.challengeId,
      providerAccountId: tg.providerAccountId,
      externalActorId: '55501',
      permissionBands: ['read_status', 'view_reports', 'submit_prompt', 'manage_own_session'],
    });

    expect(issueSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const link = afterConfirm.links.find(l => l.externalActorId === '55501');
    expect(link?.state).toBe('active');
    expect(link?.permissionBands).toContain('submit_prompt');

    const probe = await agents.testGatewayConnector!(tg.id);
    expect(probe.ok).toBe(true);
    const afterReconnect = await agents.reconnectGatewayConnector!();
    expect(afterReconnect.connectors.length).toBeGreaterThan(0);

    const previewInstall = await agents.previewGatewayServiceInstall!('gateway-only');
    expect(previewInstall.supported).toBe(true);
    expect(previewInstall.mode).toBe('gateway-only');
    const installedStatus = await agents.applyGatewayServiceInstall!('gateway-only', {
      approved: true,
      expectedTargetPath: previewInstall.targetPath,
    });
    expect(installedStatus.installed).toBe(true);
    expect(installedStatus.serviceMode).toBe('gateway-only');

    const previewUninstall = await agents.previewGatewayServiceUninstall!();
    expect(previewUninstall.changes).toBe(true);
    const uninstalledStatus = await agents.applyGatewayServiceUninstall!({
      approved: true,
      expectedTargetPath: previewUninstall.targetPath,
    });
    expect(uninstalledStatus.installed).toBe(false);
  });

  it('defaults Discord Step 2 and Step 3 Server/Guild ID inputs to detected live Guild ID instead of Application ID', async () => {
    const platform = createMockPlatform({ seed: 'ready', host: 'bridge' });
    const agents = platform.capabilities.agents!;
    const hostState = await agents.getState();
    const overview = await agents.gatewayOverview!();
    const baseDiscord = overview.connectors.find(c => c.provider === 'discord')!;
    const customOverview = {
      ...overview,
      connectors: [
        {
          ...baseDiscord,
          id: 'conn-dc-app-id',
          provider: 'discord' as const,
          providerAccountId: 'app-id-123456',
          secretRef: 'keychain:extalia-gateway-discord-1',
          status: 'connected' as const,
          updatedAt: '2026-11-30T10:00:00.000Z',
          liveState: {
            connectorId: 'conn-dc-app-id',
            provider: 'discord' as const,
            state: 'connected' as const,
            botUserId: 'bot-u1',
            guilds: [
              {
                id: 'guild-live-999',
                name: 'Demo Guild',
                channels: [{ id: 'ch-general', name: 'general' }],
              },
            ],
          },
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(GatewayPage, {
      t: MESSAGES.id,
      agents,
      state: hostState,
      initialTab: 'discord',
      initialOverview: customOverview,
    }));

    expect(html).toContain(escapeHtml(MESSAGES.id.gatewayPage.discordAccountOptionalLabel));
    expect(html).toContain(escapeHtml(MESSAGES.id.gatewayPage.autoConnectToggle));
    expect(html).toContain(escapeHtml(MESSAGES.id.gatewayPage.advancedDiscordSummary));
    expect(html).toContain('value="guild-live-999"');
    expect(html).not.toContain('value="app-id-123456"');
  });
});
