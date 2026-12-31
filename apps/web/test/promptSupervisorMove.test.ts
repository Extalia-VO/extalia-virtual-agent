import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentHostApi, PromptQueueItem, PromptQueueStatus, PromptSupervisorRoute, TeamFeedSource,
} from '@extalia/platform';
import { afterEach, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { PromptQueueContent } from '../src/chat/PromptQueueControls';
import { createPromptQueueControl } from '../src/chat/promptQueueModel';
import type { SupervisorDestination } from '../src/observe/observeDelivery';

const routeKey = 'a'.repeat(64);
const otherRouteKey = 'b'.repeat(64);
const route: PromptSupervisorRoute = { workspaceId: 'ws-1', routeKey };
const conversation: TeamFeedSource = { sourceId: 'codex', sessionId: 'session', threadId: 'thread-1' };
const eligible: PromptQueueItem = {
  id: 'p1',
  state: 'pending',
  text: 'Review the latest test plan',
  createdAt: '2026-12-31T10:00:00Z',
  attachments: [],
};
const secondPending: PromptQueueItem = {
  id: 'p2',
  state: 'pending',
  text: 'Follow up after review',
  createdAt: '2026-12-31T10:01:00Z',
  attachments: [],
};
const legacyItem: PromptQueueItem = {
  id: 'legacy',
  state: 'pending',
  text: 'Legacy prompt without attachments list',
  createdAt: '2026-12-31T09:59:00Z',
};
const uncertainItem: PromptQueueItem = {
  id: 'u1',
  state: 'unknown',
  text: 'Uncertain moved prompt',
  createdAt: '2026-12-31T10:00:00Z',
  attachments: [],
  supervisorTransfer: route,
};

const status = (items: PromptQueueItem[] = [], patch: Partial<PromptQueueStatus> = {}): PromptQueueStatus => ({
  sessionId: 'session',
  revision: 'r1',
  supported: true,
  paused: true,
  canMoveToSupervisor: true,
  maxTextLength: 16_000,
  items,
  ...patch,
});

const destination = (patch: Partial<SupervisorDestination> = {}): SupervisorDestination => ({
  workspaceId: route.workspaceId,
  routeKey: route.routeKey,
  conversation,
  policy: {
    supervisor: { id: 'lead', model: 'codex-mini' },
    workers: [{ id: 'worker-a', model: 'gpt-5' }],
  },
  onInspect: vi.fn(),
  onThread: vi.fn(),
  ...patch,
});

const stops: Array<() => void> = [];

async function setup(initial = status([eligible, secondPending])) {
  const host = {
    promptQueueStatus: vi.fn(async () => initial),
    changePromptQueue: vi.fn(async () => status([secondPending], {
      revision: 'r2',
      supervisorMove: { itemId: eligible.id, outcome: 'accepted' },
    })),
  };
  const control = createPromptQueueControl(host as unknown as AgentHostApi, 'session');
  const stop = control.start();
  stops.push(stop);
  await control.refresh();
  return { host, control, stop };
}

afterEach(() => stops.splice(0).forEach(stop => stop()));

it('rejects malformed supervisor fields during status validation', async () => {
  const badStatuses: PromptQueueStatus[] = [
    status([eligible], { canMoveToSupervisor: false as unknown as true }),
    status([eligible], { supervisorMove: { itemId: '', outcome: 'accepted' } }),
    status([eligible], { supervisorMove: { itemId: 'p1', outcome: 'maybe' as unknown as 'unknown' } }),
    status([{ ...eligible, supervisorTransfer: route }]),
    status([{ ...uncertainItem, supervisorTransfer: { workspaceId: 'ws-1', routeKey: 'bad' } }]),
    status([{ ...uncertainItem, supervisorTransfer: { ...route, extra: 1 } as unknown as PromptSupervisorRoute }]),
  ];
  for (const bad of badStatuses) {
    const { control } = await setup(bad);
    expect(control.getSnapshot().phase).toBe('error');
  }
});

it('dispatches moveToSupervisor with exact payload and confirms accepted removal', async () => {
  const { host, control } = await setup();
  await expect(control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('accepted');
  expect(host.changePromptQueue).toHaveBeenCalledExactlyOnceWith('session', {
    action: 'moveToSupervisor',
    revision: 'r1',
    itemId: eligible.id,
    route,
    conversation,
  });
  expect(control.getSnapshot().status?.items).toEqual([secondPending]);
  expect(control.getSnapshot().status?.paused).toBe(true);
  expect(control.getSnapshot().delivery).toBeUndefined();
});

it('refuses ineligible, legacy, unpaused, or guarded moves without dispatching', async () => {
  const { host, control } = await setup(status([legacyItem, eligible]));
  await expect(control.moveToSupervisor(legacyItem, route, conversation)).resolves.toBe('stale');
  await expect(control.moveToSupervisor(eligible, route, conversation, () => false)).resolves.toBe('stale');
  expect(host.changePromptQueue).not.toHaveBeenCalled();

  const unpaused = await setup(status([eligible], { paused: false }));
  await expect(unpaused.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('stale');
  expect(unpaused.host.changePromptQueue).not.toHaveBeenCalled();

  const noCap = await setup(status([eligible], { canMoveToSupervisor: undefined }));
  await expect(noCap.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('stale');
  expect(noCap.host.changePromptQueue).not.toHaveBeenCalled();

  const withUnknown = await setup(status([eligible, uncertainItem]));
  await expect(withUnknown.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('stale');
  expect(withUnknown.host.changePromptQueue).not.toHaveBeenCalled();

  const withSending = await setup(status([eligible, { ...secondPending, state: 'sending' }]));
  await expect(withSending.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('stale');
  expect(withSending.host.changePromptQueue).not.toHaveBeenCalled();
});

it('blocks moveToSupervisor when fresh status revision drifts before dispatch', async () => {
  const { host, control } = await setup();
  host.promptQueueStatus.mockResolvedValueOnce(status([eligible, secondPending], { revision: 'r2' }));
  await expect(control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('stale');
  expect(host.changePromptQueue).not.toHaveBeenCalled();
  expect(control.getSnapshot().notice).toBe('stale');
});

it('handles rejected, unknown, inconsistent, and dropped move responses safely', async () => {
  const rejected = await setup(status([eligible]));
  rejected.host.changePromptQueue.mockResolvedValueOnce(status([eligible], {
    revision: 'r2',
    supervisorMove: { itemId: eligible.id, outcome: 'rejected' },
  }));
  await expect(rejected.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('rejected');

  const uncertain = await setup(status([eligible]));
  uncertain.host.changePromptQueue.mockResolvedValueOnce(status([{ ...eligible, state: 'unknown', supervisorTransfer: route }], {
    revision: 'r2',
    supervisorMove: { itemId: eligible.id, outcome: 'unknown' },
  }));
  await expect(uncertain.control.moveToSupervisor(eligible, route, conversation))
    .resolves.toBe('unknown');

  const inconsistent = await setup(status([eligible, secondPending]));
  inconsistent.host.changePromptQueue.mockResolvedValueOnce(status([eligible, secondPending], {
    revision: 'r2',
    supervisorMove: { itemId: eligible.id, outcome: 'accepted' },
  }));
  await expect(inconsistent.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('unknown');

  const sameRevision = await setup(status([eligible, secondPending]));
  sameRevision.host.changePromptQueue.mockResolvedValueOnce(status([secondPending], {
    revision: 'r1',
    supervisorMove: { itemId: eligible.id, outcome: 'accepted' },
  }));
  await expect(sameRevision.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('unknown');

  const unpausedReply = await setup(status([eligible, secondPending]));
  unpausedReply.host.changePromptQueue.mockResolvedValueOnce(status([secondPending], {
    revision: 'r2',
    paused: false,
    supervisorMove: { itemId: eligible.id, outcome: 'accepted' },
  }));
  await expect(unpausedReply.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('unknown');

  const neighborChanged = await setup(status([eligible, secondPending]));
  neighborChanged.host.changePromptQueue.mockResolvedValueOnce(status([{ ...secondPending, text: 'Mutated neighbor' }], {
    revision: 'r2',
    supervisorMove: { itemId: eligible.id, outcome: 'accepted' },
  }));
  await expect(neighborChanged.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('unknown');

  const dropped = await setup(status([eligible]));
  dropped.host.changePromptQueue.mockRejectedValueOnce(new Error('Connection dropped'));
  await expect(dropped.control.moveToSupervisor(eligible, route, conversation)).resolves.toBe('unknown');
  expect(dropped.control.getSnapshot().notice).toBe('unknown');
  expect(dropped.control.getSnapshot().delivery).toBeUndefined();
});

it('verifies uncertain supervisor marker receipts without resending and preserves unknown unless accepted', async () => {
  const { host, control } = await setup(status([uncertainItem]));
  host.changePromptQueue.mockResolvedValueOnce(status([uncertainItem], {
    revision: 'r2',
    supervisorMove: { itemId: uncertainItem.id, outcome: 'rejected' },
  }));
  await expect(control.verifySupervisor(uncertainItem, conversation)).resolves.toBe('unknown');
  expect(host.changePromptQueue).toHaveBeenCalledExactlyOnceWith('session', {
    action: 'verifySupervisor',
    revision: 'r1',
    itemId: uncertainItem.id,
    conversation,
  });

  const accepted = await setup(status([uncertainItem]));
  accepted.host.changePromptQueue.mockResolvedValueOnce(status([], {
    revision: 'r2',
    supervisorMove: { itemId: uncertainItem.id, outcome: 'accepted' },
  }));
  await expect(accepted.control.verifySupervisor(uncertainItem, conversation)).resolves.toBe('accepted');
  expect(accepted.control.getSnapshot().status?.items).toEqual([]);
});

it('renders move and verify controls in compact Observe queue with EN and ID copy', async () => {
  // Include an uncertain item so the compact queue starts expanded without browser clicks.
  const combined = await setup(status([eligible, legacyItem, uncertainItem]));
  const en = MESSAGES.en;
  const html = renderToStaticMarkup(createElement(PromptQueueContent, {
    t: en,
    control: combined.control,
    view: combined.control.getSnapshot(),
    compact: true,
    supervisor: destination(),
  }));
  // Move button is hidden whenever an unknown/sending item blocks the queue.
  expect(html).not.toContain(`aria-label="${en.promptQueue.supervisorMove}"`);
  expect(html).toContain(en.promptQueue.supervisorUncertainHint);
  expect(html).toContain(`>${en.promptQueue.supervisorVerify}</button>`);
  expect(html).toContain(en.promptQueue.supervisorAcknowledge);
  expect(html).not.toContain(en.promptQueue.readonly);
  expect(html).not.toContain(en.promptQueue.acknowledge);

  const unboundHtml = renderToStaticMarkup(createElement(PromptQueueContent, {
    t: en,
    control: combined.control,
    view: combined.control.getSnapshot(),
    compact: true,
    supervisor: destination({ conversation: undefined, onThread: undefined }),
  }));
  expect(unboundHtml).not.toContain(`aria-label="${en.promptQueue.supervisorMove}"`);
  expect(unboundHtml).not.toContain(`>${en.promptQueue.supervisorVerify}</button>`);

  const uncertainSetup = await setup(status([uncertainItem]));
  const id = MESSAGES.id;
  const verifyHtml = renderToStaticMarkup(createElement(PromptQueueContent, {
    t: id,
    control: uncertainSetup.control,
    view: uncertainSetup.control.getSnapshot(),
    compact: true,
    supervisor: destination(),
  }));
  expect(verifyHtml).toContain(id.promptQueue.supervisorUncertainHint);
  expect(verifyHtml).toContain(`>${id.promptQueue.supervisorVerify}</button>`);
  expect(verifyHtml).toContain(id.promptQueue.supervisorAcknowledge);
  expect(verifyHtml).not.toContain(id.promptQueue.readonly);

  // Verify remains available after routeKey rotation (same workspaceId + conversation).
  const rotatedHtml = renderToStaticMarkup(createElement(PromptQueueContent, {
    t: id,
    control: uncertainSetup.control,
    view: uncertainSetup.control.getSnapshot(),
    compact: true,
    supervisor: destination({ routeKey: otherRouteKey }),
  }));
  expect(rotatedHtml).toContain(id.promptQueue.supervisorUncertainHint);
  expect(rotatedHtml).toContain(`>${id.promptQueue.supervisorVerify}</button>`);
  expect(rotatedHtml).toContain(id.promptQueue.supervisorAcknowledge);

  // Verify is hidden when workspaceId differs.
  const otherWorkspaceHtml = renderToStaticMarkup(createElement(PromptQueueContent, {
    t: id,
    control: uncertainSetup.control,
    view: uncertainSetup.control.getSnapshot(),
    compact: true,
    supervisor: destination({ workspaceId: 'ws-other' }),
  }));
  expect(otherWorkspaceHtml).toContain(id.promptQueue.supervisorUncertainHint);
  expect(otherWorkspaceHtml).not.toContain(`>${id.promptQueue.supervisorVerify}</button>`);
  expect(otherWorkspaceHtml).toContain(id.promptQueue.supervisorAcknowledge);

  // i18n checks: Indonesian uses "Tim" and "tanda terima", no semicolons in prose.
  expect(id.promptQueue.supervisorMoveExplain).toContain('Tim');
  expect(id.promptQueue.supervisorUncertainHint).toContain('tanda terima');
  for (const catalog of [en.promptQueue, id.promptQueue]) {
    for (const [key, value] of Object.entries(catalog)) {
      if (key.startsWith('supervisor') && typeof value === 'string') {
        expect(value).not.toContain(';');
      }
    }
  }
});
