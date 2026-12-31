import { AGENT_HOST_METHODS, requiredBridgeScopeForMethod, type WhatsAppConfigInput, type WorkspaceSystemReport } from '@extalia/platform';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { GatewayStore } from '../src/gateway/store.js';
import { sendWhatsAppCloudMessage, type WhatsAppFetch } from '../src/gateway/whatsapp.js';
import { WA_CALLBACK, type WhatsAppHandler } from '../src/gateway/whatsappEdge.js';
import { WhatsAppMonitor } from '../src/gateway/whatsappMonitor.js';
import { MemorySecretStore } from '../src/secrets.js';
import { useTempDirs } from './helpers.js';

const temp = useTempDirs();
const setup: Extract<WhatsAppConfigInput, { enabled: true }> = {
  enabled: true, consent: true, complianceSignOffId: 'example-approval',
  workspaceId: 'studio', businessAccountId: '999', phoneNumberId: '777', recipient: '15550100999',
  port: 18762, accessToken: 'synthetic-access', appSecret: 'synthetic-app', verifyToken: 'synthetic-verify-token',
  monthlyBudgetLimit: 100, workspaceBudgetLimit: 10, estimatedCost: 5,
};

function report(id: string): WorkspaceSystemReport {
  const at = new Date().toISOString();
  return {
    id, revision: 1, source: 'schedule-run', sourceJobId: 'example', workspaceId: setup.workspaceId,
    outcome: 'completed', targetSelection: 'inbox', audienceScopeId: 'example', committedAt: at, lastUpdatedAt: at,
    problems: ['private content must never appear'],
  };
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  while (cleanup.length) cleanup.pop()!();
});

async function fixture(fetchImpl?: WhatsAppFetch) {
  const store = await GatewayStore.open(path.join(await temp(), 'gateway.sqlite'));
  cleanup.push(() => store.close());
  const secrets = new MemorySecretStore();
  let boundary = 'first';
  let hook: WhatsAppHandler = () => { throw new Error('No listener'); };
  const sent: string[] = [];
  const open = () => {
    const monitor = new WhatsAppMonitor(store, secrets, () => boundary, {
      listen: async (_port, handler) => {
        hook = handler;
        return () => { hook = () => ({ code: 410 }); };
      },
      fetch: async (url, init) => {
        if (init?.body) sent.push(init.body);
        if (fetchImpl) return fetchImpl(url, init);
        return Response.json({ messages: [{ id: 'wamid.' + sent.length }] });
      },
    });
    cleanup.push(() => monitor.close());
    return monitor;
  };
  function callback(data: Record<string, unknown>, secret = setup.appSecret, account = setup.businessAccountId) {
    const value = { messaging_product: 'whatsapp', metadata: { phone_number_id: setup.phoneNumberId }, ...data };
    const body = Buffer.from(JSON.stringify({
      object: 'whatsapp_business_account', entry: [{ id: account, changes: [{ field: 'messages', value }] }],
    }));
    const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    return hook({ method: 'POST', url: WA_CALLBACK, signature, body }).code;
  }
  const text = (body: string, from = setup.recipient) => ({
    messages: [{ type: 'text', id: 'wamid.in', from, text: { body }, timestamp: String(Math.floor(Date.now() / 1000)) }],
  });
  const status = (state: string, id = 'wamid.1', recipient = setup.recipient, callbackId?: string) =>
    callback({ statuses: [{ id, status: state, recipient_id: recipient, biz_opaque_callback_data: callbackId }] });
  return { open, monitor: open(), store, sent, callback, text, status, edge: () => hook, move: () => { boundary = 'changed'; } };
}

it('restricts WhatsApp management to admin and leaves all transport disabled by default', async () => {
  for (const method of ['whatsAppOverview', 'configureWhatsApp'] as const) {
    expect(AGENT_HOST_METHODS).toContain(method);
    expect(requiredBridgeScopeForMethod(method)).toBe('admin');
  }
  const { monitor, sent } = await fixture();
  await monitor.start();
  expect(monitor.overview().status).toBe('disabled');
  for (const input of [{ estimatedCost: 0 }, { complianceSignOffId: '' }, { port: 0 }, { recipient: 'abc' }]) {
    await expect(monitor.configure({ ...setup, ...input })).rejects.toThrow();
  }
  await monitor.notify(report('disabled'));
  expect(sent).toHaveLength(0);
});

