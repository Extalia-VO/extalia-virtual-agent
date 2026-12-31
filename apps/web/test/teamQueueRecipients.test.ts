import { MAX_TEAM_SOURCE_FEEDS, type ObserveTeamSnapshot, type TeamFeedSource, type TeamPolicy, type TeamQueuedGoal,
  type TeamSourceFeed } from '@extalia/platform';
import { expect, it, vi } from 'vitest';
import { confirmsQueueRecipients, saveQueueRecipients, teamRecipientRequest, teamRecipientReview } from '../src/observe/teamQueueRecipients';

const supervisor = { id: 'lead', model: 'lead-model' };
const worker = { id: 'worker', model: 'worker-model' };
const alternate = { id: 'alternate', model: 'alternate-model' };
const saved: TeamPolicy = { supervisor, workers: [worker] };
const draft: TeamPolicy = { supervisor, workers: [alternate] };
const firstFeed: TeamSourceFeed = {
  source: { sourceId: 'codex', sessionId: 'conversation', threadId: 'thread' }, mirror: true, full: true,
};
const secondFeed: TeamSourceFeed = {
  source: { sourceId: 'claude-code', sessionId: 'conversation', threadId: 'thread' },
};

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

function withFeeds(patch: Partial<ObserveTeamSnapshot> = {}): ObserveTeamSnapshot {
  return snapshot({ queueFeedReview: true, sourceFeedMirror: true, sourceFeeds: [firstFeed, secondFeed], ...patch });
}

