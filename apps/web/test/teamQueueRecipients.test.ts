import type { ObserveTeamSnapshot, TeamPolicy, TeamQueuedGoal } from '@extalia/platform';
import { expect, it } from 'vitest';
import { confirmsQueueRecipients, teamRecipientRequest, teamRecipientReview } from '../src/observe/teamQueueRecipients';

const supervisor = { id: 'lead', model: 'lead-model' };
const worker = { id: 'worker', model: 'worker-model' };
const alternate = { id: 'alternate', model: 'alternate-model' };
const saved: TeamPolicy = { supervisor, workers: [worker] };
const draft: TeamPolicy = { supervisor, workers: [alternate] };

function row(id: string, policy: TeamPolicy = saved): TeamQueuedGoal {
  return { id, goal: `Goal ${id}`, supervisor: policy.supervisor!, workers: policy.workers };
}

function snapshot(patch: Partial<ObserveTeamSnapshot> = {}): ObserveTeamSnapshot {
  return {
    workspaceId: 'workspace-one', routeKey: 'route-one', revision: 7, queuePaused: true,
    queueRecipientReview: true, supervisor: saved.supervisor, workers: saved.workers,
    runtimes: [
      { id: supervisor.id, name: 'Lead', models: [supervisor.model] },
      { id: worker.id, name: 'Worker', models: [worker.model] },
      { id: alternate.id, name: 'Alternate', models: [alternate.model] },
    ],
    runs: [], queue: [row('one'), row('two', { supervisor, workers: [] })],
    ...patch,
  };
}

it('reviews only recipient changes, including a candidate that currently has a proper subset', () => {
  const before = snapshot();
  const result = teamRecipientReview(before, draft);
  expect(result).toMatchObject({ saving: true, candidates: [{ id: 'one' }, { id: 'two' }] });
  expect(result?.evidence).toEqual(expect.any(String));
  expect(result?.evidence.length).toBeGreaterThan(0);
  expect(teamRecipientReview(before, saved)?.candidates.map(item => item.id)).toEqual(['two']);
  expect(teamRecipientReview(snapshot({ queue: [row('same', draft), row('subset', { supervisor, workers: [] })] }), draft)?.candidates.map(item => item.id))
    .toEqual(['subset']);
});

it('compares the draft against saved policy including defaultForObserve', () => {
  const before = snapshot({ defaultForObserve: true });
  expect(teamRecipientReview(before, { ...saved, defaultForObserve: true })?.saving).toBe(false);
  expect(teamRecipientReview(before, saved)?.saving).toBe(true);
  expect(teamRecipientReview(snapshot({ defaultForObserve: true }), saved)?.saving).toBe(true);
});

it.each([
  ['running queue', { queuePaused: false }],
  ['missing review capability', { queueRecipientReview: undefined }],
  ['handoff pending', { queueHandoff: { itemId: 'one', target: { sourceId: 'codex', sessionId: 'watched', threadId: 'thread' } } }],
  ['missing workspace', { workspaceId: '' }],
  ['missing route', { routeKey: '' }],
  ['unavailable supervisor runtime', { runtimes: [] }],
] as const)('does not offer a review when %s', (_name, patch) => {
  expect(teamRecipientReview(snapshot(patch as Partial<ObserveTeamSnapshot>), draft)).toBeUndefined();
});

it('builds an exact-evidence request and includes policy only when saving', () => {
  const before = snapshot();
  const review = teamRecipientReview(before, draft)!;
  expect(teamRecipientRequest(before, draft, 'stale-evidence', ['one'])).toBeUndefined();
  expect(teamRecipientRequest(before, draft, review.evidence, [])).toBeUndefined();
  expect(teamRecipientRequest(before, draft, review.evidence, ['one', 'one'])).toBeUndefined();
  expect(teamRecipientRequest(before, draft, review.evidence, ['unknown'])).toBeUndefined();
  expect(teamRecipientRequest(before, draft, review.evidence, ['one', 'two'])).toEqual({
    action: 'applyQueueRecipients', workspaceId: 'workspace-one', routeKey: 'route-one', revision: 7,
    itemIds: ['one', 'two'], policy: draft,
  });

  const unchangedDraft = saved;
  const unchangedReview = teamRecipientReview(before, unchangedDraft)!;
  expect(teamRecipientRequest(before, unchangedDraft, unchangedReview.evidence, ['two'])).toEqual({
    action: 'applyQueueRecipients', workspaceId: 'workspace-one', routeKey: 'route-one', revision: 7, itemIds: ['two'],
  });
});

it('invalidates evidence when queue membership, recipients, revision or route changes', () => {
  const before = snapshot();
  const review = teamRecipientReview(before, draft)!;
  const variants: Partial<ObserveTeamSnapshot>[] = [
    { revision: before.revision + 1 }, { routeKey: 'route-two' }, { queue: [before.queue![0]!] },
    { queue: [before.queue![0]!, { ...before.queue![1]!, workers: [worker] }] },
  ];
  for (const patch of variants) expect(teamRecipientRequest(snapshot(patch), draft, review.evidence, ['one'])).toBeUndefined();
});

function accepted(before: ObserveTeamSnapshot, request: NonNullable<ReturnType<typeof teamRecipientRequest>>, routeKey = before.routeKey!) {
  const selected = new Set(request.itemIds);
  const policy = request.policy ?? saved;
  return {
    ...before,
    revision: before.revision + 1,
    routeKey,
    queuePaused: true,
    queue: before.queue!.map(item => selected.has(item.id)
      ? { ...item, supervisor: policy.supervisor!, workers: policy.workers }
      : item),
    ...(request.policy ? { ...request.policy } : {}),
  } satisfies ObserveTeamSnapshot;
}

it('confirms only a paused, exact one-revision receipt that changes selected rows and preserves the rest', () => {
  const before = snapshot();
  const review = teamRecipientReview(before, draft)!;
  const request = teamRecipientRequest(before, draft, review.evidence, ['one'])!;
  expect(confirmsQueueRecipients(before, accepted(before, request, 'route-two'), request)).toBe(true);
  expect(confirmsQueueRecipients(before, accepted(before, { ...request, policy: undefined }), request)).toBe(false);
  expect(confirmsQueueRecipients(before, accepted(before, request), request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), revision: 9 }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), queuePaused: false }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), workspaceId: 'other' }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), queueRecipientReview: undefined }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), queueHandoff: { itemId: 'one', target: { sourceId: 'codex', sessionId: 'watched', threadId: 'thread' } } }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), queue: [before.queue![1]!, before.queue![0]!] }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), queue: [before.queue![0]!, { ...before.queue![1]!, goal: 'Forged text' }] }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...accepted(before, request, 'route-two'), queue: [before.queue![0]!, { ...before.queue![1]!, workers: [alternate] }] }, request)).toBe(false);
});

it('requires a stable route when no policy is saved and rejects forged selected recipients', () => {
  const before = snapshot();
  const review = teamRecipientReview(before, saved)!;
  const request = teamRecipientRequest(before, saved, review.evidence, ['two'])!;
  expect(request).not.toHaveProperty('policy');
  expect(confirmsQueueRecipients(before, accepted(before, request), request)).toBe(true);
  expect(confirmsQueueRecipients(before, accepted(before, request, 'rotated'), request)).toBe(false);
  const forged = accepted(before, request);
  forged.queue = forged.queue!.map(item => item.id === 'two' ? { ...item, supervisor: alternate } : item);
  expect(confirmsQueueRecipients(before, forged, request)).toBe(false);
});