it('requires a valid challenge and exact signed recipient, account and phone before arming', async () => {
  const { monitor, callback, text, sent, store, edge } = await fixture();
  const view = await monitor.configure(setup);
  expect(view.status).toBe('pending');
  const persisted = JSON.stringify(store.database.prepare('SELECT * FROM whatsapp_monitor').all()) + JSON.stringify(view);
  for (const value of [setup.recipient, setup.accessToken, setup.appSecret, setup.verifyToken]) {
    expect(persisted).not.toContain(value);
  }
  const get = { method: 'GET', body: Buffer.alloc(0), url: WA_CALLBACK + '?hub.mode=subscribe&hub.challenge=42&hub.verify_token=' };
  expect(edge()(get).code).toBe(403);
  expect(edge()({ ...get, url: get.url + setup.verifyToken })).toEqual({ code: 200, challenge: '42' });
  expect(edge()({ ...get, url: '/rpc' }).code).toBe(404);
  expect(edge()({ ...get, method: 'POST', body: Buffer.alloc(65537) }).code).toBe(413);
  const consent = text(view.challenge!);
  expect(callback(consent, 'wrong')).toBe(403);
  callback(consent, setup.appSecret, 'other-account');
  callback({ ...consent, metadata: { phone_number_id: 'other-phone' } });
  callback(text(view.challenge!, 'other-recipient'));
  callback(text('START'));
  await monitor.notify(report('pending'));
  expect(sent).toHaveLength(0);
  expect(callback(consent)).toBe(200);
  expect(monitor.overview().status).toBe('active');
  expect(monitor.overview().challenge).toBeUndefined();
  await monitor.notify({ ...report('other'), workspaceId: 'different' });
  await monitor.notify({ ...report('old'), committedAt: '2020-01-01T00:00:00.000Z' });
  await monitor.notify({ ...report('noop'), outcome: 'skipped' });
  expect(sent).toHaveLength(0);
});

it('records API acceptance separately from monotonic receipts and deduplicates across restart', async () => {
  const { monitor, open, callback, text, sent, status, move } = await fixture();
  callback(text((await monitor.configure(setup)).challenge!));
  await Promise.all([monitor.notify(report('same')), monitor.notify(report('same'))]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('Scheduled task completed.');
  expect(sent[0]).not.toContain('private content');
  expect(monitor.overview().receipts[0]?.state).toBe('accepted');
  status('delivered', 'wamid.1', 'another');
  status('read', 'unknown');
  expect(monitor.overview().receipts[0]?.state).toBe('accepted');
  status('delivered');
  status('sent');
  status('failed');
  expect(monitor.overview().receipts[0]?.state).toBe('delivered');
  monitor.close();
  const restored = open();
  await restored.start();
  status('read');
  await restored.notify(report('same'));
  expect(restored.overview().receipts[0]?.state).toBe('read');
  expect(restored.overview().workspaceReserved).toBe(5);
  move();
  await restored.notify(report('stale'));
  expect(restored.overview().status).toBe('stale');
  expect(sent).toHaveLength(1);
});

it('reserves the full budget even on ambiguous timeouts and correlates late callbacks', async () => {
  const { monitor, callback, text, sent, status } = await fixture(async () => { throw new Error('timeout'); });
  callback(text((await monitor.configure(setup)).challenge!));
  await Promise.all(['a', 'b', 'c'].map(id => monitor.notify(report(id))));
  expect(sent).toHaveLength(2);
  expect(monitor.overview().monthlyReserved).toBe(10);
  expect(monitor.overview().receipts[0]?.reason).toBe('budget');
  expect(monitor.overview().receipts[1]?.state).toBe('unknown');
  status('delivered', 'wamid.late', setup.recipient, JSON.parse(sent[1]!).biz_opaque_callback_data);
  expect(monitor.overview().receipts[1]?.state).toBe('delivered');
  await monitor.configure({ enabled: false });
  callback(text((await monitor.configure(setup)).challenge!));
  await monitor.notify(report('more'));
  expect(sent).toHaveLength(2);
});

it('immediately revokes on STOP and requires a fresh setup to resume', async () => {
  const { monitor, callback, text, sent, edge } = await fixture();
  const view = await monitor.configure(setup);
  callback(text(view.challenge!));
  callback(text('BERHENTI'));
  callback(text(view.challenge!));
  expect(monitor.overview().status).toBe('revoked');
  await monitor.notify(report('late'));
  expect(sent).toHaveLength(0);
  expect((await monitor.configure({ enabled: false })).status).toBe('disabled');
  expect(edge()({ method: 'GET', url: WA_CALLBACK, body: Buffer.alloc(0) }).code).toBe(410);
});

it('checks template approval on each closed-window dispatch and rechecks consent after awaiting Meta', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const template = { name: 'workspace_status', language: 'en_US' };
  let category = 'MARKETING';
  let beforeResponse = () => {};
  const { monitor, callback, text, sent } = await fixture(async url => {
    if (url.includes('message_templates?')) {
      beforeResponse();
      return Response.json({ data: [{ ...template, status: 'APPROVED', category }] });
    }
    return Response.json({ messages: [{ id: 'wamid.example' }] });
  });
  callback(text((await monitor.configure({ ...setup, template })).challenge!));
  vi.setSystemTime(Date.now() + 86_401_000);
  await monitor.notify(report('first'));
  expect(sent).toHaveLength(0);
  expect(monitor.overview().receipts[0]?.reason).toBe('template');
  category = 'UTILITY';
  await monitor.notify(report('second'));
  expect(JSON.parse(sent[0]!)).toMatchObject({ type: 'template', template: { name: template.name } });
  beforeResponse = () => { callback(text('STOP')); };
  await monitor.notify(report('third'));
  expect(sent).toHaveLength(1);
});