it('reviews only recipient changes, including a candidate that currently has a proper subset', () => {
  const before = snapshot();
  const result = teamRecipientReview(before, draft);
  expect(result).toMatchObject({ saving: true, candidates: [{ id: 'one' }, { id: 'two' }], feeds: [] });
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

it('offers feed-only review for an idle empty queue whether paused or unpaused', () => {
  for (const queuePaused of [true, false]) {
    const before = withFeeds({ queue: [], queuePaused });
    const review = teamRecipientReview(before, draft)!;
    expect(review).toMatchObject({ saving: true, candidates: [], feeds: [firstFeed, secondFeed] });
    expect(teamRecipientRequest(before, draft, review.evidence, [], [])).toBeUndefined();
    const request = teamRecipientRequest(before, draft, review.evidence, [], [firstFeed.source])!;
    expect(request).toMatchObject({ itemIds: [], policy: draft, retainFeeds: [firstFeed.source] });
    const after = { ...accepted(before, request, 'route-two'), sourceFeeds: [firstFeed] };
    expect(confirmsQueueRecipients(before, after, request)).toBe(true);
    expect(confirmsQueueRecipients(before, { ...after, queuePaused: false }, request)).toBe(false);
  }
});

it('keeps feed selection out of default-only and goal-only reviews, including on older hosts', () => {
  const before = withFeeds();
  const defaultOnly = { ...saved, defaultForObserve: true };
  for (const destination of [saved, defaultOnly]) {
    const review = teamRecipientReview(before, destination)!;
    expect(review.feeds).toEqual([]);
    expect(teamRecipientRequest(before, destination, review.evidence, ['two'], [firstFeed.source])).toBeUndefined();
    const request = teamRecipientRequest(before, destination, review.evidence, ['two'], [])!;
    expect(request).not.toHaveProperty('retainFeeds');
    const after = accepted(before, request, review.saving ? 'route-two' : before.routeKey);
    expect(confirmsQueueRecipients(before, after, request)).toBe(true);
    expect(confirmsQueueRecipients(before, { ...after, sourceFeeds: [] }, request)).toBe(false);
  }

  const legacy = withFeeds({ queueFeedReview: undefined });
  const review = teamRecipientReview(legacy, defaultOnly)!;
  expect(review.feeds).toEqual([]);
  expect(teamRecipientRequest(legacy, defaultOnly, review.evidence, ['two'], [firstFeed.source])).toBeUndefined();
  const request = teamRecipientRequest(legacy, defaultOnly, review.evidence, ['two'])!;
  const after = { ...accepted(legacy, request, 'route-two'), sourceFeeds: [] };
  expect(confirmsQueueRecipients(legacy, after, request)).toBe(true);
});

it('reconciles a lost recipient save by reading once without submitting the new grants again', async () => {
  const before = withFeeds();
  const review = teamRecipientReview(before, draft)!;
  const request = teamRecipientRequest(before, draft, review.evidence, ['one'], [firstFeed.source])!;
  const next = { ...accepted(before, request, 'new-route'), sourceFeeds: [firstFeed] };
  for (const after of [next, { ...next, sourceFeeds: [secondFeed] }, { ...next, revision: next.revision + 1 }]) {
    const rpc = vi.fn().mockRejectedValueOnce(new Error('Lost response')).mockResolvedValueOnce(after);
    expect(await saveQueueRecipients(rpc, before, request)).toBe(after === next ? next : undefined);
    expect(rpc.mock.calls).toEqual([[request], [{ action: 'read', workspaceId: before.workspaceId }]]);
  }
});

it('refuses feed review with active work, a handoff, or malformed feed metadata', () => {
  const overLimit = Array.from({ length: MAX_TEAM_SOURCE_FEEDS + 1 }, (_, index) => ({
    source: { ...firstFeed.source, threadId: `thread-${index}` },
  }));
  const variants: Partial<ObserveTeamSnapshot>[] = [
    { queuePaused: false },
    { queueHandoff: { itemId: 'one', target: { ...firstFeed.source, sourceId: 'codex' } } },
    { runs: [{ id: 'run', goal: 'Goal', status: 'running', steps: [] }] },
    { runs: [{ id: 'run', goal: 'Goal', status: 'paused', steps: [] }] },
    { sourceFeeds: undefined },
    { sourceFeeds: [firstFeed, { ...firstFeed, mirror: undefined }] },
    { sourceFeeds: [{ source: { ...firstFeed.source, threadId: ' invalid' } }] },
    { sourceFeeds: [{ ...firstFeed, mirror: false } as unknown as TeamSourceFeed] },
    { sourceFeeds: [Object.assign({}, firstFeed, { seen: [] })] },
    { sourceFeeds: new Array<TeamSourceFeed>(1) },
    { sourceFeeds: overLimit },
  ];
  for (const patch of variants) expect(teamRecipientReview(withFeeds(patch), draft)).toBeUndefined();
});

it('requires exact distinct source identities and invalidates drafts when feed evidence changes', () => {
  const before = withFeeds();
  const review = teamRecipientReview(before, draft)!;
  const invalidSelections = [
    [{ ...firstFeed.source, sourceId: 'antigravity' }],
    [{ ...firstFeed.source, sessionId: 'other' }],
    [{ ...firstFeed.source, threadId: 'other' }],
    [Object.assign({}, firstFeed.source, { mirror: true })],
    [firstFeed.source, { ...firstFeed.source }],
    new Array<TeamFeedSource>(1),
  ] satisfies TeamFeedSource[][];
  for (const feeds of invalidSelections) expect(teamRecipientRequest(before, draft, review.evidence, ['one'], feeds)).toBeUndefined();
  const changes: Partial<ObserveTeamSnapshot>[] = [
    { queueFeedReview: undefined }, { sourceFeedMirror: undefined }, { sourceFeeds: [firstFeed] },
    { sourceFeeds: [{ ...firstFeed, mirror: undefined }, secondFeed] },
    { sourceFeeds: [{ ...firstFeed, full: undefined }, secondFeed] },
  ];
  for (const change of changes) expect(teamRecipientRequest(withFeeds(change), draft, review.evidence, ['one'], [firstFeed.source]))
    .toBeUndefined();
});

it('verifies the exact retained feeds and modes on a changed route', () => {
  const before = withFeeds();
  const review = teamRecipientReview(before, draft)!;
  const request = teamRecipientRequest(before, draft, review.evidence, ['one'], [firstFeed.source])!;
  const after = { ...accepted(before, request, 'route-two'), sourceFeeds: [firstFeed] };
  expect(confirmsQueueRecipients(before, after, request)).toBe(true);
  const invalidReceipts: Partial<ObserveTeamSnapshot>[] = [
    { queueFeedReview: undefined }, { sourceFeedMirror: undefined }, { routeKey: before.routeKey },
    { sourceFeeds: undefined }, { sourceFeeds: [] }, { sourceFeeds: [secondFeed] }, { sourceFeeds: [firstFeed, secondFeed] },
    { sourceFeeds: [{ ...firstFeed, full: undefined }] }, { sourceFeeds: [{ ...firstFeed, mirror: undefined }] },
  ];
  for (const change of invalidReceipts) expect(confirmsQueueRecipients(before, { ...after, ...change }, request)).toBe(false);

  const stopAll = teamRecipientRequest(before, draft, review.evidence, ['one'])!;
  const stopped = { ...after, sourceFeeds: [] };
  expect(confirmsQueueRecipients(before, stopped, stopAll)).toBe(true);
  expect(confirmsQueueRecipients(before, after, stopAll)).toBe(false);
  expect(confirmsQueueRecipients(before, stopped, { ...stopAll, retainFeeds: [] })).toBe(false);
});

it('preserves goals-only scope when moving a followed conversation to new recipients', () => {
  const goalFeed = { ...secondFeed, goalsOnly: true as const };
  const before = withFeeds({ sourceGoalFeed: true, sourceFeeds: [firstFeed, goalFeed] });
  const review = teamRecipientReview(before, draft)!;
  expect(review.feeds).toContain(goalFeed);
  const request = teamRecipientRequest(before, draft, review.evidence, [], [goalFeed.source])!;
  const after = { ...accepted(before, request, 'route-two'), sourceFeeds: [goalFeed] };
  expect(confirmsQueueRecipients(before, after, request)).toBe(true);
  expect(confirmsQueueRecipients(before, { ...after, sourceGoalFeed: undefined }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...after, sourceFeeds: [secondFeed] }, request)).toBe(false);
  expect(confirmsQueueRecipients(before, { ...after, sourceFeeds: [{ ...goalFeed, mirror: true }] }, request)).toBe(false);
  expect(teamRecipientRequest(withFeeds(), draft, review.evidence, [], [goalFeed.source])).toBeUndefined();
});

it('preserves exact-match opt-in on retained feeds and rejects altered or malformed matchWaiting metadata', () => {
  const matchedMirror = { ...firstFeed, matchWaiting: true as const };
  const matchedGoal = { ...secondFeed, goalsOnly: true as const, matchWaiting: true as const };
  const base = withFeeds({ sourceGoalFeed: true, sourceFeedMatching: true, sourceFeeds: [matchedMirror, matchedGoal] });
  const review = teamRecipientReview(base, draft)!;
  expect(review.feeds).toEqual([matchedMirror, matchedGoal]);
  const request = teamRecipientRequest(base, draft, review.evidence, [], [matchedMirror.source, matchedGoal.source])!;
  const after = { ...accepted(base, request, 'route-two'), sourceFeeds: [matchedMirror, matchedGoal] };
  expect(confirmsQueueRecipients(base, after, request)).toBe(true);
  expect(confirmsQueueRecipients(base, { ...after, sourceFeedMatching: undefined }, request)).toBe(false);
  expect(confirmsQueueRecipients(base, { ...after, sourceFeeds: [firstFeed, matchedGoal] }, request)).toBe(false);
  expect(confirmsQueueRecipients(base, { ...after, sourceFeeds: [matchedMirror, { ...secondFeed, goalsOnly: true }] }, request)).toBe(false);
  expect(teamRecipientRequest(withFeeds({ sourceGoalFeed: true, sourceFeeds: [firstFeed, secondFeed] }),
    draft, review.evidence, [], [matchedMirror.source])).toBeUndefined();
  expect(teamRecipientReview(withFeeds({ sourceFeeds: [{ ...firstFeed, matchWaiting: false } as unknown as TeamSourceFeed] }),
    draft)).toBeUndefined();
});
