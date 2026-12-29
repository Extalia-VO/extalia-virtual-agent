import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { createMockPlatform } from '../src/host/mockHost';
import { MESSAGES } from '../src/i18n';
import { exceedsAlertBudget, WhatsAppForm } from '../src/pages/settings/WhatsAppSettings';

it('checks both WhatsApp limits, accepts exact limits and waits for empty fields', () => {
  expect(exceedsAlertBudget(10, 10, 10)).toBe(false);
  expect(exceedsAlertBudget(10, 9, 20)).toBe(true);
  expect(exceedsAlertBudget(10, 20, 9)).toBe(true);
  expect(exceedsAlertBudget(10, 0, 0)).toBe(false);
});

it('explains consent and pricing in both languages and removes secrets from all settings responses', async () => {
  const agents = createMockPlatform({ seed: 'ready', host: 'bridge' }).capabilities.agents!;
  const { workspaces } = await agents.getState();
  expect((await agents.whatsAppOverview!()).status).toBe('disabled');
  const input = {
    enabled: true, workspaceId: workspaces[0]!.id, businessAccountId: '111', phoneNumberId: '222',
    recipient: '15550100999', accessToken: 'example-access', appSecret: 'example-app', verifyToken: 'example-verification',
    complianceSignOffId: 'example', consent: true, port: 18762, estimatedCost: 10, monthlyBudgetLimit: 100, workspaceBudgetLimit: 50,
  } as const;
  const view = await agents.configureWhatsApp!(input);
  expect(view).toMatchObject({ status: 'pending', recipientSuffix: '0999', workspaceId: input.workspaceId });
  const readBack = JSON.stringify([view, await agents.whatsAppOverview!()]);
  for (const value of [input.accessToken, input.appSecret, input.verifyToken, input.recipient]) {
    expect(readBack).not.toContain(value);
  }
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    const html = renderToStaticMarkup(createElement(WhatsAppForm, { t, workspaces, busy: false, onSave: vi.fn() }));
    expect(html.match(/type="password"/g)).toHaveLength(3);
    expect(html.match(/<fieldset/g)).toHaveLength(5);
    expect(html).toContain(t.gatewaySettings.companions.limits);
    expect(html).toContain(t.gatewaySettings.companions.approval);
    expect(html).toContain(t.gatewaySettings.whatsapp.consent);
    expect(html).toContain(t.gatewaySettings.whatsapp.budget);
    expect(html).toContain(t.gatewaySettings.whatsapp.templateHelp);
    expect(html).not.toContain(input.accessToken);
  }
  expect((await agents.configureWhatsApp!({ enabled: false })).status).toBe('disabled');
});