it('rejects sending a different template from the one authorized by policy', async () => {
  const template = { name: 'workspace_status', language: 'en_US', category: 'utility' as const };
  const fetchImpl = vi.fn();
  const result = await sendWhatsAppCloudMessage({
    accessToken: setup.accessToken, phoneNumberId: setup.phoneNumberId, recipientPhone: setup.recipient,
    policy: {
      ...setup, waEnabled: true, signalClass: 'terminal', nowIso: new Date().toISOString(), optInStatus: 'opted_in',
      template, templateRegistry: [{ ...template, approved: true }], monthlySpent: 0, workspaceSpent: 0,
    },
    template: { ...template, name: 'other' }, messageText: 'message', fetchImpl,
  });
  expect(result).toMatchObject({ kind: 'permanent-blocked', errorCode: 'template_invalid' });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('revokes consent on system identity change including system.customer', async () => {
  const { monitor, callback, text, sent } = await fixture();
  const view = await monitor.configure(setup);
  callback(text(view.challenge!));
  expect(monitor.overview().status).toBe('active');
  expect(callback({
    messages: [{ type: 'system', id: 'wamid.sys', system: { type: 'user_changed_number', customer: setup.recipient } }],
  })).toBe(200);
  expect(monitor.overview().status).toBe('revoked');
  callback(text(view.challenge!));
  await monitor.notify(report('after-identity-change'));
  expect(sent).toHaveLength(0);
});

it('handles colliding wamid correlation without 503 or downgrading earlier delivered receipts', async () => {
  let calls = 0;
  let onBeforeResolve = () => {};
  const { monitor, callback, text, sent, status, store } = await fixture(async () => {
    calls += 1;
    if (calls === 1) {
      onBeforeResolve();
      return Response.json({ messages: [{ id: 'wamid.race' }] });
    }
    throw new Error('timeout');
  });
  callback(text((await monitor.configure(setup)).challenge!));
  onBeforeResolve = () => {
    const firstCallback = JSON.parse(sent[0]!).biz_opaque_callback_data as string;
    expect(status('delivered', 'wamid.race', setup.recipient, firstCallback)).toBe(200);
  };
  await monitor.notify(report('first'));
  expect(monitor.overview().receipts[0]?.state).toBe('delivered');
  await monitor.notify(report('second'));
  const secondCallback = JSON.parse(sent[1]!).biz_opaque_callback_data as string;
  expect(status('read', 'wamid.race', setup.recipient, secondCallback)).toBe(200);
  const rows = store.database.prepare('SELECT report, state, wamid FROM whatsapp_receipts ORDER BY rowid ASC').all();
  expect(rows).toEqual([
    { report: 'first', state: 'read', wamid: 'wamid.race' },
    { report: 'second', state: 'unknown', wamid: null },
  ]);
});

it('blocks closed-window alerts without a template at zero reserved cost and rejects weak setup secrets', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { monitor, callback, text, sent } = await fixture();
  for (const bad of [
    { verifyToken: 'short-token' },
    { verifyToken: setup.appSecret },
    { verifyToken: setup.accessToken },
    { estimatedCost: setup.workspaceBudgetLimit + 1 },
  ]) {
    await expect(monitor.configure({ ...setup, ...bad })).rejects.toThrow();
  }
  callback(text((await monitor.configure(setup)).challenge!));
  vi.setSystemTime(Date.now() + 86_401_000);
  await monitor.notify(report('window-closed'));
  expect(sent).toHaveLength(0);
  expect(monitor.overview().monthlyReserved).toBe(0);
  expect(monitor.overview().receipts[0]).toMatchObject({ state: 'blocked', reason: 'window' });
});
