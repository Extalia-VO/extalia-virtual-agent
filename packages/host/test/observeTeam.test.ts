import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_TEAM_FEED_KEYS, MAX_TEAM_QUEUED_GOALS, teamSourceInbox, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest, type TeamFeedSource, type TeamHandoffTarget, type TeamPolicy, type TeamRuntime,
  type TeamSourceImport, type TeamSourceLink, type TeamGoalLinkTarget, type TeamTarget } from '@extalia/platform';
import { ConsultationError, ObserveTeams } from '../src/observeTeam.js';
import * as observeEdits from '../src/observeEdits.js';

const codex = { id: 'c', model: 'one' };
const codexWorker = { id: 'c', model: 'another' };
const agy = { id: 'a', model: 'two' };
const inventory = [{ id: 'c', name: 'Codex', models: ['one', 'another'] }, { id: 'a', name: 'Antigravity', models: ['two', 'three'] }];
function codexGoalStatus(sessionId: string, threadId: string, objective: string,
  status: NonNullable<ObservedCodexNativeQueueStatus['goal']>['status'], codexCreatedAt?: number): ObservedCodexNativeQueueStatus {
  return { sessionId, threadId, state: 'ready', items: [], goal: { objective, status, ...(codexCreatedAt !== undefined ? { codexCreatedAt } : {}) } };
}
function linkedGoalStatus(source: TeamSourceLink, objective: string,
  status: NonNullable<ObservedCodexNativeQueueStatus['goal']>['status']): ObservedCodexNativeQueueStatus {
  return { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [],
    goal: { objective, status, ...(source.goalId ? { instanceId: source.goalId } : {}) } };
}
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function deferredReply<T = string>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const workspaceId = 'project';
async function setup(reverse = false, onIdle?: () => void,
  validateSource?: (workspaceId: string, source: TeamSourceLink, goal: string) => Promise<boolean>,
  editSource?: (workspaceId: string, source: TeamSourceLink, original: string, goal: string, sourceRevision: string,
    current: () => boolean) => Promise<'confirmed' | 'changed' | 'unknown'>,
  readSource?: ConstructorParameters<typeof ObserveTeams>[7],
  controlSource?: ConstructorParameters<typeof ObserveTeams>[8],
  withdrawSource?: ConstructorParameters<typeof ObserveTeams>[9],
  syncCodexOrder?: ConstructorParameters<typeof ObserveTeams>[10],
  handoffSource?: ConstructorParameters<typeof ObserveTeams>[11],
  completedClaudeMove?: ConstructorParameters<typeof ObserveTeams>[12],
  pendingNativeMove?: ConstructorParameters<typeof ObserveTeams>[13],
  createTeamCodexGoal?: ConstructorParameters<typeof ObserveTeams>[14],
  preparePromptSync?: ConstructorParameters<typeof ObserveTeams>[15]) {
  const directory = mkdtempSync(path.join(tmpdir(), 'observe-team-'));
  roots.push(directory);
  const scope = vi.fn((id: string): string | undefined => id === workspaceId ? 'scope' : undefined);
  const ask = vi.fn<(target: TeamTarget, prompt: string, signal: AbortSignal) => Promise<string>>();
  const discover = vi.fn(async (): Promise<TeamRuntime[]> => inventory);
  const project = path.join(directory, 'project');
  const dataRoot = path.join(directory, 'data');
  mkdirSync(project);
  mkdirSync(dataRoot);
  const workspace = { id: workspaceId, profileId: 'default', name: 'Project', projectLocation: project,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const create = () => new ObserveTeams(dataRoot, scope, {
    ask, discover: async () => ({ runtimes: await discover() }),
  }, () => ({ dataRoot, workspaces: [workspace] }), onIdle, validateSource, editSource, readSource, controlSource, withdrawSource, syncCodexOrder,
  handoffSource, completedClaudeMove, pendingNativeMove, createTeamCodexGoal, preparePromptSync);
  const host = create();
  const supervisor = reverse ? agy : codex;
  const workers = [reverse ? codex : agy];
  const save = (revision: number, policy: TeamPolicy = { supervisor, workers }) => host.request({ action: 'save', workspaceId, policy, revision });
  await save(0);
  const read = () => host.request({ action: 'read', workspaceId });
  const policy = () => host.request({ action: 'policy', workspaceId });
  const submit = (routeKey: string, id: string, goal: string) => host.request({ action: 'submit', workspaceId, routeKey, id, goal });
  const start = () => host.request({ action: 'start', workspaceId, goal: 'private goal', revision: 1 });
  const edit = (editPaths = ['sum.js']) => host.request({ action: 'start', workspaceId, goal: 'Fix sum', revision: 1, editPaths });
  return { host, create, ask, discover, scope, read, policy, submit, start, save, project, edit, dataRoot };
}
async function setupQueuedOrder(nativeIds: string[], syncCodexOrder?: ConstructorParameters<typeof ObserveTeams>[10],
  sourceId: TeamSourceLink['sourceId'] = 'codex') {
  const sessionId = 'order-sync-session', threadId = 'order-sync-thread';
  const nativeText: Record<string, string> = { a: 'Linked prompt A', b: 'Linked prompt B', c: 'Linked prompt C', private: 'PRIVATE_NATIVE_QUEUE_TEXT' };
  const status: ObservedCodexNativeQueueStatus = {
    sessionId, threadId, state: 'ready',
    ...(sourceId === 'codex' ? { revision: '1'.repeat(64), writeEnabled: true, reorderEnabled: true } : {}),
    items: nativeIds.map(id => ({ id, text: nativeText[id] ?? `Native ${id}`, nonTextItems: 0, editable: true })),
  };
  const readSource = vi.fn(async () => status);
  const validateSource = vi.fn(async () => true);
  const env = await setup(false, undefined, validateSource, undefined, readSource, undefined, undefined, syncCodexOrder);
  const initial = await env.policy();
  await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const items = [
    { id: randomUUID(), goal: nativeText.a!, source: { sourceId, sessionId, threadId, itemId: 'a' } as TeamSourceLink },
    { id: randomUUID(), goal: 'Unlinked team slot one' },
    { id: randomUUID(), goal: nativeText.b!, source: { sourceId, sessionId, threadId, itemId: 'b' } as TeamSourceLink },
    { id: randomUUID(), goal: 'Foreign Claude slot', source: { sourceId: 'claude-code', sessionId: 'foreign-session', threadId: 'foreign-thread', itemId: 'foreign' } as TeamSourceLink },
    { id: randomUUID(), goal: nativeText.c!, source: { sourceId, sessionId, threadId, itemId: 'c' } as TeamSourceLink },
    { id: randomUUID(), goal: 'Unlinked team slot two' },
  ];
  for (const item of items) await env.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, ...item });
  return { ...env, items, status, sessionId, threadId, readSource, validateSource };
}
function sourceInboxFixture(sessionId = 'inbox-session', threadId = 'inbox-thread') {
  const createdAt = 1_700_000_401;
  const status: ObservedCodexNativeQueueStatus = {
    sessionId, threadId, state: 'ready',
    goal: { status: 'active', objective: 'Current native goal', codexCreatedAt: createdAt },
    items: [
      { id: 'item-a', text: 'First pending prompt', nonTextItems: 0 },
      { id: 'item-secret', text: 'PRIVATE_UNSELECTED_NATIVE_TEXT', nonTextItems: 0 },
      { id: 'item-c', text: 'Last selected prompt', nonTextItems: 0 },
    ],
  };
  const entries: TeamSourceImport[] = [
    { id: randomUUID(), goal: 'Current native goal', source: { sourceId: 'codex', sessionId, threadId, codexCreatedAt: createdAt } },
    { id: randomUUID(), goal: 'First pending prompt', source: { sourceId: 'codex', sessionId, threadId, itemId: 'item-a' } },
    { id: randomUUID(), goal: 'Last selected prompt', source: { sourceId: 'codex', sessionId, threadId, itemId: 'item-c' } },
  ];
  return { createdAt, status, entries };
}
async function setupOutbound(target: TeamHandoffTarget, goal: string, handoffSource: NonNullable<ConstructorParameters<typeof ObserveTeams>[11]>,
  readSource?: ConstructorParameters<typeof ObserveTeams>[7], pendingNativeMove?: ConstructorParameters<typeof ObserveTeams>[13]) {
  const env = await setup(false, undefined, async () => true, undefined, readSource, undefined, undefined, undefined,
    handoffSource, undefined, pendingNativeMove);
  const initial = await env.policy();
  await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const itemId = randomUUID();
  await env.submit(initial.routeKey!, itemId, goal);
  const before = await env.read();
  const request = { action: 'handoffQueued', workspaceId, revision: before.revision, itemId, target, goal, sourceRevision: 'a'.repeat(64) } as const;
  return { ...env, itemId, before, request, file: path.join(env.dataRoot, readdirSync(env.dataRoot)[0]!) };
}
const delegate = '{"action":"delegate","index":0,"text":"check"}';
const final = '{"action":"final","text":"done"}';

it('reads only the saved team policy without discovering runtimes or exposing goals', async () => {
  const { host, create, discover, ask, policy, submit, read } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise);
  const running = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'First goal' });
  const pending = await submit(running.routeKey!, randomUUID(), 'Later goal');
  const reader = create();
  const probeCount = discover.mock.calls.length;
  const safe = { workspaceId, supervisor: codex, workers: [agy], routeKey: running.routeKey, runtimes: [], runs: [] };
  expect(await policy()).toEqual({
    ...safe, revision: pending.revision, activity: { queued: 1, paused: false, latest: 'running' },
  });
  expect(await reader.request({ action: 'policy', workspaceId })).toEqual({
    ...safe, revision: pending.revision + 1, activity: { queued: 1, paused: true, latest: 'interrupted' },
  });
  expect(discover).toHaveBeenCalledTimes(probeCount);
  await expect(reader.request({ action: 'policy', workspaceId: 'elsewhere' })).rejects.toThrow('Team workspace unavailable');
  expect((await read()).queue?.[0]?.goal).toBe('Later goal');
  host.close();
  first.resolve(final);
});

it('persists and acknowledges one submission before discovery releases its provider calls', async () => {
  const { create, ask, discover, policy, submit, read } = await setup();
  const probe = deferredReply<TeamRuntime[]>();
  const { routeKey } = await policy();
  const id = randomUUID();
  discover.mockReturnValueOnce(probe.promise);
  ask.mockResolvedValue(final);
  try {
    const received = vi.fn();
    const pending = submit(routeKey!, id, '  Compare the saved evidence  ').then(received);
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith({
      workspaceId, supervisor: codex, workers: [agy], revision: 2, routeKey, runtimes: [], runs: [],
      activity: { queued: 1, paused: false }, admission: { id, state: 'accepted' },
    }));
    await pending;
    expect(discover).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
    const reloaded = create();
    expect(await reloaded.request({ action: 'read', workspaceId })).toMatchObject({
      queuePaused: true, queue: [{ id, goal: 'Compare the saved evidence', supervisor: codex, workers: [agy] }],
    });
    reloaded.close();
  } finally {
    probe.resolve(inventory);
  }
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'completed' }));
  expect(await policy()).toMatchObject({ routeKey, activity: { queued: 0, paused: false, latest: 'completed' } });
  expect(ask).toHaveBeenCalledTimes(1);
});

it('never replays a duplicate submission ID, including after removal and restart', async () => {
  const { create, host, ask, discover, policy, submit } = await setup();
  const { routeKey, revision } = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision });
  const id = randomUUID();
  const accepted = await submit(routeKey!, id, 'Original goal');
  expect(accepted.admission).toEqual({ id, state: 'accepted' });
  await expect(submit(routeKey!, id, 'Original goal')).rejects.toThrow('Check the original submission');
  await expect(submit(routeKey!, id, 'Different goal')).rejects.toThrow('Check the original submission');
  await host.request({ action: 'removeQueued', workspaceId, revision: accepted.revision, itemId: id });
  host.close();
  const reopened = create();
  await expect(reopened.request({ action: 'submit', workspaceId, routeKey: routeKey!, id, goal: 'Replay' }))
    .rejects.toThrow('Check the original submission');
  expect(await reopened.request({ action: 'policy', workspaceId })).toMatchObject({ activity: { queued: 0, paused: true } });
  expect(discover).toHaveBeenCalledTimes(1);
  expect(ask).not.toHaveBeenCalled();
  reopened.close();
});

it('rejects stale supervisor routes after policy and workspace changes, even when the roster returns', async () => {
  const { host, ask, discover, policy, save, scope, submit } = await setup();
  const original = await policy();
  const alternate = await save(original.revision, { supervisor: agy, workers: [codex] });
  const restored = await save(alternate.revision);
  expect(restored.routeKey).not.toBe(original.routeKey);
  expect(restored.routeKey).not.toBe(alternate.routeKey);
  for (const stale of [original, alternate]) {
    const id = randomUUID();
    expect(await submit(stale.routeKey!, id, 'Goal with stale recipients')).toMatchObject({
      routeKey: restored.routeKey, revision: restored.revision, admission: { id, state: 'rejected' }, activity: { queued: 0 },
    });
  }
  scope.mockImplementation(requested => requested === workspaceId ? 'different workspace boundary' : undefined);
  const rejected = await submit(restored.routeKey!, randomUUID(), 'Goal with stale workspace');
  expect(rejected).toMatchObject({ supervisor: null, admission: { state: 'rejected' }, activity: { queued: 0 } });
  await expect(host.request({ action: 'submit', workspaceId: 'unknown', routeKey: restored.routeKey!, id: randomUUID(), goal: 'Goal' }))
    .rejects.toThrow('Team workspace unavailable');
  expect(discover).toHaveBeenCalledTimes(3);
  expect(ask).not.toHaveBeenCalled();
});

it.each(['pause', 'supervisor quota', 'workspace changed'])('keeps a durable submission pending when %s intervenes during discovery', async condition => {
  const { host, ask, discover, policy, scope, submit, read } = await setup();
  const probe = deferredReply<TeamRuntime[]>();
  const { routeKey } = await policy();
  const id = randomUUID();
  discover.mockReturnValueOnce(probe.promise);
  ask.mockResolvedValue(final);
  try {
    const accepted = await submit(routeKey!, id, 'Goal waiting for dispatch');
    expect(accepted.admission).toEqual({ id, state: 'accepted' });
    if (condition === 'pause') await host.request({ action: 'pauseQueue', workspaceId, revision: accepted.revision });
    if (condition === 'workspace changed') {
      scope.mockClear().mockImplementation(requested => requested === workspaceId ? 'replacement scope' : undefined);
    }
    probe.resolve(condition === 'supervisor quota' ? [{ ...inventory[0]!, issue: 'quota' }, inventory[1]!] : inventory);
    if (condition === 'workspace changed') {
      await vi.waitFor(() => expect(scope).toHaveBeenCalledWith(workspaceId));
      expect((await policy()).activity).toEqual({ queued: 0, paused: false });
      scope.mockImplementation(requested => requested === workspaceId ? 'scope' : undefined);
    }
    await vi.waitFor(async () => expect(await policy()).toMatchObject({ routeKey, activity: { queued: 1, paused: true } }));
    expect(ask).not.toHaveBeenCalled();
    const { revision } = await policy();
    await host.request({ action: 'resumeQueue', workspaceId, revision });
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'completed' }));
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    probe.resolve(inventory);
  }
});

it('admits parallel distinct submissions in FIFO order and retains them when the active run stops', async () => {
  const { host, ask, discover, policy, submit, read } = await setup();
  const probe = deferredReply<TeamRuntime[]>();
  const first = deferredReply();
  const { routeKey } = await policy();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  discover.mockReturnValueOnce(probe.promise);
  ask.mockReturnValueOnce(first.promise).mockResolvedValue(final);
  try {
    const accepted = await Promise.all(ids.map((id, index) => submit(routeKey!, id, `Goal ${index + 1}`)));
    expect(accepted.map(state => state.admission)).toEqual(ids.map(id => ({ id, state: 'accepted' })));
    expect(accepted.map(state => state.activity?.queued)).toEqual([1, 2, 3]);
    probe.resolve(inventory);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const stopped = await host.request({ action: 'stop', workspaceId, runId: ids[0]! });
    expect(stopped).toMatchObject({
      routeKey, runs: [{ id: ids[0], status: 'stopped' }],
      queuePaused: true, queue: ids.slice(1).map(id => ({ id })),
    });
    const extra = randomUUID();
    expect((await submit(routeKey!, extra, 'Goal 4')).activity).toEqual({ queued: 3, paused: true, latest: 'stopped' });
    const { revision } = await policy();
    await host.request({ action: 'resumeQueue', workspaceId, revision });
    expect(ask).toHaveBeenCalledTimes(1);
    first.resolve(final);
    await vi.waitFor(async () => expect(await read()).toMatchObject({
      routeKey, queue: [], queuePaused: false,
      runs: [
        { id: extra, status: 'completed' },
        { id: ids[2], status: 'completed' },
        { id: ids[1], status: 'completed' },
        { id: ids[0], status: 'stopped' },
      ],
    }));
    expect(ask.mock.calls.map(([, prompt]) => JSON.parse(prompt.split('\n').at(-1)!).goal)).toEqual(['Goal 1', 'Goal 2', 'Goal 3', 'Goal 4']);
  } finally {
    probe.resolve(inventory);
    first.resolve(final);
  }
});

it('persists an explicit Observe default opt-in and opt-out without disabling manual supervisor submissions', async () => {
  const { create, host, ask, policy, save } = await setup();
  const original = await policy();
  expect(original.defaultForObserve).toBeUndefined();
  await expect(save(original.revision, { defaultForObserve: true, supervisor: null, workers: [] })).rejects.toThrow('Invalid team selection');
  const optedIn = await save(original.revision, { defaultForObserve: true, supervisor: codex, workers: [agy] });
  expect(optedIn).toMatchObject({ defaultForObserve: true });
  expect(optedIn.routeKey).not.toBe(original.routeKey);
  const reopened = create();
  expect(await reopened.request({ action: 'policy', workspaceId })).toMatchObject({ defaultForObserve: true, routeKey: optedIn.routeKey });
  reopened.close();
  const optedOut = await save(optedIn.revision, { defaultForObserve: false, supervisor: codex, workers: [agy] });
  expect(optedOut.defaultForObserve).toBeUndefined();
  expect(optedOut.routeKey).not.toBe(optedIn.routeKey);
  host.close();
  const latest = create();
  const saved = await latest.request({ action: 'policy', workspaceId });
  expect(saved).toMatchObject({ supervisor: codex, workers: [agy], routeKey: optedOut.routeKey });
  expect(saved.defaultForObserve).toBeUndefined();
  await latest.request({ action: 'pauseQueue', workspaceId, revision: saved.revision });
  const id = randomUUID();
  expect(await latest.request({ action: 'submit', workspaceId, routeKey: saved.routeKey!, id, goal: 'Explicit consultation' }))
    .toMatchObject({ admission: { id, state: 'accepted' }, activity: { paused: true, queued: 1 } });
  expect(ask).not.toHaveBeenCalled();
  latest.close();
});

it('starts once per revision and dispatches edited and reordered goals with their original saved targets', async () => {
  const { host, ask, read, save } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise).mockResolvedValue(final);
  const enqueue = (goal: string, revision: number) => host.request({ action: 'enqueue', workspaceId, revision, goal });
  const requests = await Promise.allSettled([enqueue('First', 1), enqueue('Duplicate revision', 1)]);
  expect(requests.map(item => item.status)).toEqual(['fulfilled', 'rejected']);
  let state = await read();
  expect(state).toMatchObject({ workspaceId, queue: [], queuePaused: false, runs: [{ goal: 'First', status: 'running' }] });
  state = await enqueue('Second', state.revision);
  state = await enqueue('Third', state.revision);
  state = await enqueue('Remove me', state.revision);
  const [second, third, removed] = state.queue!;
  expect(second).toMatchObject({ supervisor: codex, workers: [agy] });
  expect(third).toMatchObject({ supervisor: codex, workers: [agy] });
  await expect(host.request({ action: 'reorderQueued', workspaceId, revision: state.revision, itemIds: [third!.id, third!.id, second!.id] })).rejects.toThrow(/exactly once/);
  state = await host.request({ action: 'removeQueued', workspaceId, revision: state.revision, itemId: removed!.id });
  state = await host.request({ action: 'editQueued', workspaceId, revision: state.revision, itemId: third!.id, goal: 'Third edited' });
  state = await host.request({ action: 'reorderQueued', workspaceId, revision: state.revision, itemIds: [third!.id, second!.id] });
  await save(state.revision, { supervisor: codex, workers: [agy, codexWorker] });
  expect(ask).toHaveBeenCalledTimes(1);
  first.resolve(final);
  await vi.waitFor(async () => {
    const after = await read();
    expect(after.queue).toEqual([]);
    expect(after.runs.map(run => [run.id, run.goal, run.status]).slice(0, 2)).toEqual([
      [second!.id, 'Second', 'completed'], [third!.id, 'Third edited', 'completed'],
    ]);
  });
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, codex, codex]);
  for (const [, prompt] of ask.mock.calls) expect(prompt).not.toContain('"model":"another"');
});

it('bounds pending goals and keeps a paused FIFO separate from direct edits', async () => {
  const { host, ask } = await setup();
  let state = await host.request({ action: 'pauseQueue', workspaceId, revision: 1 });
  const enqueue = (goal: string) => host.request({ action: 'enqueue', workspaceId, revision: state.revision, goal });
  await expect(enqueue(' ')).rejects.toThrow('Invalid team goal');
  await expect(enqueue('a'.repeat(8001))).rejects.toThrow('Invalid team goal');
  await expect(host.request({ workspaceId, action: 'enqueue', revision: state.revision, goal: 'Write files', editPaths: ['sum.js'] } as ObserveTeamRequest))
    .rejects.toThrow('text only');
  for (let index = 0; index < MAX_TEAM_QUEUED_GOALS; index++) state = await enqueue(`Goal ${index}`);
  await expect(enqueue('Too many')).rejects.toThrow('queue is full');
  await expect(host.request({ action: 'start', workspaceId, revision: state.revision, goal: 'Write files', editPaths: ['sum.js'] })).rejects.toThrow('Cannot start');
  expect(state.queue).toHaveLength(MAX_TEAM_QUEUED_GOALS);
  expect(state.queuePaused).toBe(true);
  expect(state.runs).toEqual([]);
  expect(ask).not.toHaveBeenCalled();
});

it.each(['missing worker', 'quota supervisor', 'discovery failed'])('keeps queued targets paused and intact when %s', async issue => {
  const { host, ask, discover, read } = await setup();
  const quota = [{ scope: 'account', window: '5h', remainingPercent: 0 }] as const;
  if (issue === 'missing worker') discover.mockResolvedValue([inventory[0]!]);
  else if (issue === 'quota supervisor') discover.mockResolvedValue([{ ...inventory[0]!, quota: [...quota] }, inventory[1]!]);
  else discover.mockRejectedValue(new Error('Temporary discovery failure'));
  let state = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'Wait for the original team' });
  expect(state).toMatchObject({ queuePaused: true, queue: [{ goal: 'Wait for the original team', supervisor: codex, workers: [agy] }], runs: [] });
  const itemId = state.queue![0]!.id;
  state = await host.request({ action: 'resumeQueue', workspaceId, revision: state.revision });
  expect(state.queuePaused).toBe(true);
  expect(state.queue![0]!.id).toBe(itemId);
  expect(ask).not.toHaveBeenCalled();
  discover.mockResolvedValue(inventory);
  ask.mockResolvedValue(final);
  await host.request({ action: 'resumeQueue', workspaceId, revision: state.revision });
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id: itemId, status: 'completed' }));
  expect(ask.mock.calls[0]?.[0]).toEqual(codex);
});

it.each<TeamRuntime>([
  { ...inventory[1]!, pausedModels: [agy.model] },
  { ...inventory[1]!, quota: [{ scope: 'account', window: '5h', remainingPercent: 0 }] },
  { ...inventory[1]!, issue: 'quota', models: [] },
])('starts a queued goal with only the quota-eligible workers (%j)', async (limited) => {
  const { ask, discover, host, read, save } = await setup();
  const workers = [agy, codexWorker, codex, { id: agy.id, model: 'three' }];
  await save(1, { supervisor: codex, workers });
  discover.mockResolvedValue([inventory[0]!, limited]);
  ask.mockResolvedValueOnce('{"action":"delegate","index":1,"text":"check"}')
    .mockResolvedValueOnce('{"action":"result","text":"evidence"}').mockResolvedValueOnce(final);

  const started = await host.request({ action: 'enqueue', workspaceId, revision: 2, goal: 'Review with the available team' });
  expect(started).toMatchObject({ queue: [], queuePaused: false, workers });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, codexWorker, codex]);
  const brief = JSON.parse(ask.mock.calls[0]![1].split('\n').at(-1)!);
  expect(brief).toMatchObject({ remainingWorkerTurns: 3 });
  expect(brief.workers).toEqual([
    { index: 1, name: 'Codex', model: codexWorker.model },
    { index: 2, name: 'Codex', model: codex.model },
    ...(limited.pausedModels ? [{ index: 3, name: 'Antigravity', model: 'three' }] : []),
  ]);
});

it('rejects a worker index omitted from the supervisor brief even if its quota recovers mid-call', async () => {
  const { ask, discover, host, read } = await setup();
  const response = deferredReply();
  discover.mockResolvedValueOnce([inventory[0]!, { ...inventory[1]!, pausedModels: [agy.model] }]);
  ask.mockReturnValueOnce(response.promise);
  await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'Review' });
  expect(ask.mock.calls[0]?.[1]).toContain('"workers":[]');

  await host.request({ action: 'refresh', workspaceId });
  response.resolve(delegate);
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ status: 'failed', error: 'permission' }));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex]);
});

it('resumes a supervisor-only consultation and drains its queue while the saved worker is quota-paused', async () => {
  const { ask, discover, host, read } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise).mockResolvedValueOnce(final);
  const running = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'First' });
  const runId = running.runs[0]!.id;
  const paused = await host.request({ action: 'pause', workspaceId, runId, revision: running.revision });
  const queued = await host.request({ action: 'enqueue', workspaceId, revision: paused.revision, goal: 'Follow-up' });
  const queuedId = queued.queue![0]!.id;
  const limited = { ...inventory[1]!, pausedModels: [agy.model] };

  discover.mockResolvedValueOnce([{ ...inventory[0]!, issue: 'quota' }, limited]);
  await expect(host.request({ action: 'resume', workspaceId, runId, revision: queued.revision })).rejects.toThrow('Team is unavailable');
  discover.mockResolvedValue([inventory[0]!, limited]);
  await host.request({ action: 'resume', workspaceId, runId, revision: queued.revision });
  first.resolve(final);
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id: queuedId, status: 'completed' }));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, codex]);
  expect(ask.mock.calls[1]?.[1]).toContain('"workers":[]');
  expect((await read()).workers).toEqual([agy]);
});

it('preserves a paused goal binding through changes to the saved policy', async () => {
  const { host, ask, save, read } = await setup();
  let state = await host.request({ action: 'pauseQueue', workspaceId, revision: 1 });
  state = await host.request({ action: 'enqueue', workspaceId, revision: state.revision, goal: 'Original team' });
  const [queued] = state.queue!;
  state = await save(state.revision, { supervisor: agy, workers: [codex] });
  state = await host.request({ action: 'editQueued', workspaceId, revision: state.revision, itemId: queued!.id, goal: 'Reworded original goal' });
  state = await host.request({ action: 'resumeQueue', workspaceId, revision: state.revision });
  expect(state).toMatchObject({ queuePaused: true, queue: [{ ...queued, goal: 'Reworded original goal' }], runs: [] });
  expect(ask).not.toHaveBeenCalled();
  state = await save(state.revision, { supervisor: codex, workers: [] });
  state = await host.request({ action: 'resumeQueue', workspaceId, revision: state.revision });
  expect(state.queuePaused).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  state = await save(state.revision, { supervisor: codex, workers: [agy] });
  expect(state.queuePaused).toBe(true);
  ask.mockResolvedValue(final);
  await host.request({ action: 'resumeQueue', workspaceId, revision: state.revision });
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id: queued!.id, status: 'completed' }));
  expect(ask.mock.calls[0]?.[0]).toEqual(codex);
});

it('rebinds a queued goal to the saved recipients after review and waits for separate resume', async () => {
  const { host, ask, discover, save, read } = await setup();
  let state = await host.request({ action: 'pauseQueue', workspaceId, revision: 1 });
  state = await host.request({ action: 'enqueue', workspaceId, revision: state.revision, goal: 'First goal' });
  state = await host.request({ action: 'enqueue', workspaceId, revision: state.revision, goal: 'Second goal' });
  const [first, second] = state.queue!;
  const reviewed = { supervisor: agy, workers: [codexWorker] };
  state = await save(state.revision, reviewed);
  const change = { action: 'rebindQueued', workspaceId, itemId: first!.id, revision: state.revision } as const;
  await expect(host.request({ ...change, revision: change.revision - 1 })).rejects.toThrow('Team changed');
  const forged = { ...change, supervisor: codex };
  await expect(host.request(forged)).rejects.toThrow('The saved team determines the recipients');

  discover.mockResolvedValueOnce([inventory[0]!, {
    ...inventory[1]!, quota: [{ scope: 'account', window: '5h', remainingPercent: 0 }],
  }]);
  await expect(host.request(change)).rejects.toThrow('Team is unavailable');
  state = await host.request(change);
  expect(state).toMatchObject({ queuePaused: true, queue: [{ ...first, ...reviewed }, second], runs: [] });
  await expect(host.request({ ...change, revision: state.revision })).rejects.toThrow('does not need new recipients');
  expect(ask).not.toHaveBeenCalled();

  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce('{"action":"result","text":"evidence"}').mockResolvedValueOnce(final);
  await host.request({ action: 'resumeQueue', workspaceId, revision: state.revision });
  await vi.waitFor(async () => expect(await read()).toMatchObject({
    queuePaused: true, queue: [second], runs: [{ id: first!.id, goal: first!.goal, status: 'completed' }],
  }));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([agy, codexWorker, agy]);
});

it('requires the queue to be paused before changing any goal recipients', async () => {
  const { ask, host } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise);
  const running = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'Current' });
  const queued = await host.request({ action: 'enqueue', workspaceId, revision: running.revision, goal: 'Next' });
  await expect(host.request({ action: 'rebindQueued', workspaceId, itemId: queued.queue![0]!.id, revision: queued.revision }))
    .rejects.toThrow('Pause the team queue');
  host.close();
  first.resolve(final);
});

it('changes only reviewed recipients in the paused queue and preserves the saved route and admission receipts', async () => {
  const validateSource = vi.fn(async () => true);
  const { host, ask, read, save, submit, create, dataRoot } = await setup(false, undefined, validateSource);
  const source = { sourceId: 'codex', sessionId: 'watched-session', threadId: 'watched-thread', itemId: 'watched-item' } as const;
  const ids = Array.from({ length: 3 }, () => randomUUID());
  const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: 1 });
  for (const [index, id] of ids.entries()) {
    const goal = `Queued goal ${index + 1}`;
    if (index === 2) await host.request({ action: 'submit', workspaceId, routeKey: paused.routeKey!, id, goal, source });
    else await submit(paused.routeKey!, id, goal);
  }
  const recipients = { supervisor: agy, workers: [codexWorker] };
  const before = await save((await read()).revision, { ...recipients, defaultForObserve: true });
  const stored = JSON.parse(statusFile(dataRoot));
  validateSource.mockClear();
  const result = await host.request({ action: 'applyQueueRecipients', workspaceId, revision: before.revision,
    routeKey: before.routeKey!, itemIds: [ids[2]!, ids[0]!] });
  const queue = before.queue!.map((item, index) => index === 1 ? item : { ...item, ...recipients });
  expect(result).toMatchObject({ ...recipients, routeKey: before.routeKey, defaultForObserve: true, queuePaused: true,
    queueRecipientReview: true, revision: before.revision + 1, runs: [] });
  expect(result.queue).toEqual(queue);
  expect(JSON.parse(statusFile(dataRoot))).toEqual({ ...stored, queue, revision: result.revision });
  expect(validateSource).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
  const receipt = await host.request({ action: 'receipt', workspaceId, routeKey: paused.routeKey!, id: ids[2]!, goal: queue[2]!.goal, source });
  expect(receipt.admission).toEqual({ id: ids[2], state: 'accepted', verifiedRoute: paused.routeKey, source });
  expect(receipt).not.toHaveProperty('queueRecipientReview');

  host.close();
  const file = path.join(dataRoot, readdirSync(dataRoot)[0]!);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(statusFile(dataRoot)), queueRecipientReview: false }));
  const reopened = create();
  expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({ queueRecipientReview: true, queue, revision: result.revision });
  const inspection = await reopened.request({ action: 'inspectQueuedSource', workspaceId, itemId: ids[2]!, revision: result.revision });
  expect(inspection).not.toHaveProperty('queueRecipientReview');
  ask.mockResolvedValue(final);
  await reopened.request({ action: 'resumeQueue', workspaceId, revision: result.revision });
  await vi.waitFor(async () => expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({
    queuePaused: true, queue: queue.slice(1), runs: [{ id: ids[0], status: 'completed', recipients }],
  }));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([agy]);
  expect(statusFile(dataRoot)).not.toContain('queueRecipientReview');
  reopened.close();
});

it('saves and expands recipients for only the reviewed goals in one paused revision', async () => {
  const { host, ask, save, read, submit, policy, dataRoot } = await setup();
  const initial = await save(1, { supervisor: codex, workers: [agy], defaultForObserve: true });
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const ids = [randomUUID(), randomUUID()];
  for (const id of ids) await submit(initial.routeKey!, id, 'Keep the original goal text');
  const before = await read();
  const recipients = { supervisor: codex, workers: [agy, codexWorker] };
  const stored = JSON.parse(statusFile(dataRoot));
  const result = await host.request({ action: 'applyQueueRecipients', workspaceId, revision: before.revision,
    routeKey: initial.routeKey!, itemIds: [ids[1]!], policy: recipients });
  const queue = [before.queue![0], { ...before.queue![1], ...recipients }];
  expect(result).toMatchObject({ ...recipients, revision: before.revision + 1, queuePaused: true });
  expect(result.queue).toEqual(queue);
  expect(result.routeKey).not.toBe(initial.routeKey);
  expect(await policy()).not.toHaveProperty('defaultForObserve');
  expect(result).not.toHaveProperty('defaultForObserve');
  const { defaultForObserve: _defaultForObserve, policyId, ...previous } = stored;
  expect(JSON.parse(statusFile(dataRoot))).toEqual({ ...previous, ...recipients, queue, revision: result.revision, policyId: expect.any(String) });
  expect(JSON.parse(statusFile(dataRoot)).policyId).not.toBe(policyId);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects stale, malformed or partly unchanged recipient selections without a partial save', async () => {
  const { host, ask, discover, save, read, submit, dataRoot } = await setup();
  const initial = await host.request({ action: 'pauseQueue', workspaceId, revision: 1 });
  const first = randomUUID(), second = randomUUID();
  const pending = await submit(initial.routeKey!, first, 'First goal');
  const saved = await save(pending.revision, { supervisor: codex, workers: [agy, codexWorker] });
  await submit(saved.routeKey!, second, 'Second goal');
  const before = await read();
  const stored = statusFile(dataRoot);
  const request = { action: 'applyQueueRecipients' as const, workspaceId, revision: before.revision, routeKey: before.routeKey!, itemIds: [first] };
  const invalid = [{ itemIds: [] }, { itemIds: [first, first] }, { itemIds: ['invalid'] }, { itemIds: [first, randomUUID()] },
    { itemIds: [first, second], policy: { supervisor: codex, workers: [codexWorker, agy] } }, { revision: before.revision - 1 },
    { routeKey: initial.routeKey }, { policy: undefined }, { revision: Number.MAX_SAFE_INTEGER }, { goal: 'Unexpected field' },
    { policy: { supervisor: agy, workers: [codex], extra: true } }, { policy: { supervisor: agy, workers: [codex], defaultForObserve: 'yes' } },
    { policy: { supervisor: { ...agy, extra: true }, workers: [codex] } }, { policy: { supervisor: agy, workers: [codex, codex] } }];
  const probes = discover.mock.calls.length;
  for (const override of invalid) await expect(host.request({ ...request, ...override } as ObserveTeamRequest)).rejects.toThrow();
  expect(discover).toHaveBeenCalledTimes(probes);
  const policy = { supervisor: agy, workers: [codex] };
  discover.mockResolvedValueOnce([inventory[0]!, { ...inventory[1]!, quota: [{ scope: 'account', window: '5h', remainingPercent: 0 }] }]);
  await expect(host.request({ ...request, policy })).rejects.toThrow('Team is unavailable');
  await expect(host.request({ ...request, policy: { ...policy, workers: [{ id: 'missing', model: 'missing' }] } }))
    .rejects.toThrow('Invalid team selection');
  expect(statusFile(dataRoot)).toBe(stored);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects a concurrent queue change while discovering the new recipients', async () => {
  const { host, ask, read, discover, dataRoot } = await setup();
  const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: 1 });
  const before = await host.request({ action: 'enqueue', workspaceId, revision: paused.revision, goal: 'Original goal' });
  const itemId = before.queue![0]!.id;
  const probe = deferredReply<TeamRuntime[]>();
  discover.mockReturnValueOnce(probe.promise);
  const migration = host.request({ action: 'applyQueueRecipients', workspaceId, revision: before.revision, routeKey: before.routeKey!,
    itemIds: [itemId], policy: { supervisor: agy, workers: [codex] } });
  const rejection = expect(migration).rejects.toThrow('Team changed');
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
  const edited = await host.request({ action: 'editQueued', workspaceId, revision: before.revision, itemId, goal: 'Concurrent edit' });
  const stored = statusFile(dataRoot);
  probe.resolve(inventory);
  await rejection;
  expect(statusFile(dataRoot)).toBe(stored);
  expect(await read()).toMatchObject({ revision: edited.revision, routeKey: before.routeKey, supervisor: codex, queue: edited.queue });
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects recipient changes during an active Team run even with its waiting queue paused', async () => {
  const { host, ask, discover } = await setup();
  const answer = deferredReply();
  ask.mockReturnValue(answer.promise);
  const running = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'Running goal' });
  const queued = await host.request({ action: 'enqueue', workspaceId, revision: running.revision, goal: 'Waiting goal' });
  const request = (revision: number) => ({ action: 'applyQueueRecipients' as const, workspaceId, revision, routeKey: queued.routeKey!,
    itemIds: [queued.queue![0]!.id], policy: { supervisor: agy, workers: [codex] } });
  const probes = discover.mock.calls.length;
  await expect(host.request(request(queued.revision))).rejects.toThrow('Pause the team queue');
  const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: queued.revision });
  await expect(host.request(request(paused.revision))).rejects.toThrow('wait for the current operation');
  expect(discover).toHaveBeenCalledTimes(probes);
  host.close();
  answer.resolve(final);
});

it('rejects a source write that crosses recipient discovery or is already pending', async () => {
  const acknowledgement = deferredReply<'changed'>();
  const write = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(() => acknowledgement.promise);
  const { host, ask, discover, read, items, status, dataRoot } = await setupQueuedOrder(['a', 'b', 'c'], write);
  const before = await read();
  const stored = statusFile(dataRoot);
  const request = { action: 'applyQueueRecipients' as const, workspaceId, revision: before.revision, routeKey: before.routeKey!,
    itemIds: [items[0]!.id], policy: { supervisor: agy, workers: [codex] } };
  const probe = deferredReply<TeamRuntime[]>();
  discover.mockReturnValueOnce(probe.promise);
  const migration = host.request(request);
  const rejection = expect(migration).rejects.toThrow('Team changed');
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
  const reorder = host.request({ action: 'reorderLinkedCodex', workspaceId, revision: before.revision,
    itemId: items[4]!.id, toItemId: items[0]!.id, sourceRevision: status.revision! });
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  await expect(host.request(request)).rejects.toThrow('Wait for the source operation');
  acknowledgement.resolve('changed');
  await reorder;
  probe.resolve(inventory);
  await rejection;
  expect(statusFile(dataRoot)).toBe(stored);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('preserves an unresolved handoff when reviewing different Team recipients', async () => {
  const writer = vi.fn(async () => 'unknown' as const);
  const target: TeamHandoffTarget = { sourceId: 'codex', sessionId: 'held-session', threadId: 'held-thread' };
  const { host, ask, discover, request, file } = await setupOutbound(target, 'Awaiting a handoff receipt', writer);
  const held = await host.request(request);
  const stored = readFileSync(file, 'utf8');
  const probes = discover.mock.calls.length;
  await expect(host.request({ action: 'applyQueueRecipients', workspaceId, revision: held.revision, routeKey: held.routeKey!,
    itemIds: [request.itemId], policy: { supervisor: agy, workers: [codex] } })).rejects.toThrow('Review the queued handoff first');
  expect(readFileSync(file, 'utf8')).toBe(stored);
  expect(discover).toHaveBeenCalledTimes(probes);
  expect(writer).toHaveBeenCalledTimes(1);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('restores pending goals paused and leaves an interrupted delivery out of the queue', async () => {
  const { host, create, ask } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise).mockResolvedValue(final);
  let state = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'Interrupted' });
  const interrupted = state.runs[0]!;
  state = await host.request({ action: 'enqueue', workspaceId, revision: state.revision, goal: 'Pending' });
  const pending = state.queue![0]!;
  host.close();
  first.resolve(final);
  const reopened = create();
  const read = () => reopened.request({ action: 'read', workspaceId });
  const restored = await read();
  expect(restored).toMatchObject({ queuePaused: true, queue: [pending], runs: [{ id: interrupted.id, status: 'interrupted' }] });
  expect(ask).toHaveBeenCalledTimes(1);
  await expect(reopened.request({ action: 'resumeQueue', workspaceId, revision: state.revision })).rejects.toThrow('Team changed');
  await reopened.request({ action: 'resumeQueue', workspaceId, revision: restored.revision });
  await vi.waitFor(async () => expect((await read()).runs).toMatchObject([
    { id: pending.id, status: 'completed' }, { id: interrupted.id, status: 'interrupted' },
  ]));
  expect(ask).toHaveBeenCalledTimes(2);
});

it.each(['paused', 'stopped', 'failed'])('retains follow-up goals after the queue is %s', async (end) => {
  const { host, ask, read } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise).mockResolvedValue(final);
  let state = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'First' });
  const runId = state.runs[0]!.id;
  state = await host.request({ action: 'enqueue', workspaceId, revision: state.revision, goal: 'Follow-up' });
  const queuedId = state.queue![0]!.id;
  if (end === 'paused') await host.request({ action: 'pauseQueue', workspaceId, revision: state.revision });
  if (end === 'stopped') await host.request({ action: 'stop', workspaceId, runId });
  if (end === 'failed') first.reject(new ConsultationError('runtime'));
  else if (end === 'paused') first.resolve(final);
  await vi.waitFor(async () => {
    state = await read();
    expect(state).toMatchObject({ queuePaused: true, queue: [{ id: queuedId }], runs: [{ id: runId, status: end === 'paused' ? 'completed' : end }] });
  });
  expect(ask).toHaveBeenCalledTimes(1);
  await host.request({ action: 'resumeQueue', workspaceId, revision: state.revision });
  if (end === 'stopped') {
    expect(ask).toHaveBeenCalledTimes(1);
    first.resolve(final);
  }
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id: queuedId, status: 'completed' }));
  expect(ask).toHaveBeenCalledTimes(2);
});

it('makes a fresh workspace check after probing the next queued goal', async () => {
  const { host, ask, discover, read, scope } = await setup();
  const first = deferredReply();
  const nextProbe = deferredReply<TeamRuntime[]>();
  ask.mockReturnValueOnce(first.promise).mockResolvedValue(final);
  const state = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'First' });
  const queued = await host.request({ action: 'enqueue', workspaceId, revision: state.revision, goal: 'Original workspace only' });
  const probeCount = discover.mock.calls.length;
  discover.mockReturnValueOnce(nextProbe.promise);
  first.resolve(final);
  await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(probeCount + 1));
  scope.mockReturnValue('new workspace boundary');
  nextProbe.resolve(inventory);
  await new Promise(resolve => setImmediate(resolve));
  expect((await read()).queue).toEqual([]);
  expect(ask).toHaveBeenCalledTimes(1);
  scope.mockReturnValue('scope');
  expect(await read()).toMatchObject({ queuePaused: true, queue: queued.queue });
});

it.each([false, true])('routes clarification and review in either direction, reverse=%s', async reverse => {
  const { ask, start, read, create } = await setup(reverse);
  expect(ask).not.toHaveBeenCalled();
  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce('{"action":"question","text":"which?"}')
    .mockResolvedValueOnce('{"action":"answer","text":"second"}').mockResolvedValueOnce('{"action":"result","text":"evidence"}')
    .mockResolvedValueOnce(final);
  await start();
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask.mock.calls.map(([target]) => target.id)).toEqual(reverse ? ['a','c','a','c','a'] : ['c','a','c','a','c']);
  expect(ask.mock.calls[1]?.[1]).not.toContain('private goal');
  expect(ask.mock.calls[3]?.[1]).toContain('second');
  expect(ask.mock.calls[4]?.[1]).toContain('evidence');
  const saved = await create().request({ action: 'read', workspaceId });
  expect(saved.runs[0]?.steps.at(-1)?.text).toBe('done');
  expect(saved.workers).toEqual([reverse ? codex : agy]);
});
it('refuses stale, forged, duplicated and cross-project grants', async () => {
  const { ask, save, host, discover, start } = await setup();
  await expect(save(0)).rejects.toThrow();
  for (const workers of [[codex, codex], [agy, agy], [{ ...codex, model: 'forged' }], [{ ...agy, model: 'forged' }]])
    await expect(save(1, { supervisor: codex, workers })).rejects.toThrow();
  await expect(host.request({ action: 'read', workspaceId: 'elsewhere' })).rejects.toThrow();
  discover.mockResolvedValue([]);
  await expect(start()).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
});

it.each([codex, codexWorker])('dispatches explicitly selected $model as an independent same-provider worker', async worker => {
  const { host, ask, save, read } = await setup();
  await save(1, { supervisor: codex, workers: [worker, agy] });
  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce('{"action":"result","text":"evidence"}').mockResolvedValueOnce(final);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'private goal' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, worker, codex]);
  expect(ask.mock.calls[0]?.[1]).toContain(`"index":0,"name":"Codex","model":"${worker.model}"`);
  expect(ask.mock.calls[1]?.[1]).toContain('Do not use tools or delegate.');
  expect(ask.mock.calls[1]?.[1]).not.toContain('private goal');
  expect((await read()).runs[0]?.steps.map(step => step.role)).toEqual(['supervisor', 'worker', 'supervisor']);
});

it('rejects a delegation response from the same model acting as a worker', async () => {
  const { host, ask, save, read } = await setup();
  await save(1, { supervisor: codex, workers: [codex] });
  ask.mockResolvedValue(delegate);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'review' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.error).toBe('response'));
  expect(ask).toHaveBeenCalledTimes(2);
});

it.each(['read', 'refresh', 'save', 'start'] as const)('retries after failed %s discovery without using cached grants', async action => {
  const { ask, create, discover, host, read, save, start } = await setup();
  const reader = create();
  const readAgain = action === 'read' ? () => reader.request({ action: 'read', workspaceId }) : read;
  discover.mockRejectedValueOnce(new Error('Temporary discovery failure'));
  const request = {
    read: readAgain,
    refresh: () => host.request({ action: 'refresh', workspaceId }),
    save: () => save(1, { supervisor: codex, workers: [codex] }),
    start,
  }[action];
  await expect(request()).rejects.toThrow('Temporary discovery failure');
  expect(await readAgain()).toMatchObject({ runtimes: inventory, revision: 1, workers: [agy], runs: [] });
  expect(discover).toHaveBeenCalledTimes(3);
  expect(ask).not.toHaveBeenCalled();
});

it('shares in-flight discovery across refresh, read and start without authorizing a missing worker', async () => {
  const { ask, discover, host, read, start } = await setup();
  const pending = deferredReply<TeamRuntime[]>();
  discover.mockReturnValueOnce(pending.promise);
  const refreshing = host.request({ action: 'refresh', workspaceId });
  const reading = read();
  const starting = expect(start()).rejects.toThrow('Invalid team selection');
  const latest = [inventory[0]!];
  pending.resolve(latest);
  expect((await refreshing).runtimes).toEqual(latest);
  expect((await reading).runtimes).toEqual(latest);
  await starting;
  expect(discover).toHaveBeenCalledTimes(2);
  expect(ask).not.toHaveBeenCalled();
});

it('uses the fresh host catalog before sending a worker task on a running consultation', async () => {
  const { ask, discover, host, read, start } = await setup();
  const supervisor = deferredReply();
  ask.mockReturnValueOnce(supervisor.promise);
  await start();
  const pending = deferredReply<TeamRuntime[]>();
  discover.mockReturnValueOnce(pending.promise);
  const refreshing = host.request({ action: 'refresh', workspaceId });
  supervisor.resolve(delegate);
  pending.resolve([inventory[0]!]);
  await refreshing;
  await vi.waitFor(async () => expect((await read()).runs[0]?.error).toBe('permission'));
  expect(ask).toHaveBeenCalledTimes(1);
});

it('reports partial inventory and retries it on expiry', async () => {
  const { discover, host, read } = await setup();
  const now = vi.spyOn(Date, 'now');
  try {
    now.mockReturnValue(45_000);
    discover.mockResolvedValueOnce([inventory[0]!, { ...inventory[1]!, issue: 'unavailable', models: [] }]);
    const partial = await host.request({ action: 'refresh', workspaceId });
    expect(partial.discoveryPartial).toBe(true);
    expect((await read()).discoveryPartial).toBe(true);
    expect(discover).toHaveBeenCalledTimes(2);
    now.mockReturnValue(75_000);
    const ready = await read();
    expect(ready).toMatchObject({ runtimes: inventory });
    expect(ready.discoveryPartial).toBeUndefined();
    expect(discover).toHaveBeenCalledTimes(3);
  } finally {
    now.mockRestore();
  }
});

it('never sends revoked work, changes a running supervisor or replays an interrupted goal', async () => {
  const { ask, start, save, create, read } = await setup();
  const deferred = deferredReply();
  ask.mockReturnValueOnce(deferred.promise);
  await start();
  await expect(start()).rejects.toThrow();
  await expect(save(2, { supervisor: agy, workers: [codex] })).rejects.toThrow();
  const restarted = await create().request({ action: 'read', workspaceId });
  expect(restarted.runs[0]?.status).toBe('interrupted');
  await save(2, { supervisor: codex, workers: [] });
  deferred.resolve(delegate);
  await vi.waitFor(async () => expect((await read()).runs[0]?.error).toBe('permission'));
  expect(ask).toHaveBeenCalledTimes(1);
});
it('stops the exact run and ignores late completions', async () => {
  const { ask, start, host, read } = await setup();
  const deferred = deferredReply();
  ask.mockReturnValueOnce(deferred.promise);
  const runId = (await start()).runs[0]!.id;
  await expect(host.request({ action: 'stop', workspaceId, runId: 'other' })).rejects.toThrow();
  await host.request({ action: 'stop', workspaceId, runId });
  expect(ask.mock.calls[0]?.[2].aborted).toBe(true);
  deferred.resolve(delegate);
  expect((await read()).runs[0]?.status).toBe('stopped');
  expect(ask).toHaveBeenCalledTimes(1);
});

it('stops without waiting for an in-flight discovery that later fails', async () => {
  const { ask, discover, host, read, start } = await setup();
  const response = deferredReply();
  ask.mockReturnValueOnce(response.promise);
  const runId = (await start()).runs[0]!.id;
  const pending = deferredReply<TeamRuntime[]>();
  discover.mockReturnValueOnce(pending.promise);
  const refreshing = expect(host.request({ action: 'refresh', workspaceId })).rejects.toThrow('Temporary discovery failure');
  expect((await host.request({ action: 'stop', workspaceId, runId })).runs[0]?.status).toBe('stopped');
  expect(ask.mock.calls[0]?.[2].aborted).toBe(true);
  pending.reject(new Error('Temporary discovery failure'));
  await refreshing;
  response.resolve(delegate);
  expect((await read()).runs[0]?.status).toBe('stopped');
  expect(ask).toHaveBeenCalledTimes(1);
});

it('drains one call while paused, rechecks grants on resume and excludes paused time without replay', async () => {
  const { ask, discover, host, read, save, start } = await setup();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const first = deferredReply();
    const worker = deferredReply();
    ask.mockReturnValueOnce(first.promise).mockReturnValueOnce(worker.promise).mockResolvedValueOnce(final);
    const running = await start();
    const runId = running.runs[0]!.id;
    expect(running.runs[0]).toMatchObject({ elapsedMs: 0, activeSince: 1000 });
    now.mockReturnValue(1300);
    await expect(host.request({ action: 'pause', workspaceId, runId, revision: 1 })).rejects.toThrow('Run changed');
    const checksBeforePause = discover.mock.calls.length;
    const paused = await host.request({ action: 'pause', workspaceId, runId, revision: running.revision });
    expect(discover).toHaveBeenCalledTimes(checksBeforePause);
    expect(paused.runs[0]).toMatchObject({ elapsedMs: 300, status: 'paused' });
    expect(paused.runs[0]?.activeSince).toBeUndefined();
    await expect(save(paused.revision)).rejects.toThrow('Team busy');
    await expect(host.request({ action: 'start', workspaceId, revision: paused.revision, goal: 'overlap' }))
      .rejects.toThrow('Cannot start');
    first.resolve(delegate);
    await vi.waitFor(async () => expect((await read()).runs[0]?.steps[0]?.text).toBe('check'));
    expect(ask).toHaveBeenCalledTimes(1);

    now.mockReturnValue(9000);
    discover.mockResolvedValueOnce([{ ...inventory[0]!, quota: [{ scope: 'account', window: '5h', remainingPercent: 0 }] }, inventory[1]!]);
    await expect(host.request({ action: 'resume', workspaceId, runId, revision: paused.revision })).rejects.toThrow('Team is unavailable');
    expect((await read()).runs[0]).toMatchObject({ elapsedMs: 300, status: 'paused' });
    const resumed = await host.request({ action: 'resume', workspaceId, runId, revision: paused.revision });
    expect(resumed.runs[0]).toMatchObject({ elapsedMs: 300, activeSince: 9000, status: 'running' });
    now.mockReturnValue(9200);
    worker.resolve('{"action":"result","text":"worker evidence"}');
    await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
    expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy, codex]);
    expect(ask.mock.calls[2]?.[1]).toContain('worker evidence');
    const completed = (await read()).runs[0]!;
    expect(completed.elapsedMs).toBe(500);
    expect(completed.activeSince).toBeUndefined();
  } finally {
    now.mockRestore();
  }
});

it('re-briefs a revised paused goal after its old call drains, preserving only its step evidence', async () => {
  const { ask, discover, host, read, start } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise).mockResolvedValueOnce(final);
  const running = await start();
  const runId = running.runs[0]!.id;
  await expect(host.request({ action: 'editGoal', workspaceId, runId, revision: running.revision, goal: 'new goal' }))
    .rejects.toThrow('Run changed');
  const paused = await host.request({ action: 'pause', workspaceId, runId, revision: running.revision });
  const checks = discover.mock.calls.length;
  await expect(host.request({ action: 'editGoal', workspaceId, runId, revision: paused.revision, goal: '  ' }))
    .rejects.toThrow('Invalid team goal');
  const revised = await host.request({ action: 'editGoal', workspaceId, runId, revision: paused.revision, goal: '  revised request  ' });
  expect(revised.runs[0]).toMatchObject({ id: runId, goal: 'revised request', status: 'paused' });
  expect(discover).toHaveBeenCalledTimes(checks);
  await expect(host.request({ action: 'resume', workspaceId, runId, revision: paused.revision })).rejects.toThrow('Run changed');
  await host.request({ action: 'resume', workspaceId, runId, revision: revised.revision });
  expect(ask).toHaveBeenCalledTimes(1);
  first.resolve(delegate);
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, codex]);
  expect(ask.mock.calls[1]?.[1]).toContain('"goal":"revised request"');
  expect(ask.mock.calls[1]?.[1]).not.toContain('private goal');
  expect((await read()).runs[0]?.steps.map(({ task, text }) => ({ task, text }))).toEqual([
    { task: 'private goal', text: 'check' }, { task: 'revised request', text: 'done' },
  ]);
});

it('holds quota failover while paused and hands off exactly once after resume', async () => {
  const { ask, discover, host, read, save } = await setup();
  await save(1, { supervisor: codex, workers: [agy, codexWorker] });
  const worker = deferredReply();
  ask.mockResolvedValueOnce(delegate).mockReturnValueOnce(worker.promise)
    .mockResolvedValueOnce('{"action":"result","text":"backup evidence"}').mockResolvedValueOnce(final);
  const running = await host.request({ action: 'start', workspaceId, revision: 2, goal: 'check fallback' });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
  const runId = running.runs[0]!.id;
  const paused = await host.request({ action: 'pause', workspaceId, runId, revision: running.revision });
  const checks = discover.mock.calls.length;
  worker.reject(new ConsultationError('limit', true));
  await vi.waitFor(async () => expect((await read()).runs[0]?.steps[1]?.quotaExhausted).toBe(true));
  expect(discover).toHaveBeenCalledTimes(checks);
  expect(ask).toHaveBeenCalledTimes(2);
  await host.request({ action: 'resume', workspaceId, runId, revision: paused.revision });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy, codexWorker, codex]);
});

it('interrupts an orphaned pause on restart and stops the live paused run without discovery', async () => {
  const { ask, create, discover, host, read, start } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise);
  const running = await start();
  const runId = running.runs[0]!.id;
  const paused = await host.request({ action: 'pause', workspaceId, runId, revision: running.revision });
  const restarted = create();
  expect((await restarted.request({ action: 'read', workspaceId })).runs[0]).toMatchObject({
    status: 'interrupted', elapsedMs: paused.runs[0]?.elapsedMs, steps: [expect.objectContaining({ status: 'stopped' })],
  });
  await expect(restarted.request({ action: 'resume', workspaceId, runId, revision: paused.revision })).rejects.toThrow('Run changed');
  const checks = discover.mock.calls.length;
  const stopped = await host.request({ action: 'stop', workspaceId, runId });
  expect(stopped.runs[0]).toMatchObject({ status: 'stopped', elapsedMs: paused.runs[0]?.elapsedMs });
  expect(stopped.runs[0]?.activeSince).toBeUndefined();
  expect(discover).toHaveBeenCalledTimes(checks);
  first.resolve(delegate);
  expect((await read()).runs[0]?.status).toBe('stopped');
  expect(ask).toHaveBeenCalledTimes(1);
});
it.each(['bad response', '{"action":"delegate","index":1,"text":"unlisted"}'])('fails closed for %s', async raw => {
  const { ask, start, read } = await setup();
  ask.mockResolvedValue(raw);
  await start();
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  expect(ask).toHaveBeenCalledTimes(1);
});
it('limits recursive delegation to seven calls', async () => {
  const { ask, start, read } = await setup();
  ask.mockImplementation(async target => target.id === 'c' ? delegate : '{"action":"result","text":"ok"}');
  await start();
  await vi.waitFor(async () => expect((await read()).runs[0]?.error).toBe('limit'));
  expect(ask).toHaveBeenCalledTimes(7);
});

const result = (file = 'sum.js') => JSON.stringify({ action: 'result', text: 'Fixed sum', edits: [{ path: file, content: 'export const sum = (x, y) => x + y;\n' }] });
const approved = '{"action":"approve","text":"Matches the task"}';

it.each([false, true])('holds edit approval without writes until resume, revised=%s', async revised => {
  const { edit, ask, host, read, project } = await setup();
  const file = path.join(project, 'sum.js');
  writeFileSync(file, 'before');
  const review = deferredReply();
  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce(result()).mockReturnValueOnce(review.promise);
  if (revised) ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce(JSON.stringify({
    action: 'result', text: 'New result', edits: [{ path: 'sum.js', content: 'revised content' }],
  })).mockResolvedValueOnce(approved);
  const running = await edit();
  const runId = running.runs[0]!.id;
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
  const paused = await host.request({ action: 'pause', workspaceId, runId, revision: running.revision });
  review.resolve(approved);
  await vi.waitFor(async () => expect((await read()).runs[0]?.steps[2]?.text).toBe('Matches the task'));
  expect(readFileSync(file, 'utf8')).toBe('before');
  expect(ask).toHaveBeenCalledTimes(3);
  const ready = revised
    ? await host.request({ action: 'editGoal', workspaceId, runId, revision: paused.revision, goal: 'Revise the contents' })
    : paused;
  await host.request({ action: 'resume', workspaceId, runId, revision: ready.revision });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask).toHaveBeenCalledTimes(revised ? 6 : 3);
  if (revised) {
    expect(ask.mock.calls[3]?.[1]).toContain('"goal":"Revise the contents"');
    expect(ask.mock.calls[3]?.[1]).toContain('"edits":[]');
    expect(ask.mock.calls[3]?.[1]).not.toContain('x + y');
    expect(readFileSync(file, 'utf8')).toBe('revised content');
  } else expect(readFileSync(file, 'utf8')).toContain('x + y');
  const done = (await read()).runs[0]!;
  expect(done.editPaths).toEqual(['sum.js']);
  expect(done.changes).toHaveLength(1);
  expect(done.activeSince).toBeUndefined();
});

it('locks pause and stop while the approved edit transaction applies', async () => {
  const { edit, ask, host, read, project } = await setup();
  const file = path.join(project, 'sum.js');
  writeFileSync(file, 'before');
  const unlock = deferredReply<void>();
  const apply = observeEdits.applyTeamFiles;
  const applySpy = vi.spyOn(observeEdits, 'applyTeamFiles').mockImplementation(async (...args) => {
    await unlock.promise;
    return apply(...args);
  });
  try {
    ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce(result()).mockResolvedValueOnce(approved);
    const running = await edit();
    const runId = running.runs[0]!.id;
    await vi.waitFor(async () => expect((await read()).runs[0]?.applying).toBe(true));
    await expect(host.request({ action: 'pause', workspaceId, runId, revision: running.revision })).rejects.toThrow('Run changed');
    await expect(host.request({ action: 'stop', workspaceId, runId })).rejects.toThrow('Run cannot be stopped');
    expect(readFileSync(file, 'utf8')).toBe('before');
    unlock.resolve();
    await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
    expect((await read()).runs[0]?.applying).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toContain('x + y');
  } finally {
    unlock.resolve();
    applySpy.mockRestore();
  }
});

it.each([false, true])('applies only reviewed files and undoes after restart, reverse=%s', async reverse => {
  const { edit, ask, read, create, project } = await setup(reverse);
  const file = path.join(project, 'sum.js');
  writeFileSync(file, 'before');
  writeFileSync(path.join(project, 'other.js'), 'unselected');
  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce(result()).mockResolvedValueOnce(approved);
  await edit();
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  const state = await read();
  expect(state.runs[0]?.changes?.[0]?.path).toEqual('sum.js');
  expect(readFileSync(file, 'utf8')).toContain('x + y');
  expect(ask.mock.calls[1]?.[1]).toContain('before');
  expect(ask.mock.calls[2]?.[1]).toContain('x + y');
  for (const [, prompt] of ask.mock.calls) expect(prompt).not.toContain('unselected');
  const reopened = create();
  const request = { action: 'undo' as const, workspaceId, revision: state.revision, runId: state.runs[0]!.id };
  expect((await reopened.request(request)).runs[0]?.undone).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe('before');
  await expect(reopened.request(request)).rejects.toThrow();
});
it.each(['reject', 'out-of-scope', 'conflict', 'revoked', 'stopped', 'workspace changed'])('refuses an unauthorized project edit (%s)', async reason => {
  const { edit, ask, read, project, scope, host, save } = await setup();
  const file = path.join(project, 'sum.js');
  writeFileSync(file, 'before');
  const review = deferredReply();
  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce(result(reason === 'out-of-scope' ? 'other.js' : 'sum.js')).mockReturnValueOnce(review.promise);
  await edit();
  if (reason !== 'out-of-scope') {
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
    if (reason === 'revoked') await save(2, { supervisor: codex, workers: [] });
    if (reason === 'conflict') writeFileSync(file, 'concurrent');
    if (reason === 'stopped') await host.request({ workspaceId, action: 'stop', runId: (await read()).runs[0]!.id });
    if (reason === 'workspace changed') scope.mockReturnValue('new');
    review.resolve(reason === 'reject' ? '{"action":"reject","text":"No"}' : approved);
    await new Promise(resolve => setImmediate(resolve));
    if (reason === 'workspace changed') scope.mockReturnValue('scope');
  }
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe(reason === 'stopped' ? 'stopped' : 'failed'));
  expect(readFileSync(file, 'utf8')).toBe(reason === 'conflict' ? 'concurrent' : 'before');
  expect(existsSync(path.join(project, 'other.js'))).toBe(false);
});
it('never starts a model for invalid file paths', async () => {
  const { edit, ask, read } = await setup();
  await expect(edit([])).rejects.toThrow();
  await edit(['../other.js']);
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  expect(ask).not.toHaveBeenCalled();
});

it('keeps quota-paused workers saved, excludes them from the brief and resumes only on fresh evidence', async () => {
  const { host, ask, discover, save, read } = await setup();
  const other = { id: 'b', model: 'three' };
  const ready = [...inventory, { id: 'b', name: 'Other', models: ['three'] }];
  discover.mockResolvedValue(ready);
  await save(1, { supervisor: codex, workers: [agy, other] });
  const limited = { ...inventory[1]!, models: [], issue: 'quota' as const };
  discover.mockResolvedValue([inventory[0]!, limited, ready[2]!]);
  await expect(save(2, { supervisor: codex, workers: [agy, { ...agy, model: 'forged' }] })).rejects.toThrow();
  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce('{"action":"result","text":"evidence"}').mockResolvedValueOnce(final);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'review' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask.mock.calls[0]?.[1]).toContain('Use only the listed workers');
  expect(ask.mock.calls[0]?.[1]).not.toContain('Antigravity');
  expect(ask.mock.calls[1]?.[0]).toEqual(other);
  expect((await read()).workers).toEqual([agy, other]);
  discover.mockResolvedValue(ready);
  ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce('{"action":"result","text":"done"}').mockResolvedValueOnce(final);
  await host.request({ action: 'start', workspaceId, revision: 3, goal: 'again' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(ask.mock.calls[4]?.[0]).toEqual(agy);
});

it('never changes supervisor or edits with only paused workers', async () => {
  const { discover, edit, ask, start } = await setup();
  const partial = { ...inventory[1]!, models: ['three'], pausedModels: ['two'] };
  discover.mockResolvedValue([inventory[0]!, partial]);
  await expect(edit()).rejects.toThrow();
  const supervisor = { ...inventory[0]!, models: [], issue: 'quota' as const };
  discover.mockResolvedValue([supervisor, inventory[1]!]);
  await expect(start()).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
});

it.each([false, true])('checks account quota before failing over to the exact supervisor model, exhausted=%s', async exhausted => {
  const { host, ask, discover, save, read } = await setup();
  await save(1, { supervisor: codex, workers: [agy, codex] });
  ask.mockResolvedValueOnce(delegate).mockImplementationOnce(async () => {
    if (exhausted) discover.mockResolvedValue([
      { ...inventory[0]!, quota: [{ scope: 'account', window: '5h', remainingPercent: 0 }] }, inventory[1]!,
    ]);
    throw new ConsultationError('limit', true);
  }).mockResolvedValueOnce('{"action":"result","text":"evidence"}').mockResolvedValueOnce(final);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'review' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe(exhausted ? 'failed' : 'completed'));
  expect(ask.mock.calls.map(([target]) => target)).toEqual(exhausted ? [codex, agy] : [codex, agy, codex, codex]);
  const run = (await read()).runs[0]!;
  expect(run.steps[1]?.quotaExhausted).toBe(true);
  if (exhausted) expect(run.error).toBe('limit');
  else expect(ask.mock.calls[3]?.[1]).toContain('"handoffs":[{"fromIndex":0,"toIndex":1,"reason":"quota"}]');
});

it('fails over consultation worker preferring other runtime then best quota and records replacement in question and history', async () => {
  const { host, ask, discover, save, read } = await setup();
  const agyAlt = { id: 'a', model: 'three' };
  const backupLow = { id: 'b', model: 'low' };
  const backupHigh = { id: 'd', model: 'high' };
  const ready: TeamRuntime[] = [
    inventory[0]!,
    { id: 'a', name: 'Antigravity', models: ['two', 'three'], quota: [{ scope: 'account', window: '5h', remainingPercent: 95 }] },
    { id: 'b', name: 'BackupLow', models: ['low'], quota: [{ scope: 'account', window: '5h', remainingPercent: 30 }] },
    { id: 'd', name: 'BackupHigh', models: ['high'], quota: [{ scope: 'account', window: '5h', remainingPercent: 80 }] },
    { id: 'u', name: 'Unauthorized', models: ['u1'], quota: [{ scope: 'account', window: '5h', remainingPercent: 100 }] },
  ];
  discover.mockResolvedValue(ready);
  await save(1, { supervisor: codex, workers: [agy, agyAlt, backupLow, backupHigh] });
  const refreshed: TeamRuntime[] = [
    inventory[0]!,
    { id: 'a', name: 'Antigravity', models: ['three'], pausedModels: ['two'], quota: [{ scope: 'account', window: '5h', remainingPercent: 95 }] },
    ready[2]!, ready[3]!, ready[4]!,
  ];
  let discoverBeforeFailover = 0;
  ask.mockImplementationOnce(async () => delegate)
    .mockImplementationOnce(async () => {
      discoverBeforeFailover = discover.mock.calls.length;
      discover.mockResolvedValue(refreshed);
      throw new ConsultationError('limit', true);
    })
    .mockResolvedValueOnce('{"action":"question","text":"which?"}')
    .mockResolvedValueOnce('{"action":"answer","text":"second"}')
    .mockResolvedValueOnce('{"action":"result","text":"evidence"}')
    .mockResolvedValueOnce(final);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'consult failover' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(discover.mock.calls.length).toBeGreaterThan(discoverBeforeFailover);
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy, backupHigh, codex, backupHigh, codex]);
  expect(ask.mock.calls[2]?.[1]).toContain('"task":"check"');
  expect(ask.mock.calls[3]?.[1]).toContain('"pending":{"index":3,"task":"check","question":"which?"}');
  expect(ask.mock.calls[3]?.[1]).toContain('"handoffs":[{"fromIndex":0,"toIndex":3,"reason":"quota"}]');
  expect(ask.mock.calls[3]?.[1]).toContain('Worker indexes are stable');
  expect(ask.mock.calls[4]?.[1]).toContain('second');
  expect(ask.mock.calls[5]?.[1]).toContain('"history":[{"index":3,"task":"check\\nwhich?\\nsecond","result":"evidence"}]');
  expect(ask.mock.calls[5]?.[1]).toContain('"handoffs":[{"fromIndex":0,"toIndex":3,"reason":"quota"}]');
  const steps = (await read()).runs[0]?.steps ?? [];
  expect(steps.map(s => ({ id: s.id, model: s.model, status: s.status, quotaExhausted: s.quotaExhausted }))).toEqual([
    { id: 'c', model: 'one', status: 'completed', quotaExhausted: undefined },
    { id: 'a', model: 'two', status: 'failed', quotaExhausted: true },
    { id: 'd', model: 'high', status: 'question', quotaExhausted: undefined },
    { id: 'c', model: 'one', status: 'completed', quotaExhausted: undefined },
    { id: 'd', model: 'high', status: 'completed', quotaExhausted: undefined },
    { id: 'c', model: 'one', status: 'completed', quotaExhausted: undefined },
  ]);
});

it('fails over edit worker preserving scope and writing once only after fixed supervisor approval', async () => {
  const { host, ask, discover, save, read, project } = await setup();
  const other = { id: 'b', model: 'three' };
  const ready: TeamRuntime[] = [...inventory, { id: 'b', name: 'Other', models: ['three'] }];
  discover.mockResolvedValue(ready);
  await save(1, { supervisor: codex, workers: [agy, other] });
  const file = path.join(project, 'sum.js');
  const untouched = path.join(project, 'other.js');
  writeFileSync(file, 'before');
  writeFileSync(untouched, 'unselected');
  let sawUnwrittenBeforeBackup = false;
  ask.mockResolvedValueOnce(delegate)
    .mockRejectedValueOnce(Object.assign(new Error('quota exhausted'), { code: 'limit', quotaExhausted: true }))
    .mockImplementationOnce(async () => {
      sawUnwrittenBeforeBackup = readFileSync(file, 'utf8') === 'before';
      return result('sum.js');
    })
    .mockResolvedValueOnce(approved);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'Fix sum', editPaths: ['sum.js'] });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(sawUnwrittenBeforeBackup).toBe(true);
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy, other, codex]);
  expect(ask.mock.calls[2]?.[1]).toContain('"task":"check"');
  expect(ask.mock.calls[2]?.[1]).toContain('before');
  expect(ask.mock.calls[2]?.[1]).not.toContain('unselected');
  expect(ask.mock.calls[3]?.[1]).toContain('"feedbackIndex":1');
  expect(ask.mock.calls[3]?.[1]).toContain('"handoffs":[{"fromIndex":0,"toIndex":1,"reason":"quota"}]');
  expect(ask.mock.calls[3]?.[1]).toContain('Worker indexes are stable');
  expect(ask.mock.calls[3]?.[1]).not.toContain('quota exhausted');
  const run = (await read()).runs[0]!;
  expect(run.changes).toHaveLength(1);
  expect(run.changes?.[0]?.path).toBe('sum.js');
  expect(readFileSync(file, 'utf8')).toContain('x + y');
  expect(readFileSync(untouched, 'utf8')).toBe('unselected');
  expect(run.steps[1]).toMatchObject({ id: 'a', model: 'two', status: 'failed', quotaExhausted: true });
  expect(run.steps[2]).toMatchObject({ id: 'b', model: 'three', status: 'completed' });
  // Replacement attempting an out-of-scope file still fails closed with no local write.
  writeFileSync(file, 'before');
  ask.mockReset();
  ask.mockResolvedValueOnce(delegate)
    .mockRejectedValueOnce(new ConsultationError('limit', true))
    .mockResolvedValueOnce(result('other.js'));
  const rev = (await read()).revision;
  await host.request({ action: 'start', workspaceId, revision: rev, goal: 'Fix sum', editPaths: ['sum.js'] });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  expect((await read()).runs[0]?.error).toBe('response');
  expect(readFileSync(file, 'utf8')).toBe('before');
  expect(readFileSync(untouched, 'utf8')).toBe('unselected');
});

it('blocks failover to revoked or newly added workers in consultation and edit runs', async () => {
  const { host, ask, discover, save, read, project } = await setup();
  const other = { id: 'b', model: 'three' };
  const added = { id: 'd', model: 'four' };
  const ready: TeamRuntime[] = [...inventory, { id: 'b', name: 'Other', models: ['three'] }, { id: 'd', name: 'Added', models: ['four'] }];
  discover.mockResolvedValue(ready);
  await save(1, { supervisor: codex, workers: [agy, other] });
  let rejectWorker!: (error: Error) => void;
  const pendingWorker = new Promise<string>((_res, rej) => { rejectWorker = rej; });
  ask.mockResolvedValueOnce(delegate).mockReturnValueOnce(pendingWorker);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'consult revocation' });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
  await save(3, { supervisor: codex, workers: [agy, added] });
  rejectWorker(new ConsultationError('limit', true));
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  expect((await read()).runs[0]?.error).toBe('limit');
  expect((await read()).runs[0]?.steps[1]).toMatchObject({ id: 'a', status: 'failed', quotaExhausted: true });
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy]);

  // Edit run fails with permission when backup is revoked before failover.
  const file = path.join(project, 'sum.js');
  writeFileSync(file, 'before');
  await save(4, { supervisor: codex, workers: [agy, other] });
  ask.mockReset();
  let rejectEditWorker!: (error: Error) => void;
  const pendingEditWorker = new Promise<string>((_res, rej) => { rejectEditWorker = rej; });
  ask.mockResolvedValueOnce(delegate).mockReturnValueOnce(pendingEditWorker);
  await host.request({ action: 'start', workspaceId, revision: 5, goal: 'edit revocation', editPaths: ['sum.js'] });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
  await save(6, { supervisor: codex, workers: [agy] });
  rejectEditWorker(new ConsultationError('limit', true));
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  expect((await read()).runs[0]?.error).toBe('permission');
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy]);
  expect(readFileSync(file, 'utf8')).toBe('before');
});

it('tries each eligible worker at most once when all exhaust quota and handles no backup', async () => {
  const { host, ask, discover, save, read } = await setup();
  const agyAlt = { id: 'a', model: 'three' };
  const other = { id: 'b', model: 'three' };
  const ready: TeamRuntime[] = [...inventory, { id: 'b', name: 'Other', models: ['three'] }];
  discover.mockResolvedValue(ready);
  await save(1, { supervisor: codex, workers: [agy, agyAlt, other] });
  ask.mockResolvedValueOnce(delegate).mockRejectedValue(new ConsultationError('limit', true));
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'all exhausted' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  const allRun = (await read()).runs[0]!;
  expect(allRun.error).toBe('limit');
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy, other, agyAlt]);
  expect(allRun.steps.slice(1).map(s => ({ id: s.id, model: s.model, status: s.status, quotaExhausted: s.quotaExhausted }))).toEqual([
    { id: 'a', model: 'two', status: 'failed', quotaExhausted: true },
    { id: 'b', model: 'three', status: 'failed', quotaExhausted: true },
    { id: 'a', model: 'three', status: 'failed', quotaExhausted: true },
  ]);

  // Single worker with no backup fails cleanly without retrying.
  await save(3, { supervisor: codex, workers: [agy] });
  ask.mockReset();
  ask.mockResolvedValueOnce(delegate).mockRejectedValueOnce(new ConsultationError('limit', true));
  await host.request({ action: 'start', workspaceId, revision: 4, goal: 'no backup' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  const soloRun = (await read()).runs[0]!;
  expect(soloRun.error).toBe('limit');
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy]);
  expect(soloRun.steps[1]).toMatchObject({ id: 'a', model: 'two', status: 'failed', quotaExhausted: true });
});

it.each([
  ['generic-limit', () => Promise.reject(new ConsultationError('limit')), 'limit'],
  ['timeout', () => Promise.reject(Object.assign(new Error('timed out'), { code: 'limit', quotaExhausted: false })), 'limit'],
  ['invalid', () => Promise.resolve('not json'), 'response'],
  ['auth', () => Promise.reject(new ConsultationError('permission')), 'permission'],
] as const)('never fails over on %s error', async (_kind, workerReply, expectedError) => {
  const { host, ask, discover, save, read } = await setup();
  const other = { id: 'b', model: 'three' };
  discover.mockResolvedValue([...inventory, { id: 'b', name: 'Other', models: ['three'] }]);
  await save(1, { supervisor: codex, workers: [agy, other] });
  ask.mockResolvedValueOnce(delegate).mockImplementationOnce(workerReply);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'no retry' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  const run = (await read()).runs[0]!;
  expect(run.error).toBe(expectedError);
  expect(run.steps[1]?.quotaExhausted).toBeUndefined();
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy]);
});

it('never fails over on stop or supervisor quota exhaustion', async () => {
  const { host, ask, discover, save, read } = await setup();
  const other = { id: 'b', model: 'three' };
  discover.mockResolvedValue([...inventory, { id: 'b', name: 'Other', models: ['three'] }]);
  await save(1, { supervisor: codex, workers: [agy, other] });
  let rejectWorker!: (error: Error) => void;
  const pendingWorker = new Promise<string>((_res, rej) => { rejectWorker = rej; });
  ask.mockResolvedValueOnce(delegate).mockReturnValueOnce(pendingWorker);
  const runId = (await host.request({ action: 'start', workspaceId, revision: 2, goal: 'stop test' })).runs[0]!.id;
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
  await host.request({ action: 'stop', workspaceId, runId });
  rejectWorker(new ConsultationError('limit', true));
  await new Promise(resolve => setImmediate(resolve));
  expect((await read()).runs[0]?.status).toBe('stopped');
  expect(ask.mock.calls.map(([target]) => target)).toEqual([codex, agy]);

  // Supervisor quota exhaustion keeps supervisor fixed and never fails over.
  ask.mockReset();
  ask.mockRejectedValueOnce(new ConsultationError('limit', true));
  await host.request({ action: 'start', workspaceId, revision: 3, goal: 'supervisor quota' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('failed'));
  const supRun = (await read()).runs[0]!;
  expect(supRun.error).toBe('limit');
  expect(supRun.steps).toHaveLength(1);
  expect(supRun.steps[0]).toMatchObject({ id: 'c', role: 'supervisor', status: 'failed', quotaExhausted: true });
  expect(ask).toHaveBeenCalledTimes(1);
});

it.each([true, false])('allows four active worker models then requires a final review, final=%s', async finish => {
  const { host, save, ask, read } = await setup();
  const workers = [codex, codexWorker, agy, { id: 'a', model: 'three' }];
  await save(1, { supervisor: codex, workers });
  for (const [index, worker] of workers.entries()) {
    ask.mockResolvedValueOnce(JSON.stringify({ action: 'delegate', index, text: 'review' }))
      .mockResolvedValueOnce(JSON.stringify({ action: 'result', text: worker.model }));
  }
  ask.mockResolvedValueOnce(finish ? final : delegate);
  await host.request({ action: 'start', workspaceId, revision: 2, goal: 'Consult all four selected models' });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe(finish ? 'completed' : 'failed'));
  const run = (await read()).runs[0]!;
  expect(run.steps.filter(s => s.role === 'worker').map(({ id, model }) => ({ id, model }))).toEqual(workers);
  expect(ask).toHaveBeenCalledTimes(9);
  expect(ask.mock.calls[8]?.[1]).toContain('"remainingWorkerTurns":0');
  if (!finish) expect(run.error).toBe('limit');
});

it('retires the previous submission grant before forgetting its oldest request ID', async () => {
  const { host, policy, submit, ask } = await setup();
  const old = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: old.revision });
  const first = randomUUID();
  for (let i = 0; i < 128; i++) {
    const id = i ? randomUUID() : first;
    const receipt = await submit(old.routeKey!, id, 'Review the queue');
    expect(receipt).toMatchObject({ routeKey: old.routeKey, admission: { id, state: 'accepted' } });
    await host.request({ action: 'removeQueued', workspaceId, itemId: id, revision: receipt.revision });
  }
  expect((await policy()).routeKey).not.toBe(old.routeKey);
  expect((await submit(old.routeKey!, first, 'Review the queue')).admission?.state).toBe('rejected');
  expect((await policy()).activity?.queued).toBe(0);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('returns the exact durable copy for the inspector without leaking private admission history', async () => {
  const { host, policy, ask } = await setup();
  const { revision, routeKey } = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision });
  const id = randomUUID();
  const saved = await host.request({ action: 'submit', workspaceId, id, routeKey: routeKey!, goal: ' Inspect this ', includeQueue: true });
  expect(saved).toMatchObject({ admission: { id, state: 'accepted' }, queue: [{ id, goal: 'Inspect this', supervisor: codex, workers: [agy] }] });
  expect(saved).not.toHaveProperty('recentAdmissions');
  expect(saved).not.toHaveProperty('policyId');
  const other = await host.request({ action: 'submit', workspaceId, id: randomUUID(), routeKey: 'stale', goal: 'Another', includeQueue: true });
  expect(other.admission?.state).toBe('rejected');
  expect(other.queue).toBeUndefined();
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('recovers an interrupted text goal into the paused queue with its original recipients after restart', async () => {
  const { host, create, ask, discover, policy, submit, read } = await setup();
  const inFlight = deferredReply();
  ask.mockReturnValueOnce(inFlight.promise).mockResolvedValue(final);
  const { routeKey } = await policy();
  const id = randomUUID();
  await submit(routeKey!, id, 'Interrupted goal');
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  const current = await read();
  expect(current.runs[0]).toMatchObject({ id, goal: 'Interrupted goal', status: 'running', recipients: { supervisor: codex, workers: [agy] } });
  host.close();
  inFlight.resolve(final);

  const reopened = create();
  const restored = await reopened.request({ action: 'read', workspaceId });
  expect(restored.runs[0]).toMatchObject({ id, status: 'interrupted', recipients: { supervisor: codex, workers: [agy] } });
  const changedPolicy = await reopened.request({ action: 'save', workspaceId, revision: restored.revision, policy: { supervisor: agy, workers: [codex] } });
  const probeCount = discover.mock.calls.length;
  const callsBeforeRecovery = ask.mock.calls.length;
  const recovered = await reopened.request({ action: 'recoverGoal', workspaceId, revision: changedPolicy.revision, runId: id });
  const recoveredItem = recovered.queue?.[0];
  expect(recovered).toMatchObject({ queuePaused: true });
  expect(recoveredItem).toMatchObject({ id: expect.any(String), goal: 'Interrupted goal', supervisor: codex, workers: [agy] });
  expect(recoveredItem?.id).not.toBe(id);
  expect(recovered.runs[0]).toMatchObject({ id, requeuedAs: recoveredItem?.id });
  expect(ask).toHaveBeenCalledTimes(callsBeforeRecovery);
  expect(discover).toHaveBeenCalledTimes(probeCount);

  await expect(reopened.request({ action: 'recoverGoal', workspaceId, revision: recovered.revision, runId: id }))
    .rejects.toThrow(/cannot be recovered/i);
  const held = await reopened.request({ action: 'resumeQueue', workspaceId, revision: recovered.revision });
  expect(held).toMatchObject({ queuePaused: true, queue: [{ id: recoveredItem?.id, supervisor: codex, workers: [agy] }] });
  expect(ask).toHaveBeenCalledTimes(callsBeforeRecovery);
  const rebound = await reopened.request({ action: 'rebindQueued', workspaceId, revision: held.revision, itemId: recoveredItem!.id });
  expect(rebound).toMatchObject({ queuePaused: true, queue: [{ id: recoveredItem?.id, supervisor: agy, workers: [codex] }] });
  expect(ask).toHaveBeenCalledTimes(callsBeforeRecovery);
  await reopened.request({ action: 'resumeQueue', workspaceId, revision: rebound.revision });
  await vi.waitFor(async () => expect((await reopened.request({ action: 'read', workspaceId })).runs[0]).toMatchObject({
    id: recoveredItem?.id, goal: 'Interrupted goal', status: 'completed',
  }));
  expect(ask.mock.calls.slice(callsBeforeRecovery).map(([target]) => target)).toEqual([agy]);
  reopened.close();
});

it('returns only an exact persisted receipt after a submission is promoted, the route changes or the host restarts', async () => {
  const { host, create, ask, discover, policy, submit, read } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise).mockResolvedValue(final);
  const initial = await policy();
  const id = randomUUID();
  const accepted = await submit(initial.routeKey!, id, 'Recovered delivery');
  expect(accepted.admission).toEqual({ id, state: 'accepted' });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  const lookup = (routeKey: string, goal: string, receiptId = id) => host.request({
    action: 'receipt', workspaceId, routeKey, goal, id: receiptId,
  });
  first.resolve(final);
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'completed' }));
  const updated = await host.request({ action: 'save', workspaceId, revision: (await read()).revision,
    policy: { supervisor: agy, workers: [codex] } });
  const proof = await lookup(initial.routeKey!, 'Recovered delivery');
  expect(proof).toMatchObject({ workspaceId, routeKey: updated.routeKey, admission: { id, state: 'accepted', verifiedRoute: initial.routeKey } });
  expect(proof.queue).toBeUndefined();
  expect(proof.runs).toEqual([]);
  expect(await lookup('stale-route', 'Recovered delivery')).not.toHaveProperty('admission');
  expect(await lookup(initial.routeKey!, 'Different text')).not.toHaveProperty('admission');
  expect(await lookup(initial.routeKey!, 'Recovered delivery', randomUUID())).not.toHaveProperty('admission');
  const probeCount = discover.mock.calls.length;
  host.close();
  const reopened = create();
  const restoredProof = await reopened.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, goal: 'Recovered delivery', id });
  expect(restoredProof).toMatchObject({ routeKey: updated.routeKey, admission: { id, state: 'accepted', verifiedRoute: initial.routeKey } });
  expect(restoredProof.queue).toBeUndefined();
  expect(restoredProof.runs).toEqual([]);
  expect(discover).toHaveBeenCalledTimes(probeCount);
  expect(ask).toHaveBeenCalledTimes(1);
  reopened.close();
});

it('requires an exact source link for durable receipts and advertises source links only on full snapshots', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-a', threadId: 'thread-a' };
  const validateSource = vi.fn(async (_workspace: string, candidate: TeamSourceLink, goal: string) =>
    candidate.sessionId === source.sessionId && candidate.threadId === source.threadId && goal === 'Review this source');
  const { host, create, policy, ask } = await setup(false, undefined, validateSource);
  const current = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: current.revision });
  const id = randomUUID();
  const accepted = await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id,
    goal: 'Review this source', source, includeQueue: true });
  expect(accepted.admission).toEqual({ id, state: 'accepted', source });
  expect(accepted.queue?.[0]).toMatchObject({ id, source });
  expect(accepted).toMatchObject({ sourceLinks: true });
  expect(JSON.stringify(await policy())).not.toContain(source.sessionId);
  const receipt = (candidate: TeamSourceLink) => host.request({ action: 'receipt', workspaceId, routeKey: current.routeKey!,
    id, goal: 'Review this source', source: candidate });
  expect((await receipt(source)).admission).toEqual({ id, state: 'accepted', source, verifiedRoute: current.routeKey });
  expect(await receipt({ ...source, threadId: 'different-thread' })).not.toHaveProperty('admission');
  host.close();
  const reopened = create();
  expect((await reopened.request({ action: 'receipt', workspaceId, routeKey: current.routeKey!, id,
    goal: 'Review this source', source })).admission).toEqual({ id, state: 'accepted', source, verifiedRoute: current.routeKey });
  expect(await reopened.request({ action: 'receipt', workspaceId, routeKey: current.routeKey!, id,
    goal: 'Review this source', source: { ...source, sessionId: 'different-session' } })).not.toHaveProperty('admission');
  expect(ask).not.toHaveBeenCalled();
  reopened.close();
});

it('keeps a stale linked queue head and its followers in place when promotion is refused', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-b', threadId: 'thread-b' };
  let sourceIsCurrent = true;
  const validateSource = vi.fn(async () => sourceIsCurrent);
  const { host, ask, policy, read } = await setup(false, undefined, validateSource);
  const current = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: current.revision });
  const linkedId = randomUUID(), followerId = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: linkedId,
    goal: 'Source-backed goal', source });
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: followerId, goal: 'Follow-up goal' });
  sourceIsCurrent = false;
  await host.request({ action: 'resumeQueue', workspaceId, revision: (await policy()).revision });
  await vi.waitFor(async () => expect(await read()).toMatchObject({
    queuePaused: true, queue: [{ id: linkedId, source, goal: 'Source-backed goal' }, { id: followerId, goal: 'Follow-up goal' }], runs: [],
  }));
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('refreshes a paused linked goal in place, keeps its original admission proof, then dispatches the reviewed text', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-review', threadId: 'thread-review', itemId: 'item-review' };
  let currentText = 'Original source text';
  const validateSource = vi.fn(async (_workspace: string, candidate: TeamSourceLink, goal: string) =>
    JSON.stringify(candidate) === JSON.stringify(source) && goal === currentText);
  const { host, ask, policy, read } = await setup(false, undefined, validateSource);
  ask.mockResolvedValue(final);
  const current = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: current.revision });
  const id = randomUUID(), followerId = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal: currentText, source });
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: followerId, goal: 'Follower' });
  const queued = await read();
  const original = queued.queue![0]!;

  currentText = 'Reviewed replacement text';
  await expect(host.request({ action: 'refreshQueuedSource', workspaceId, revision: queued.revision,
    itemId: id, goal: currentText, source: { ...source, itemId: 'attacker-item' } } as ObserveTeamRequest)).rejects.toThrow();
  await expect(host.request({ action: 'refreshQueuedSource', workspaceId, revision: queued.revision,
    itemId: id, goal: 'Unverified text' })).rejects.toThrow();
  expect((await read()).queue).toEqual(queued.queue);
  const reviewed = await host.request({ action: 'refreshQueuedSource', workspaceId, revision: queued.revision,
    itemId: id, goal: currentText });
  expect(reviewed).toMatchObject({ queuePaused: true, queue: [
    { ...original, goal: currentText }, { id: followerId, goal: 'Follower' },
  ], runs: [] });
  expect(reviewed.queue?.[0]).toMatchObject({ id, source, supervisor: original.supervisor, workers: original.workers });
  const proof = await host.request({ action: 'receipt', workspaceId, routeKey: current.routeKey!, id,
    goal: 'Original source text', source });
  expect(proof.admission).toEqual({ id, state: 'accepted', verifiedRoute: current.routeKey, source });
  expect(await host.request({ action: 'receipt', workspaceId, routeKey: current.routeKey!, id,
    goal: currentText, source })).not.toHaveProperty('admission');

  await host.request({ action: 'resumeQueue', workspaceId, revision: reviewed.revision });
  await vi.waitFor(async () => expect((await read()).runs.some(run =>
    run.id === id && run.goal === currentText && run.status === 'completed')).toBe(true));
  expect(ask).toHaveBeenCalled();
  expect(ask.mock.calls[0]?.[1]).toContain(currentText);
  host.close();
});

it('rechecks a linked head during automatic handoff and parks it without calling another runtime', async () => {
  const source: TeamSourceLink = { sourceId: 'antigravity', sessionId: 'session-handoff', threadId: 'thread-handoff', goalId: 'a'.repeat(64) };
  let sourceIsCurrent = true;
  const validateSource = vi.fn(async () => sourceIsCurrent);
  const { host, ask, policy, read } = await setup(false, undefined, validateSource);
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise);
  const current = await policy();
  const active = await host.request({ action: 'enqueue', workspaceId, revision: current.revision, goal: 'Current run' });
  const linkedId = randomUUID(), followerId = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: linkedId, goal: 'Stale at handoff', source });
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: followerId, goal: 'Follower' });
  sourceIsCurrent = false;
  first.resolve(final);
  await vi.waitFor(async () => expect(await read()).toMatchObject({
    queuePaused: true,
    queue: [{ id: linkedId, source, goal: 'Stale at handoff' }, { id: followerId, goal: 'Follower' }],
    runs: [{ id: active.runs[0]?.id, status: 'completed' }],
  }));
  expect(ask).toHaveBeenCalledTimes(1);
  host.close();
});

it('rejects a late queued source review after the queue changes and never replaces the stored source link', async () => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'session-race', threadId: 'thread-race', itemId: 'item-race' };
  const review = deferredReply<boolean>();
  const validateSource = vi.fn(async (_workspace: string, _source: TeamSourceLink, _goal: string) => review.promise);
  const { host, policy, read } = await setup(false, undefined, validateSource);
  const current = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: current.revision });
  const id = randomUUID(), followerId = randomUUID();
  // Admission validation is asynchronous too; resolve it before beginning the race under review.
  const admitted = host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal: 'Original', source });
  review.resolve(true);
  await admitted;
  const follower = await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: followerId, goal: 'Follower' });
  const lateReview = deferredReply<boolean>();
  validateSource.mockImplementationOnce(async () => lateReview.promise);
  const pending = host.request({ action: 'refreshQueuedSource', workspaceId, revision: follower.revision,
    itemId: id, goal: 'Replacement' });
  await vi.waitFor(() => expect(validateSource).toHaveBeenCalledTimes(2));
  const changed = await host.request({ action: 'reorderQueued', workspaceId, revision: follower.revision, itemIds: [followerId, id] });
  lateReview.resolve(true);
  await expect(pending).rejects.toThrow();
  expect((await read()).queue).toEqual(changed.queue);
  expect((await read()).queue?.map(item => item.id)).toEqual([followerId, id]);
  expect((await read()).queue?.[1]).toMatchObject({ id, source, goal: 'Original' });
  host.close();
});

it('inspects only queued identities from the selected source session with a single read', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'observed-session', threadId: 'native-thread', itemId: 'selected' };
  const ready: ObservedCodexNativeQueueStatus = {
    sessionId: source.sessionId, threadId: source.threadId, state: 'ready', revision: 'c'.repeat(64), writeEnabled: true,
    goal: { status: 'paused', objective: 'Previously approved goal' },
    items: [
      { id: 'selected', text: '  Latest source text  ', nonTextItems: 0, editable: true },
      { id: 'matching', text: 'Unchanged linked prompt', nonTextItems: 0 },
      { id: 'truncated', text: 'Private incomplete text', nonTextItems: 0, truncated: true },
      { id: 'rich', text: 'Private rich text', nonTextItems: 1 },
      { id: 'unlinked', text: 'Unrelated native prompt', nonTextItems: 0 },
    ],
  };
  const nativeRead = vi.fn(async () => ready);
  const validateSource = vi.fn(async () => true);
  const { host, ask, create, dataRoot, discover, read, policy } = await setup(false, undefined, validateSource, undefined, nativeRead);
  const routing = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: routing.revision });
  const add = async (link: TeamSourceLink, goal: string) => {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, id, source: link, goal, routeKey: routing.routeKey! });
    return id;
  };
  const selected = await add(source, 'Stale approved prompt');
  const matching = await add({ ...source, itemId: 'matching' }, 'Unchanged linked prompt');
  const paused = await add({ ...source, itemId: undefined }, 'Previously approved goal');
  const removed = await add({ ...source, itemId: 'removed' }, 'Removed source text');
  const truncated = await add({ ...source, itemId: 'truncated' }, 'Approved complete text');
  const rich = await add({ ...source, itemId: 'rich' }, 'Approved plain text');
  await add({ ...source, sourceId: 'claude-code' }, 'Another provider');
  await add({ ...source, sessionId: 'other-session' }, 'Another session');
  await add({ ...source, threadId: 'other-thread' }, 'Another thread');
  const queued = await read();
  expect(queued.queueSourceInspection).toBe(true);
  expect(await policy()).not.toHaveProperty('queueSourceInspection');

  const files = readdirSync(dataRoot);
  const data = files.map(file => readFileSync(path.join(dataRoot, file), 'utf8'));
  const cold = create();
  const discoveryCount = discover.mock.calls.length;
  const validationCount = validateSource.mock.calls.length;
  const reply = await cold.request({ action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId: selected });
  const { sourceLinks: _sourceLinks, sourceInbox: _sourceInbox, ...view } = await cold.request({ action: 'policy', workspaceId });
  expect(reply).toEqual({ ...view, queuedSources: [
    { itemId: selected, state: 'updated', text: 'Latest source text' },
    { itemId: matching, state: 'matches' },
    { itemId: paused, state: 'paused' },
    { itemId: removed, state: 'changed' },
    { itemId: truncated, state: 'unavailable' },
    { itemId: rich, state: 'changed' },
  ] });
  expect(nativeRead).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
  expect(discover).toHaveBeenCalledTimes(discoveryCount);
  expect(validateSource).toHaveBeenCalledTimes(validationCount);
  expect(ask).not.toHaveBeenCalled();
  expect(await read()).toEqual(queued);
  expect(readdirSync(dataRoot)).toEqual(files);
  expect(files.map(file => readFileSync(path.join(dataRoot, file), 'utf8'))).toEqual(data);
  cold.close();
  host.close();
});

it('requires exact Antigravity goal identity and withholds unavailable source results', async () => {
  const source: TeamSourceLink = { sourceId: 'antigravity', sessionId: 'observed-goal', threadId: 'current-cascade', goalId: 'a'.repeat(64) };
  const ready: ObservedCodexNativeQueueStatus = {
    sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [],
    goal: { status: 'cancelled', instanceId: source.goalId, objective: 'Approved goal' },
  };
  const nativeRead = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[7]>>(async () => ready);
  const { host, read, policy } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const routing = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: routing.revision });
  const itemId = randomUUID();
  await host.request({ action: 'submit', workspaceId, id: itemId, source, goal: 'Approved goal', routeKey: routing.routeKey! });
  const queued = await read();
  const request = { action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId } as const;
  await expect(host.request(request)).resolves.toMatchObject({ queuedSources: [{ itemId, state: 'cancelled' }] });
  nativeRead.mockResolvedValueOnce({ ...ready, goal: { status: 'paused', instanceId: 'b'.repeat(64), objective: 'Replacement objective' } });
  await expect(host.request(request)).resolves.toMatchObject({ queuedSources: [{ itemId, state: 'changed' }] });
  nativeRead.mockResolvedValueOnce({ ...ready, goal: undefined }).mockResolvedValueOnce({ ...ready, threadId: 'wrong-cascade' })
    .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Unavailable source'));
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await host.request(request);
    expect(result.queuedSources).toEqual([{ itemId, state: 'unavailable' }]);
  }
  expect(await read()).toEqual(queued);
  host.close();
});

it.each([
  ['codex', 'usageLimited'],
  ['codex', 'budgetLimited'],
  ['codex', 'complete'],
  ['claude-code', 'blocked'],
  ['antigravity', 'cancelled'],
] as const)('projects exact %s native goal state %s when inspecting queued source', async (sourceId, goalState) => {
  const source: TeamSourceLink = {
    sourceId, sessionId: `inspect-${sourceId}-${goalState}`, threadId: `thread-${sourceId}-${goalState}`,
    ...(sourceId === 'antigravity' ? { goalId: 'e'.repeat(64) } : {}),
  };
  const goal = `A matching ${sourceId} objective`;
  const nativeRead = vi.fn(async () => linkedGoalStatus(source, goal, goalState));
  const { host, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
  const queued = await read();
  const result = await host.request({ action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId: id });
  expect(result.queuedSources).toEqual([{ itemId: id, state: goalState }]);
  expect((await read()).queue).toEqual(queued.queue);
  host.close();
});

it('rejects malformed targets and stale revisions before reading any source', async () => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'observed-chat', threadId: 'native-chat', itemId: 'prompt' };
  const nativeRead = vi.fn(async () => undefined);
  const { host, policy, submit } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const routing = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: routing.revision });
  const unlinked = randomUUID(), itemId = randomUUID();
  await submit(routing.routeKey!, unlinked, 'Unlinked prompt');
  const queued = await host.request({ action: 'submit', workspaceId, id: itemId, source, goal: 'Approved prompt', routeKey: routing.routeKey! });
  const request = { action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId } as const;
  await expect(host.request({ ...request, threadId: 'caller-chosen-thread' } as ObserveTeamRequest)).rejects.toThrow('Invalid queued source inspection');
  await expect(host.request({ ...request, revision: routing.revision })).rejects.toThrow('Team changed');
  await expect(host.request({ ...request, itemId: unlinked })).rejects.toThrow('Queued source unavailable');
  await expect(host.request({ ...request, itemId: randomUUID() })).rejects.toThrow('Queued source unavailable');
  expect(nativeRead).not.toHaveBeenCalled();
  host.close();
});

it.each(['revision', 'scope', 'close'])('discards an inspection read after a %s change', async change => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'observed-chat', threadId: 'native-chat', itemId: 'prompt' };
  const peek = deferredReply<ObservedCodexNativeQueueStatus>();
  const nativeRead = vi.fn(async () => peek.promise);
  const { host, scope, ask, policy } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const routing = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: routing.revision });
  const itemId = randomUUID();
  const queued = await host.request({ action: 'submit', workspaceId, id: itemId, source, goal: 'Approved prompt', routeKey: routing.routeKey! });
  const pending = expect(host.request({ action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId })).rejects.toThrow();
  expect(nativeRead).toHaveBeenCalledTimes(1);
  if (change === 'revision') await host.request({ action: 'removeQueued', workspaceId, revision: queued.revision, itemId });
  else if (change === 'scope') scope.mockReturnValue('new scope');
  else host.close();
  peek.resolve({ sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    items: [{ id: source.itemId!, text: 'Source text from the old state', nonTextItems: 0 }] });
  await pending;
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('edits a paused Codex source goal only after exact native confirmation and keeps identity, order, and proof', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-edit', threadId: 'thread-edit', itemId: 'prompt-edit' };
  const sourceRevision = 'b'.repeat(64);
  const guardResults: boolean[] = [];
  const editSource = vi.fn(async (_workspace: string, _source: TeamSourceLink, _original: string, _goal: string,
    _revision: string, current: () => boolean) => { guardResults.push(current()); return 'confirmed' as const; });
  const validateSource = vi.fn(async () => true);
  const { host, policy, read } = await setup(false, undefined, validateSource, editSource);
  const initial = await policy();
  expect(initial).not.toHaveProperty('codexSourceEdit');
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID(), followerId = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Original Codex prompt', source });
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: followerId, goal: 'Follower' });
  const queued = await read();
  expect(queued.codexSourceEdit).toBe(true);
  expect(queued).not.toHaveProperty('sourceEdit');
  const original = queued.queue![0]!;
  const edited = await host.request({ action: 'editQueuedCodexSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision, goal: 'Reviewed Codex prompt' });
  expect(edited).toMatchObject({ queuePaused: true, sourceEdit: { itemId: id, outcome: 'confirmed' }, queue: [
    { ...original, goal: 'Reviewed Codex prompt' }, { id: followerId, goal: 'Follower' },
  ] });
  expect(editSource).toHaveBeenCalledTimes(1);
  expect(editSource.mock.calls[0]?.slice(0, 5)).toEqual([
    workspaceId, source, 'Original Codex prompt', 'Reviewed Codex prompt', sourceRevision,
  ]);
  expect(guardResults).toEqual([true]);
  const proof = await host.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, id,
    goal: 'Original Codex prompt', source });
  expect(proof.admission).toEqual({ id, state: 'accepted', verifiedRoute: initial.routeKey, source });
  expect(await host.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, id,
    goal: 'Reviewed Codex prompt', source })).not.toHaveProperty('admission');
  const stable = await read();
  expect(stable).not.toHaveProperty('sourceEdit');
  expect(stable.queue?.map(item => item.id)).toEqual([id, followerId]);
  host.close();
});

it.each(['changed', 'unknown'] as const)('keeps the queued Codex text when native confirmation is %s', async outcome => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: `session-${outcome}`, threadId: `thread-${outcome}`, itemId: `item-${outcome}` };
  const sourceRevision = 'c'.repeat(64);
  const editSource = vi.fn(async () => outcome);
  const { host, policy, read } = await setup(false, undefined, async () => true, editSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Original prompt', source });
  const queued = await read();
  const result = await host.request({ action: 'editQueuedCodexSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision, goal: 'Proposed prompt' });
  expect(result.sourceEdit).toEqual({ itemId: id, outcome });
  expect(result.queue).toEqual(queued.queue);
  expect(result.queuePaused).toBe(true);
  expect((await read()).queue).toEqual(queued.queue);
  host.close();
});

it('edits a paused Codex goal link without a prompt item ID through the same confirmed path', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-goal-edit', threadId: 'thread-goal-edit' };
  const editSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[6]>>(async () => 'confirmed');
  const { host, policy, read } = await setup(false, undefined, async () => true, editSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Original linked goal', source });
  const queued = await read();
  const revised = await host.request({ action: 'editQueuedCodexSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision: 'f'.repeat(64), goal: 'Revised linked goal' });
  expect(revised).toMatchObject({ queuePaused: true, sourceEdit: { itemId: id, outcome: 'confirmed' },
    queue: [{ id, source, goal: 'Revised linked goal' }] });
  expect(editSource.mock.calls[0]?.[1]).toEqual(source);
  expect(editSource.mock.calls[0]?.[2]).toBe('Original linked goal');
  host.close();
});

it('rejects malformed Codex edit requests and non-Codex targets before calling the native editor', async () => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'session-other', threadId: 'thread-other', itemId: 'item-other' };
  const editSource = vi.fn(async () => 'confirmed' as const);
  const { host, policy, read } = await setup(false, undefined, async () => true, editSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Source goal', source });
  const queued = await read();
  await expect(host.request({ action: 'editQueuedCodexSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision: 'A'.repeat(64), goal: 'Changed' })).rejects.toThrow();
  await expect(host.request({ action: 'editQueuedCodexSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision: 'd'.repeat(64), goal: 'Changed', source } as ObserveTeamRequest)).rejects.toThrow();
  await expect(host.request({ action: 'editQueuedCodexSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision: 'd'.repeat(64), goal: 'Changed' })).rejects.toThrow();
  expect(editSource).not.toHaveBeenCalled();
  expect((await read()).queue).toEqual(queued.queue);
  host.close();
});

it('returns unknown for a late confirmed Codex edit after concurrent FIFO change and leaves the queue untouched', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-late-edit', threadId: 'thread-late-edit', itemId: 'item-late-edit' };
  const deferred = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const editSource = vi.fn(async () => deferred.promise);
  const { host, policy, read } = await setup(false, undefined, async () => true, editSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID(), followerId = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Original', source });
  const follower = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: followerId, goal: 'Follower' });
  const pending = host.request({ action: 'editQueuedCodexSource', workspaceId, revision: follower.revision,
    itemId: id, sourceRevision: 'e'.repeat(64), goal: 'Late replacement' });
  await vi.waitFor(() => expect(editSource).toHaveBeenCalledTimes(1));
  const reordered = await host.request({ action: 'reorderQueued', workspaceId, revision: follower.revision,
    itemIds: [followerId, id] });
  deferred.resolve('confirmed');
  const result = await pending;
  expect(result.sourceEdit).toEqual({ itemId: id, outcome: 'unknown' });
  expect(result.queue).toEqual(reordered.queue);
  expect(result.queue).toMatchObject([{ id: followerId, goal: 'Follower' }, { id, source, goal: 'Original' }]);
  const stable = await read();
  expect(stable).not.toHaveProperty('sourceEdit');
  expect(stable.queue).toEqual(reordered.queue);
  host.close();
});

it('rechecks linked source after each supervisor reply before allowing delegation', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-c', threadId: 'thread-c' };
  let sourceIsCurrent = true;
  const validateSource = vi.fn(async () => sourceIsCurrent);
  const { host, ask, policy, read } = await setup(false, undefined, validateSource);
  const current = await policy();
  ask.mockImplementationOnce(async () => { sourceIsCurrent = false; return delegate; });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id,
    goal: 'Source-backed goal', source });
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'interrupted', sourceChanged: true }));
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0]?.[0]).toEqual(codex);
  host.close();
});

it('preserves a linked source through interrupted-run recovery and keeps the recovered queue paused', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-d', threadId: 'thread-d', itemId: 'prompt-d' };
  const validateSource = vi.fn(async () => true);
  const { host, create, ask, policy } = await setup(false, undefined, validateSource);
  const reply = deferredReply();
  ask.mockReturnValueOnce(reply.promise);
  const current = await policy();
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal: 'Recover source goal', source });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  host.close();
  reply.resolve(final);

  const reopened = create();
  const restored = await reopened.request({ action: 'read', workspaceId });
  expect(restored.runs[0]).toMatchObject({ id, status: 'interrupted', source });
  const recovered = await reopened.request({ action: 'recoverGoal', workspaceId, revision: restored.revision, runId: id });
  expect(recovered).toMatchObject({ queuePaused: true, queue: [{ goal: 'Recover source goal', source }] });
  expect(ask).toHaveBeenCalledTimes(1);
  reopened.close();
});

it('aborts an in-flight linked CLI call when the source changes at the five second recheck', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-e', threadId: 'thread-e' };
  let sourceIsCurrent = true;
  const validateSource = vi.fn(async () => sourceIsCurrent);
  const { host, ask, policy, read } = await setup(false, undefined, validateSource);
  const current = await policy();
  ask.mockImplementationOnce((_target, _prompt, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('CLI call aborted')), { once: true });
  }));
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal: 'Long source call', source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    sourceIsCurrent = false;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({
      id, status: 'interrupted', sourceChanged: true,
    }));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[2].aborted).toBe(true);
  } finally {
    host.close();
    vi.useRealTimers();
  }
});

it.each(['usageLimited', 'budgetLimited'] as const)('holds a linked Codex reply while the exact native goal is %s', async limit => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: `session-${limit}`, threadId: `thread-${limit}` };
  const goal = `Keep the ${limit} source goal held`;
  const createdAt = 1_700_000_201;
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', createdAt);
  const readSource = vi.fn(async () => native);
  const controlSource = vi.fn(async () => 'confirmed' as const);
  const validateSource = vi.fn(async () => native.goal?.status === 'active');
  const { host, ask, policy, read } = await setup(false, undefined, validateSource, undefined, readSource, controlSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const initial = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    native = codexGoalStatus(source.sessionId, source.threadId, goal, limit, createdAt);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({
      id, source, goal, status: 'paused', sourcePaused: true, sourceLimit: limit,
    }));
    const held = await read();
    await expect(host.request({ action: 'resume', workspaceId, runId: id, revision: held.revision })).rejects.toThrow();
    await expect(host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'resume',
      sourceRevision: 'a'.repeat(64), revision: held.revision })).rejects.toThrow();
    expect(controlSource).not.toHaveBeenCalled();
    pending.resolve(final);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourceLimit: limit }));
    expect(ask).toHaveBeenCalledTimes(1);

    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', createdAt);
    const beforeResume = await read();
    await host.request({ action: 'resume', workspaceId, runId: id, revision: beforeResume.revision });
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'completed' }));
    expect((await read()).runs[0]).not.toHaveProperty('sourceLimit');
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    vi.useRealTimers();
    pending.resolve(final);
  }
});

it('interrupts a limited Codex hold if the native goal completes after the supervisor reply returns', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-limit-terminal', threadId: 'thread-limit-terminal' };
  const goal = 'Hold the reply until the limited goal completes';
  const createdAt = 1_700_000_202;
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', createdAt);
  const readSource = vi.fn(async () => native);
  const validateSource = vi.fn(async () => native.goal?.status === 'active');
  const { host, ask, policy, read } = await setup(false, undefined, validateSource, undefined, readSource);
  const reply = deferredReply();
  ask.mockReturnValueOnce(reply.promise);
  const initial = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await host.request({ action: 'enqueue', workspaceId, revision: (await read()).revision, goal: 'Follower after limited goal' });
    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'usageLimited', createdAt);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourceLimit: 'usageLimited' }));
    reply.resolve(delegate);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourceLimit: 'usageLimited' }));
    expect(ask).toHaveBeenCalledTimes(1);

    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'complete', createdAt);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({
      id, status: 'interrupted', sourceChanged: true, sourceOutcome: 'complete',
    }));
    expect((await read()).queue).toHaveLength(1);
    expect((await read()).queue?.[0]?.goal).toBe('Follower after limited goal');
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    vi.useRealTimers();
    reply.resolve(final);
  }
});

it.each([
  ['codex', 'complete'],
  ['claude-code', 'blocked'],
  ['antigravity', 'cancelled'],
] as const)('interrupts an exact %s goal on terminal native status %s without consuming its reply', async (sourceId, terminal) => {
  const source: TeamSourceLink = {
    sourceId, sessionId: `session-terminal-${sourceId}`, threadId: `thread-terminal-${sourceId}`,
    ...(sourceId === 'antigravity' ? { goalId: 'b'.repeat(64) } : {}),
  };
  const goal = `Exact ${sourceId} goal before ${terminal}`;
  let native = linkedGoalStatus(source, goal, 'active');
  const readSource = vi.fn(async () => native);
  const validateSource = vi.fn(async () => native.goal?.status === 'active');
  const { host, ask, policy, read } = await setup(false, undefined, validateSource, undefined, readSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const initial = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await host.request({ action: 'enqueue', workspaceId, revision: (await read()).revision, goal: 'Follower remains queued' });
    native = linkedGoalStatus(source, goal, terminal);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(ask.mock.calls[0]?.[2].aborted).toBe(true));
    expect(ask).toHaveBeenCalledTimes(1);
    pending.resolve(final);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({
      id, source, goal, status: 'interrupted', sourceChanged: true, sourceOutcome: terminal,
    }));
    expect((await read()).queue).toHaveLength(1);
    expect((await read()).queue?.[0]?.goal).toBe('Follower remains queued');
    expect(ask).toHaveBeenCalledTimes(1);
    const snapshot = await read();
    await expect(host.request({ action: 'recoverGoal', workspaceId, runId: id, revision: snapshot.revision })).rejects.toThrow();
  } finally {
    host.close();
    vi.useRealTimers();
    pending.resolve(final);
  }
});

it.each([
  ['Codex text replacement', 'codex', 'complete', 'Replacement objective', undefined],
  ['Antigravity goal ID replacement', 'antigravity', 'cancelled', 'Same exact objective', 'c'.repeat(64)],
] as const)('does not attribute %s as an original source outcome', async (_case, sourceId, terminal, currentText, replacementGoalId) => {
  const source: TeamSourceLink = {
    sourceId, sessionId: `session-replaced-${sourceId}`, threadId: `thread-replaced-${sourceId}`,
    ...(sourceId === 'antigravity' ? { goalId: 'd'.repeat(64) } : {}),
  };
  const goal = 'Same exact objective';
  let native = linkedGoalStatus(source, goal, 'active');
  const readSource = vi.fn(async () => native);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, readSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const initial = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const replacement = sourceId === 'antigravity'
      ? { ...linkedGoalStatus(source, currentText, terminal), goal: { ...linkedGoalStatus(source, currentText, terminal).goal!, instanceId: replacementGoalId! } }
      : linkedGoalStatus(source, currentText, terminal);
    native = replacement;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(ask.mock.calls[0]?.[2].aborted).toBe(true));
    pending.resolve(final);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'interrupted', sourceChanged: true }));
    const interrupted = (await read()).runs[0]!;
    expect(interrupted).not.toHaveProperty('sourceOutcome');
    expect(interrupted.goal).toBe(goal);
    if (currentText !== goal) expect(JSON.stringify(interrupted)).not.toContain(currentText);
    if (replacementGoalId) expect(JSON.stringify(interrupted)).not.toContain(replacementGoalId);
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    vi.useRealTimers();
    pending.resolve(final);
  }
});

it('does not attribute a terminal snapshot returned after the workspace scope changed', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-stale-scope', threadId: 'thread-stale-scope' };
  const goal = 'Keep a stale scope from claiming a source outcome';
  const native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_304);
  const terminal = codexGoalStatus(source.sessionId, source.threadId, goal, 'complete', 1_700_000_304);
  const pendingRead = deferredReply<ObservedCodexNativeQueueStatus>();
  let holdNextRead = false;
  const readSource = vi.fn(async () => {
    if (holdNextRead) { holdNextRead = false; return pendingRead.promise; }
    return native;
  });
  const { host, ask, scope, policy } = await setup(false, undefined, async () => true, undefined, readSource);
  const pendingAsk = deferredReply();
  ask.mockReturnValueOnce(pendingAsk.promise);
  const initial = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    holdNextRead = true;
    const countBefore = readSource.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(readSource.mock.calls.length).toBeGreaterThan(countBefore));
    scope.mockReturnValue('stale scope');
    pendingRead.resolve(terminal);
    await Promise.resolve();
    await Promise.resolve();
    pendingAsk.resolve(final);
    await vi.waitFor(() => expect(host.isBusy).toBe(false));
    scope.mockReturnValue('scope');
    const run = (await host.request({ action: 'read', workspaceId })).runs[0]!;
    expect(run).not.toHaveProperty('sourceOutcome');
    expect(run).not.toHaveProperty('sourceChanged', true);
    expect(run.status).toBe('failed');
  } finally {
    host.close();
    vi.useRealTimers();
    pendingAsk.resolve(final);
  }
});

it('pins a queued Codex goal to its creation timestamp through promotion and receipt verification', async () => {
  const createdAt = 1_700_000_302;
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-queue-timestamp', threadId: 'thread-queue-timestamp', codexCreatedAt: createdAt };
  const goal = 'A timestamp-pinned queued goal';
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', createdAt);
  const validateSource = vi.fn(async (_workspace: string, candidate: TeamSourceLink, text: string) =>
    candidate.codexCreatedAt === native.goal?.codexCreatedAt && native.goal?.status === 'active' && text === goal);
  const { host, ask, policy } = await setup(false, undefined, validateSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  const accepted = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
  const receipt = (candidate: TeamSourceLink) => host.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, id, goal, source: candidate });
  expect((await receipt(source)).admission).toEqual({ id, state: 'accepted', verifiedRoute: initial.routeKey, source });
  expect(await receipt({ ...source, codexCreatedAt: createdAt + 1 })).not.toHaveProperty('admission');
  native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', createdAt + 1);
  const held = await host.request({ action: 'resumeQueue', workspaceId, revision: accepted.revision });
  expect(held).toMatchObject({ queuePaused: true, queue: [{ id, source, goal }], runs: [] });
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects overlapping legacy and stamped links for one queued Codex goal', async () => {
  const legacy: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-overlap-stamp', threadId: 'thread-overlap-stamp' };
  const stamped: TeamSourceLink = { ...legacy, codexCreatedAt: 1_700_000_303 };
  const validateSource = vi.fn(async () => true);
  const { host, ask, policy, read } = await setup(false, undefined, validateSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const firstId = randomUUID(), secondId = randomUUID();
  const first = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: firstId,
    goal: 'One Codex goal link', source: legacy });
  const overlapping = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: secondId,
    goal: 'One Codex goal link', source: stamped });
  expect(first.admission).toEqual({ id: firstId, state: 'accepted', source: legacy });
  expect(overlapping.admission).toEqual({ id: secondId, state: 'rejected' });
  expect((await read()).queue).toMatchObject([{ id: firstId, source: legacy, goal: 'One Codex goal link' }]);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['codex', 'antigravity'] as const)('withdraws a paused linked %s prompt in place after native confirmation', async sourceId => {
  const source: TeamSourceLink = { sourceId, sessionId: `session-withdraw-${sourceId}`, threadId: `thread-withdraw-${sourceId}`, itemId: `native-${sourceId}` };
  const goal = `Remove only this ${sourceId} prompt`;
  const sourceRevision = 'a'.repeat(64);
  const guardResults: boolean[] = [];
  const withdrawSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[9]>>(async (
    _workspace: string, _source: TeamSourceLink, _original: string, _revision: string, current: () => boolean,
  ) => { guardResults.push(current()); return 'confirmed'; });
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, undefined, undefined, withdrawSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID(), followerId = randomUUID(), tailId = randomUUID();
  const admitted = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
  expect(admitted.admission).toEqual({ id, state: 'accepted', source });
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: followerId, goal: 'First follower' });
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: tailId, goal: 'Second follower' });
  const queued = await read();
  expect(queued.queueSourceWithdrawal).toBe(true);
  expect(await policy()).not.toHaveProperty('queueSourceWithdrawal');
  const originalFollowers = queued.queue?.slice(1);
  const withdrawn = await host.request({ action: 'withdrawQueuedSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision });
  expect(withdrawn).toMatchObject({ queuePaused: true, sourceWithdrawal: { itemId: id, outcome: 'confirmed' },
    queue: originalFollowers });
  expect(withdrawn.queue?.map(item => item.id)).toEqual([followerId, tailId]);
  expect(guardResults).toEqual([true]);
  expect(withdrawSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source, goal, sourceRevision, expect.any(Function));
  expect(await read()).not.toHaveProperty('sourceWithdrawal');
  expect((await read()).queue).toEqual(originalFollowers);
  expect((await host.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, id, goal, source })).admission)
    .toEqual({ id, state: 'accepted', verifiedRoute: initial.routeKey, source });
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['changed', 'unknown'] as const)('keeps a linked prompt queued when native withdrawal is %s', async outcome => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: `session-withdraw-${outcome}`, threadId: `thread-withdraw-${outcome}`, itemId: 'prompt' };
  const withdrawSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[9]>>(async () => outcome);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, undefined, undefined, withdrawSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Leave the source prompt untouched', source });
  const before = await read();
  const result = await host.request({ action: 'withdrawQueuedSource', workspaceId, revision: before.revision,
    itemId: id, sourceRevision: 'b'.repeat(64) });
  expect(result.sourceWithdrawal).toEqual({ itemId: id, outcome });
  expect(result.queue).toEqual(before.queue);
  expect(result.queuePaused).toBe(true);
  expect((await read()).queue).toEqual(before.queue);
  expect(await read()).not.toHaveProperty('sourceWithdrawal');
  expect(withdrawSource).toHaveBeenCalledTimes(1);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each([
  { sourceId: 'claude-code', itemId: 'claude-prompt' },
  { sourceId: 'codex' },
  { sourceId: 'antigravity', goalId: 'c'.repeat(64) },
] as const)('rejects unsupported paired withdrawal target $sourceId', async unsupported => {
  const source = { sourceId: unsupported.sourceId, sessionId: `session-unsupported-${unsupported.sourceId}`,
    threadId: `thread-unsupported-${unsupported.sourceId}`, ...('itemId' in unsupported ? { itemId: unsupported.itemId } : {}),
    ...('goalId' in unsupported ? { goalId: unsupported.goalId } : {}) } as TeamSourceLink;
  const withdrawSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[9]>>(async () => 'confirmed');
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, undefined, undefined, withdrawSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Unsupported paired source', source });
  const queued = await read();
  await expect(host.request({ action: 'withdrawQueuedSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision: 'c'.repeat(64) })).rejects.toThrow();
  expect(withdrawSource).not.toHaveBeenCalled();
  expect((await read()).queue).toEqual(queued.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects malformed and stale source withdrawal requests before the paired callback', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-withdraw-invalid', threadId: 'thread-withdraw-invalid', itemId: 'prompt-invalid' };
  const withdrawSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[9]>>(async () => 'confirmed');
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, undefined, undefined, withdrawSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Withdrawal input validation', source });
  const queued = await read();
  await expect(host.request({ action: 'withdrawQueuedSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision: 'A'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ action: 'withdrawQueuedSource', workspaceId, revision: queued.revision - 1,
    itemId: id, sourceRevision: 'd'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ action: 'withdrawQueuedSource', workspaceId, revision: queued.revision,
    itemId: randomUUID(), sourceRevision: 'd'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ action: 'withdrawQueuedSource', workspaceId, revision: queued.revision,
    itemId: id, sourceRevision: 'd'.repeat(64), source } as ObserveTeamRequest)).rejects.toThrow();
  expect(withdrawSource).not.toHaveBeenCalled();
  expect((await read()).queue).toEqual(queued.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('returns unknown after a confirmed withdrawal races with FIFO mutation and blocks competing source writes', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-withdraw-race', threadId: 'thread-withdraw-race', itemId: 'prompt-race' };
  const deferred = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const withdrawSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[9]>>(async () => deferred.promise);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, undefined, undefined, withdrawSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID(), followerId = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Native prompt being withdrawn', source });
  const follower = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: followerId, goal: 'Follower' });
  const pending = host.request({ action: 'withdrawQueuedSource', workspaceId, revision: follower.revision,
    itemId: id, sourceRevision: 'e'.repeat(64) });
  await vi.waitFor(() => expect(withdrawSource).toHaveBeenCalledTimes(1));
  await expect(host.request({ action: 'withdrawQueuedSource', workspaceId, revision: follower.revision,
    itemId: id, sourceRevision: 'e'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ action: 'editQueuedCodexSource', workspaceId, revision: follower.revision,
    itemId: id, sourceRevision: 'e'.repeat(64), goal: 'Competing edit' })).rejects.toThrow();
  await expect(host.request({ action: 'resumeQueue', workspaceId, revision: follower.revision })).rejects.toThrow();
  const reordered = await host.request({ action: 'reorderQueued', workspaceId, revision: follower.revision, itemIds: [followerId, id] });
  deferred.resolve('confirmed');
  const result = await pending;
  expect(result.sourceWithdrawal).toEqual({ itemId: id, outcome: 'unknown' });
  expect(result.queue).toEqual(reordered.queue);
  expect(result.queue).toMatchObject([{ id: followerId, goal: 'Follower' }, { id, source, goal: 'Native prompt being withdrawn' }]);
  expect(await read()).not.toHaveProperty('sourceWithdrawal');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['resume', 'stop', 'stop during a source read'] as const)('serializes same-session status reads and withdrawal before Team %s', async action => {
  const goalSource: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-shared-source', threadId: 'thread-shared-source' };
  const promptSource = { ...goalSource, itemId: 'different-native-prompt' };
  const goal = 'Keep this consultation separate from the queued prompt';
  const ready = codexGoalStatus(goalSource.sessionId, goalSource.threadId, goal, 'active', 1_700_000_120);
  const statusRead = deferredReply<ObservedCodexNativeQueueStatus>();
  const nativeWrite = deferredReply<'confirmed' | 'unknown'>();
  const adapterReply = deferredReply();
  let delayNextRead = false;
  let writing = false;
  const readSource = vi.fn(async () => {
    if (writing) return undefined;
    if (!delayNextRead) return ready;
    delayNextRead = false;
    return statusRead.promise;
  });
  const withdrawSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[9]>>(async (
    _workspace, _source, _original, _revision, current,
  ) => {
    expect(current()).toBe(true);
    writing = true;
    try { return await nativeWrite.promise; }
    finally { writing = false; }
  });
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, readSource, undefined, withdrawSource);
  const initial = await policy();
  ask.mockReturnValueOnce(adapterReply.promise);
  let pending: ReturnType<ObserveTeams['request']> | undefined;
  vi.useFakeTimers();
  try {
    const runId = randomUUID(), itemId = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: runId, goal, source: goalSource });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await host.request({ action: 'pauseQueue', workspaceId, revision: (await read()).revision });
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal: 'Withdraw this queued prompt', source: promptSource });
    const paused = await host.request({ action: 'pause', workspaceId, runId, revision: (await read()).revision });

    const readsBeforeWatch = readSource.mock.calls.length;
    delayNextRead = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(readSource).toHaveBeenCalledTimes(readsBeforeWatch + 1);
    expect(delayNextRead).toBe(false);
    pending = host.request({ action: 'withdrawQueuedSource', workspaceId, revision: paused.revision, itemId, sourceRevision: '1'.repeat(64) });
    expect(withdrawSource).not.toHaveBeenCalled();
    await expect(host.request({ action: 'resume', workspaceId, runId, revision: paused.revision })).rejects.toThrow('Wait for the source check to finish');
    if (action === 'stop during a source read') {
      await host.request({ action: 'stop', workspaceId, runId });
      const stopped = await pending;
      expect(stopped).toMatchObject({ sourceWithdrawal: { itemId, outcome: 'unknown' },
        queue: [{ id: itemId }], runs: [{ id: runId, status: 'stopped' }] });
      await expect(host.request({ action: 'withdrawQueuedSource', workspaceId, revision: stopped.revision,
        itemId, sourceRevision: '1'.repeat(64) })).rejects.toThrow('Wait for the source operation to finish');
      expect(withdrawSource).not.toHaveBeenCalled();
      return;
    }
    statusRead.resolve(ready);
    await vi.waitFor(() => expect(withdrawSource).toHaveBeenCalledTimes(1));

    const readsDuringWrite = readSource.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    adapterReply.resolve(final);
    await vi.advanceTimersByTimeAsync(5000);
    expect(readSource).toHaveBeenCalledTimes(readsDuringWrite);
    expect(ask.mock.calls[0]?.[2].aborted).toBe(false);
    expect((await read()).runs[0]).toMatchObject({ id: runId, status: 'paused', steps: [{ status: 'running' }] });

    if (action === 'stop') await host.request({ action: 'stop', workspaceId, runId });
    nativeWrite.resolve('confirmed');
    const result = await pending;
    if (action === 'stop') {
      expect(result).toMatchObject({ sourceWithdrawal: { itemId, outcome: 'unknown' },
        queue: [{ id: itemId }], runs: [{ id: runId, status: 'stopped' }] });
      expect(ask.mock.calls[0]?.[2].aborted).toBe(true);
      expect(readSource).toHaveBeenCalledTimes(readsDuringWrite);
    } else {
      expect(result).toMatchObject({ sourceWithdrawal: { itemId, outcome: 'confirmed' },
        queue: [], runs: [{ id: runId, status: 'paused' }] });
      await host.request({ action: 'resume', workspaceId, runId, revision: result.revision });
      await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id: runId, status: 'completed' }));
    }
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    statusRead.resolve(ready);
    nativeWrite.resolve('unknown');
    adapterReply.resolve(final);
    await pending?.catch(() => undefined);
  }
});

it('does not report confirmed withdrawal if workspace scope changes during the native callback', async () => {
  const source: TeamSourceLink = { sourceId: 'antigravity', sessionId: 'session-withdraw-scope', threadId: 'thread-withdraw-scope', itemId: 'message-scope' };
  const deferred = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const withdrawSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[9]>>(async () => deferred.promise);
  const { host, scope, ask, policy, read } = await setup(false, undefined, async () => true, undefined, undefined, undefined, withdrawSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Antigravity prompt scope race', source });
  const before = await read();
  const pending = host.request({ action: 'withdrawQueuedSource', workspaceId, revision: before.revision, itemId: id,
    sourceRevision: 'f'.repeat(64) });
  await vi.waitFor(() => expect(withdrawSource).toHaveBeenCalledTimes(1));
  scope.mockReturnValue('changed scope');
  deferred.resolve('confirmed');
  await expect(pending).rejects.toThrow('Workspace changed');
  scope.mockReturnValue('scope');
  expect((await read()).queue).toEqual(before.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('holds a linked Codex goal reply while its exact native goal is paused and resumes that reply once', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-live-pause', threadId: 'thread-live-pause' };
  const goal = 'Review the live Codex goal';
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_001);
  const readSource = vi.fn(async () => native);
  const validateSource = vi.fn(async (_workspace: string, candidate: TeamSourceLink, text: string) =>
    candidate.sessionId === source.sessionId && candidate.threadId === source.threadId && text === goal && native.goal?.status === 'active');
  const { host, ask, policy, read } = await setup(false, undefined, validateSource, undefined, readSource);
  const firstReply = deferredReply();
  ask.mockReturnValueOnce(firstReply.promise).mockResolvedValueOnce('{"action":"result","text":"worker checked the goal"}').mockResolvedValueOnce(final);
  const current = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'paused', 1_700_000_001);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({
      id, source, goal, status: 'paused', sourcePaused: true,
    }));
    const paused = await read();
    const elapsed = paused.runs[0]?.elapsedMs;
    await vi.advanceTimersByTimeAsync(15000);
    expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true, elapsedMs: elapsed });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(readSource.mock.calls.length).toBeGreaterThan(1);

    firstReply.resolve(delegate);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true }));
    const parkedReads = readSource.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15000);
    expect(readSource.mock.calls.length).toBeGreaterThan(parkedReads);
    expect(ask).toHaveBeenCalledTimes(1);

    // Native Codex may resume by itself, but Extalia waits for the explicit team resume.
    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_001);
    expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true });
    const beforeExplicitResume = readSource.mock.calls.length;
    await host.request({ action: 'resume', workspaceId, runId: id, revision: (await read()).revision });
    expect(readSource.mock.calls.length).toBeGreaterThan(beforeExplicitResume);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'completed' }));
    expect(ask).toHaveBeenCalledTimes(3);
    expect(ask.mock.calls.map(call => call[0])).toEqual([codex, agy, codex]);
    expect(ask.mock.calls[2]?.[1]).toContain('worker checked the goal');
    expect(ask.mock.calls[2]?.[1]).toContain('Review the live Codex goal');
  } finally {
    firstReply.resolve(final);
    host.close();
    vi.useRealTimers();
  }
});

it.each([
  ['paused', 'paused', 1_700_000_002, 'Review the same Codex objective'],
  ['changed objective', 'active', 1_700_000_002, 'Replacement Codex objective'],
  ['changed codexCreatedAt', 'active', 1_700_000_003, 'Review the same Codex objective'],
  ['missing codexCreatedAt', 'active', undefined, 'Review the same Codex objective'],
  ['inaccessible', 'unavailable', undefined, 'Review the same Codex objective'],
] as const)('rejects explicit Team resume when the native Codex goal is %s', async (reason, nativeState, createdAt, text) => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: `session-resume-${reason}`, threadId: `thread-resume-${reason}` };
  const goal = 'Review the same Codex objective';
  let native: ObservedCodexNativeQueueStatus | undefined = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_002);
  const readSource = vi.fn(async () => native);
  const validateSource = vi.fn(async (_workspace: string, _source: TeamSourceLink, _goal: string) => native?.goal?.status === 'active');
  const { host, ask, policy, read } = await setup(false, undefined, validateSource, undefined, readSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const current = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'paused', 1_700_000_002);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true }));
    if (nativeState === 'unavailable') native = undefined;
    else native = codexGoalStatus(source.sessionId, source.threadId, text, nativeState, createdAt);
    const paused = await read();
    await expect(host.request({ action: 'resume', workspaceId, runId: id, revision: paused.revision })).rejects.toThrow();
    expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true });
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    vi.useRealTimers();
    pending.resolve(final);
  }
});

it('keeps Stop final when a paused native Codex goal reply arrives late', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-stop-paused', threadId: 'thread-stop-paused' };
  const goal = 'Do not continue after Stop';
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_004);
  const readSource = vi.fn(async () => native);
  const validateSource = vi.fn(async () => native.goal?.status === 'active');
  const { host, ask, policy, read } = await setup(false, undefined, validateSource, undefined, readSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const current = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'paused', 1_700_000_004);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true }));
    await host.request({ action: 'stop', workspaceId, runId: id });
    pending.resolve(delegate);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'stopped' }));
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    vi.useRealTimers();
    pending.resolve(delegate);
  }
});

it('confirms native Codex pause and resume around one held consultation reply without replaying the call', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-joint-control', threadId: 'thread-joint-control' };
  const goal = 'Run one joint native and team pause';
  const createdAt = 1_700_000_101, sourceRevision = '1'.repeat(64);
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', createdAt);
  const readSource = vi.fn(async () => native);
  const validateSource = vi.fn(async () => native.goal?.status === 'active');
  const controlSource = vi.fn(async (_workspace: string, _source: TeamSourceLink, _goal: string, intent: 'pause' | 'resume' | 'complete',
    _revision: string, _createdAt: number, current: () => boolean) => {
    expect(intent).not.toBe('complete');
    expect(current()).toBe(true);
    native = codexGoalStatus(source.sessionId, source.threadId, goal, intent === 'pause' ? 'paused' : 'active', createdAt);
    return 'confirmed' as const;
  });
  const { host, ask, policy, read } = await setup(false, undefined, validateSource, undefined, readSource, controlSource);
  const firstReply = deferredReply();
  ask.mockReturnValueOnce(firstReply.promise).mockResolvedValueOnce('{"action":"result","text":"worker checked the goal"}').mockResolvedValueOnce(final);
  const current = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    const accepted = await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal, source });
    expect((await read()).codexGoalControl).toBe(true);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));

    const beforePause = await read();
    const paused = await host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'pause',
      sourceRevision, revision: beforePause.revision });
    expect(paused).toMatchObject({ revision: beforePause.revision + 1, goalControl: { runId: id, intent: 'pause', outcome: 'confirmed' },
      runs: [{ id, status: 'paused', sourcePaused: true }] });
    expect(controlSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source, goal, 'pause', sourceRevision, createdAt, expect.any(Function));
    expect(await read()).not.toHaveProperty('goalControl');

    firstReply.resolve(delegate);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true }));
    expect(ask).toHaveBeenCalledTimes(1);
    const beforeResume = await read();
    const resumed = await host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'resume',
      sourceRevision: '2'.repeat(64), revision: beforeResume.revision });
    expect(resumed.goalControl).toEqual({ runId: id, intent: 'resume', outcome: 'confirmed' });
    expect(readSource.mock.calls.length).toBeGreaterThan(1);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'completed' }));
    expect(controlSource).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(ask.mock.calls.map(call => call[0])).toEqual([codex, agy, codex]);
    expect(ask.mock.calls[2]?.[1]).toContain('worker checked the goal');
    expect(accepted.admission?.state).toBe('accepted');
  } finally {
    firstReply.resolve(final);
    host.close();
    vi.useRealTimers();
  }
});

it.each(['changed', 'unknown'] as const)('keeps a joint Codex pause local when native control is %s', async outcome => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: `session-control-${outcome}`, threadId: `thread-control-${outcome}` };
  const goal = 'Preserve a locally paused team';
  const native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_102);
  const readSource = vi.fn(async () => native);
  const controlSource = vi.fn(async () => outcome);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, readSource, controlSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const current = await policy();
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal, source });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  const before = await read();
  const reply = await host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'pause',
    sourceRevision: '3'.repeat(64), revision: before.revision });
  expect(reply.goalControl).toEqual({ runId: id, intent: 'pause', outcome });
  expect(reply).toMatchObject({ runs: [{ id, status: 'paused' }] });
  expect(await read()).not.toHaveProperty('goalControl');
  expect(ask).toHaveBeenCalledTimes(1);
  await host.request({ action: 'stop', workspaceId, runId: id });
  pending.resolve(final);
  host.close();
});

it('rejects unsupported or malformed Codex goal control before calling the native writer', async () => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'session-control-other', threadId: 'thread-control-other' };
  const controlSource = vi.fn(async () => 'confirmed' as const);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined,
    async () => linkedGoalStatus(source, 'A different provider goal', 'active'), controlSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const initial = await policy();
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'A different provider goal', source });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  const run = (await read()).runs[0]!;
  await expect(host.request({ action: 'controlCodexGoal', workspaceId, runId: run.id, intent: 'pause',
    sourceRevision: 'a'.repeat(64), revision: (await read()).revision })).rejects.toThrow();
  await expect(host.request({ action: 'controlCodexGoal', workspaceId, runId: run.id, intent: 'pause',
    sourceRevision: 'A'.repeat(64), revision: (await read()).revision })).rejects.toThrow();
  await expect(host.request({ action: 'controlCodexGoal', workspaceId, runId: run.id, intent: 'pause',
    sourceRevision: 'a'.repeat(64), revision: (await read()).revision, source } as ObserveTeamRequest)).rejects.toThrow();
  expect(controlSource).not.toHaveBeenCalled();
  await host.request({ action: 'stop', workspaceId, runId: run.id });
  pending.resolve(final);
  host.close();
});

it.each(['changed', 'unknown'] as const)('does not release a source-paused Team run when native resume is %s', async outcome => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: `session-resume-control-${outcome}`, threadId: `thread-resume-control-${outcome}` };
  const goal = 'Keep native and Team resume joined';
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_103);
  const readSource = vi.fn(async () => native);
  const controlSource = vi.fn(async () => outcome);
  const { host, ask, policy, read } = await setup(false, undefined, async () => native.goal?.status === 'active', undefined,
    readSource, controlSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const initial = await policy();
  vi.useFakeTimers();
  try {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    native = codexGoalStatus(source.sessionId, source.threadId, goal, 'paused', 1_700_000_103);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true }));
    const before = await read();
    const reply = await host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'resume',
      sourceRevision: '4'.repeat(64), revision: before.revision });
    expect(reply.goalControl).toEqual({ runId: id, intent: 'resume', outcome });
    expect((await read()).runs[0]).toMatchObject({ id, status: 'paused', sourcePaused: true });
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    vi.useRealTimers();
    pending.resolve(final);
  }
});

it('invalidates a confirmed native pause when queued work changes during the native callback', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-control-queue', threadId: 'thread-control-queue' };
  const goal = 'Pause before queuing another team goal';
  const native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_104);
  const readSource = vi.fn(async () => native);
  const write = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const controlSource = vi.fn(async () => write.promise);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, readSource, controlSource);
  const pendingAsk = deferredReply();
  ask.mockReturnValueOnce(pendingAsk.promise);
  const initial = await policy();
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  const before = await read();
  const pendingControl = host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'pause',
    sourceRevision: '5'.repeat(64), revision: before.revision });
  await vi.waitFor(() => expect(controlSource).toHaveBeenCalledTimes(1));
  await expect(host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'resume',
    sourceRevision: '6'.repeat(64), revision: (await read()).revision })).rejects.toThrow();
  await expect(host.request({ action: 'resume', workspaceId, runId: id, revision: (await read()).revision })).rejects.toThrow();
  const queued = await host.request({ action: 'enqueue', workspaceId, revision: (await read()).revision, goal: 'Queued behind source pause' });
  expect(queued.queue?.[0]).toMatchObject({ id: expect.any(String), goal: 'Queued behind source pause' });
  write.resolve('confirmed');
  const result = await pendingControl;
  expect(result.goalControl).toEqual({ runId: id, intent: 'pause', outcome: 'unknown' });
  expect(result).toMatchObject({ runs: [{ id, status: 'paused' }], queuePaused: false,
    queue: [{ id: queued.queue?.[0]?.id, goal: 'Queued behind source pause' }] });
  expect(ask).toHaveBeenCalledTimes(1);
  await host.request({ action: 'stop', workspaceId, runId: id });
  pendingAsk.resolve(final);
  host.close();
});

it.each(['stop', 'scope'] as const)('discards native confirmation after a concurrent %s', async change => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: `session-control-${change}`, threadId: `thread-control-${change}` };
  const goal = 'Guard a stale native pause result';
  const native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_105);
  const readSource = vi.fn(async () => native);
  const write = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const controlSource = vi.fn(async () => write.promise);
  const { host, ask, scope, policy, read } = await setup(false, undefined, async () => true, undefined, readSource, controlSource);
  const pendingAsk = deferredReply();
  ask.mockReturnValueOnce(pendingAsk.promise);
  const initial = await policy();
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  const before = await read();
  const pendingControl = host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'pause',
    sourceRevision: '7'.repeat(64), revision: before.revision });
  await vi.waitFor(() => expect(controlSource).toHaveBeenCalledTimes(1));
  if (change === 'stop') await host.request({ action: 'stop', workspaceId, runId: id });
  else scope.mockReturnValue('changed scope');
  write.resolve('confirmed');
  if (change === 'stop') {
    const result = await pendingControl;
    expect(result.goalControl).toEqual({ runId: id, intent: 'pause', outcome: 'unknown' });
    expect(result.runs[0]).toMatchObject({ id, status: 'stopped' });
    pendingAsk.resolve(final);
    expect(ask).toHaveBeenCalledTimes(1);
  } else {
    await expect(pendingControl).rejects.toThrow('Workspace changed');
  }
  host.close();
});

it('does not persist a native control acknowledgement or grant after restart', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-control-restart', threadId: 'thread-control-restart' };
  const goal = 'Native control is a one-shot acknowledgement';
  let native = codexGoalStatus(source.sessionId, source.threadId, goal, 'active', 1_700_000_106);
  const readSource = vi.fn(async () => native);
  const controlSource = vi.fn(async (_workspace: string, _source: TeamSourceLink, _goal: string, intent: 'pause' | 'resume' | 'complete') => {
    expect(intent).not.toBe('complete');
    native = codexGoalStatus(source.sessionId, source.threadId, goal, intent === 'pause' ? 'paused' : 'active', 1_700_000_106);
    return 'confirmed' as const;
  });
  const { host, create, ask, policy, read } = await setup(false, undefined, async () => native.goal?.status === 'active', undefined,
    readSource, controlSource);
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const initial = await policy();
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal, source });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  const before = await read();
  const result = await host.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'pause',
    sourceRevision: '8'.repeat(64), revision: before.revision });
  expect(result.goalControl).toEqual({ runId: id, intent: 'pause', outcome: 'confirmed' });
  expect(await read()).not.toHaveProperty('goalControl');
  host.close();
  pending.resolve(final);
  const reopened = create();
  const recovered = await reopened.request({ action: 'read', workspaceId });
  expect(recovered.runs[0]).toMatchObject({ id, status: 'interrupted' });
  expect(recovered).not.toHaveProperty('goalControl');
  expect(recovered.codexGoalControl).toBe(true);
  await expect(reopened.request({ action: 'controlCodexGoal', workspaceId, runId: id, intent: 'resume',
    sourceRevision: '9'.repeat(64), revision: recovered.revision })).rejects.toThrow();
  expect(controlSource).toHaveBeenCalledTimes(1);
  reopened.close();
});

it('syncs native order into linked Team slots without moving independent rows or persisting native text', async () => {
  const nativeIds = ['b', 'private', 'c', 'a'];
  const { host, ask, policy, read, items, dataRoot } = await setupQueuedOrder(nativeIds);
  const before = await read();
  expect(before.queueOrderSync).toBe(true);
  expect(before).not.toHaveProperty('codexOrderSync');
  expect(await policy()).not.toHaveProperty('queueOrderSync');
  const expectedIds = [items[2]!.id, items[1]!.id, items[4]!.id, items[3]!.id, items[0]!.id, items[5]!.id];
  const result = await host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
    itemId: items[0]!.id, direction: 'toTeam', sourceItemIds: nativeIds });
  expect(result).toMatchObject({ revision: before.revision + 1, queuePaused: true,
    sourceOrder: { itemId: items[0]!.id, direction: 'toTeam', outcome: 'confirmed' } });
  expect(result.queue?.map(item => item.id)).toEqual(expectedIds);
  for (const itemId of expectedIds) expect(result.queue?.find(item => item.id === itemId)).toEqual(before.queue?.find(item => item.id === itemId));
  expect((await read()).queue).toEqual(result.queue);
  expect(await read()).not.toHaveProperty('sourceOrder');
  const saved = readdirSync(dataRoot).map(file => readFileSync(path.join(dataRoot, file), 'utf8')).join('\n');
  expect(saved).not.toContain('PRIVATE_NATIVE_QUEUE_TEXT');
  expect(saved).not.toContain('private');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['codex', 'claude-code', 'antigravity'] as const)('resumes an aligned %s queue only after freshly verifying its followed order', async sourceId => {
  const nativeIds = ['b', 'private', 'c', 'a'];
  const writeOrder = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => 'confirmed');
  const { host, ask, read, policy, items, dataRoot, readSource, validateSource } = await setupQueuedOrder(nativeIds, writeOrder, sourceId);
  const before = await read();
  expect(before.queueOrderFollow).toBe(true);
  expect(await policy()).not.toHaveProperty('queueOrderFollow');
  const aligned = await host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
    itemId: items[0]!.id, direction: 'toTeam', sourceItemIds: nativeIds });
  expect(aligned.queue?.map(item => item.id)).toEqual([2, 1, 4, 3, 0, 5].map(index => items[index]!.id));
  expect(ask).not.toHaveBeenCalled();
  readSource.mockClear();
  validateSource.mockClear();
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  const anchor = items[2]!;
  const resumed = await host.request({ action: 'resumeQueue', workspaceId, revision: aligned.revision, followOrderItemId: anchor.id });
  expect(resumed.queuePaused).toBe(false);
  expect(resumed.queue).toEqual(aligned.queue?.slice(1));
  expect(resumed.runs[0]).toMatchObject({ id: anchor.id, goal: anchor.goal, source: anchor.source, recipients: { supervisor: codex, workers: [agy] } });
  expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, anchor.source);
  expect(validateSource).toHaveBeenNthCalledWith(1, workspaceId, anchor.source, anchor.goal);
  expect(validateSource.mock.invocationCallOrder[0]).toBeLessThan(readSource.mock.invocationCallOrder[0]!);
  expect(writeOrder).not.toHaveBeenCalled();
  expect(statusFile(dataRoot)).not.toContain('queueOrderFollow');
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  host.close();
  pending.resolve(final);
});

function statusFile(dataRoot: string) {
  return readFileSync(path.join(dataRoot, readdirSync(dataRoot)[0]!), 'utf8');
}

it.each(['drifted', 'consumed', 'edited', 'partial', 'wrong session', 'read failed'] as const)(
  'keeps the Team queue paused without a write when followed source order is %s', async change => {
    const writeOrder = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => 'confirmed');
    const { host, ask, read, items, status, dataRoot, readSource } = await setupQueuedOrder(['a', 'private', 'b', 'c'], writeOrder);
    const before = await read();
    const stored = statusFile(dataRoot);
    const fresh = structuredClone(status);
    switch (change) {
      case 'drifted': fresh.items.reverse(); break;
      case 'consumed': fresh.items.pop(); break;
      case 'edited': fresh.items[2]!.text = 'Edited after Team approval'; break;
      case 'partial': fresh.truncated = true; break;
      case 'wrong session': fresh.threadId = 'other-thread'; break;
      case 'read failed': break;
    }
    if (change === 'read failed') readSource.mockRejectedValueOnce(new Error('Source offline'));
    else readSource.mockResolvedValueOnce(fresh);
    await expect(host.request({ action: 'resumeQueue', workspaceId, revision: before.revision, followOrderItemId: items[0]!.id }))
      .rejects.toThrow('Followed queue order changed');
    expect(await read()).toMatchObject({ queue: before.queue, queuePaused: true, revision: before.revision, runs: [] });
    expect(statusFile(dataRoot)).toBe(stored);
    expect(ask).not.toHaveBeenCalled();
    expect(writeOrder).not.toHaveBeenCalled();
    host.close();
  });

it('requires a current Team revision, the first linked prompt and retained recipients across its session', async () => {
  const { host, ask, read, save, items, readSource, dataRoot } = await setupQueuedOrder(['a', 'b', 'c']);
  const before = await read();
  const request = { action: 'resumeQueue', workspaceId, revision: before.revision, followOrderItemId: items[0]!.id } as const;
  await expect(host.request({ ...request, revision: before.revision - 1 })).rejects.toThrow('Team changed');
  await expect(host.request({ ...request, followOrderItemId: undefined } as ObserveTeamRequest)).rejects.toThrow('Invalid followed queue order');
  await expect(host.request({ action: 'resumeQueue', workspaceId, revision: before.revision,
    followOrderId: items[0]!.id } as ObserveTeamRequest)).rejects.toThrow('Invalid queue resume');
  for (const itemId of [randomUUID(), items[1]!.id, items[2]!.id, items[3]!.id])
    await expect(host.request({ ...request, followOrderItemId: itemId })).rejects.toThrow('Followed queue order unavailable');
  const changed = await save(before.revision, { supervisor: codex, workers: [codexWorker] });
  const rebound = await host.request({ action: 'rebindQueued', workspaceId, revision: changed.revision, itemId: items[0]!.id });
  const stored = statusFile(dataRoot);
  await expect(host.request({ ...request, revision: rebound.revision })).rejects.toThrow('Followed queue order unavailable');
  expect(readSource).not.toHaveBeenCalled();
  expect(await read()).toMatchObject({ queue: rebound.queue, queuePaused: true, revision: rebound.revision, runs: [] });
  expect(statusFile(dataRoot)).toBe(stored);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['Team revision', 'workspace scope', 'source reservation', 'host lifecycle'] as const)('discards a followed order after a change of %s', async change => {
  const { host, create, ask, read, scope, items, status, dataRoot, readSource } = await setupQueuedOrder(['a', 'b', 'c']);
  const before = await read();
  const fresh = deferredReply<ObservedCodexNativeQueueStatus>();
  readSource.mockReturnValueOnce(fresh.promise);
  const pending = host.request({ action: 'resumeQueue', workspaceId, revision: before.revision, followOrderItemId: items[0]!.id });
  await vi.waitFor(() => expect(readSource).toHaveBeenCalledTimes(1));
  const concurrent = change === 'Team revision'
    ? await host.request({ action: 'enqueue', workspaceId, revision: before.revision, goal: 'New independent prompt' }) : before;
  if (change === 'workspace scope') scope.mockReturnValue('changed scope');
  if (change === 'host lifecycle') host.close();
  if (change === 'source reservation') {
    const unchanged = await host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
      itemId: items[0]!.id, direction: 'toTeam', sourceItemIds: ['a', 'b', 'c'] });
    expect(unchanged.sourceOrder?.outcome).toBe('changed');
    expect(unchanged.revision).toBe(before.revision);
  }
  const stored = statusFile(dataRoot);
  fresh.resolve(status);
  await expect(pending).rejects.toThrow(change === 'Team revision' || change === 'source reservation' ? 'Team changed' : 'Workspace changed');
  scope.mockReturnValue('scope');
  const settled = change === 'host lifecycle' ? create() : host;
  expect(await settled.request({ action: 'read', workspaceId }))
    .toMatchObject({ queue: concurrent.queue, queuePaused: true, revision: concurrent.revision, runs: [] });
  expect(statusFile(dataRoot)).toBe(stored);
  expect(ask).not.toHaveBeenCalled();
  settled.close();
});

it('syncs Team order into Codex with the reviewed native revision and keeps the queue paused', async () => {
  const nativeIds = ['b', 'private', 'a', 'c'];
  const guards: boolean[] = [];
  const syncCodexOrder = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async (
    _workspace: string, _source: TeamSourceLink, itemIds: string[], sourceRevision: string, current: () => boolean,
  ) => { guards.push(current()); expect(sourceRevision).toBe('1'.repeat(64)); expect(itemIds).toEqual(['a', 'private', 'b', 'c']); return 'confirmed'; });
  const { host, ask, read, items, status } = await setupQueuedOrder(nativeIds, syncCodexOrder);
  const before = await read();
  expect(before.codexOrderSync).toBe(true);
  const result = await host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
    itemId: items[0]!.id, direction: 'toCodex', sourceItemIds: nativeIds, sourceRevision: status.revision });
  expect(result).toMatchObject({ revision: before.revision + 1, queuePaused: true,
    sourceOrder: { itemId: items[0]!.id, direction: 'toCodex', outcome: 'confirmed' }, queue: before.queue });
  expect(syncCodexOrder).toHaveBeenCalledExactlyOnceWith(workspaceId, items[0]!.source, ['a', 'private', 'b', 'c'], status.revision, expect.any(Function));
  expect(guards).toEqual([true]);
  expect(await read()).not.toHaveProperty('sourceOrder');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['changed', 'unknown'] as const)('does not alter or retry Team order when Codex write is %s', async outcome => {
  const nativeIds = ['b', 'private', 'a', 'c'];
  const syncCodexOrder = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => outcome);
  const { host, ask, read, items } = await setupQueuedOrder(nativeIds, syncCodexOrder);
  const before = await read();
  const result = await host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
    itemId: items[0]!.id, direction: 'toCodex', sourceItemIds: nativeIds, sourceRevision: '1'.repeat(64) });
  expect(result.sourceOrder).toEqual({ itemId: items[0]!.id, direction: 'toCodex', outcome });
  expect(result.revision).toBe(before.revision);
  expect(result.queue).toEqual(before.queue);
  expect(result.queuePaused).toBe(true);
  expect(syncCodexOrder).toHaveBeenCalledTimes(1);
  expect(await read()).not.toHaveProperty('sourceOrder');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects stale, malformed, or incomplete paired order requests before writing Codex order', async () => {
  const nativeIds = ['b', 'private', 'a', 'c'];
  const syncCodexOrder = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => 'confirmed');
  const { host, ask, read, items } = await setupQueuedOrder(nativeIds, syncCodexOrder);
  const before = await read();
  const request = { action: 'syncQueuedOrder', workspaceId, revision: before.revision, itemId: items[0]!.id,
    direction: 'toCodex', sourceItemIds: nativeIds, sourceRevision: '1'.repeat(64) } as const;
  await expect(host.request({ ...request, sourceRevision: undefined } as ObserveTeamRequest)).rejects.toThrow();
  await expect(host.request({ ...request, sourceRevision: 'A'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ ...request, revision: before.revision - 1 })).rejects.toThrow();
  await expect(host.request({ ...request, sourceItemIds: ['b', 'private', 'a', 'a'] })).rejects.toThrow();
  await expect(host.request({ ...request, itemId: items[2]!.id })).rejects.toThrow();
  await expect(host.request({ ...request, direction: 'toTeam', sourceRevision: '1'.repeat(64) })).rejects.toThrow();
  expect(syncCodexOrder).not.toHaveBeenCalled();
  expect((await read()).queue).toEqual(before.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('returns unknown when Team order changes during the native Codex reorder and blocks competing writes', async () => {
  const nativeIds = ['b', 'private', 'a', 'c'];
  const deferred = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const syncCodexOrder = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => deferred.promise);
  const { host, ask, read, items } = await setupQueuedOrder(nativeIds, syncCodexOrder);
  const before = await read();
  const pending = host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
    itemId: items[0]!.id, direction: 'toCodex', sourceItemIds: nativeIds, sourceRevision: '1'.repeat(64) });
  await vi.waitFor(() => expect(syncCodexOrder).toHaveBeenCalledTimes(1));
  await expect(host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
    itemId: items[0]!.id, direction: 'toCodex', sourceItemIds: nativeIds, sourceRevision: '1'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ action: 'resumeQueue', workspaceId, revision: before.revision })).rejects.toThrow();
  const reordered = await host.request({ action: 'reorderQueued', workspaceId, revision: before.revision,
    itemIds: [...before.queue!].reverse().map(item => item.id) });
  deferred.resolve('confirmed');
  const result = await pending;
  expect(result.sourceOrder).toEqual({ itemId: items[0]!.id, direction: 'toCodex', outcome: 'unknown' });
  expect(result.queue).toEqual(reordered.queue);
  expect(result.queuePaused).toBe(true);
  expect(await read()).not.toHaveProperty('sourceOrder');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('commits both linked permutations only after Codex confirms, using the first source link and the dragged Team ID', async () => {
  const acknowledgement = deferredReply<'confirmed'>();
  const write = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(() => acknowledgement.promise);
  const { host, create, ask, read, policy, items, status, dataRoot, readSource } = await setupQueuedOrder(['a', 'private', 'b', 'c'], write);
  const before = await read();
  const stored = statusFile(dataRoot);
  expect(before.queueLinkedReorder).toBe(true);
  expect(await policy()).not.toHaveProperty('queueLinkedReorder');
  const request = { action: 'reorderLinkedCodex', workspaceId, revision: before.revision,
    itemId: items[4]!.id, toItemId: items[0]!.id, sourceRevision: status.revision! } as const;
  const pending = host.request(request);
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, items[0]!.source);
  expect(write).toHaveBeenCalledExactlyOnceWith(workspaceId, items[0]!.source, ['c', 'private', 'a', 'b'], status.revision, expect.any(Function));
  expect(write.mock.calls[0]![4]()).toBe(true);
  expect(statusFile(dataRoot)).toBe(stored);
  expect((await read()).queue).toEqual(before.queue);
  acknowledgement.resolve('confirmed');
  const result = await pending;
  const queue = [4, 1, 0, 3, 2, 5].map(index => before.queue![index]!);
  expect(result).toMatchObject({ revision: before.revision + 1, queuePaused: true, routeKey: before.routeKey, queue,
    sourceOrder: { itemId: request.itemId, direction: 'toCodex', outcome: 'confirmed' } });
  expect(statusFile(dataRoot)).not.toMatch(/queueLinkedReorder|sourceOrder|PRIVATE_NATIVE_QUEUE_TEXT/);
  await expect(host.request(request)).rejects.toThrow('Team changed');
  expect(write).toHaveBeenCalledTimes(1);
  expect(ask).not.toHaveBeenCalled();
  host.close();
  const reopened = create();
  const saved = await reopened.request({ action: 'read', workspaceId });
  expect(saved).toMatchObject({ queue, queuePaused: true, revision: result.revision });
  expect(saved).not.toHaveProperty('sourceOrder');
  reopened.close();
});

it('strips a stored linked reorder capability and requires a paused queue with an available writer', async () => {
  const { host, scope, read, items, status, dataRoot, readSource, ask, discover } = await setupQueuedOrder(['a', 'b', 'c']);
  const before = await read();
  const request = { action: 'reorderLinkedCodex', workspaceId, revision: before.revision,
    itemId: items[2]!.id, toItemId: items[0]!.id, sourceRevision: status.revision! } as const;
  expect(before).not.toHaveProperty('queueLinkedReorder');
  await expect(host.request(request)).rejects.toThrow('Linked Codex queue reorder unavailable');
  expect(readSource).not.toHaveBeenCalled();
  host.close();
  const file = path.join(dataRoot, readdirSync(dataRoot)[0]!);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(statusFile(dataRoot)), queueLinkedReorder: true }));
  const reopened = new ObserveTeams(dataRoot, scope, { ask, discover: async () => ({ runtimes: await discover() }) });
  expect(await reopened.request({ action: 'read', workspaceId })).not.toHaveProperty('queueLinkedReorder');
  await reopened.request({ action: 'pauseQueue', workspaceId, revision: before.revision });
  expect(statusFile(dataRoot)).not.toContain('queueLinkedReorder');
  reopened.close();

  const unpaused = await setup();
  const current = await unpaused.read();
  await expect(unpaused.host.request({ ...request, revision: current.revision })).rejects.toThrow('Pause the team queue');
  unpaused.host.close();
});

it('rejects malformed, stale, and unrelated linked reorder requests before reading or writing Codex', async () => {
  const write = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => 'confirmed');
  const { host, create, ask, read, items, status, dataRoot, readSource } = await setupQueuedOrder(['a', 'b', 'c'], write);
  const before = await read();
  const request = { action: 'reorderLinkedCodex', workspaceId, revision: before.revision,
    itemId: items[2]!.id, toItemId: items[0]!.id, sourceRevision: status.revision! } as const;
  const { sourceRevision: _sourceRevision, ...incomplete } = request;
  const unexpected = { ...request, sourceItemIds: ['a', 'b', 'c'] };
  const stored = statusFile(dataRoot);
  for (const invalid of [incomplete as ObserveTeamRequest, unexpected, { ...request, toItemId: 'b' },
    { ...request, toItemId: request.itemId }, { ...request, sourceRevision: 'A'.repeat(64) }, { ...request, revision: Number.MAX_SAFE_INTEGER }])
    await expect(host.request(invalid)).rejects.toThrow('Invalid linked queue reorder review');
  await expect(host.request({ ...request, revision: before.revision - 1 })).rejects.toThrow('Team changed');
  for (const toItemId of [randomUUID(), items[1]!.id, items[3]!.id])
    await expect(host.request({ ...request, toItemId })).rejects.toThrow('Linked Codex queue reorder unavailable');
  expect(statusFile(dataRoot)).toBe(stored);
  host.close();
  const file = path.join(dataRoot, readdirSync(dataRoot)[0]!);
  const reserved = JSON.stringify({ ...JSON.parse(stored), queueHandoff: { itemId: items[1]!.id,
    target: { sourceId: 'codex', sessionId: status.sessionId, threadId: status.threadId } } });
  writeFileSync(file, reserved);
  const reopened = create();
  await expect(reopened.request(request)).rejects.toThrow('Review the queued handoff first');
  expect(statusFile(dataRoot)).toBe(reserved);
  expect(readSource).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
  reopened.close();
});

it.each(['revision', 'reordered', 'consumed', 'read only', 'wrong thread', 'read failed'] as const)(
  'leaves Team and Codex alone when fresh linked reorder evidence changed: %s', async change => {
    const write = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => 'confirmed');
    const { host, ask, read, items, status, dataRoot, readSource } = await setupQueuedOrder(['a', 'private', 'b', 'c'], write);
    const before = await read();
    const stored = statusFile(dataRoot);
    const fresh = structuredClone(status);
    switch (change) {
      case 'revision': fresh.revision = '2'.repeat(64); break;
      case 'reordered': fresh.items.reverse(); break;
      case 'consumed': fresh.items.pop(); break;
      case 'read only': fresh.reorderEnabled = false; break;
      case 'wrong thread': fresh.threadId = 'other-thread'; break;
      case 'read failed': break;
    }
    if (change === 'read failed') readSource.mockRejectedValueOnce(new Error('Source unavailable'));
    else readSource.mockResolvedValueOnce(fresh);
    const itemId = items[2]!.id;
    const result = await host.request({ action: 'reorderLinkedCodex', workspaceId, revision: before.revision,
      itemId, toItemId: items[4]!.id, sourceRevision: status.revision! });
    expect(result).toMatchObject({ revision: before.revision, queuePaused: true, queue: before.queue,
      sourceOrder: { itemId, direction: 'toCodex', outcome: 'changed' } });
    expect(statusFile(dataRoot)).toBe(stored);
    expect(write).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    host.close();
  });

it.each(['changed', 'unknown', 'lost acknowledgement'] as const)('does not save or retry the linked Team order when the Codex result is %s', async response => {
  const write = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => {
    if (response === 'lost acknowledgement') throw new Error('Source disconnected');
    return response;
  });
  const { host, ask, read, items, status, dataRoot } = await setupQueuedOrder(['a', 'b', 'c'], write);
  const before = await read();
  const stored = statusFile(dataRoot);
  const itemId = items[2]!.id;
  const result = await host.request({ action: 'reorderLinkedCodex', workspaceId, revision: before.revision,
    itemId, toItemId: items[4]!.id, sourceRevision: status.revision! });
  expect(result).toMatchObject({ revision: before.revision, queuePaused: true, queue: before.queue,
    sourceOrder: { itemId, direction: 'toCodex', outcome: response === 'changed' ? 'changed' : 'unknown' } });
  expect(write).toHaveBeenCalledTimes(1);
  expect(statusFile(dataRoot)).toBe(stored);
  expect(await read()).not.toHaveProperty('sourceOrder');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['fresh read', 'native confirmation'] as const)('preserves a concurrent Team edit during linked reorder %s and serializes source writes', async stage => {
  const nativeRead = deferredReply<ObservedCodexNativeQueueStatus>();
  const nativeWrite = deferredReply<'confirmed'>();
  const write = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(() => nativeWrite.promise);
  const { host, ask, read, items, status, dataRoot, readSource } = await setupQueuedOrder(['a', 'b', 'c'], write);
  if (stage === 'fresh read') readSource.mockReturnValueOnce(nativeRead.promise);
  const before = await read();
  const request = { action: 'reorderLinkedCodex', workspaceId, revision: before.revision,
    itemId: items[2]!.id, toItemId: items[4]!.id, sourceRevision: status.revision! } as const;
  const pending = host.request(request);
  await vi.waitFor(() => expect(stage === 'fresh read' ? readSource : write).toHaveBeenCalledTimes(1));
  await expect(host.request(request)).rejects.toThrow('Wait for the source operation');
  await expect(host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision, itemId: items[0]!.id,
    direction: 'toTeam', sourceItemIds: ['a', 'b', 'c'] })).rejects.toThrow('Wait for the source operation');
  await expect(host.request({ action: 'resumeQueue', workspaceId, revision: before.revision })).rejects.toThrow('Wait for the source operation');
  const concurrent = await host.request({ action: 'editQueued', workspaceId, revision: before.revision,
    itemId: items[1]!.id, goal: 'Concurrent independent edit' });
  const stored = statusFile(dataRoot);
  if (stage === 'fresh read') nativeRead.resolve(status);
  else {
    expect(write.mock.calls[0]![4]()).toBe(false);
    nativeWrite.resolve('confirmed');
  }
  const result = await pending;
  expect(result).toMatchObject({ revision: concurrent.revision, queuePaused: true, queue: concurrent.queue,
    sourceOrder: { itemId: request.itemId, direction: 'toCodex', outcome: 'unknown' } });
  expect(write).toHaveBeenCalledTimes(stage === 'fresh read' ? 0 : 1);
  expect(statusFile(dataRoot)).toBe(stored);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('keeps Claude rows read-only when a Codex order sync uses fixed foreign-provider slots', async () => {
  const nativeIds = ['b', 'private', 'c', 'a'];
  const { host, ask, read, items } = await setupQueuedOrder(nativeIds);
  const before = await read();
  const result = await host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision,
    itemId: items[0]!.id, direction: 'toTeam', sourceItemIds: nativeIds });
  expect(result.queue?.[3]).toEqual(before.queue?.[3]);
  expect(result.queue?.[3]?.source?.sourceId).toBe('claude-code');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('does not permit Codex reorder writes from a Claude-anchored queue plan', async () => {
  const sessionId = 'claude-order-session', threadId = 'claude-order-thread';
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId, threadId, itemId: 'claude-a' };
  const nativeIds = ['claude-b', 'claude-a'];
  const nativeRead = vi.fn(async () => ({ sessionId, threadId, state: 'ready' as const, revision: '2'.repeat(64),
    items: nativeIds.map(id => ({ id, text: id === 'claude-a' ? 'Claude A' : 'Claude B', nonTextItems: 0 })) }));
  const syncCodexOrder = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[10]>>(async () => 'confirmed');
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead, undefined, undefined, syncCodexOrder);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const ids = [randomUUID(), randomUUID()];
  for (const [index, id] of ids.entries()) await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id,
    goal: index === 0 ? 'Claude A' : 'Claude B', source: { ...source, itemId: index === 0 ? 'claude-a' : 'claude-b' } });
  const before = await read();
  expect(before.queueOrderSync).toBe(true);
  expect(before.codexOrderSync).toBe(true);
  await expect(host.request({ action: 'syncQueuedOrder', workspaceId, revision: before.revision, itemId: ids[0]!,
    direction: 'toCodex', sourceItemIds: nativeIds, sourceRevision: '2'.repeat(64) })).rejects.toThrow();
  expect(syncCodexOrder).not.toHaveBeenCalled();
  expect((await read()).queue).toEqual(before.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('imports an ordered source subset atomically into a paused queue and keeps receipts through restart', async () => {
  const { status, entries } = sourceInboxFixture();
  const nativeRead = vi.fn(async () => status);
  const { host, create, ask, discover, policy, read, dataRoot } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const initial = await policy();
  expect(initial.sourceInbox).toBe(true);
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const existing = await host.request({ action: 'enqueue', workspaceId, revision: (await read()).revision, goal: 'Existing local goal' });
  const before = await read();
  const discoveries = discover.mock.calls.length;
  const result = await host.request({ action: 'importSourceQueue', workspaceId, revision: before.revision,
    routeKey: initial.routeKey!, entries });
  expect(result).toMatchObject({ revision: before.revision + 1, queuePaused: true, sourceInbox: true,
    queue: [existing.queue?.[0], ...entries.map(entry => ({ id: entry.id, goal: entry.goal, source: entry.source }))] });
  expect(result.routeKey).toBe(initial.routeKey);
  expect(result.queue?.slice(1).map(item => ({ supervisor: item.supervisor, workers: item.workers })))
    .toEqual(entries.map(() => ({ supervisor: before.queue?.[0]?.supervisor, workers: before.queue?.[0]?.workers })));
  expect(nativeRead).toHaveBeenCalledExactlyOnceWith(workspaceId, entries[0]!.source);
  expect(discover).toHaveBeenCalledTimes(discoveries);
  expect(ask).not.toHaveBeenCalled();
  for (const entry of entries) {
    expect((await host.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, id: entry.id,
      goal: entry.goal, source: entry.source })).admission)
      .toEqual({ id: entry.id, state: 'accepted', verifiedRoute: initial.routeKey, source: entry.source });
  }
  expect(await read()).not.toHaveProperty('admission');
  const persisted = readdirSync(dataRoot).map(file => readFileSync(path.join(dataRoot, file), 'utf8')).join('\n');
  expect(persisted).not.toContain('PRIVATE_UNSELECTED_NATIVE_TEXT');
  expect(persisted).not.toContain('item-secret');

  const removed = await host.request({ action: 'removeQueued', workspaceId, revision: result.revision, itemId: entries[0]!.id });
  host.close();
  const reopened = create();
  expect((await reopened.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, id: entries[0]!.id,
    goal: entries[0]!.goal, source: entries[0]!.source })).admission)
    .toEqual({ id: entries[0]!.id, state: 'accepted', verifiedRoute: initial.routeKey, source: entries[0]!.source });
  await expect(reopened.request({ action: 'importSourceQueue', workspaceId, revision: removed.revision,
    routeKey: initial.routeKey!, entries: [entries[0]!] })).rejects.toThrow();
  expect(nativeRead).toHaveBeenCalledTimes(1);
  reopened.close();
});

it('derives source progress from only eligible rows in the current workspace without reading the provider', async () => {
  const { status, entries } = sourceInboxFixture();
  const first = deferredReply();
  const second = deferredReply();
  const nativeRead = vi.fn(async () => status);
  const { host, ask, policy, read, scope } = await setup(false, undefined, async () => true, undefined, nativeRead);
  scope.mockImplementation(id => id === workspaceId ? 'scope' : id === 'other-project' ? 'other-scope' : undefined);
  ask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  status.teamProgress = { workspaceId: 'forged', sourceId: 'codex', revision: 0, entries: [{ state: 'completed' }] };
  const progress = (snapshot = status) => host.sourceProgress(workspaceId, 'codex', snapshot).teamProgress;
  try {
    const initial = await policy();
    expect(progress()).toEqual({ workspaceId, sourceId: 'codex', revision: initial.revision, entries: [] });
    expect(host.sourceProgress('no-such-workspace', 'codex', status)).not.toHaveProperty('teamProgress');
    expect(host.sourceProgress(workspaceId, 'codex', { ...status, state: 'private' })).not.toHaveProperty('teamProgress');
    expect(nativeRead).not.toHaveBeenCalled();
    expect(status.teamProgress.workspaceId).toBe('forged');

    const selected = entries.slice(0, 2);
    const imported = await host.request({ action: 'importSourceQueue', workspaceId, revision: initial.revision,
      routeKey: initial.routeKey!, entries: selected });
    const readsAfterImport = nativeRead.mock.calls.length;
    expect(progress()).toEqual({ workspaceId, sourceId: 'codex', revision: imported.revision,
      entries: [{ state: 'queued' }, { itemId: 'item-a', state: 'queued' }] });
    expect(host.sourceProgress('other-project', 'codex', status).teamProgress?.entries).toEqual([]);
    expect(host.sourceProgress(workspaceId, 'claude-code', status).teamProgress?.entries).toEqual([]);
    expect(host.sourceProgress(workspaceId, 'codex', { ...status, threadId: 'another-thread' }).teamProgress?.entries).toEqual([]);
    expect(progress({ ...status, truncated: true })?.entries).toEqual([{ state: 'queued' }]);
    const privateItems = status.items.map(item => item.id === 'item-a' ? { ...item, nonTextItems: 1 } : item);
    expect(progress({ ...status, items: privateItems })?.entries).toEqual([{ state: 'queued' }]);
    expect(nativeRead).toHaveBeenCalledTimes(readsAfterImport);

    await host.request({ action: 'resumeQueue', workspaceId, revision: imported.revision });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(progress()?.entries).toEqual([{ state: 'running' }, { itemId: 'item-a', state: 'queued' }]);
    const paused = await host.request({ action: 'pause', workspaceId, runId: selected[0]!.id, revision: (await read()).revision });
    expect(progress({ ...status, goal: { ...status.goal!, status: 'paused' } })?.entries)
      .toEqual([{ state: 'paused' }, { itemId: 'item-a', state: 'queued' }]);
    await host.request({ action: 'resume', workspaceId, runId: selected[0]!.id, revision: paused.revision });
    first.resolve(final);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(progress()?.entries).toEqual([{ state: 'completed' }, { itemId: 'item-a', state: 'running' }]);
    second.resolve(final);
    await vi.waitFor(() => expect(host.isBusy).toBe(false));
    expect(progress()?.entries).toEqual([{ state: 'completed' }, { itemId: 'item-a', state: 'completed' }]);
  } finally {
    host.close();
    first.resolve(final);
    second.resolve(final);
  }
});

it.each(['persisted', 'migrated'] as const)('retains %s exact native completion proofs after the visible history rotates', async provenance => {
  const { status, entries, createdAt } = sourceInboxFixture();
  const legacySource: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'legacy-session', threadId: 'legacy-thread' };
  const legacyStatus = linkedGoalStatus(legacySource, 'Legacy goal without an instance', 'active');
  const identifiedStatus = { ...legacyStatus, goal: { ...legacyStatus.goal!, instanceId: randomUUID() } };
  const nativeRead = vi.fn(async (_workspaceId: string, source: TeamSourceLink) => source.sourceId === 'claude-code' ? legacyStatus : status);
  const { host, create, ask, policy, dataRoot } = await setup(false, undefined, async () => true, undefined, nativeRead);
  ask.mockResolvedValue(final);
  const initial = await policy();
  const selected = entries.slice(0, 2);
  const imported = await host.request({ action: 'importSourceQueue', workspaceId, revision: initial.revision,
    routeKey: initial.routeKey!, entries: selected });
  await host.request({ action: 'resumeQueue', workspaceId, revision: imported.revision });
  await vi.waitFor(() => expect(host.isBusy).toBe(false));
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: randomUUID(),
    goal: legacyStatus.goal!.objective, source: legacySource });
  await vi.waitFor(() => expect(host.isBusy).toBe(false));
  expect(host.sourceProgress(workspaceId, 'claude-code', identifiedStatus).teamProgress?.entries).toEqual([{ state: 'completed' }]);
  const file = path.join(dataRoot, readdirSync(dataRoot)[0]!);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  expect(stored.completedSourceProofs).toEqual(selected.map(() => expect.stringMatching(/^[a-f0-9]{64}$/)));
  let running = host;
  if (provenance === 'migrated') {
    host.close();
    delete stored.completedSourceProofs;
    writeFileSync(file, JSON.stringify(stored));
    running = create();
  }
  try {
    const before = await running.request({ action: 'policy', workspaceId });
    const paused = await running.request({ action: 'pauseQueue', workspaceId, revision: before.revision });
    let revision = paused.revision;
    for (let index = 0; index < 6; index++) {
      const result = await running.request({ action: 'enqueue', workspaceId, revision, goal: `Unlinked task ${index}` });
      revision = result.revision;
    }
    await running.request({ action: 'resumeQueue', workspaceId, revision });
    await vi.waitFor(() => expect(running.isBusy).toBe(false));
  } finally {
    running.close();
  }

  const reopened = create();
  try {
    const current = await reopened.request({ action: 'read', workspaceId });
    const safePolicy = await reopened.request({ action: 'policy', workspaceId });
    expect(current.runs).toHaveLength(5);
    expect(current.runs.every(run => !run.source)).toBe(true);
    expect(current).not.toHaveProperty('completedSourceProofs');
    expect(safePolicy).not.toHaveProperty('completedSourceProofs');
    expect(reopened.sourceProgress(workspaceId, 'codex', status).teamProgress?.entries)
      .toEqual([{ state: 'completed' }, { itemId: 'item-a', state: 'completed' }]);
    expect(reopened.sourceProgress(workspaceId, 'claude-code', identifiedStatus).teamProgress?.entries).toEqual([]);
    const persisted = readFileSync(file, 'utf8');
    for (const { goal } of selected) expect(persisted).not.toContain(goal);
    const readsBefore = nativeRead.mock.calls.length;
    const importEntry = (entry: TeamSourceImport) => reopened.request({ action: 'importSourceQueue', workspaceId,
      revision: current.revision, routeKey: current.routeKey!, entries: [{ ...entry, id: randomUUID() }] });
    await expect(importEntry(selected[1]!)).rejects.toThrow('Reviewed source inbox changed');
    expect(nativeRead).toHaveBeenCalledTimes(readsBefore + 1);

    const newGoal = { ...status.goal!, codexCreatedAt: createdAt + 1 };
    const editedText = 'New text for the same prompt';
    status.items[0]!.text = editedText;
    expect(reopened.sourceProgress(workspaceId, 'codex', { ...status, goal: newGoal }).teamProgress?.entries).toEqual([]);
    expect(reopened.sourceProgress(workspaceId, 'codex', { ...status, sessionId: 'another-session' }).teamProgress?.entries).toEqual([]);
    const edited = await importEntry({ ...selected[1]!, goal: editedText });
    expect(edited.queue).toMatchObject([{ goal: editedText }]);

    const repeated = await reopened.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: randomUUID(),
      goal: selected[0]!.goal, source: selected[0]!.source });
    expect(repeated.admission?.state).toBe('accepted');
    expect(reopened.sourceProgress(workspaceId, 'codex', status).teamProgress?.entries)
      .toEqual([{ state: 'queued' }, { itemId: 'item-a', state: 'queued' }]);
  } finally {
    reopened.close();
  }
});

it('bounds completed source proofs and rejects invalid saved receipts', async () => {
  const { status, entries } = sourceInboxFixture();
  const { host, create, ask, dataRoot } = await setup(false, undefined, async () => true, undefined, async () => status);
  host.close();
  const file = path.join(dataRoot, readdirSync(dataRoot)[0]!);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  const full = Array.from({ length: 128 }, (_, index) => index.toString(16).padStart(64, '0'));
  writeFileSync(file, JSON.stringify({ ...stored, completedSourceProofs: [...full, 'damaged'] }));
  const invalid = create();
  await expect(invalid.request({ action: 'policy', workspaceId })).rejects.toThrow('Invalid completed source receipts');
  invalid.close();
  writeFileSync(file, JSON.stringify({ ...stored, completedSourceProofs: full }));
  const reopened = create();
  ask.mockResolvedValue(final);
  try {
    const { routeKey } = await reopened.request({ action: 'policy', workspaceId });
    const { id, goal, source } = entries[1]!;
    await reopened.request({ action: 'submit', workspaceId, routeKey: routeKey!, id, goal, source });
    await vi.waitFor(() => expect(reopened.isBusy).toBe(false));
    expect(JSON.parse(readFileSync(file, 'utf8')).completedSourceProofs)
      .toEqual([...full.slice(1), expect.stringMatching(/^[a-f0-9]{64}$/)]);
  } finally {
    reopened.close();
  }
});

it('uses only visible completion for a positional Claude pending prompt', async () => {
  const source = { sourceId: 'claude-code', sessionId: 'claude-session', threadId: 'claude-thread', itemId: 'event-3' } as const;
  const goal = 'Claude pending prompt';
  const { sessionId, threadId, itemId } = source;
  const status: ObservedCodexNativeQueueStatus = { sessionId, threadId, state: 'ready', items: [{ id: itemId, text: goal, nonTextItems: 0 }] };
  const { host, create, ask, policy, read, dataRoot } = await setup(false, undefined, async () => true);
  ask.mockResolvedValue(final);
  const { routeKey } = await policy();
  await host.request({ action: 'submit', workspaceId, routeKey: routeKey!, id: randomUUID(), goal, source });
  await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
  expect(host.sourceProgress(workspaceId, 'claude-code', status).teamProgress?.entries).toEqual([{ itemId, state: 'completed' }]);
  host.close();

  const file = path.join(dataRoot, readdirSync(dataRoot)[0]!);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  expect(saved).not.toHaveProperty('completedSourceProofs');
  const oldProof = createHash('sha256').update(JSON.stringify([['claude-code', sessionId, threadId, itemId], goal])).digest('hex');
  writeFileSync(file, JSON.stringify({ ...saved, runs: [], completedSourceProofs: [oldProof] }));
  const reopened = create();
  expect(reopened.sourceProgress(workspaceId, 'claude-code', status).teamProgress?.entries).toEqual([]);
  reopened.close();
});

it.each(['changed text', 'missing source row', 'private row', 'truncated row'] as const)('rejects an entire source inbox batch with %s', async failure => {
  const { status, entries } = sourceInboxFixture(`inbox-${failure}`, `thread-${failure}`);
  const nativeRead = vi.fn(async () => status);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  await host.request({ action: 'enqueue', workspaceId, revision: (await read()).revision, goal: 'Queue remains unchanged' });
  const before = await read();
  const invalid = structuredClone(entries);
  if (failure === 'changed text') invalid[1]!.goal = 'Changed native prompt';
  if (failure === 'missing source row') invalid[1]!.source.itemId = 'removed-item';
  if (failure === 'private row') status.items[0]!.nonTextItems = 1;
  if (failure === 'truncated row') status.items[0]!.truncated = true;
  await expect(host.request({ action: 'importSourceQueue', workspaceId, revision: before.revision,
    routeKey: initial.routeKey!, entries: invalid })).rejects.toThrow();
  expect((await read()).revision).toBe(before.revision);
  expect((await read()).queue).toEqual(before.queue);
  expect((await read()).queuePaused).toBe(true);
  expect(nativeRead).toHaveBeenCalledTimes(1);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects mixed, unordered, duplicate, or stale inbox selections atomically', async () => {
  const { status, entries } = sourceInboxFixture('inbox-invalid', 'thread-invalid');
  const nativeRead = vi.fn(async () => status);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const before = await read();
  const request = { action: 'importSourceQueue', workspaceId, revision: before.revision, routeKey: initial.routeKey!, entries } as const;
  await expect(host.request({ ...request, entries: [entries[0]!, { ...entries[1]!, source: { ...entries[1]!.source, sessionId: 'other-session' } }] })).rejects.toThrow();
  await expect(host.request({ ...request, entries: [entries[0]!, entries[2]!, entries[1]!] })).rejects.toThrow();
  await expect(host.request({ ...request, entries: [entries[0]!, { ...entries[1]!, id: entries[0]!.id }] })).rejects.toThrow();
  await expect(host.request({ ...request, revision: before.revision - 1 })).rejects.toThrow();
  await expect(host.request({ ...request, routeKey: '0'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ ...request, extra: true } as ObserveTeamRequest)).rejects.toThrow();
  expect(nativeRead).toHaveBeenCalledTimes(1);
  expect((await read()).revision).toBe(before.revision);
  expect((await read()).queue).toEqual(before.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects a source inbox entry already active or queued as a duplicate instead of partially importing peers', async () => {
  const { status, entries } = sourceInboxFixture('inbox-duplicate', 'thread-duplicate');
  const nativeRead = vi.fn(async () => status);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: randomUUID(),
    goal: entries[1]!.goal, source: entries[1]!.source });
  const before = await read();
  await expect(host.request({ action: 'importSourceQueue', workspaceId, revision: before.revision,
    routeKey: initial.routeKey!, entries })).rejects.toThrow();
  expect(nativeRead).not.toHaveBeenCalled();
  expect((await read()).queue).toEqual(before.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects source inbox overflow before reading native state', async () => {
  const { status, entries } = sourceInboxFixture('inbox-overflow', 'thread-overflow');
  const nativeRead = vi.fn(async () => status);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  for (let i = 0; i < MAX_TEAM_QUEUED_GOALS; i++)
    await host.request({ action: 'enqueue', workspaceId, revision: (await read()).revision, goal: `Existing ${i}` });
  const before = await read();
  await expect(host.request({ action: 'importSourceQueue', workspaceId, revision: before.revision,
    routeKey: initial.routeKey!, entries: [entries[0]!] })).rejects.toThrow();
  expect(nativeRead).not.toHaveBeenCalled();
  expect((await read()).queue).toEqual(before.queue);
  expect((await read()).queuePaused).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('discards an inbox read after a concurrent local queue change without importing any selection', async () => {
  const { status, entries } = sourceInboxFixture('inbox-race', 'thread-race');
  const pendingRead = deferredReply<ObservedCodexNativeQueueStatus>();
  const nativeRead = vi.fn(async () => pendingRead.promise);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const before = await read();
  const pending = host.request({ action: 'importSourceQueue', workspaceId, revision: before.revision,
    routeKey: initial.routeKey!, entries });
  await vi.waitFor(() => expect(nativeRead).toHaveBeenCalledTimes(1));
  const changed = await host.request({ action: 'enqueue', workspaceId, revision: before.revision, goal: 'Concurrent local item' });
  pendingRead.resolve(status);
  await expect(pending).rejects.toThrow();
  expect((await read()).revision).toBe(changed.revision);
  expect((await read()).queue).toEqual(changed.queue);
  expect((await read()).queuePaused).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('invalidates an inbox read after a linked source write completes without changing the Team revision', async () => {
  const { status, entries } = sourceInboxFixture('inbox-source-write-race', 'thread-source-write-race');
  status.items.push({ id: 'item-d', text: 'Existing linked prompt', nonTextItems: 0 });
  const pendingRead = deferredReply<ObservedCodexNativeQueueStatus>();
  const nativeRead = vi.fn(async () => pendingRead.promise);
  const nativeWithdrawal = vi.fn(async () => 'changed' as const);
  const { host, ask, policy, read } = await setup(false, undefined, async () => true, undefined, nativeRead,
    undefined, nativeWithdrawal);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const queuedId = randomUUID();
  const queued = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: queuedId,
    goal: 'Existing linked prompt', source: { sourceId: 'codex', sessionId: status.sessionId!, threadId: status.threadId!, itemId: 'item-d' } });
  const before = await read();
  const pendingImport = host.request({ action: 'importSourceQueue', workspaceId, revision: before.revision,
    routeKey: initial.routeKey!, entries });
  await vi.waitFor(() => expect(nativeRead).toHaveBeenCalledTimes(1));

  const withdrawn = await host.request({ action: 'withdrawQueuedSource', workspaceId, revision: queued.revision,
    itemId: queuedId, sourceRevision: '1'.repeat(64) });
  expect(withdrawn.sourceWithdrawal).toEqual({ itemId: queuedId, outcome: 'changed' });
  expect(withdrawn.revision).toBe(before.revision);
  pendingRead.resolve(status);
  await expect(pendingImport).rejects.toThrow();
  expect((await read()).queue).toEqual(before.queue);
  expect((await read()).revision).toBe(before.revision);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('reserves an independent paused Team row before native handoff and removes only that row after confirmation', async () => {
  const target: TeamHandoffTarget = { sourceId: 'antigravity', sessionId: 'handoff-session', threadId: 'handoff-thread', model: 'two' };
  const pending = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const nativeHandoff = vi.fn(async (_workspace: string, _destination: TeamHandoffTarget, _goal: string,
    _revision: string, current: () => boolean) => {
    expect(current()).toBe(true);
    return pending.promise;
  });
  const { host, ask, policy, read } = await setup(false, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, nativeHandoff);
  const initial = await policy();
  expect((await read()).queueHandoffEnabled).toBe(true);
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const routeKey = initial.routeKey!;
  const firstId = randomUUID(), itemId = randomUUID(), lastId = randomUUID();
  for (const [id, goal] of [[firstId, 'Keep first prompt'], [itemId, 'Transfer this exact prompt'], [lastId, 'Keep last prompt']] as const)
    await host.request({ action: 'submit', workspaceId, routeKey, id, goal });
  const before = await read();
  const receiptsBefore = await Promise.all(([[firstId, 'Keep first prompt'], [itemId, 'Transfer this exact prompt'], [lastId, 'Keep last prompt']] as const)
    .map(([id, goal]) => host.request({ action: 'receipt', workspaceId, routeKey, id, goal })));

  const request = { action: 'handoffQueued', workspaceId, revision: before.revision, itemId, target,
    sourceRevision: 'a'.repeat(64), goal: 'Transfer this exact prompt' } as const;
  const handingOff = host.request(request);
  await vi.waitFor(async () => expect(await read()).toMatchObject({ revision: before.revision + 1, queuePaused: true,
    queueHandoff: { itemId, target }, queue: before.queue }));
  const reserved = await read();
  await expect(host.request({ ...request, revision: reserved.revision })).rejects.toThrow();
  await expect(host.request({ action: 'resumeQueue', workspaceId, revision: reserved.revision })).rejects.toThrow();
  await expect(host.request({ action: 'editQueued', workspaceId, revision: reserved.revision, itemId, goal: 'Changed locally' })).rejects.toThrow();
  expect(nativeHandoff).toHaveBeenCalledTimes(1);
  pending.resolve('confirmed');
  const result = await handingOff;
  expect(result).toMatchObject({ revision: before.revision + 2, queuePaused: true,
    handoffReceipt: { itemId, outcome: 'confirmed' }, queue: [before.queue?.[0], before.queue?.[2]] });
  expect(result).not.toHaveProperty('queueHandoff');
  expect((await read()).queue).toEqual(result.queue);
  const receiptsAfter = await Promise.all(([[firstId, 'Keep first prompt'], [lastId, 'Keep last prompt']] as const)
    .map(([id, goal]) => host.request({ action: 'receipt', workspaceId, routeKey, id, goal })));
  expect(receiptsAfter.map(receipt => receipt.admission)).toEqual([receiptsBefore[0]?.admission, receiptsBefore[2]?.admission]);
  expect(await read()).not.toHaveProperty('handoffReceipt');
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['codex', 'antigravity'] as const)('suppresses only the confirmed %s handoff from the source inbox after restart', async sourceId => {
  const target: TeamHandoffTarget = { sourceId, sessionId: 'destination-session', threadId: 'destination-thread',
    ...(sourceId === 'antigravity' ? { model: 'selected-native-model' } : {}) };
  const { sessionId, threadId } = target;
  const goal = 'Move this reviewed prompt out of Team';
  const nativeItemId = 'native-confirmed-id';
  const nativeRow = { id: nativeItemId, text: goal, nonTextItems: 0 };
  const newRow = { ...nativeRow, id: 'a-different-native-id' };
  const status: ObservedCodexNativeQueueStatus = { sessionId, threadId, state: 'ready', items: [nativeRow, newRow] };
  const writer = vi.fn(async () => ({ outcome: 'confirmed' as const, nativeItemId }));
  const { host, create, read, request, file } = await setupOutbound(target, goal, writer, async () => status);
  const result = await host.request(request);
  expect(result.handoffReceipt).toEqual({ itemId: request.itemId, outcome: 'confirmed' });
  expect(result.queue).toEqual([]);
  expect(result.queueHandoff).toBeUndefined();
  const expectedProof = createHash('sha256').update(JSON.stringify([[sourceId, sessionId, threadId, nativeItemId], goal])).digest('hex');
  const persisted = readFileSync(file, 'utf8');
  expect(JSON.parse(persisted).forwardedSourceProofs).toEqual([expectedProof]);
  for (const privatePart of [goal, nativeItemId, sessionId, threadId, target.model].filter(Boolean)) expect(persisted).not.toContain(privatePart);
  expect(result).not.toHaveProperty('forwardedSourceProofs');
  expect(await read()).not.toHaveProperty('forwardedSourceProofs');
  host.close();

  const reopened = create();
  try {
    let current = await reopened.request({ action: 'read', workspaceId });
    expect(current).not.toHaveProperty('forwardedSourceProofs');
    expect(await reopened.request({ action: 'policy', workspaceId })).not.toHaveProperty('forwardedSourceProofs');
    const progress = reopened.sourceProgress(workspaceId, sourceId, status);
    expect(progress.teamProgress?.entries).toEqual([{ itemId: nativeItemId, state: 'forwarded' }]);
    expect(teamSourceInbox(sourceId, progress, current.queue!, current.runs, current).map(({ source }) => source.itemId)).toEqual([newRow.id]);
    expect(reopened.sourceProgress(workspaceId, sourceId, { ...status, threadId: 'other-thread' }).teamProgress?.entries).toEqual([]);
    expect(reopened.sourceProgress(workspaceId, sourceId, { ...status, sessionId: 'other-session' }).teamProgress?.entries).toEqual([]);
    expect(reopened.sourceProgress(workspaceId, 'claude-code', status).teamProgress?.entries).toEqual([]);
    expect(reopened.sourceProgress('different-workspace', sourceId, status)).not.toHaveProperty('teamProgress');

    const entry = (itemId: string, text = goal): TeamSourceImport => ({ id: randomUUID(), goal: text,
      source: { sourceId, sessionId, threadId, itemId } });
    const importEntries = (...entries: TeamSourceImport[]) => reopened.request({ action: 'importSourceQueue', workspaceId,
      revision: current.revision, routeKey: current.routeKey!, entries });
    await expect(importEntries(entry(nativeItemId), entry(newRow.id))).rejects.toThrow('Reviewed source inbox changed');
    const manual = entry(nativeItemId);
    const followed = await reopened.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, ...manual });
    expect(followed.admission?.state).toBe('accepted');
    expect(reopened.sourceProgress(workspaceId, sourceId, status).teamProgress?.entries).toEqual([{ itemId: nativeItemId, state: 'queued' }]);
    current = await reopened.request({ action: 'removeQueued', workspaceId, revision: followed.revision, itemId: manual.id });

    nativeRow.text = 'The native owner edited this prompt';
    expect(reopened.sourceProgress(workspaceId, sourceId, status).teamProgress?.entries).toEqual([]);
    const imported = await importEntries(entry(nativeItemId, nativeRow.text), entry(newRow.id));
    expect(imported.queue?.map(item => item.goal)).toEqual([nativeRow.text, goal]);
    expect(writer).toHaveBeenCalledTimes(1);
  } finally {
    reopened.close();
  }
});

async function setupNativeHandoffRecovery(sourceId: 'codex' | 'antigravity' = 'codex') {
  const source: TeamFeedSource = { sourceId, sessionId: 'recovery-session', threadId: 'recovery-thread' };
  const target: TeamHandoffTarget = { ...source, ...(sourceId === 'antigravity' ? { model: 'native-model' } : {}) };
  const goal = 'Review the release notes';
  const nativeItemId = 'delivered-native-id';
  const status: ObservedCodexNativeQueueStatus = {
    sessionId: source.sessionId, threadId: source.threadId, state: 'ready', goal: null, items: [],
    ...(sourceId === 'antigravity' ? { antigravityQueueComplete: true } : {}),
  };
  const readSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[7]>>().mockResolvedValue(status);
  const nativeReceipt = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[13]>>();
  const writer = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[11]>>();
  const env = await setupOutbound(target, goal, writer, readSource, nativeReceipt);
  const reservationAtSend = vi.fn<(stored: string, current: boolean) => void>();
  writer.mockImplementation(async (_workspaceId, _target, _goal, _revision, current) => {
    reservationAtSend(readFileSync(env.file, 'utf8'), current());
    throw new Error('Lost response after writing the native queue');
  });
  const delivered = { id: nativeItemId, text: goal, nonTextItems: 0 };
  return { ...env, source, target, goal, nativeItemId, status, delivered, readSource, nativeReceipt, writer, reservationAtSend };
}

it.each([['codex', 'read'], ['antigravity', 'refresh']] as const)(
  'recovers the verified %s queue handoff after restart on %s without resending', async (sourceId, action) => {
    const { host, create, ask, file, request, before, policy, source, target, status, delivered,
      nativeReceipt, writer, readSource, submit, reservationAtSend } = await setupNativeHandoffRecovery(sourceId);
    const follow = await host.request({ action: 'startSourceFeed', workspaceId, revision: before.revision,
      routeKey: before.routeKey!, source, mirror: true });
    const independent = randomUUID();
    await submit(follow.routeKey!, independent, 'Independent work');
    const waiting = await host.request({ action: 'read', workspaceId });
    const reserved = await host.request({ ...request, revision: waiting.revision });
    expect(reserved).toMatchObject({
      revision: waiting.revision + 1, queuePaused: true, queue: waiting.queue, runs: [],
      queueHandoff: { itemId: request.itemId, target }, queueHandoffRecovery: true,
      handoffReceipt: { itemId: request.itemId, outcome: 'unknown' },
    });
    const operationId = writer.mock.calls[0]?.[5];
    expect(operationId).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
    expect(writer.mock.calls[0]).toEqual([workspaceId, target, request.goal, request.sourceRevision, expect.any(Function), operationId]);
    expect(reservationAtSend).toHaveBeenCalledExactlyOnceWith(expect.any(String), true);
    expect(JSON.parse(reservationAtSend.mock.calls[0]![0])).toMatchObject({
      nativeMoveId: operationId, queueHandoff: { itemId: request.itemId, target }, queue: waiting.queue, runs: [],
    });
    expect(JSON.stringify(reserved)).not.toContain(operationId!);
    expect(JSON.stringify(await policy())).not.toContain(operationId!);
    expect(nativeReceipt).not.toHaveBeenCalled();
    host.close();

    const sameText = { ...delivered, id: 'independent-native-id' };
    const native = { ...status, items: [delivered, sameText] };
    readSource.mockResolvedValue(native);
    nativeReceipt.mockImplementation(async (_workspaceId, _target, _goal, _id, current) =>
      current() ? delivered.id : undefined);
    const reopened = create();
    try {
      const confirmed = await reopened.request({ action, workspaceId });
      expect(confirmed).toMatchObject({
        revision: reserved.revision + 1, queuePaused: true, runs: [],
        queue: waiting.queue!.filter(row => row.id === independent),
        handoffReceipt: { itemId: request.itemId, outcome: 'confirmed', recoveredFrom: sourceId },
      });
      expect(confirmed).not.toHaveProperty('queueHandoff');
      expect(confirmed).not.toHaveProperty('queueHandoffRecovery');
      expect(nativeReceipt.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [workspaceId, target, request.goal, operationId, expect.any(Function)]),
      );
      const persisted = readFileSync(file, 'utf8');
      expect(persisted).not.toContain(operationId!);
      expect(JSON.parse(persisted).forwardedSourceProofs).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/u)]);
      const progress = reopened.sourceProgress(workspaceId, sourceId, native);
      expect(progress.teamProgress?.entries).toEqual([{ itemId: delivered.id, state: 'forwarded' }]);
      expect(teamSourceInbox(sourceId, progress, confirmed.queue!, confirmed.runs, confirmed).map(row => row.source.itemId))
        .toEqual([sameText.id]);

      // The forwarded text can later change, but its original identity remains seen.
      readSource.mockResolvedValue({ ...native, items: [{ ...delivered, text: 'Edited in the native app' }, sameText] });
      vi.useFakeTimers();
      reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      const followed = await reopened.request({ action: 'read', workspaceId });
      expect(followed.queue?.map(row => [row.id === independent, row.goal, row.source?.itemId]))
        .toEqual([[true, 'Independent work', undefined], [false, sameText.text, sameText.id]]);
      expect(followed.queuePaused).toBe(true);
      expect(writer).toHaveBeenCalledTimes(1);
      expect(nativeReceipt).toHaveBeenCalledTimes(2);
      expect(ask).not.toHaveBeenCalled();
    } finally { reopened.close(); }
  },
);

it('settles a verified pending native handoff from the background watch without an inspector read', async () => {
  const { host, file, request, nativeReceipt, nativeItemId, writer, ask, read, policy } = await setupNativeHandoffRecovery('antigravity');
  try {
    const reserved = await host.request(request);
    nativeReceipt.mockResolvedValue(nativeItemId);
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    expect(persisted).toMatchObject({ revision: reserved.revision + 1, queuePaused: true, queue: [], runs: [] });
    expect(persisted).not.toHaveProperty('queueHandoff');
    expect(persisted).not.toHaveProperty('nativeMoveId');
    expect(nativeReceipt).toHaveBeenCalledTimes(2);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
    expect(await policy()).not.toHaveProperty('handoffReceipt');
    const confirmed = await read();
    expect(confirmed).not.toHaveProperty('queueHandoff');
    expect(confirmed.handoffReceipt).toEqual({ itemId: request.itemId, outcome: 'confirmed', recoveredFrom: 'antigravity' });
    expect(await read()).not.toHaveProperty('handoffReceipt');
  } finally { host.close(); }
});

it.each(['unavailable', 'different native row', 'lookup failure', 'invalid native ID'] as const)(
  'holds the Team handoff if recovered evidence is %s', async evidence => {
    const { host, file, request, nativeReceipt, nativeItemId, read, writer, ask } = await setupNativeHandoffRecovery();
    try {
      const reserved = await host.request(request);
      if (evidence === 'different native row') nativeReceipt.mockResolvedValueOnce(nativeItemId).mockResolvedValue('changed-native-id');
      else if (evidence === 'lookup failure') nativeReceipt.mockResolvedValueOnce(nativeItemId).mockRejectedValue(new Error('Owner closed'));
      else if (evidence === 'invalid native ID') nativeReceipt.mockResolvedValue('step-0');
      else nativeReceipt.mockResolvedValueOnce(nativeItemId).mockResolvedValue(undefined);
      const persisted = readFileSync(file, 'utf8');
      const current = await read();
      expect(current).toMatchObject({ revision: reserved.revision, queue: reserved.queue, queuePaused: true,
        queueHandoff: reserved.queueHandoff, queueHandoffRecovery: true });
      expect(current).not.toHaveProperty('handoffReceipt');
      expect(readFileSync(file, 'utf8')).toBe(persisted);
      expect(writer).toHaveBeenCalledTimes(1);
      expect(nativeReceipt).toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    } finally { host.close(); }
  },
);

it.each(['resolveQueuedHandoff', 'removeQueued'] as const)(
  'discards a delayed native receipt after %s and clears its operation ID', async action => {
    const { host, file, request, itemId, before, source, nativeReceipt, nativeItemId, writer, read, ask } =
      await setupNativeHandoffRecovery();
    const entered = deferredReply<() => boolean>();
    const delayed = deferredReply<string>();
    try {
      const feed = await host.request({ action: 'startSourceFeed', workspaceId, revision: before.revision, routeKey: before.routeKey!, source });
      const held = await host.request({ ...request, revision: feed.revision });
      nativeReceipt.mockImplementationOnce(async (_workspace, _target, _goal, _id, current) => {
        entered.resolve(current);
        return delayed.promise;
      }).mockResolvedValue(nativeItemId);
      const settling = read();
      const current = await entered.promise;
      expect(current()).toBe(true);
      const resolved = await host.request({ action, workspaceId, revision: held.revision, itemId });
      expect(current()).toBe(false);
      expect(resolved.queue).toEqual(action === 'removeQueued' ? [] : held.queue);
      expect(resolved).not.toHaveProperty('queueHandoff');
      expect(resolved.sourceFeeds).toEqual([]);
      delayed.resolve(nativeItemId);
      expect(await settling).toEqual(resolved);
      expect(await read()).toEqual(resolved);
      const persisted = JSON.parse(readFileSync(file, 'utf8'));
      expect(persisted).not.toHaveProperty('nativeMoveId');
      expect(persisted).not.toHaveProperty('forwardedSourceProofs');
      expect(writer).toHaveBeenCalledTimes(1);
      expect(ask).not.toHaveBeenCalled();
    } finally { delayed.resolve(nativeItemId); host.close(); }
  },
);

it('rejects a recovered handoff when the workspace changes during its second read', async () => {
  const { host, file, request, read, scope, nativeReceipt, nativeItemId, writer, ask } = await setupNativeHandoffRecovery();
  const entered = deferredReply<() => boolean>();
  const delayed = deferredReply<string>();
  try {
    const reserved = await host.request(request);
    const persisted = readFileSync(file, 'utf8');
    nativeReceipt.mockResolvedValueOnce(nativeItemId).mockImplementationOnce(async (_workspace, _target, _goal, _id, current) => {
      entered.resolve(current);
      return delayed.promise;
    });
    const settling = expect(read()).rejects.toThrow('Workspace changed');
    const current = await entered.promise;
    expect(current()).toBe(true);
    scope.mockReturnValue('replacement-scope');
    expect(current()).toBe(false);
    delayed.resolve(nativeItemId);
    await settling;
    scope.mockImplementation(id => id === workspaceId ? 'scope' : undefined);
    const after = await read();
    expect(after).toMatchObject({ revision: reserved.revision, queueHandoff: reserved.queueHandoff, queue: reserved.queue });
    expect(readFileSync(file, 'utf8')).toBe(persisted);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  } finally { delayed.resolve(nativeItemId); host.close(); }
});

it('rejects an invalid saved native handoff operation or a valid ID without its associated reservation', async () => {
  const { host, file, create, request, nativeReceipt } = await setupNativeHandoffRecovery();
  await host.request(request);
  host.close();
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  for (const corruption of [
    { nativeMoveId: 1 }, { nativeMoveId: 'invalid-operation-id' }, { queueHandoff: undefined },
    { queueHandoff: { ...saved.queueHandoff, target: { ...saved.queueHandoff.target, sourceId: 'claude-code' } } },
  ]) {
    writeFileSync(file, JSON.stringify({ ...saved, ...corruption }));
    const reopened = create();
    try { await expect(reopened.request({ action: 'read', workspaceId })).rejects.toThrow(); }
    finally { reopened.close(); }
  }
  expect(nativeReceipt).not.toHaveBeenCalled();
});

it.each([
  ['codex', 'resolveQueuedHandoff'], ['antigravity', 'removeQueued'], ['claude-code', 'resolveQueuedHandoff'],
] as const)('requires review only for the exact pending %s handoff until it is resolved', async (sourceId, resolution) => {
  const target: TeamHandoffTarget = { sourceId, sessionId: 'review-session', threadId: 'review-thread',
    ...(sourceId === 'antigravity' ? { model: 'native-model' } : {}) };
  const { sessionId, threadId } = target;
  const goal = 'Review uncertain native delivery';
  const nativeItemId = sourceId === 'claude-code' ? 'event-2' : 'review-native-id';
  const nativeGoalId = sourceId === 'antigravity' ? '1'.repeat(64) : undefined;
  const other = { id: 'unrelated-native-id', text: 'Unrelated native message', nonTextItems: 0 };
  const status: ObservedCodexNativeQueueStatus = { sessionId, threadId, state: 'ready',
    items: [{ id: nativeItemId, text: goal, nonTextItems: 0 }, other],
    goal: { status: 'active', objective: goal, ...(nativeGoalId ? { instanceId: nativeGoalId } : {}) } };
  const delivery = deferredReply<'unknown'>();
  const writer = vi.fn(async () => delivery.promise);
  const { host, create, request, read, itemId, file } = await setupOutbound(target, goal, writer, async () => status);
  const staged = host.request(request);
  const held = await read();
  expect(held.queueHandoff).toEqual({ itemId, target });
  const source = { sourceId, sessionId, threadId, itemId: nativeItemId };
  const follow = () => ({ id: randomUUID(), goal, source });
  await expect(host.request({ action: 'submit', workspaceId, routeKey: held.routeKey!, ...follow() })).resolves.toMatchObject({ admission: { state: 'rejected' } });
  await expect(host.request({ action: 'importSourceQueue', workspaceId, revision: held.revision, routeKey: held.routeKey!, entries: [follow()] }))
    .rejects.toThrow('Wait for the source operation to finish');
  delivery.resolve('unknown');
  expect((await staged).handoffReceipt?.outcome).toBe('unknown');
  host.close();

  const reopened = create();
  try {
    const before = await reopened.request({ action: 'read', workspaceId });
    expect(before.queueHandoff).toEqual({ itemId, target });
    const progress = reopened.sourceProgress(workspaceId, sourceId, status);
    expect(progress.teamProgress?.entries).toEqual([{ itemId: nativeItemId, state: 'review' }]);
    expect(reopened.sourceProgress(workspaceId, sourceId, { ...status, threadId: 'other-thread' }).teamProgress?.entries).toEqual([]);
    expect(reopened.sourceProgress(workspaceId, sourceId, { ...status, sessionId: 'other-session' }).teamProgress?.entries).toEqual([]);
    expect(reopened.sourceProgress(workspaceId, sourceId === 'codex' ? 'claude-code' : 'codex', status).teamProgress?.entries).toEqual([]);
    const eligible = teamSourceInbox(sourceId, progress, before.queue!, before.runs, before);
    expect(eligible.map(({ source, goal }) => [source.itemId, goal])).toEqual([[undefined, goal], [other.id, other.text]]);
    const importEntries = (entries: TeamSourceImport[]) => reopened.request({ action: 'importSourceQueue', workspaceId,
      revision: before.revision, routeKey: before.routeKey!, entries });
    await expect(importEntries([follow()])).rejects.toThrow('Reviewed source inbox changed');
    await expect(reopened.request({ action: 'submit', workspaceId, routeKey: before.routeKey!, ...follow() }))
      .resolves.toMatchObject({ admission: { state: 'rejected' } });
    const imported = await importEntries(eligible.map(entry => ({ ...entry, id: randomUUID() })));
    expect(imported.queue?.map(item => item.goal)).toEqual([goal, goal, other.text]);

    await reopened.request({ action: resolution, workspaceId, revision: imported.revision, itemId });
    expect(reopened.sourceProgress(workspaceId, sourceId, status).teamProgress?.entries)
      .toEqual([{ state: 'queued' }, { itemId: other.id, state: 'queued' }]);
    await expect(reopened.request({ action: 'submit', workspaceId, routeKey: before.routeKey!, ...follow() }))
      .resolves.toMatchObject({ admission: { state: 'accepted' } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('forwardedSourceProofs');
    expect(writer).toHaveBeenCalledTimes(1);
  } finally {
    reopened.close();
  }
});

it.each([
  ['antigravity', 'queuedMessages-1'], ['antigravity', 'queuedUserInputs-2'], ['antigravity', 'step-3'],
  ['claude-code', 'valid-opaque-id'], ['codex', 'step-0'], ['codex', 'event-1'], ['codex', ''], ['codex', 'bad\u0007id'],
  ['codex', ' trailing '], ['codex', 'l'.repeat(257)],
] as const)('keeps the handoff held for an unusable %s receipt identity', async (sourceId, nativeItemId) => {
  const target: TeamHandoffTarget = { sourceId, sessionId: 'held-session', threadId: 'held-thread',
    ...(sourceId === 'antigravity' ? { model: 'native-model' } : {}) };
  const { host, before, request, file } = await setupOutbound(target, 'Keep this pending review',
    async () => ({ outcome: 'confirmed', nativeItemId }));
  const result = await host.request(request);
  expect(result.handoffReceipt).toEqual({ itemId: request.itemId, outcome: 'unknown' });
  expect(result.queue).toEqual(before.queue);
  expect(result.queueHandoff).toEqual({ itemId: request.itemId, target });
  expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('forwardedSourceProofs');
  host.close();
});

it('bounds forwarded source proofs, keeps them distinct and rejects invalid saved receipts', async () => {
  const target: TeamHandoffTarget = { sourceId: 'codex', sessionId: 'bounded-session', threadId: 'bounded-thread' };
  const goal = 'Move a prompt once';
  const writer = vi.fn(async () => ({ outcome: 'confirmed' as const, nativeItemId: 'confirmed-native-id' }));
  const { host, create, file, request } = await setupOutbound(target, goal, writer);
  host.close();
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const full = Array.from({ length: 128 }, (_, index) => index.toString(16).padStart(64, '0'));
  for (const invalidProofs of [null, 'not-an-array', [...full, 'f'.repeat(64)], [full[0], full[0]], ['wrong']]) {
    writeFileSync(file, JSON.stringify({ ...saved, forwardedSourceProofs: invalidProofs }));
    const invalid = create();
    await expect(invalid.request({ action: 'read', workspaceId })).rejects.toThrow('Invalid forwarded source receipts');
    invalid.close();
  }
  writeFileSync(file, JSON.stringify({ ...saved, forwardedSourceProofs: full }));
  const reopened = create();
  try {
    const first = await reopened.request(request);
    expect(first.queue).toEqual([]);
    const stored = JSON.parse(readFileSync(file, 'utf8')).forwardedSourceProofs;
    expect(stored).toEqual([...full.slice(1), expect.stringMatching(/^[a-f0-9]{64}$/)]);
    const next = await reopened.request({ action: 'enqueue', workspaceId, revision: first.revision, goal });
    await reopened.request({ ...request, revision: next.revision, itemId: next.queue![0]!.id });
    expect(JSON.parse(readFileSync(file, 'utf8')).forwardedSourceProofs).toEqual(stored);
  } finally {
    reopened.close();
  }
});

it.each(['changed', 'unknown'] as const)('keeps the exact queued prompt after a %s handoff and never retries it', async outcome => {
  const target: TeamHandoffTarget = { sourceId: 'codex', sessionId: 'handoff-codex', threadId: 'handoff-thread' };
  const nativeHandoff = vi.fn(async () => outcome);
  const { host, create, ask, policy, read } = await setup(false, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, nativeHandoff);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Leave this prompt intact' });
  const before = await read();
  const result = await host.request({ action: 'handoffQueued', workspaceId, revision: before.revision, itemId: id, target,
    sourceRevision: 'b'.repeat(64), goal: 'Leave this prompt intact' });
  expect(result.handoffReceipt).toEqual({ itemId: id, outcome });
  expect(result.queue).toEqual(before.queue);
  expect(result.queuePaused).toBe(true);
  expect(nativeHandoff).toHaveBeenCalledTimes(1);
  if (outcome === 'changed') {
    expect(result.revision).toBe(before.revision + 2);
    expect(result).not.toHaveProperty('queueHandoff');
    expect(await read()).not.toHaveProperty('queueHandoff');
  } else {
    expect(result.revision).toBe(before.revision + 1);
    expect(result.queueHandoff).toEqual({ itemId: id, target });
    expect(await read()).not.toHaveProperty('handoffReceipt');
    host.close();
    const reopened = create();
    const recovered = await reopened.request({ action: 'read', workspaceId });
    expect(recovered).toMatchObject({ queueHandoff: { itemId: id, target }, queue: before.queue, queuePaused: true });
    expect(recovered).not.toHaveProperty('handoffReceipt');
    await expect(reopened.request({ action: 'resumeQueue', workspaceId, revision: result.revision })).rejects.toThrow();
    await expect(reopened.request({ action: 'resolveQueuedHandoff', workspaceId, revision: result.revision - 1, itemId: id })).rejects.toThrow();
    await expect(reopened.request({ action: 'resolveQueuedHandoff', workspaceId, revision: result.revision,
      itemId: 'not-a-queued-id' })).rejects.toThrow();
    await expect(reopened.request({ action: 'resolveQueuedHandoff', workspaceId, revision: result.revision, itemId: id,
      extra: true } as ObserveTeamRequest)).rejects.toThrow();
    const resolved = await reopened.request({ action: 'resolveQueuedHandoff', workspaceId, revision: result.revision, itemId: id });
    expect(resolved).toMatchObject({ revision: result.revision + 1, queuePaused: true, queue: before.queue });
    expect(resolved).not.toHaveProperty('queueHandoff');
    expect(resolved).not.toHaveProperty('handoffReceipt');
    expect(nativeHandoff).toHaveBeenCalledTimes(1);
    reopened.close();
  }
  expect(ask).not.toHaveBeenCalled();
  if (outcome === 'changed') host.close();
});

it('advertises no queue handoff capability and rejects handoff requests without a native writer', async () => {
  const { host, ask, policy, read } = await setup();
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'No native handoff writer' });
  const before = await read();
  expect(before).not.toHaveProperty('queueHandoffEnabled');
  await expect(host.request({ action: 'handoffQueued', workspaceId, revision: before.revision, itemId: id,
    target: { sourceId: 'codex', sessionId: 'session', threadId: 'thread' }, sourceRevision: 'e'.repeat(64),
    goal: 'No native handoff writer' })).rejects.toThrow();
  expect((await read()).queue).toEqual(before.queue);
  expect((await read()).revision).toBe(before.revision);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it('rejects malformed, stale, changed-text and unsupported queued handoffs before native write', async () => {
  const target: TeamHandoffTarget = { sourceId: 'codex', sessionId: 'handoff-invalid', threadId: 'handoff-thread' };
  const nativeHandoff = vi.fn(async () => 'confirmed' as const);
  const { host, ask, policy, read } = await setup(false, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, nativeHandoff);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Approved prompt text' });
  const before = await read();
  const request = { action: 'handoffQueued', workspaceId, revision: before.revision, itemId: id, target,
    sourceRevision: 'c'.repeat(64), goal: 'Approved prompt text' } as const;
  await expect(host.request({ ...request, goal: 'Altered prompt text' })).rejects.toThrow();
  await expect(host.request({ ...request, sourceRevision: 'C'.repeat(64) })).rejects.toThrow();
  await expect(host.request({ ...request, revision: before.revision - 1 })).rejects.toThrow();
  await expect(host.request({ ...request, target: { ...target, model: 'unexpected' } })).rejects.toThrow();
  await expect(host.request({ ...request, target: { sourceId: 'antigravity', sessionId: 's', threadId: 't' } })).rejects.toThrow();
  await expect(host.request({ ...request, extra: true } as ObserveTeamRequest)).rejects.toThrow();
  expect(nativeHandoff).not.toHaveBeenCalled();
  expect((await read()).revision).toBe(before.revision);
  expect((await read()).queue).toEqual(before.queue);
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

it.each(['confirmed', 'keep', 'remove', 'scope'] as const)('checks a late Claude receipt across restart and respects %s', async decision => {
  const target: TeamHandoffTarget = { sourceId: 'claude-code', sessionId: 'watched', threadId: 'thread' };
  const write = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[11]>>(async () => 'unknown');
  const proof = deferredReply<boolean>();
  const check = vi.fn(async () => proof.promise).mockResolvedValueOnce(false);
  const env = await setup(false, undefined, undefined, undefined, undefined, undefined, undefined, undefined, write, check);
  const initial = await env.policy();
  await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const itemId = randomUUID(), goal = 'Move this once';
  await env.submit(initial.routeKey!, itemId, goal);
  await env.submit(initial.routeKey!, randomUUID(), 'Stay paused');
  const before = await env.read();
  const held = await env.host.request({ action: 'handoffQueued', workspaceId, revision: before.revision, itemId,
    target, goal, sourceRevision: 'a'.repeat(64) });
  const operationId = write.mock.calls[0]?.[5];
  expect(operationId).toMatch(/^[a-f0-9-]{36}$/);
  expect(JSON.stringify(held)).not.toContain(operationId);
  expect(held.queueHandoff).toEqual({ itemId, target });
  env.host.close();
  const reopened = env.create();
  const read = () => reopened.request({ action: 'read', workspaceId });
  expect((await read()).queueHandoff).toEqual(held.queueHandoff);
  expect(check).toHaveBeenCalledWith(workspaceId, target, goal, operationId);
  const pending = read();
  expect(check).toHaveBeenCalledTimes(2);
  if (decision === 'keep' || decision === 'remove') {
    await reopened.request({ action: decision === 'keep' ? 'resolveQueuedHandoff' : 'removeQueued',
      workspaceId, itemId, revision: held.revision });
  }
  if (decision === 'scope') env.scope.mockReturnValue('changed');
  proof.resolve(true);
  if (decision === 'scope') await expect(pending).rejects.toThrow();
  else {
    const result = await pending;
    expect(result.queueHandoff).toBeUndefined();
    expect(result.queuePaused).toBe(true);
    expect(result.queue).toEqual(decision === 'keep' ? before.queue : before.queue!.slice(1));
    expect(result.handoffReceipt).toEqual(decision === 'confirmed' ? { itemId, outcome: 'confirmed' } : undefined);
    expect((await read()).handoffReceipt).toBeUndefined();
    expect(check).toHaveBeenCalledTimes(2);
  }
  expect(write).toHaveBeenCalledTimes(1);
  expect(env.ask).not.toHaveBeenCalled();
  reopened.close();
});

it('does not expose a stale handoff result after workspace scope changes during native delivery', async () => {
  const target: TeamHandoffTarget = { sourceId: 'codex', sessionId: 'handoff-scope', threadId: 'handoff-thread' };
  const pending = deferredReply<{ outcome: 'confirmed'; nativeItemId: string }>();
  const nativeHandoff = vi.fn(async () => pending.promise);
  const { host, scope, policy, read, dataRoot } = await setup(false, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, nativeHandoff);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal: 'Scope race prompt' });
  const before = await read();
  const delivery = host.request({ action: 'handoffQueued', workspaceId, revision: before.revision, itemId: id, target,
    sourceRevision: 'd'.repeat(64), goal: 'Scope race prompt' });
  await vi.waitFor(async () => expect((await read()).queueHandoff).toEqual({ itemId: id, target }));
  scope.mockReturnValue(undefined);
  pending.resolve({ outcome: 'confirmed', nativeItemId: 'stale-native-id' });
  await expect(delivery).rejects.toThrow();
  scope.mockImplementation((value: string) => value === workspaceId ? 'scope' : undefined);
  expect(await read()).toMatchObject({ queuePaused: true, queueHandoff: { itemId: id, target }, queue: before.queue });
  expect(JSON.parse(readFileSync(path.join(dataRoot, readdirSync(dataRoot)[0]!), 'utf8'))).not.toHaveProperty('forwardedSourceProofs');
  host.close();
});

it('keeps a manual stop as the final status while a linked CLI call is active', async () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-f', threadId: 'thread-f' };
  let sourceIsCurrent = true;
  const validateSource = vi.fn(async () => sourceIsCurrent);
  const { host, ask, policy, read } = await setup(false, undefined, validateSource);
  const current = await policy();
  ask.mockImplementationOnce((_target, _prompt, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('CLI call aborted')), { once: true });
  }));
  const id = randomUUID();
  await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id, goal: 'Stopped source call', source });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  sourceIsCurrent = false;
  await host.request({ action: 'stop', workspaceId, runId: id });
  await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'stopped' }));
  host.close();
});

it('keeps the host busy from admission through discovery and the handoff to the next goal', async () => {
  const idle = vi.fn();
  const { host, ask, discover, policy, submit } = await setup(false, idle);
  idle.mockClear();
  const first = deferredReply(), second = deferredReply();
  const initial = deferredReply<TeamRuntime[]>(), handoff = deferredReply<TeamRuntime[]>();
  const { routeKey } = await policy();
  discover.mockReturnValueOnce(initial.promise);
  ask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  try {
    const id = randomUUID();
    await submit(routeKey!, id, 'First');
    expect(host.isBusy).toBe(true);
    const proof = await host.request({ action: 'receipt', workspaceId, routeKey: routeKey!, id, goal: 'First' });
    expect(proof.admission?.state).toBe('accepted');
    expect(ask).not.toHaveBeenCalled();
    initial.resolve(inventory);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await submit(routeKey!, randomUUID(), 'Second');
    const probes = discover.mock.calls.length;
    discover.mockReturnValueOnce(handoff.promise);
    first.resolve(final);
    await vi.waitFor(() => expect(discover.mock.calls.length).toBeGreaterThan(probes));
    expect(host.isBusy).toBe(true);
    expect(idle).not.toHaveBeenCalled();
    handoff.resolve(inventory);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(host.isBusy).toBe(true);
    expect(idle).not.toHaveBeenCalled();
    second.resolve(final);
    await vi.waitFor(() => expect(host.isBusy).toBe(false));
    expect(idle).toHaveBeenCalledTimes(1);
  } finally {
    host.close();
    initial.resolve(inventory);
    handoff.resolve(inventory);
    first.resolve(final);
    second.resolve(final);
  }
});

it('keeps an Antigravity receipt tied to its original goal after an identical restart', async () => {
  const source: TeamSourceLink = { sourceId: 'antigravity', sessionId: 'observed', threadId: 'current', goalId: 'a'.repeat(64) };
  const { host, policy, ask } = await setup(false, undefined, async () => true);
  const current = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: current.revision });
  const request = { workspaceId, routeKey: current.routeKey!, id: randomUUID(), goal: 'Review this source', source };
  expect((await host.request({ action: 'submit', ...request })).admission?.state).toBe('accepted');
  expect((await host.request({ action: 'receipt', ...request })).admission?.source).toEqual(source);
  for (const candidate of [{ ...source, goalId: 'b'.repeat(64) }, { ...source, goalId: undefined, itemId: source.goalId }]) {
    expect(await host.request({ action: 'receipt', ...request, source: candidate })).not.toHaveProperty('admission');
  }
  expect(ask).not.toHaveBeenCalled();
  host.close();
});

function queuedNativeGoal(sourceId: TeamSourceLink['sourceId'], name: string) {
  const source: TeamSourceLink = {
    sourceId, sessionId: `session-${name}`, threadId: `thread-${name}`,
    ...(sourceId === 'codex' ? { codexCreatedAt: 1_700_000_501 }
      : { goalId: sourceId === 'claude-code' ? randomUUID() : 'a'.repeat(64) }),
  };
  const goal = `Review ${name} privately`;
  const status = (nativeState: NonNullable<ObservedCodexNativeQueueStatus['goal']>['status']) =>
    sourceId === 'codex' ? codexGoalStatus(source.sessionId, source.threadId, goal, nativeState, source.codexCreatedAt)
      : linkedGoalStatus(source, goal, nativeState);
  return { id: randomUUID(), source, goal, status };
}

it.each([
  ['codex', 'complete'], ['claude-code', 'complete'], ['antigravity', 'complete'], ['antigravity', 'cancelled'],
] as const)('settles a queued %s goal with an exact native %s outcome while keeping the empty queue paused', async (sourceId, outcome) => {
  const { id, source, goal, status } = queuedNativeGoal(sourceId, 'confirmed native goal');
  const unrelatedText = 'Unrelated native prompt';
  const readSource = vi.fn(async () => ({ ...status(outcome),
    items: [{ id: 'unrelated', text: unrelatedText, nonTextItems: 0 }] }));
  const validateSource = vi.fn(async () => true);
  const editSource = vi.fn();
  const controlSource = vi.fn();
  const withdrawSource = vi.fn();
  const syncCodexOrder = vi.fn();
  const handoffSource = vi.fn();
  const { host, create, ask, discover, read, policy } = await setup(false, undefined, validateSource,
    editSource, readSource, controlSource, withdrawSource, syncCodexOrder, handoffSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const submission = { workspaceId, routeKey: initial.routeKey!, id, source, goal };
  await host.request({ action: 'submit', ...submission });
  const before = await read();
  expect(before).toMatchObject({ queueGoalSettlement: true, queue: [{ id, goal, source }] });
  const request = { action: 'settleQueuedGoal', workspaceId, revision: before.revision, itemId: id, outcome } as const;
  const probes = discover.mock.calls.length;
  const earliest = Date.now();
  const settled = await host.request(request);
  const closure = settled.sourceClosures?.[0];
  expect(settled).toMatchObject({ revision: before.revision + 1, queue: [], queuePaused: true, runs: [] });
  expect(settled.sourceClosures).toEqual([{ itemId: id, source, goal, outcome, observedAt: expect.any(Number) }]);
  expect(settled).not.toHaveProperty('admissionProofs');
  expect(JSON.stringify(settled)).not.toContain(unrelatedText);
  expect(closure?.observedAt).toBeGreaterThanOrEqual(earliest);
  expect(closure?.observedAt).toBeLessThanOrEqual(Date.now());
  expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
  await expect(host.request(request)).rejects.toThrow('Team changed');
  await expect(host.request({ action: 'inspectQueuedSource', workspaceId, revision: before.revision, itemId: id }))
    .rejects.toThrow('Team changed');
  expect(readSource).toHaveBeenCalledTimes(1);
  expect(discover).toHaveBeenCalledTimes(probes);
  for (const operation of [ask, editSource, controlSource, withdrawSource, syncCodexOrder, handoffSource]) {
    expect(operation).not.toHaveBeenCalled();
  }
  expect(JSON.stringify(await policy())).not.toContain(goal);
  expect(await policy()).not.toHaveProperty('sourceClosures');
  const receipt = await host.request({ action: 'receipt', ...submission });
  expect(receipt).toMatchObject({ runs: [], activity: { paused: true, queued: 0 },
    admission: { id, state: 'accepted', verifiedRoute: initial.routeKey, source } });
  expect(receipt).not.toHaveProperty('sourceClosures');
  await expect(host.request({ action: 'submit', ...submission })).rejects.toThrow('Check the original submission');
  host.close();

  const reopened = create();
  try {
    expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({ queuePaused: true, queue: [], runs: [],
      revision: settled.revision, sourceClosures: [closure] });
    expect((await reopened.request({ action: 'receipt', ...submission })).admission).toEqual(receipt.admission);
  } finally { reopened.close(); }
});

it('settles a middle slot and forces a hold while an unrelated consultation finishes', async () => {
  const { id, source, goal, status } = queuedNativeGoal('codex', 'middle source');
  const readSource = vi.fn(async () => status('complete'));
  const { host, ask, read, policy, submit } = await setup(false, undefined, async () => true, undefined, readSource);
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise);
  const { routeKey } = await policy();
  const runningId = randomUUID(), headId = randomUUID(), tailId = randomUUID();
  try {
    await submit(routeKey!, runningId, 'Unrelated active consultation');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await submit(routeKey!, headId, 'Waiting head');
    await host.request({ action: 'submit', workspaceId, routeKey: routeKey!, id, goal, source });
    await submit(routeKey!, tailId, 'Waiting tail');
    const before = await read();
    expect(before.queuePaused).toBe(false);
    const settled = await host.request({ action: 'settleQueuedGoal', workspaceId, revision: before.revision, itemId: id, outcome: 'complete' });
    expect(settled).toMatchObject({ queuePaused: true, runs: [{ id: runningId, status: 'running' }] });
    expect(settled.queue).toEqual([before.queue![0], before.queue![2]]);
    expect(ask.mock.calls[0]![2].aborted).toBe(false);
    first.resolve(final);
    await vi.waitFor(() => expect(host.isBusy).toBe(false));
    expect(await read()).toMatchObject({ queuePaused: true, runs: [{ id: runningId, status: 'completed' }],
      queue: [{ id: headId }, { id: tailId }], sourceClosures: [{ itemId: id, outcome: 'complete' }] });
    expect(ask).toHaveBeenCalledTimes(1);
  } finally { host.close(); first.resolve(final); }
});

it('keeps the five newest observed native closures separate from consultation history across restart', async () => {
  const items = Array.from({ length: 7 }, (_, index) => queuedNativeGoal('codex', `retained closure ${index}`));
  const readSource = vi.fn(async (_workspace: string, source: TeamSourceLink) =>
    items.find(item => item.source.sessionId === source.sessionId)?.status('complete'));
  const { host, create, read, policy, ask } = await setup(false, undefined, async () => true, undefined, readSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  for (const { id, source, goal } of items) await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, source, goal });
  let state = await read();
  for (const { id } of items) {
    state = await host.request({ action: 'settleQueuedGoal', workspaceId, revision: state.revision, itemId: id, outcome: 'complete' });
  }
  expect(state.runs).toEqual([]);
  expect(state.sourceClosures?.map(closure => closure.itemId)).toEqual(items.slice(-5).reverse().map(item => item.id));
  host.close();
  const reopened = create();
  try {
    expect((await reopened.request({ action: 'read', workspaceId })).sourceClosures).toEqual(state.sourceClosures);
    const { id, source, goal } = items[0]!;
    expect((await reopened.request({ action: 'receipt', workspaceId, routeKey: initial.routeKey!, id, source, goal })).admission)
      .toEqual({ id, state: 'accepted', source, verifiedRoute: initial.routeKey });
    expect(ask).not.toHaveBeenCalled();
  } finally { reopened.close(); }
});

it('refuses unproven queued closures and leaves their original reviews and queue intact', async () => {
  const { id, source, goal, status } = queuedNativeGoal('codex', 'ambiguous native state');
  const terminal = status('complete');
  const readSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[7]>>();
  const { host, read, policy, ask } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, source, goal });
    const before = await read();
    const request = { action: 'settleQueuedGoal', workspaceId, revision: before.revision, itemId: id, outcome: 'complete' } as const;
    const rejectsWithoutChangingQueue = async (input: ObserveTeamRequest = request) => {
      await expect(host.request(input)).rejects.toThrow();
      expect(await read()).toEqual(before);
    };
    await rejectsWithoutChangingQueue({ ...request, itemId: 'invalid-id' });
    await rejectsWithoutChangingQueue({ ...request, itemId: randomUUID() });
    await rejectsWithoutChangingQueue({ ...request, outcome: 'blocked' } as unknown as ObserveTeamRequest);
    await rejectsWithoutChangingQueue({ ...request, goal: 'Forged evidence' } as unknown as ObserveTeamRequest);
    expect(readSource).not.toHaveBeenCalled();
    for (const evidence of [undefined, { ...terminal, goal: undefined }, { ...terminal, sessionId: 'replacement-session' },
      { ...terminal, threadId: 'replacement-thread' }, { ...terminal, state: 'unavailable' } as const,
      { ...terminal, goal: { ...terminal.goal!, codexCreatedAt: undefined } },
      { ...terminal, goal: { ...terminal.goal!, codexCreatedAt: source.codexCreatedAt! + 1 } },
      { ...terminal, goal: { ...terminal.goal!, objective: 'Different objective' } },
      { ...terminal, goal: { ...terminal.goal!, truncated: true } }, status('active'), status('blocked'), status('cancelled')]) {
      readSource.mockResolvedValueOnce(evidence);
      await rejectsWithoutChangingQueue();
    }
    readSource.mockRejectedValueOnce(new Error('Synthetic source read failure'));
    await rejectsWithoutChangingQueue();
    readSource.mockResolvedValueOnce(terminal);
    await rejectsWithoutChangingQueue({ ...request, outcome: 'cancelled' });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each(['codex', 'claude-code'] as const)('requires an admitted native identity before settling a legacy %s link', async sourceId => {
  const { id, source, goal, status } = queuedNativeGoal(sourceId, 'legacy goal');
  const readSource = vi.fn(async () => status('complete'));
  const { host, read, policy, ask } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const { revision, routeKey } = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision });
    const { codexCreatedAt: _createdAt, goalId: _goalId, ...legacy } = source;
    await host.request({ action: 'submit', workspaceId, routeKey: routeKey!, id, source: legacy, goal });
    const before = await read();
    expect(before.queue).toMatchObject([{ id, goal, source: legacy }]);
    await expect(host.request({ action: 'settleQueuedGoal', workspaceId, revision: before.revision, itemId: id, outcome: 'complete' }))
      .rejects.toThrow();
    expect(await read()).toEqual(before);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each(['state', 'scope'] as const)('checks the live Team %s after an explicit settlement source read resolves', async changed => {
  const { id, source, goal, status } = queuedNativeGoal('claude-code', 'concurrent review');
  const pendingRead = deferredReply<ObservedCodexNativeQueueStatus>();
  const readSource = vi.fn(async () => pendingRead.promise);
  const { host, read, policy, scope, ask, submit } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, source, goal });
    const before = await read();
    const pending = host.request({ action: 'settleQueuedGoal', workspaceId, revision: before.revision, itemId: id, outcome: 'complete' });
    const refused = expect(pending).rejects.toThrow(changed === 'state' ? 'Team changed' : 'Workspace changed');
    await vi.waitFor(() => expect(readSource).toHaveBeenCalledTimes(1));
    const followerId = randomUUID();
    if (changed === 'state') await submit(initial.routeKey!, followerId, 'Concurrent follower');
    else scope.mockReturnValue('replacement-scope');
    pendingRead.resolve(status('complete'));
    await refused;
    scope.mockReturnValue('scope');
    const after = await read();
    expect(after.queue?.map(item => item.id)).toEqual(changed === 'state' ? [id, followerId] : [id]);
    expect(after.sourceClosures ?? []).toEqual([]);
    expect(after.runs).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); pendingRead.resolve(status('complete')); }
});

it.each(['resume', 'drain'] as const)('settles a terminal head on %s and waits for explicit resume of its follower', async mode => {
  const { id, source, goal, status } = queuedNativeGoal('antigravity', `terminal ${mode}`);
  let native = status('active');
  const readSource = vi.fn(async () => native);
  const { host, read, policy, ask, submit } = await setup(false, undefined,
    async (_workspace, _source, text) => native.goal?.status === 'active' && text === goal, undefined, readSource);
  const first = deferredReply();
  const runningId = randomUUID(), followerId = randomUUID();
  const { revision, routeKey } = await policy();
  try {
    if (mode === 'resume') await host.request({ action: 'pauseQueue', workspaceId, revision });
    else {
      ask.mockReturnValueOnce(first.promise);
      await submit(routeKey!, runningId, 'Prior consultation');
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    }
    await host.request({ action: 'submit', workspaceId, routeKey: routeKey!, id, source, goal });
    await submit(routeKey!, followerId, 'Wait for the operator');
    const before = await read();
    native = status(mode === 'resume' ? 'complete' : 'cancelled');
    if (mode === 'resume') await host.request({ action: 'resumeQueue', workspaceId, revision: before.revision });
    else first.resolve(final);
    await vi.waitFor(() => expect(host.isBusy).toBe(false));
    const held = await read();
    expect(held).toMatchObject({ queuePaused: true, queue: [{ id: followerId }], sourceClosures: [{ itemId: id, source, goal,
      outcome: native.goal?.status }] });
    expect(held.runs.map(run => [run.id, run.status])).toEqual(mode === 'resume' ? [] : [[runningId, 'completed']]);
    expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
    expect(ask).toHaveBeenCalledTimes(mode === 'resume' ? 0 : 1);
    ask.mockResolvedValue(final);
    await host.request({ action: 'resumeQueue', workspaceId, revision: held.revision });
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id: followerId, status: 'completed' }));
  } finally { host.close(); first.resolve(final); }
});

it('holds native closure when the saved Team no longer retains the approved recipients', async () => {
  const { id, source, goal, status } = queuedNativeGoal('codex', 'original recipients');
  const readSource = vi.fn(async () => status('complete'));
  const { host, read, policy, ask, save } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const { revision, routeKey } = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision });
    await host.request({ action: 'submit', workspaceId, routeKey: routeKey!, id, source, goal });
    const before = await read();
    const updated = await save(before.revision, { supervisor: agy, workers: [codex] });
    await expect(host.request({ action: 'settleQueuedGoal', workspaceId, revision: updated.revision, itemId: id, outcome: 'complete' }))
      .rejects.toThrow();
    const held = await host.request({ action: 'resumeQueue', workspaceId, revision: updated.revision });
    expect(held).toMatchObject({ queuePaused: true, queue: before.queue, runs: [] });
    expect(held.sourceClosures ?? []).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('does not use terminal evidence for a queue head reordered during automatic drain', async () => {
  const { id, source, goal, status } = queuedNativeGoal('codex', 'reordered drain head');
  const pendingRead = deferredReply<ObservedCodexNativeQueueStatus>();
  const readSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[7]>>()
    .mockReturnValueOnce(pendingRead.promise).mockResolvedValue(undefined);
  let active = true;
  const { host, read, policy, ask, submit } = await setup(false, undefined, async () => active, undefined, readSource);
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise).mockResolvedValue(final);
  const { routeKey } = await policy();
  const runningId = randomUUID(), followerId = randomUUID();
  try {
    await submit(routeKey!, runningId, 'Prior consultation before reorder');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await host.request({ action: 'submit', workspaceId, routeKey: routeKey!, id, source, goal });
    await submit(routeKey!, followerId, 'Next after reorder');
    active = false;
    first.resolve(final);
    await vi.waitFor(() => expect(readSource).toHaveBeenCalledTimes(1));
    const before = await read();
    await host.request({ action: 'reorderQueued', workspaceId, revision: before.revision, itemIds: [followerId, id] });
    pendingRead.resolve(status('complete'));
    await vi.waitFor(() => expect(host.isBusy).toBe(false));
    const after = await read();
    expect(after).toMatchObject({ queuePaused: true, queue: [{ id, source }],
      runs: [{ id: followerId, status: 'completed' }, { id: runningId, status: 'completed' }] });
    expect(after.sourceClosures ?? []).toEqual([]);
    expect(ask).toHaveBeenCalledTimes(2);
  } finally { host.close(); first.resolve(final); pendingRead.resolve(status('complete')); }
});

async function setupPromptHold(sourceId: TeamSourceLink['sourceId'] = 'codex') {
  const sessionId = 'prompt-hold-session', threadId = 'prompt-hold-thread';
  const source = { sourceId, sessionId, threadId, itemId: 'missing-prompt' } satisfies TeamSourceLink;
  const itemId = randomUUID();
  const goal = 'Keep the original reviewed prompt';
  const unrelated = { id: 'neighbor', text: 'Unrelated native text', nonTextItems: 0 };
  const missing: ObservedCodexNativeQueueStatus = { sessionId, threadId, state: 'ready', items: [unrelated],
    ...(sourceId === 'antigravity' ? { antigravityQueueComplete: true } : {}) };
  const row = { id: source.itemId, text: goal, nonTextItems: 0 };
  const exact = { ...missing, items: [unrelated, row] };
  const readSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[7]>>().mockResolvedValue(missing);
  const editSource = vi.fn();
  const controlSource = vi.fn();
  const withdrawSource = vi.fn();
  const syncCodexOrder = vi.fn();
  const handoffSource = vi.fn();
  const nativeWrites = [editSource, controlSource, withdrawSource, syncCodexOrder, handoffSource];
  const env = await setup(false, undefined, async () => true, editSource, readSource, controlSource,
    withdrawSource, syncCodexOrder, handoffSource);
  const { revision, routeKey } = await env.policy();
  await env.host.request({ action: 'pauseQueue', workspaceId, revision });
  await env.submit(routeKey!, randomUUID(), 'Earlier Team prompt');
  await env.host.request({ action: 'submit', workspaceId, routeKey: routeKey!, id: itemId, goal, source });
  await env.submit(routeKey!, randomUUID(), 'Later Team prompt');
  const before = await env.read();
  return { ...env, before, itemId, goal, source, readSource, nativeWrites, withdrawSource, handoffSource, row, exact, missing };
}

it.each(['codex', 'claude-code', 'antigravity'] as const)('holds and restores the exact reviewed %s prompt across restart', async sourceId => {
  const { host, create, ask, before, itemId, goal, source, exact, missing, dataRoot, nativeWrites, readSource } = await setupPromptHold(sourceId);
  const request = { workspaceId, revision: before.revision, itemId };
  expect(before.queuePromptSync).toBe(true);
  const evidence = await host.request({ ...request, action: 'inspectQueuedSource' });
  expect(evidence.queuedSources).toEqual([{ itemId, state: 'missing' }]);
  expect(JSON.stringify(evidence)).not.toContain(missing.items[0]!.text);

  const earliest = Date.now();
  const held = await host.request({ ...request, action: 'holdMissingPrompt' });
  const hold = held.heldPrompts?.[0];
  expect(held).toMatchObject({ revision: before.revision + 1, queuePaused: true, runs: [],
    queue: [before.queue![0], before.queue![2]],
    heldPrompts: [{ item: before.queue![1], position: 2, observedAt: expect.any(Number) }] });
  expect(hold?.observedAt).toBeGreaterThanOrEqual(earliest);
  expect(hold?.observedAt).toBeLessThanOrEqual(Date.now());
  expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
  await expect(host.request({ ...request, action: 'holdMissingPrompt' })).rejects.toThrow('Team changed');
  expect(readSource).toHaveBeenCalledTimes(2);
  const persisted = JSON.parse(readFileSync(path.join(dataRoot, readdirSync(dataRoot)[0]!), 'utf8'));
  expect(persisted).toMatchObject({ heldPrompts: [hold] });
  expect(persisted).not.toHaveProperty('queuePromptSync');
  const policy = await host.request({ action: 'policy', workspaceId });
  expect(policy).not.toHaveProperty('heldPrompts');
  expect(JSON.stringify(policy)).not.toContain(goal);
  host.close();

  const reopened = create();
  try {
    const current = await reopened.request({ action: 'read', workspaceId });
    expect(current).toMatchObject({ revision: held.revision, queuePaused: true, queue: held.queue, heldPrompts: [hold] });
    readSource.mockResolvedValue(exact);
    const progress = reopened.sourceProgress(workspaceId, sourceId, exact);
    expect(progress.teamProgress?.entries).toEqual([{ itemId: source.itemId, state: 'held' }]);
    expect(teamSourceInbox(sourceId, progress, current.queue!, current.runs, current).map(({ source }) => source.itemId))
      .toEqual([missing.items[0]!.id]);
    await expect(reopened.request({ action: 'importSourceQueue', workspaceId, revision: current.revision,
      routeKey: current.routeKey!, entries: [{ id: randomUUID(), source, goal }] })).rejects.toThrow();
    expect(await reopened.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, id: randomUUID(), source, goal }))
      .toMatchObject({ revision: current.revision, admission: { state: 'rejected' } });

    readSource.mockClear();
    const restored = await reopened.request({ action: 'restoreHeldPrompt', workspaceId, revision: current.revision, itemId });
    expect(restored).toMatchObject({ revision: current.revision + 1, queuePaused: true, queue: before.queue, runs: [] });
    expect(restored.heldPrompts ?? []).toEqual([]);
    expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({ queue: before.queue, queuePaused: true });
    expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
    for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
  } finally { reopened.close(); }
});

it('requires a new complete scoped absence check before holding a missing Team prompt', async () => {
  const { host, before, itemId, read, readSource, missing, exact, row, ask } = await setupPromptHold();
  const request = { workspaceId, revision: before.revision, itemId };
  try {
    expect((await host.request({ ...request, action: 'inspectQueuedSource' })).queuedSources).toEqual([{ itemId, state: 'missing' }]);
    const ambiguous: (ObservedCodexNativeQueueStatus | undefined)[] = [
      undefined, { ...missing, state: 'private' }, { ...missing, sessionId: 'other-session' },
      { ...missing, threadId: 'other-thread' }, { ...missing, truncated: true }, { ...missing, queueUnavailable: true },
      exact, { ...missing, items: [{ ...row, text: 'Edited native text' }] },
      { ...missing, items: [{ ...row, nonTextItems: 1 }] }, { ...missing, items: [row, row] },
      { ...missing, items: [{ ...row, id: 'replacement-id' }] },
    ];
    for (const status of ambiguous) {
      readSource.mockResolvedValueOnce(status);
      const inspection = await host.request({ ...request, action: 'inspectQueuedSource' });
      expect(inspection.queuedSources?.[0]?.state).not.toBe('missing');
      readSource.mockResolvedValueOnce(status);
      await expect(host.request({ ...request, action: 'holdMissingPrompt' })).rejects.toThrow();
    }
    readSource.mockRejectedValueOnce(new Error('Source offline'));
    await expect(host.request({ ...request, action: 'holdMissingPrompt' })).rejects.toThrow();
    const after = await read();
    expect(after).toMatchObject({ revision: before.revision, queuePaused: true, queue: before.queue, runs: [] });
    expect(after.heldPrompts ?? []).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each(['holdMissingPrompt', 'restoreHeldPrompt'] as const)('invalidates %s after a concurrent Team queue change', async action => {
  const { host, before, itemId, readSource, read, submit, missing, exact, ask } = await setupPromptHold();
  const initial = { workspaceId, revision: before.revision, itemId };
  const pendingRead = deferredReply<ObservedCodexNativeQueueStatus>();
  const evidence = action === 'holdMissingPrompt' ? missing : exact;
  try {
    const current = action === 'holdMissingPrompt' ? before : await host.request({ ...initial, action: 'holdMissingPrompt' });
    readSource.mockClear().mockReturnValueOnce(pendingRead.promise);
    const refused = expect(host.request({ ...initial, action, revision: current.revision })).rejects.toThrow('Team changed');
    await vi.waitFor(() => expect(readSource).toHaveBeenCalledTimes(1));
    await submit(current.routeKey!, randomUUID(), 'A concurrent Team prompt');
    const changed = await read();
    pendingRead.resolve(evidence);
    await refused;
    const after = await read();
    expect(after).toMatchObject({ revision: changed.revision, queuePaused: true, queue: changed.queue, runs: [] });
    expect(after.heldPrompts).toEqual(current.heldPrompts);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); pendingRead.resolve(evidence); }
});

it('invalidates missing evidence after a native write settles at the same Team revision', async () => {
  const { host, before, itemId, readSource, read, missing, withdrawSource, ask } = await setupPromptHold();
  const pendingRead = deferredReply<ObservedCodexNativeQueueStatus>();
  readSource.mockReturnValueOnce(pendingRead.promise);
  withdrawSource.mockResolvedValue('changed');
  const request = { workspaceId, revision: before.revision, itemId };
  try {
    const refused = expect(host.request({ ...request, action: 'holdMissingPrompt' })).rejects.toThrow('Team changed');
    await vi.waitFor(() => expect(readSource).toHaveBeenCalledTimes(1));
    const withdrawal = await host.request({ ...request, action: 'withdrawQueuedSource', sourceRevision: '1'.repeat(64) });
    expect(withdrawal).toMatchObject({ revision: before.revision, sourceWithdrawal: { itemId, outcome: 'changed' } });
    pendingRead.resolve(missing);
    await refused;
    const after = await read();
    expect(after).toMatchObject({ revision: before.revision, queue: before.queue, queuePaused: true });
    expect(after.heldPrompts ?? []).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); pendingRead.resolve(missing); }
});

it('does not hold a waiting prompt while an unrelated Team consultation is running', async () => {
  const { host, before, itemId, readSource, read, ask } = await setupPromptHold();
  const pendingReply = deferredReply();
  ask.mockReturnValueOnce(pendingReply.promise);
  try {
    await host.request({ action: 'resumeQueue', workspaceId, revision: before.revision });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const current = await read();
    await expect(host.request({ action: 'holdMissingPrompt', workspaceId, revision: current.revision, itemId })).rejects.toThrow();
    const after = await read();
    expect(after).toMatchObject({ revision: current.revision, queue: current.queue, runs: [{ status: 'running' }] });
    expect(after.heldPrompts ?? []).toEqual([]);
    expect(readSource).not.toHaveBeenCalled();
  } finally { host.close(); pendingReply.resolve(final); }
});

it('leaves a held prompt reviewable after failed restores and dismisses it locally while offline', async () => {
  const { host, before, itemId, read, readSource, save, exact, row, missing, ask, nativeWrites } = await setupPromptHold();
  try {
    const held = await host.request({ action: 'holdMissingPrompt', workspaceId, revision: before.revision, itemId });
    const restore = { action: 'restoreHeldPrompt', workspaceId, revision: held.revision, itemId } as const;
    for (const status of [missing, { ...exact, items: [{ ...row, id: 'replacement-id' }] },
      { ...exact, items: [{ ...row, text: `${row.text} edited` }] }, { ...exact, items: [{ ...row, nonTextItems: 1 }] },
      { ...exact, truncated: true }]) {
      readSource.mockResolvedValueOnce(status);
      await expect(host.request(restore)).rejects.toThrow();
    }
    expect(await read()).toMatchObject({ revision: held.revision, heldPrompts: held.heldPrompts, queue: held.queue });
    const changed = await save(held.revision, { supervisor: agy, workers: [codex] });
    readSource.mockResolvedValue(exact);
    await expect(host.request({ ...restore, revision: changed.revision })).rejects.toThrow();
    expect(await read()).toMatchObject({ revision: changed.revision, heldPrompts: held.heldPrompts, queue: held.queue });

    readSource.mockClear().mockRejectedValue(new Error('Source offline'));
    const dismissed = await host.request({ ...restore, action: 'dismissHeldPrompt', revision: changed.revision });
    expect(dismissed).toMatchObject({ revision: changed.revision + 1, queuePaused: true, queue: held.queue, runs: [] });
    expect((await read()).heldPrompts ?? []).toEqual([]);
    for (const operation of [readSource, ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('keeps every review at capacity and clamps the original position when the live queue shrinks', async () => {
  const { host, before, itemId, goal, source, read, readSource, exact, ask, submit } = await setupPromptHold();
  const holdLimit = 20;
  const addLinked = async (index: number) => {
    const id = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: before.routeKey!, id, goal: `${goal} ${index}`,
      source: { ...source, itemId: `missing-${index}` } });
    return id;
  };
  try {
    let current = await host.request({ action: 'holdMissingPrompt', workspaceId, revision: before.revision, itemId });
    for (let index = 1; index < holdLimit; index++) {
      const id = await addLinked(index);
      current = await host.request({ action: 'holdMissingPrompt', workspaceId, revision: (await read()).revision, itemId: id });
    }
    expect(current.heldPrompts).toHaveLength(holdLimit);
    const overflowId = await addLinked(holdLimit);
    const overflow = await read();
    await expect(host.request({ action: 'holdMissingPrompt', workspaceId, revision: overflow.revision, itemId: overflowId }))
      .rejects.toThrow();
    expect(await read()).toMatchObject({ revision: overflow.revision, queue: overflow.queue, heldPrompts: current.heldPrompts });

    for (let index = overflow.queue!.length; index < MAX_TEAM_QUEUED_GOALS; index++) {
      await submit(before.routeKey!, randomUUID(), `Fill the live queue ${index}`);
    }
    readSource.mockResolvedValue(exact);
    const restore = { action: 'restoreHeldPrompt', workspaceId, itemId } as const;
    const full = await read();
    await expect(host.request({ ...restore, revision: full.revision })).rejects.toThrow();
    expect(await read()).toMatchObject({ revision: full.revision, queue: full.queue, heldPrompts: current.heldPrompts });

    let emptied = full;
    for (const row of full.queue!) {
      emptied = await host.request({ action: 'removeQueued', workspaceId, revision: emptied.revision, itemId: row.id });
    }
    const restored = await host.request({ ...restore, revision: emptied.revision });
    expect(restored).toMatchObject({ queuePaused: true, queue: [before.queue![1]], runs: [] });
    expect(restored.heldPrompts).toEqual(current.heldPrompts?.filter(({ item }) => item.id !== itemId));
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

const sourceWatchIntervalMs = 100;
const tickSourceWatch = () => vi.advanceTimersByTimeAsync(sourceWatchIntervalMs);

it.each(['codex', 'claude-code', 'antigravity'] as const)(
  'watches a saved %s prompt after restart and reports only its hold count in policy', async sourceId => {
    const { host, create, before, goal, itemId, source, missing, readSource, ask, discover, nativeWrites } = await setupPromptHold(sourceId);
    expect((await host.request({ action: 'policy', workspaceId })).activity).toEqual({ queued: 3, paused: true });
    const discoveries = discover.mock.calls.length;
    host.close();
    vi.useFakeTimers();
    const watcher = create();
    try {
      watcher.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      expect(readSource).not.toHaveBeenCalled();
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      const policy = await watcher.request({ action: 'policy', workspaceId });
      expect(policy.activity).toEqual({ queued: 2, paused: true, held: 1 });
      expect(policy).not.toHaveProperty('heldPrompts');
      for (const privateValue of [goal, itemId, source.itemId, missing.items[0]!.text]) {
        expect(JSON.stringify(policy)).not.toContain(privateValue);
      }
      await tickSourceWatch();
      expect(readSource).toHaveBeenCalledTimes(2);
      expect(discover).toHaveBeenCalledTimes(discoveries);
      for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
    } finally { watcher.close(); }

    const reopened = create();
    try {
      const persisted = await reopened.request({ action: 'read', workspaceId });
      expect(persisted).toMatchObject({
        revision: before.revision + 1, queuePaused: true, runs: [], queue: [before.queue![0], before.queue![2]],
        heldPrompts: [{ item: before.queue![1], position: 2, observedAt: expect.any(Number) }],
      });
      await reopened.request({ action: 'dismissHeldPrompt', workspaceId, revision: persisted.revision, itemId });
      expect((await reopened.request({ action: 'policy', workspaceId })).activity).toEqual({ queued: 2, paused: true });
    } finally { reopened.close(); }
  },
);

it.each([
  ['codex', 'complete'], ['claude-code', 'complete'], ['antigravity', 'complete'], ['antigravity', 'cancelled'],
] as const)('confirms a watched %s goal is %s on a second read before closing it', async (sourceId, outcome) => {
  const { id, source, goal, status } = queuedNativeGoal(sourceId, 'watched source');
  const readSource = vi.fn().mockResolvedValue(status(outcome));
  const { host, ask, discover, policy, read } = await setup(false, undefined, async () => true, undefined, readSource);
  const initial = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, source, goal });
  const before = await read();
  const discoveries = discover.mock.calls.length;
  // The first observation is terminal, but the independent confirmation disagrees.
  readSource.mockResolvedValueOnce(status(outcome)).mockResolvedValueOnce(status('active'));
  vi.useFakeTimers();
  try {
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    expect(await read()).toEqual(before);
    await tickSourceWatch();
    expect(readSource.mock.calls.slice(2)).toEqual([[workspaceId, source], [workspaceId, source]]);
    expect(await read()).toMatchObject({ revision: before.revision + 1, queuePaused: true, queue: [], runs: [],
      sourceClosures: [{ itemId: id, source, goal, outcome, observedAt: expect.any(Number) }] });
    expect((await policy()).activity).toEqual({ queued: 0, paused: true });
    expect(discover).toHaveBeenCalledTimes(discoveries);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('rotates the watch across saved conversations after an unavailable read and never overlaps scans', async () => {
  const { host, before, source, readSource, submit, scope, exact } = await setupPromptHold();
  const second = queuedNativeGoal('claude-code', 'second conversation');
  const third = queuedNativeGoal('antigravity', 'third conversation');
  const otherWorkspace = 'other-project';
  scope.mockImplementation(id => id === workspaceId ? 'scope' : id === otherWorkspace ? 'other-scope' : undefined);
  const matching = { id: 'same-conversation', text: 'Another prompt in this conversation', nonTextItems: 0 };
  await host.request({ action: 'submit', workspaceId, routeKey: before.routeKey!, id: randomUUID(),
    source: { ...source, itemId: matching.id }, goal: matching.text });
  await host.request({ action: 'submit', workspaceId, routeKey: before.routeKey!, id: second.id, source: second.source, goal: second.goal });
  const other = await host.request({ action: 'save', workspaceId: otherWorkspace, revision: 0, policy: { supervisor: codex, workers: [agy] } });
  await host.request({ action: 'pauseQueue', workspaceId: otherWorkspace, revision: other.revision });
  await host.request({ action: 'submit', workspaceId: otherWorkspace, routeKey: other.routeKey!, id: third.id, source: third.source, goal: third.goal });
  await submit(before.routeKey!, randomUUID(), 'Unlinked last row');
  const pending = deferredReply<ObservedCodexNativeQueueStatus>();
  const scopes = vi.fn<() => readonly string[]>().mockReturnValue([]);
  const statuses = new Map([
    [source.threadId, { ...exact, items: [...exact.items, matching] }],
    [second.source.threadId, second.status('active')], [third.source.threadId, third.status('active')],
  ]);
  readSource.mockImplementationOnce(() => pending.promise).mockImplementation(async (_workspace, link) => statuses.get(link.threadId));
  vi.useFakeTimers();
  try {
    host.startSourceWatch(scopes, sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(readSource).not.toHaveBeenCalled();
    scopes.mockReturnValue([workspaceId, otherWorkspace]);
    await tickSourceWatch();
    expect(readSource).toHaveBeenCalledTimes(1);
    expect(host.isBusy).toBe(false);
    await vi.advanceTimersByTimeAsync(3 * sourceWatchIntervalMs);
    expect(readSource).toHaveBeenCalledTimes(1);
    pending.reject(new Error('Source offline'));
    await vi.advanceTimersByTimeAsync(0);
    await tickSourceWatch();
    expect(readSource).toHaveBeenCalledTimes(2);
    await tickSourceWatch();
    expect(readSource).toHaveBeenCalledTimes(3);
    expect(readSource.mock.calls).toEqual(expect.arrayContaining([
      [workspaceId, source], [workspaceId, second.source], [otherWorkspace, third.source],
    ]));
    await tickSourceWatch();
    expect(readSource.mock.lastCall).toEqual(readSource.mock.calls[0]);
  } finally { host.close(); pending.resolve(exact); }
});

it.each(['the prompt reappears', 'the queue changes', 'the workspace changes', 'a source write ends', 'the host closes'] as const)(
  'discards a watched prompt hold if %s before confirmation', async change => {
    const { host, before, itemId, read, create, scope, submit, readSource, withdrawSource, exact, missing } = await setupPromptHold();
    const pending = deferredReply<ObservedCodexNativeQueueStatus>();
    readSource.mockResolvedValueOnce(missing).mockReturnValueOnce(pending.promise);
    vi.useFakeTimers();
    try {
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource).toHaveBeenCalledTimes(2);
      expect(await read()).toEqual(before);
      if (change === 'the queue changes') await submit(before.routeKey!, randomUUID(), 'Concurrent Team prompt');
      const current = await read();
      if (change === 'the workspace changes') scope.mockReturnValue('replacement-scope');
      if (change === 'a source write ends') {
        withdrawSource.mockResolvedValue('changed');
        const withdrawal = await host.request({ action: 'withdrawQueuedSource', workspaceId, revision: before.revision,
          itemId, sourceRevision: '1'.repeat(64) });
        expect(withdrawal).toMatchObject({ revision: before.revision, sourceWithdrawal: { itemId, outcome: 'changed' } });
      }
      if (change === 'the host closes') host.close();
      pending.resolve(change === 'the prompt reappears' ? exact : missing);
      await vi.advanceTimersByTimeAsync(0);
      if (change === 'the workspace changes') scope.mockImplementation(id => id === workspaceId ? 'scope' : undefined);
      const reopened = create();
      try {
        const persisted = await reopened.request({ action: 'read', workspaceId });
        expect(persisted).toMatchObject({
          revision: current.revision, queue: current.queue, queuePaused: true, runs: [],
        });
        expect(persisted.heldPrompts ?? []).toEqual([]);
        if (change === 'the host closes') {
          await vi.advanceTimersByTimeAsync(3 * sourceWatchIntervalMs);
          expect(readSource).toHaveBeenCalledTimes(2);
        }
      } finally { reopened.close(); }
    } finally { host.close(); pending.resolve(missing); }
  },
);

it('watches a paused queue while an unrelated workspace runs a consultation', async () => {
  const { host, before, itemId, read, ask, scope } = await setupPromptHold();
  const otherWorkspace = 'other-project';
  scope.mockImplementation(id => id === workspaceId ? 'scope' : id === otherWorkspace ? 'other-scope' : undefined);
  const other = await host.request({ action: 'save', workspaceId: otherWorkspace, revision: 0, policy: { supervisor: codex, workers: [agy] } });
  const pending = deferredReply();
  ask.mockReturnValueOnce(pending.promise);
  try {
    await host.request({ action: 'start', workspaceId: otherWorkspace, revision: other.revision, goal: 'Independent consultation' });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(host.isBusy).toBe(true);
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId, otherWorkspace], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(await read()).toMatchObject({ revision: before.revision + 1, queuePaused: true, runs: [],
      heldPrompts: [{ item: { id: itemId } }] });
    expect((await host.request({ action: 'policy', workspaceId: otherWorkspace })).activity?.latest).toBe('running');
    expect(ask).toHaveBeenCalledTimes(1);
  } finally { host.close(); pending.resolve(final); }
});

it.each(['invalid recipients', 'reserved handoff', 'active consultation', 'pending native write'] as const)(
  'skips source watching for a paused queue with %s', async condition => {
    const { host, before, itemId, read, save, ask, readSource, handoffSource, withdrawSource } = await setupPromptHold();
    const pendingReply = deferredReply();
    const pendingWrite = deferredReply<'changed'>();
    let withdrawal: ReturnType<ObserveTeams['request']> | undefined;
    try {
      if (condition === 'invalid recipients') await save(before.revision, { supervisor: agy, workers: [codex] });
      if (condition === 'reserved handoff') {
        handoffSource.mockResolvedValueOnce('unknown');
        const [item] = before.queue!;
        const target = { sourceId: 'antigravity', sessionId: 'handoff-session', threadId: 'handoff-thread', model: 'two' } as const;
        const reserved = await host.request({ action: 'handoffQueued', workspaceId, revision: before.revision,
          itemId: item!.id, target, goal: item!.goal, sourceRevision: 'a'.repeat(64) });
        expect(reserved).toMatchObject({ queueHandoff: { itemId: item!.id, target } });
      }
      if (condition === 'active consultation') {
        ask.mockReturnValueOnce(pendingReply.promise);
        await host.request({ action: 'resumeQueue', workspaceId, revision: before.revision });
        await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
        await host.request({ action: 'pauseQueue', workspaceId, revision: (await read()).revision });
      }
      if (condition === 'pending native write') {
        withdrawSource.mockReturnValueOnce(pendingWrite.promise);
        withdrawal = host.request({ action: 'withdrawQueuedSource', workspaceId, revision: before.revision,
          itemId, sourceRevision: '1'.repeat(64) });
        await vi.waitFor(() => expect(withdrawSource).toHaveBeenCalledTimes(1));
      }
      const current = await read();
      expect(current.queuePaused).toBe(true);
      vi.useFakeTimers();
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource).not.toHaveBeenCalled();
      expect(await read()).toEqual(current);
    } finally {
      pendingWrite.resolve('changed');
      await withdrawal;
      host.close();
      pendingReply.resolve(final);
    }
  },
);

it('does not rebuild idle workspace boundaries each tick and still sees a later team save', async () => {
  const readSource = vi.fn(async () => undefined);
  const { host, scope, save, ask } = await setup(false, undefined, async () => true, undefined, readSource);
  scope.mockImplementation(id => 'scope-' + id);
  let workspaces = [workspaceId, 'other-workspace'];
  vi.useFakeTimers();
  try {
    host.startSourceWatch(() => workspaces, sourceWatchIntervalMs);
    await tickSourceWatch();
    scope.mockClear();
    await tickSourceWatch();
    await tickSourceWatch();
    expect(scope).not.toHaveBeenCalled();
    expect(readSource).not.toHaveBeenCalled();
    const saved = await save(0);
    const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: saved.revision });
    const { source, id, goal } = queuedNativeGoal('codex', 'later goal');
    await host.request({ action: 'submit', workspaceId, source, id, goal, routeKey: paused.routeKey! });
    await tickSourceWatch();
    expect(readSource).toHaveBeenCalledWith(workspaceId, source);
    workspaces = ['other-workspace'];
    await tickSourceWatch();
    expect(readSource).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); vi.useRealTimers(); }
});

const feedPrompt = (id: string, text = `Pending prompt ${id}`, nonTextItems = 0) => ({ id, text, nonTextItems });

async function setupSourceFeed(sourceId: TeamFeedSource['sourceId'] = 'codex',
  preparePromptSync?: ConstructorParameters<typeof ObserveTeams>[15],
  pendingNativeMove?: ConstructorParameters<typeof ObserveTeams>[13]) {
  const source: TeamFeedSource = { sourceId, sessionId: 'feed-session', threadId: 'feed-thread' };
  const status: ObservedCodexNativeQueueStatus = {
    sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [],
    ...(sourceId === 'codex' ? { goal: null } : {}),
    ...(sourceId === 'antigravity' ? { antigravityQueueComplete: true } : {}),
  };
  const readSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[7]>>().mockResolvedValue(status);
  const nativeWrites = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()] as const;
  const validateSource = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[5]>>().mockResolvedValue(true);
  const env = await setup(false, undefined, validateSource, nativeWrites[0], readSource, nativeWrites[1],
    nativeWrites[2], nativeWrites[3], nativeWrites[4], undefined, pendingNativeMove, undefined, preparePromptSync);
  const changeFeed = async (action: 'startSourceFeed' | 'stopSourceFeed', currentHost = env.host, watched = source, mirror?: true) => {
    const { revision, routeKey } = await currentHost.request({ action: 'read', workspaceId });
    const request = { workspaceId, revision, routeKey: routeKey!, source: watched };
    return currentHost.request(action === 'startSourceFeed'
      ? { ...request, action, ...(mirror ? { mirror } : {}) }
      : { ...request, action });
  };
  return { ...env, changeFeed, source, status, readSource, nativeWrites, validateSource };
}

const feedHintDeadlineMs = 1_000;
const followFeedHint = () => vi.advanceTimersByTimeAsync(feedHintDeadlineMs);

async function followGoalsOnly(host: ObserveTeams, source: TeamFeedSource) {
  const { revision, routeKey } = await host.request({ action: 'read', workspaceId });
  return host.request({ action: 'startSourceFeed', workspaceId, source, revision, routeKey: routeKey!, goalsOnly: true });
}

function goalOnlyEvidence(source: TeamFeedSource, status: ObservedCodexNativeQueueStatus, generation: number, objective: string) {
  const identity = source.sourceId === 'codex' ? { codexCreatedAt: 1_700_000_910 + generation }
    : { instanceId: source.sourceId === 'claude-code' ? randomUUID() : generation.toString(16).repeat(64) };
  const goal = { ...identity, objective, status: 'active' as const };
  const linked = { ...source, ...('instanceId' in identity ? { goalId: identity.instanceId } : identity) };
  const { antigravityQueueComplete: _complete, ...base } = status;
  return { linked, snapshot: { ...base, goal, queueUnavailable: true, items: [] as ObservedCodexNativeQueueStatus['items'] } };
}

it.each(['codex', 'claude-code', 'antigravity'] as const)(
  'follows only %s goals when the pending queue cannot be verified', async sourceId => {
    const { host, source, status, read, readSource, ask, nativeWrites } = await setupSourceFeed(sourceId);
    const existing = goalOnlyEvidence(source, status, 1, 'Existing source goal');
    const next = goalOnlyEvidence(source, status, 2, 'New source goal');
    const firstPrompt = feedPrompt('first-native-prompt');
    try {
      readSource.mockResolvedValue(existing.snapshot);
      const enabled = await followGoalsOnly(host, source);
      expect(enabled).toMatchObject({ sourceGoalFeed: true, sourceFeeds: [{ source, goalsOnly: true }], queue: [] });
      vi.useFakeTimers();
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);

      // The seed goal stays in the source app. A later edit to its objective is
      // still the same goal and cannot turn the existing backlog into new work.
      const existingEdit = { ...existing.snapshot, goal: { ...existing.snapshot.goal, objective: 'Edited seed goal' } };
      readSource.mockResolvedValue(existingEdit);
      await tickSourceWatch();
      expect(await read()).toEqual(enabled);

      readSource.mockClear().mockResolvedValue(next.snapshot);
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      const imported = await read();
      expect(imported).toMatchObject({
        queuePaused: true, revision: enabled.revision + 1, runs: [],
        queue: [{ goal: next.snapshot.goal.objective, source: next.linked }],
      });
      expect(imported.queue).toHaveLength(1);
      const completedRead = { ...status, goal: next.snapshot.goal, items: [firstPrompt] };
      readSource.mockClear().mockResolvedValue(completedRead);
      await tickSourceWatch();
      expect(await read()).toEqual(imported);
      for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
    } finally { host.close(); }
  },
);

it('keeps the goal-only subscription explicit and can stop it after a source goes offline', async () => {
  const { host, source, status, read, readSource, changeFeed, dataRoot } = await setupSourceFeed();
  const emptyGoalProof = { ...status, queueUnavailable: true };
  try {
    readSource.mockResolvedValue(emptyGoalProof);
    const enabled = await followGoalsOnly(host, source);
    const baseline = statusFile(dataRoot);
    const request = { workspaceId, source, revision: enabled.revision, routeKey: enabled.routeKey! };
    await expect(host.request({ ...request, action: 'startSourceFeed', goalsOnly: true, mirror: true })).rejects.toThrow();
    await expect(host.request({ ...request, action: 'startSourceFeed' })).rejects.toThrow();
    await expect(host.request({ ...request, action: 'setSourceFeedMirror', mirror: true })).rejects.toThrow();
    expect(statusFile(dataRoot)).toBe(baseline);

    readSource.mockClear().mockResolvedValue({ ...status, state: 'unavailable' });
    const stopped = await changeFeed('stopSourceFeed');
    expect(stopped.sourceFeeds).toEqual([]);
    expect(stopped.queue).toEqual(enabled.queue);
    expect(readSource).not.toHaveBeenCalled();
    expect(await read()).toEqual(stopped);
  } finally { host.close(); }
});

it.each(['claude-code', 'antigravity'] as const)(
  'requires identified goal evidence before following %s goals without a queue', async sourceId => {
    const { host, source, status, read, readSource, dataRoot } = await setupSourceFeed(sourceId);
    const unavailableQueue = { ...status, queueUnavailable: true };
    const before = statusFile(dataRoot);
    try {
      for (const goal of [undefined, null, { status: 'active' as const, objective: 'Unknown identity' }]) {
        readSource.mockResolvedValue({ ...unavailableQueue, goal });
        await expect(followGoalsOnly(host, source)).rejects.toThrow();
      }
      expect((await read()).sourceFeeds).toEqual([]);
      expect(statusFile(dataRoot)).toBe(before);
    } finally { host.close(); }
  },
);

it('uses only goal changes as hints, including edits of a waiting objective', async () => {
  const { host, source, status, read, readSource, ask } = await setupSourceFeed('antigravity');
  const existing = goalOnlyEvidence(source, status, 1, 'Existing objective');
  const next = goalOnlyEvidence(source, status, 2, 'New objective');
  try {
    readSource.mockResolvedValue(existing.snapshot);
    await followGoalsOnly(host, source);
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], 15_000);
    readSource.mockClear();
    host.hintSourceChange(workspaceId, source.sourceId, {
      ...status, goal: existing.snapshot.goal, items: [feedPrompt('unrelated-prompt')],
    });
    await followFeedHint();
    expect(readSource).not.toHaveBeenCalled();

    readSource.mockResolvedValue(next.snapshot);
    host.hintSourceChange(workspaceId, source.sourceId, next.snapshot);
    await followFeedHint();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    const imported = await read();
    expect(imported).toMatchObject({ queuePaused: true, queue: [{ goal: next.snapshot.goal.objective }] });

    const edited = { ...next.snapshot, goal: { ...next.snapshot.goal, objective: 'Edited waiting objective' } };
    readSource.mockClear().mockResolvedValue(edited);
    host.hintSourceChange(workspaceId, source.sourceId, edited);
    await followFeedHint();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    expect(await read()).toMatchObject({
      queuePaused: true, revision: imported.revision + 1, queue: [{ ...imported.queue![0], goal: edited.goal.objective }],
    });
    readSource.mockClear();
    host.hintSourceChange(workspaceId, source.sourceId, { ...status, goal: edited.goal, items: [feedPrompt('another-prompt')] });
    await followFeedHint();
    expect(readSource).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each([false, true])('resumes a goal-only import for review after restart (subscription stopped: %s)', async stopBeforeRestart => {
  const { host, create, source, status, changeFeed, submit, read, readSource, ask, nativeWrites } = await setupSourceFeed('claude-code');
  const previous = goalOnlyEvidence(source, status, 1, 'Existing objective');
  const next = goalOnlyEvidence(source, status, 2, 'New objective');
  const reply = deferredReply();
  let reopened: ObserveTeams | undefined;
  try {
    readSource.mockResolvedValue(previous.snapshot);
    const enabled = await followGoalsOnly(host, source);
    ask.mockReturnValueOnce(reply.promise).mockResolvedValue(final);
    await submit(enabled.routeKey!, randomUUID(), 'Current approved task');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], 15_000);

    readSource.mockResolvedValue(next.snapshot);
    host.hintSourceChange(workspaceId, source.sourceId, next.snapshot);
    await followFeedHint();
    const pending = await read();
    const entry = pending.queue?.[0];
    expect(entry).toMatchObject({ source: next.linked, goal: next.snapshot.goal.objective });
    expect(pending).toMatchObject({ queuePaused: true, queueReviewIds: [entry!.id], runs: [{ status: 'running' }] });
    reply.resolve(final);
    await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
    expect(ask).toHaveBeenCalledTimes(1);
    if (stopBeforeRestart) await changeFeed('stopSourceFeed');
    host.close();

    reopened = create();
    const reopenedHost = reopened;
    const inspect = () => reopenedHost.request({ action: 'read', workspaceId });
    const resume = (revision: number) => reopenedHost.request({ action: 'resumeQueue', workspaceId, revision });
    const before = await inspect();
    expect(before.sourceFeeds).toEqual(stopBeforeRestart ? [] : [{ source, goalsOnly: true }]);
    expect(before).toMatchObject({ queueReviewIds: [entry!.id], queuePaused: true, queue: [entry] });

    const disputed = { ...next.snapshot, goal: { ...next.snapshot.goal, objective: 'Conflicting objective' } };
    readSource.mockResolvedValue(disputed);
    const declined = await resume(before.revision);
    expect(declined).toMatchObject({ queuePaused: true, queueReviewIds: [entry!.id], queue: [entry] });
    expect(ask).toHaveBeenCalledTimes(1);

    readSource.mockResolvedValue(next.snapshot);
    const accepted = await resume(declined.revision);
    expect(accepted.queuePaused).not.toBe(true);
    expect(accepted.queueReviewIds).toBeUndefined();
    await vi.waitFor(async () => expect((await inspect()).runs[0]).toMatchObject({
      status: 'completed', goal: next.snapshot.goal.objective,
    }));
    expect(ask).toHaveBeenCalledTimes(2);
    for (const write of nativeWrites) expect(write).not.toHaveBeenCalled();
  } finally { host.close(); reopened?.close(); reply.resolve(final); }
});

it.each(['codex', 'claude-code', 'antigravity'] as const)(
  'checks new %s prompts and goals from a hint before the background poll', async sourceId => {
    const { host, changeFeed, source, status, read, readSource, ask, nativeWrites, discover } = await setupSourceFeed(sourceId);
    try {
      const enabled = await changeFeed('startSourceFeed');
      const discoveries = discover.mock.calls.length;
      const identity = sourceId === 'codex' ? { codexCreatedAt: 1_700_000_980 }
        : { instanceId: sourceId === 'claude-code' ? randomUUID() : 'd'.repeat(64) };
      const goalLink = 'instanceId' in identity ? { goalId: identity.instanceId } : identity;
      const goal = { ...identity, status: 'active' as const, objective: 'Review the new goal' };
      const prompt = feedPrompt('from-hint');
      const observed = { ...status, goal, items: [prompt] };
      readSource.mockClear().mockResolvedValue(observed);
      vi.useFakeTimers();
      host.startSourceWatch(() => [workspaceId], 15_000);
      host.hintSourceChange(workspaceId, sourceId, observed);
      host.hintSourceChange(workspaceId, sourceId, { ...observed });
      await followFeedHint();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      expect(discover).toHaveBeenCalledTimes(discoveries);
      const imported = await read();
      expect(imported).toMatchObject({
        queuePaused: true, revision: enabled.revision + 1, runs: [],
        queue: [
          { source: { ...source, ...goalLink }, goal: goal.objective },
          { source: { ...source, itemId: prompt.id }, goal: prompt.text },
        ],
      });
      host.hintSourceChange(workspaceId, sourceId, { ...observed, observedAt: '2026-12-31T12:00:00.000Z' });
      await followFeedHint();
      expect(readSource).toHaveBeenCalledTimes(2);
      expect(await read()).toEqual(imported);
      for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
    } finally { host.close(); }
  },
);

it('preserves a second changed conversation hinted during a pending read without overlapping checks', async () => {
  const { host, source, status, read, readSource, changeFeed, ask } = await setupSourceFeed();
  const secondSource = { ...source, sourceId: 'claude-code', sessionId: 'other-session', threadId: 'other-thread' } as const;
  const secondStatus = { ...status, sessionId: secondSource.sessionId, threadId: secondSource.threadId };
  const firstChanged = { ...status, items: [feedPrompt('first-session')] };
  const secondChanged = { ...secondStatus, items: [feedPrompt('second-session')] };
  const firstRead = deferredReply<ObservedCodexNativeQueueStatus>();
  try {
    await changeFeed('startSourceFeed');
    readSource.mockResolvedValueOnce(secondStatus);
    await changeFeed('startSourceFeed', host, secondSource);
    readSource.mockClear().mockImplementationOnce(() => firstRead.promise)
      .mockImplementation(async (_workspace, link) => link.threadId === source.threadId ? firstChanged : secondChanged);
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], 15_000);
    host.hintSourceChange(workspaceId, source.sourceId, firstChanged);
    await followFeedHint();
    expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
    host.hintSourceChange(workspaceId, secondSource.sourceId, secondChanged);
    host.hintSourceChange(workspaceId, source.sourceId, firstChanged);
    await followFeedHint();
    expect(readSource).toHaveBeenCalledTimes(1);
    expect((await read()).queue).toEqual([]);
    firstRead.resolve(firstChanged);
    await followFeedHint();
    expect(readSource.mock.calls).toEqual([
      [workspaceId, source], [workspaceId, source], [workspaceId, secondSource], [workspaceId, secondSource],
    ]);
    expect(await read()).toMatchObject({ queuePaused: true, runs: [], queue: [
      { source: { ...source, itemId: 'first-session' } },
      { source: { ...secondSource, itemId: 'second-session' } },
    ] });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); firstRead.resolve(firstChanged); }
});

it('leaves disputed hint evidence unadmitted and retries a stable snapshot in the regular rotation', async () => {
  const { host, source, status, changeFeed, readSource, read, ask } = await setupSourceFeed();
  const matching = { ...status, items: [feedPrompt('first')] };
  const changed = { ...status, items: [feedPrompt('first', 'Different source text')] };
  const hint = { ...status, items: [feedPrompt('only-in-hint')] };
  const before = await changeFeed('startSourceFeed');
  const interval = 15_000;
  try {
    readSource.mockClear().mockResolvedValueOnce(matching).mockResolvedValue(changed);
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], interval);
    host.hintSourceChange(workspaceId, source.sourceId, hint);
    await followFeedHint();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    expect(await read()).toEqual(before);
    await vi.advanceTimersByTimeAsync(interval);
    expect(await read()).toMatchObject({ queuePaused: true, runs: [], queue: [{ goal: changed.items[0]!.text }] });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('ignores queue hints without a complete snapshot and an active subscription in the current scope', async () => {
  const { host, source, status, changeFeed, readSource, read, ask } = await setupSourceFeed();
  const changed = { ...status, items: [feedPrompt('fresh')] };
  let workspaces: readonly string[] = [workspaceId];
  try {
    const before = await read();
    readSource.mockClear();
    vi.useFakeTimers();
    host.hintSourceChange(workspaceId, source.sourceId, changed);
    await followFeedHint();
    expect(readSource).not.toHaveBeenCalled();
    host.startSourceWatch(() => workspaces, 15_000);
    host.hintSourceChange(workspaceId, source.sourceId, changed);
    await followFeedHint();
    expect(readSource).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);

    const enabled = await changeFeed('startSourceFeed');
    readSource.mockClear().mockResolvedValue(changed);
    host.hintSourceChange('other-workspace', source.sourceId, changed);
    host.hintSourceChange(workspaceId, 'claude-code', changed);
    host.hintSourceChange(workspaceId, source.sourceId, { ...changed, threadId: 'unfollowed-thread' });
    host.hintSourceChange(workspaceId, source.sourceId, { ...changed, state: 'private' });
    host.hintSourceChange(workspaceId, source.sourceId, { ...changed, goal: undefined });
    await followFeedHint();
    expect(readSource).not.toHaveBeenCalled();
    expect(await read()).toEqual(enabled);

    workspaces = [];
    host.hintSourceChange(workspaceId, source.sourceId, changed);
    await followFeedHint();
    expect(readSource).not.toHaveBeenCalled();
    workspaces = [workspaceId];
    host.close();
    host.hintSourceChange(workspaceId, source.sourceId, changed);
    await followFeedHint();
    expect(readSource).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('discards confirmation of a hinted prompt when workspace access is withdrawn', async () => {
  const { host, source, status, changeFeed, readSource, dataRoot, ask, nativeWrites } = await setupSourceFeed();
  const changed = { ...status, items: [feedPrompt('now-private')] };
  const confirmation = deferredReply<ObservedCodexNativeQueueStatus>();
  let workspaces: readonly string[] = [workspaceId];
  try {
    await changeFeed('startSourceFeed');
    const saved = statusFile(dataRoot);
    readSource.mockClear().mockResolvedValueOnce(changed).mockImplementationOnce(() => confirmation.promise);
    vi.useFakeTimers();
    host.startSourceWatch(() => workspaces, 15_000);
    host.hintSourceChange(workspaceId, source.sourceId, changed);
    await followFeedHint();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    workspaces = [];
    confirmation.resolve(changed);
    await followFeedHint();
    expect(statusFile(dataRoot)).toBe(saved);
    for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
  } finally { host.close(); confirmation.resolve(changed); }
});

it('rechecks hinted text and order changes while the Team supervisor is busy', async () => {
  const { host, source, status, changeFeed, readSource, read, ask, submit, nativeWrites } = await setupSourceFeed();
  const reply = deferredReply();
  try {
    const { routeKey } = await changeFeed('startSourceFeed', host, source, true);
    ask.mockReturnValueOnce(reply.promise);
    await submit(routeKey!, randomUUID(), 'First approved goal');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], 15_000);
    const first = feedPrompt('first'), second = feedPrompt('second');
    const arrived = { ...status, items: [first, second] };
    readSource.mockClear().mockResolvedValue(arrived);
    host.hintSourceChange(workspaceId, source.sourceId, arrived);
    await followFeedHint();
    const [reviewFirst, reviewSecond] = (await read()).queue!;
    expect(reviewFirst?.goal).toBe(first.text);
    expect(reviewSecond?.goal).toBe(second.text);

    const edited = { ...first, text: 'Edited native prompt' };
    const reordered = { ...status, items: [second, edited] };
    readSource.mockResolvedValue(reordered);
    host.hintSourceChange(workspaceId, source.sourceId, reordered);
    await followFeedHint();
    expect(readSource).toHaveBeenCalledTimes(4);
    expect(await read()).toMatchObject({
      queuePaused: true, runs: [{ status: 'running', goal: 'First approved goal' }],
      queue: [reviewSecond, { ...reviewFirst, goal: edited.text }],
      queueReviewIds: [reviewSecond!.id, reviewFirst!.id],
    });
    expect(ask).toHaveBeenCalledTimes(1);
    for (const write of nativeWrites) expect(write).not.toHaveBeenCalled();
    reply.resolve(final);
    await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
    expect((await read()).queuePaused).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
  } finally { host.close(); reply.resolve(final); }
});

it('follows new goals and prompts while the approved Team backlog drains, then requires a verified resume', async () => {
  const { host, source, status, read, submit, readSource, changeFeed, ask, validateSource, nativeWrites, discover } = await setupSourceFeed();
  const replies = [deferredReply(), deferredReply(), deferredReply()];
  const prior = ['Current approved task', 'Next approved task', 'Last approved task'];
  const goal = { objective: 'New native objective', status: 'active' as const, codexCreatedAt: 1_700_000_830 };
  const prompt = feedPrompt('new-during-run');
  try {
    const { routeKey } = await changeFeed('startSourceFeed');
    ask.mockResolvedValue(final);
    for (const reply of replies) ask.mockReturnValueOnce(reply.promise);
    for (const work of prior) {
      expect((await submit(routeKey!, randomUUID(), work)).admission?.state).toBe('accepted');
      if (work === prior[0]) await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    }
    const before = await read();
    expect(before.queue?.map(item => item.goal)).toEqual(prior.slice(1));

    vi.useFakeTimers();
    readSource.mockClear().mockResolvedValue({ ...status, goal, items: [prompt] });
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    const followed = await read();
    const admitted = followed.queue!.slice(2);
    expect(admitted).toMatchObject([
      { goal: goal.objective, source: { ...source, codexCreatedAt: goal.codexCreatedAt } },
      { goal: prompt.text, source: { ...source, itemId: prompt.id } },
    ]);
    const queueReviewIds = admitted.map(item => item.id);
    expect(followed).toMatchObject({ queuePaused: false, queue: [...before.queue!, ...admitted], queueReviewIds });
    await expect(host.request({ action: 'resumeQueue', workspaceId, revision: followed.revision })).rejects.toThrow('Pause the queue');
    expect(await read()).toMatchObject({ queuePaused: false, queueReviewIds });
    expect(ask).toHaveBeenCalledTimes(1);

    for (const [index, reply] of replies.entries()) {
      reply.resolve(final);
      if (index + 1 < replies.length) {
        await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(index + 2));
        expect(await read()).toMatchObject({ queuePaused: index + 2 === replies.length, queueReviewIds });
      }
    }
    await vi.waitFor(async () => expect(await read()).toMatchObject({ queuePaused: true, queue: admitted, queueReviewIds }));
    const waiting = await read();
    expect(ask.mock.calls.map(([, text]) => prior.find(work => text.includes(work)))).toEqual(prior);

    validateSource.mockResolvedValueOnce(false);
    const rejected = await host.request({ action: 'resumeQueue', workspaceId, revision: waiting.revision });
    expect(rejected).toMatchObject({ queuePaused: true, queue: admitted, queueReviewIds });
    expect(ask).toHaveBeenCalledTimes(3);
    expect(validateSource).toHaveBeenCalledWith(workspaceId, admitted[0]!.source, goal.objective);

    discover.mockResolvedValueOnce([]);
    const offline = await host.request({ action: 'resumeQueue', workspaceId, revision: rejected.revision });
    expect(offline).toMatchObject({ queuePaused: true, queue: admitted, queueReviewIds });
    readSource.mockResolvedValueOnce({ ...status, goal, items: [{ ...prompt, text: 'Different pending text' }] });
    const stale = await host.request({ action: 'resumeQueue', workspaceId, revision: offline.revision });
    expect(stale).toMatchObject({ queuePaused: true, queue: admitted, queueReviewIds });
    expect(ask).toHaveBeenCalledTimes(3);
    await host.request({ action: 'resumeQueue', workspaceId, revision: stale.revision });
    await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ goal: prompt.text, status: 'completed' }));
    const completed = await read();
    expect(completed.queueReviewIds ?? []).toEqual([]);
    expect(completed.queue).toEqual([]);
    expect(ask).toHaveBeenCalledTimes(5);
    for (const operation of nativeWrites) expect(operation).not.toHaveBeenCalled();
  } finally {
    host.close();
    for (const reply of replies) reply.resolve(final);
  }
});

it.each(['running with an empty queue', 'running with approved work', 'paused with waiting work'] as const)(
  'follows prompts while Team is %s and preserves review on restart', async state => {
    const { host, create, source, status, read, submit, readSource, changeFeed, ask } = await setupSourceFeed();
    const reply = deferredReply();
    const acted = { objective: 'Previously handled native objective', status: 'active' as const, codexCreatedAt: 1_700_000_831 };
    const prompt = feedPrompt('follow-without-approved-prefix');
    let reopened: ObserveTeams | undefined;
    try {
      const { routeKey } = await changeFeed('startSourceFeed');
      readSource.mockResolvedValue({ ...status, goal: acted });
      ask.mockResolvedValueOnce(final).mockReturnValueOnce(reply.promise).mockResolvedValue(final);
      const actedId = randomUUID();
      const receipt = await host.request({ action: 'submit', workspaceId, id: actedId, routeKey: routeKey!, goal: acted.objective,
        source: { ...source, codexCreatedAt: acted.codexCreatedAt } });
      expect(receipt.admission?.state).toBe('accepted');
      await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id: actedId, status: 'completed' }));

      const runId = randomUUID();
      expect((await submit(routeKey!, runId, 'Independent consultation')).admission?.state).toBe('accepted');
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
      if (state === 'paused with waiting work') {
        await host.request({ action: 'pause', workspaceId, runId, revision: (await read()).revision });
        await host.request({ action: 'pauseQueue', workspaceId, revision: (await read()).revision });
      }
      if (state !== 'running with an empty queue') {
        expect((await submit(routeKey!, randomUUID(), 'Previously waiting Team task')).admission?.state).toBe('accepted');
      }
      const before = await read();
      expect(before.runs[0]).toMatchObject({ id: runId, status: state === 'paused with waiting work' ? 'paused' : 'running' });

      vi.useFakeTimers();
      readSource.mockClear().mockResolvedValue({ ...status, goal: acted, items: [prompt] });
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      const followed = await read();
      const admitted = followed.queue!.at(-1)!;
      expect(admitted).toMatchObject({ goal: prompt.text, source: { ...source, itemId: prompt.id } });
      expect(followed).toMatchObject({
        queuePaused: state !== 'running with approved work', queue: [...before.queue!, admitted], queueReviewIds: [admitted.id],
      });
      host.close();
      reply.resolve(final);

      reopened = create();
      const recovered = await reopened.request({ action: 'read', workspaceId });
      expect(recovered).toMatchObject({ queuePaused: true, queue: followed.queue, queueReviewIds: [admitted.id] });
      reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({ queue: followed.queue, queueReviewIds: [admitted.id] });
      expect(ask).toHaveBeenCalledTimes(2);
    } finally { reopened?.close(); host.close(); reply.resolve(final); }
  },
);

it.each(['reorders the leading import', 'removes the approved predecessor', 'removes the first import'] as const)(
  'preserves automatic review when a user %s before handover', async action => {
    const { host, source, status, read, submit, readSource, changeFeed, ask } = await setupSourceFeed();
    const reply = deferredReply();
    const rows = [feedPrompt('first-awaited-review'), feedPrompt('second-awaited-review')];
    try {
      const { routeKey } = await changeFeed('startSourceFeed');
      ask.mockReturnValueOnce(reply.promise).mockResolvedValue(final);
      await submit(routeKey!, randomUUID(), 'Current consultation');
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
      await submit(routeKey!, randomUUID(), 'Approved follow-up');
      vi.useFakeTimers();
      readSource.mockResolvedValue({ ...status, items: rows });
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      const before = await read();
      const [approved, first, second] = before.queue!;
      expect(before).toMatchObject({ queuePaused: false, queueReviewIds: [first!.id, second!.id] });
      expect(first!.source).toEqual({ ...source, itemId: rows[0]!.id });
      expect(second!.source).toEqual({ ...source, itemId: rows[1]!.id });

      const request = { workspaceId, revision: before.revision };
      if (action === 'reorders the leading import') {
        await host.request({ ...request, action: 'reorderQueued', itemIds: [second!.id, approved!.id, first!.id] });
      } else {
        const removed = action === 'removes the approved predecessor' ? approved! : first!;
        await host.request({ ...request, action: 'removeQueued', itemId: removed.id });
      }
      const removedFirst = action === 'removes the first import';
      const expected = action === 'reorders the leading import' ? [second, approved, first] : removedFirst ? [second] : [first, second];
      reply.resolve(final);
      await vi.waitFor(async () => expect(await read()).toMatchObject({
        queuePaused: true, queue: expected, queueReviewIds: removedFirst ? [second!.id] : expect.arrayContaining([first!.id, second!.id]),
      }));
      expect(ask).toHaveBeenCalledTimes(removedFirst ? 2 : 1);
    } finally { host.close(); reply.resolve(final); }
  },
);

it.each(['claude-code', 'antigravity'] as const)('keeps %s imports for review during an active run without replay or writeback', async sourceId => {
  const { host, read, status, changeFeed, readSource, ask, submit, nativeWrites } = await setupSourceFeed(sourceId);
  const reply = deferredReply();
  try {
    const { routeKey } = await changeFeed('startSourceFeed');
    ask.mockReturnValueOnce(reply.promise);
    await submit(routeKey!, randomUUID(), 'Active consultation');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    const prompt = feedPrompt('new-prompt');
    const goal = { instanceId: sourceId === 'antigravity' ? 'b'.repeat(64) : randomUUID(), status: 'active' as const, objective: 'New goal' };
    readSource.mockResolvedValue({ ...status, items: [prompt], goal });
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    await tickSourceWatch();
    const held = await read();
    expect(held.queue?.map(item => item.goal)).toEqual([goal.objective, prompt.text]);
    expect(held.queueReviewIds).toEqual(held.queue!.map(item => item.id));
    expect(held.queuePaused).toBe(true);
    reply.resolve(final);
    await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
    expect((await read()).queue).toEqual(held.queue);
    expect(ask).toHaveBeenCalledTimes(1);
    for (const write of nativeWrites) expect(write).not.toHaveBeenCalled();
  } finally { host.close(); reply.resolve(final); }
});

it('does not let a changed linked row behind the review boundary block earlier approved work', async () => {
  const { host, read, source, status, changeFeed, readSource, ask, submit } = await setupSourceFeed();
  const first = deferredReply();
  const second = deferredReply();
  try {
    const suffix = feedPrompt('suffix');
    readSource.mockResolvedValue({ ...status, items: [suffix] });
    const start = await changeFeed('startSourceFeed', host, source, true);
    ask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await submit(start.routeKey!, randomUUID(), 'Active task');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await submit(start.routeKey!, randomUUID(), 'Approved prefix');
    vi.useFakeTimers();
    const newcomer = feedPrompt('new');
    readSource.mockResolvedValue({ ...status, items: [suffix, newcomer] });
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    const held = await read();
    expect(held.queueReviewIds).toHaveLength(1);
    const entry = { id: randomUUID(), goal: suffix.text, source: { ...source, itemId: suffix.id } };
    expect((await host.request({ action: 'submit', workspaceId, routeKey: start.routeKey!, ...entry })).admission?.state).toBe('accepted');
    readSource.mockResolvedValue({ ...status, items: [{ ...suffix, text: 'Native change' }, newcomer] });
    first.resolve(final);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect((await read()).runs[0]?.goal).toBe('Approved prefix');
    expect(await read()).toMatchObject({ queuePaused: true, queueReviewIds: held.queueReviewIds });
  } finally { host.close(); first.resolve(final); second.resolve(final); }
});

it('mirrors marked rows during the drain while preserving approved linked text and order', async () => {
  const { host, source, status, read, readSource, changeFeed, ask, nativeWrites } = await setupSourceFeed();
  const replies = [deferredReply(), deferredReply(), deferredReply()];
  const a = feedPrompt('approved-source-a');
  const b = feedPrompt('approved-source-b');
  const newcomer = feedPrompt('new-source-a');
  const secondNewcomer = feedPrompt('new-source-b');
  try {
    readSource.mockResolvedValue({ ...status, items: [a, b] });
    const enabled = await changeFeed('startSourceFeed', host, source, true);
    await host.request({ action: 'pauseQueue', workspaceId, revision: enabled.revision });
    const entries = [
      { id: randomUUID(), goal: 'Current local consultation' },
      ...[a, b].map(row => ({ id: randomUUID(), goal: row.text, source: { ...source, itemId: row.id } })),
    ];
    for (const entry of entries) {
      expect((await host.request({ action: 'submit', workspaceId, routeKey: enabled.routeKey!, ...entry })).admission?.state).toBe('accepted');
    }
    for (const reply of replies) ask.mockReturnValueOnce(reply.promise);
    const before = await host.request({ action: 'resumeQueue', workspaceId, revision: (await read()).revision });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(before.queue?.map(item => item.id)).toEqual(entries.slice(1).map(entry => entry.id));

    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockClear().mockResolvedValue({ ...status,
      items: [{ ...b, text: 'Edited approved source text' }, newcomer, secondNewcomer, a] });
    await tickSourceWatch();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    const followed = await read();
    const [added, addedSecond] = followed.queue!.slice(2);
    expect(followed.queue?.slice(0, 2)).toEqual(before.queue);
    expect(added?.goal).toBe(newcomer.text);
    expect(addedSecond?.goal).toBe(secondNewcomer.text);
    expect(followed).toMatchObject({ queuePaused: false, queueReviewIds: [added!.id, addedSecond!.id] });

    const edited = { ...newcomer, text: 'Edited prompt awaiting review' };
    readSource.mockClear().mockResolvedValue({ ...status, items: [secondNewcomer, a, edited, b] });
    await tickSourceWatch();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    const reviewQueue = [addedSecond, { ...added, goal: edited.text }];
    expect(await read()).toMatchObject({
      queuePaused: false, queue: [...before.queue!, ...reviewQueue], queueReviewIds: [addedSecond!.id, added!.id],
    });

    for (const [index, reply] of replies.entries()) {
      reply.resolve(final);
      if (index + 1 < replies.length) await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(index + 2));
    }
    await vi.waitFor(async () => expect(await read()).toMatchObject({ queuePaused: true, queue: reviewQueue,
      queueReviewIds: [addedSecond!.id, added!.id] }));
    expect(ask.mock.calls.map(([, text]) => entries.find(entry => text.includes(entry.goal))?.id)).toEqual(entries.map(entry => entry.id));
    for (const operation of nativeWrites) expect(operation).not.toHaveBeenCalled();
  } finally {
    host.close();
    for (const reply of replies) reply.resolve(final);
  }
});

it.each(['workspace scope is revoked', 'the active run completes', 'the second read changes'] as const)(
  'discards busy feed admission when %s during confirmation', async change => {
    const { host, scope, source, status, read, submit, readSource, changeFeed, ask, dataRoot } = await setupSourceFeed();
    const reply = deferredReply();
    const confirmation = deferredReply<ObservedCodexNativeQueueStatus>();
    const prompt = feedPrompt('requires-current-confirmation');
    const latest = { ...status, items: [prompt] };
    try {
      const { routeKey } = await changeFeed('startSourceFeed');
      ask.mockReturnValueOnce(reply.promise);
      const id = randomUUID();
      await submit(routeKey!, id, 'Current consultation');
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
      const stored = statusFile(dataRoot);
      vi.useFakeTimers();
      readSource.mockClear().mockResolvedValueOnce(latest).mockReturnValueOnce(confirmation.promise);
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      expect(statusFile(dataRoot)).toBe(stored);

      if (change === 'workspace scope is revoked') scope.mockReturnValue(undefined);
      if (change === 'the active run completes') {
        reply.resolve(final);
        await vi.waitFor(async () => expect((await read()).runs[0]).toMatchObject({ id, status: 'completed' }));
      }
      const beforeConfirmation = statusFile(dataRoot);
      confirmation.resolve(change === 'the second read changes' ? { ...status, items: [{ ...prompt, text: 'Different pending text' }] } : latest);
      await vi.advanceTimersByTimeAsync(0);
      expect(statusFile(dataRoot)).toBe(beforeConfirmation);
      expect(ask).toHaveBeenCalledTimes(1);
    } finally { host.close(); reply.resolve(final); confirmation.resolve(latest); }
  },
);

it.each(['codex', 'claude-code', 'antigravity'] as const)(
  'follows only new eligible %s identities into a paused Team queue after restart', async sourceId => {
    const { host, create, source, status, read, readSource, ask, discover, nativeWrites, changeFeed, dataRoot } =
      await setupSourceFeed(sourceId);
    const previous = feedPrompt('already-seen', 'PRIVATE_BASELINE_PROMPT');
    const objective = 'Review the new goal instance';
    const goalLink = sourceId === 'codex' ? { codexCreatedAt: 1_700_000_802 }
      : { goalId: sourceId === 'claude-code' ? randomUUID() : 'b'.repeat(64) };
    const baselineGoalIdentity = sourceId === 'codex' ? { codexCreatedAt: 1_700_000_801 }
      : { instanceId: sourceId === 'claude-code' ? randomUUID() : 'a'.repeat(64) };
    const goalIdentity = 'goalId' in goalLink ? { instanceId: goalLink.goalId } : { codexCreatedAt: goalLink.codexCreatedAt };
    const newPrompt = feedPrompt('new-prompt');
    const secondPrompt = feedPrompt('second-prompt');
    const attachment = feedPrompt('attached-prompt', 'PRIVATE_ATTACHMENT_PROMPT', 1);
    const command = feedPrompt('command-prompt', '/native-command');
    const baseline: ObservedCodexNativeQueueStatus = {
      ...status, items: [previous], goal: { objective, status: 'active', ...baselineGoalIdentity },
    };
    const latest: ObservedCodexNativeQueueStatus = {
      ...status, items: [newPrompt, { ...previous, text: 'PRIVATE_BASELINE_EDIT' }, attachment, secondPrompt, command],
      goal: { objective, status: 'active', ...goalIdentity },
    };
    let watcher: ObserveTeams | undefined;
    try {
      expect((await read()).sourceFeeds).toEqual([]);
      const discoveries = discover.mock.calls.length;
      readSource.mockResolvedValue(baseline);
      const enabled = await changeFeed('startSourceFeed');
      expect(enabled.sourceFeeds).toEqual([{ source }]);
      expect(enabled.queue ?? []).toEqual([]);
      expect(enabled.queuePaused).not.toBe(true);
      expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
      host.close();

      vi.useFakeTimers();
      watcher = create();
      readSource.mockClear().mockResolvedValue(latest);
      watcher.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      expect(discover).toHaveBeenCalledTimes(discoveries);
      const admitted = await watcher.request({ action: 'read', workspaceId });
      const afterInspector = discover.mock.calls.length;
      expect(admitted).toMatchObject({ sourceFeeds: [{ source }], revision: enabled.revision + 1,
        routeKey: enabled.routeKey, queuePaused: true, runs: [] });
      expect(admitted).not.toHaveProperty('sourceFeedState');
      expect(admitted.queue?.map(({ id: _id, ...item }) => item)).toEqual([
        { source: { ...source, ...goalLink }, goal: objective, supervisor: codex, workers: [agy] },
        { source: { ...source, itemId: newPrompt.id }, goal: newPrompt.text, supervisor: codex, workers: [agy] },
        { source: { ...source, itemId: secondPrompt.id }, goal: secondPrompt.text, supervisor: codex, workers: [agy] },
      ]);
      await tickSourceWatch();
      expect((await watcher.request({ action: 'read', workspaceId })).revision).toBe(admitted.revision);
      const persisted = readdirSync(dataRoot).map(file => readFileSync(path.join(dataRoot, file), 'utf8')).join('\n');
      const policyView = await watcher.request({ action: 'policy', workspaceId });
      for (const text of [previous.text, 'PRIVATE_BASELINE_EDIT', attachment.text, command.text]) {
        expect(persisted).not.toContain(text);
        expect(JSON.stringify(admitted)).not.toContain(text);
      }
      expect(JSON.stringify(policyView)).not.toContain(newPrompt.text);
      expect(discover).toHaveBeenCalledTimes(afterInspector);
      for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
    } finally { watcher?.close(); host.close(); }
  },
);

it('follows a goal created paused after enrollment once it activates, while excluding the baseline goal', async () => {
  const { host, create, source, status, read, readSource, changeFeed, ask } = await setupSourceFeed();
  const objective = 'Review a paused goal';
  const previousStamp = 1_700_000_810;
  const newStamp = previousStamp + 1;
  const row = feedPrompt('while-goal-paused');
  const goalState = (codexCreatedAt: number, state: 'paused' | 'active') => ({
    ...status, items: codexCreatedAt === newStamp ? [row] : [], goal: { objective, status: state, codexCreatedAt },
  });
  let restarted: ObserveTeams | undefined;
  try {
    readSource.mockResolvedValue(goalState(previousStamp, 'paused'));
    const enabled = await changeFeed('startSourceFeed');
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockResolvedValue(goalState(previousStamp, 'active'));
    await tickSourceWatch();
    expect(await read()).toMatchObject({ revision: enabled.revision, queue: [] });
    readSource.mockResolvedValue(goalState(newStamp, 'paused'));
    await tickSourceWatch();
    expect(await read()).toMatchObject({ queuePaused: true, queue: [{ source: { ...source, itemId: row.id }, goal: row.text }] });
    host.close();

    restarted = create();
    readSource.mockClear().mockResolvedValue(goalState(newStamp, 'active'));
    restarted.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    const followed = await restarted.request({ action: 'read', workspaceId });
    expect(followed).toMatchObject({ queuePaused: true, runs: [], queue: [
      { source: { ...source, itemId: row.id }, goal: row.text },
      { source: { ...source, codexCreatedAt: newStamp }, goal: objective, supervisor: codex, workers: [agy] },
    ] });
    await tickSourceWatch();
    expect((await restarted.request({ action: 'read', workspaceId })).queue).toEqual(followed.queue);
    expect(ask).not.toHaveBeenCalled();
  } finally { restarted?.close(); host.close(); }
});

it('keeps the feed ledger through foreground admissions, local removal and restart', async () => {
  const { host, create, source, status, readSource, changeFeed, ask } = await setupSourceFeed();
  const manual = feedPrompt('manual-import');
  const submitted = feedPrompt('foreground-submit');
  const rows = [manual, submitted, feedPrompt('automatic')];
  const entry = (row: ReturnType<typeof feedPrompt>) => ({
    id: randomUUID(), source: { ...source, itemId: row.id }, goal: row.text,
  });
  let reopened: ObserveTeams | undefined;
  let restarted: ObserveTeams | undefined;
  try {
    let current = await changeFeed('startSourceFeed');
    readSource.mockResolvedValue({ ...status, items: rows });
    const manualEntry = entry(manual);
    current = await host.request({ action: 'importSourceQueue', workspaceId, revision: current.revision,
      routeKey: current.routeKey!, entries: [manualEntry] });
    const submittedEntry = entry(submitted);
    const accepted = await host.request({ action: 'submit', workspaceId, routeKey: current.routeKey!, ...submittedEntry });
    expect(accepted.admission?.state).toBe('accepted');
    current = await host.request({ action: 'read', workspaceId });
    for (const { id } of [manualEntry, submittedEntry]) {
      current = await host.request({ action: 'removeQueued', workspaceId, revision: current.revision, itemId: id });
    }
    expect(current.queue).toEqual([]);
    host.close();

    vi.useFakeTimers();
    reopened = create();
    reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    const followed = await reopened.request({ action: 'read', workspaceId });
    expect(followed).toMatchObject({ queuePaused: true, queue: [{
      source: { ...source, itemId: rows[2]!.id }, goal: rows[2]!.text, supervisor: codex, workers: [agy],
    }] });
    await expect(reopened.request({ action: 'importSourceQueue', workspaceId, revision: followed.revision,
      routeKey: followed.routeKey!, entries: [entry(rows[2]!)] })).rejects.toThrow();
    const removed = await reopened.request({ action: 'removeQueued', workspaceId, revision: followed.revision,
      itemId: followed.queue![0]!.id });
    reopened.close();

    restarted = create();
    restarted.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(await restarted.request({ action: 'read', workspaceId })).toMatchObject({
      sourceFeeds: [{ source }], revision: removed.revision, queuePaused: true, queue: [], runs: [],
    });
    expect(ask).not.toHaveBeenCalled();
  } finally { restarted?.close(); reopened?.close(); host.close(); }
});

it('defers new source rows beyond supervisor capacity and follows them in order when space opens', async () => {
  const { host, source, status, read, submit, readSource, changeFeed, ask } = await setupSourceFeed();
  const rows = [feedPrompt('first'), feedPrompt('second')];
  try {
    const { revision, routeKey } = await changeFeed('startSourceFeed');
    await host.request({ action: 'pauseQueue', workspaceId, revision });
    for (let i = 0; i < MAX_TEAM_QUEUED_GOALS - 1; i++) {
      await submit(routeKey!, randomUUID(), `Queued Team prompt ${i}`);
    }
    readSource.mockResolvedValue({ ...status, items: rows });
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    const fullQueue = await read();
    expect(fullQueue.queue).toHaveLength(MAX_TEAM_QUEUED_GOALS);
    expect(fullQueue.queue?.at(-1)?.source).toEqual({ ...source, itemId: rows[0]!.id });
    await tickSourceWatch();
    expect((await read()).revision).toBe(fullQueue.revision);
    await host.request({ action: 'removeQueued', workspaceId, revision: fullQueue.revision,
      itemId: fullQueue.queue![0]!.id });
    await tickSourceWatch();
    const refilled = await read();
    expect(refilled.queue).toHaveLength(MAX_TEAM_QUEUED_GOALS);
    expect(refilled.queue?.slice(-2).map(item => item.source)).toEqual(rows.map(row => ({ ...source, itemId: row.id })));
    expect(refilled.queuePaused).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('stops scanning when the source identity ledger is full and disables the feed offline', async () => {
  const { host, create, source, status, read, readSource, changeFeed, dataRoot } = await setupSourceFeed();
  let reopened: ObserveTeams | undefined;
  try {
    await changeFeed('startSourceFeed');
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    // Ineligible commands still occupy their original provider identities.
    const rowsPerSnapshot = 50;
    for (let batch = 0; batch < Math.ceil(MAX_TEAM_FEED_KEYS / rowsPerSnapshot); batch++) {
      readSource.mockResolvedValue({ ...status,
        items: Array.from({ length: rowsPerSnapshot }, (_, index) => feedPrompt(`command-${batch}-${index}`, '/native-command')),
      });
      await tickSourceWatch();
    }
    const full = await read();
    expect(full).toMatchObject({ sourceFeeds: [{ source, full: true }], queue: [], runs: [] });
    const [savedFeed] = JSON.parse(statusFile(dataRoot)).sourceFeedState;
    readSource.mockClear().mockRejectedValue(new Error('Source offline'));
    const migrated = await host.request({ action: 'applyQueueRecipients', workspaceId, revision: full.revision, routeKey: full.routeKey!,
      itemIds: [], policy: { supervisor: agy, workers: [codex] }, retainFeeds: [source] });
    expect(migrated.sourceFeeds).toEqual(full.sourceFeeds);
    expect(JSON.parse(statusFile(dataRoot)).sourceFeedState).toEqual([{ ...savedFeed, routeKey: migrated.routeKey }]);
    host.close();

    reopened = create();
    reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(readSource).not.toHaveBeenCalled();
    expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({
      sourceFeeds: [{ source, full: true }], revision: migrated.revision, queue: [],
    });
    expect((await changeFeed('stopSourceFeed', reopened)).sourceFeeds).toEqual([]);
    expect(readSource).not.toHaveBeenCalled();
  } finally { reopened?.close(); host.close(); }
});

it('requires complete Antigravity evidence for baseline and both reads of a new prompt or goal', async () => {
  const { host, source, status, read, readSource, changeFeed, ask } = await setupSourceFeed('antigravity');
  const row = feedPrompt('pending');
  const observed: ObservedCodexNativeQueueStatus = {
    ...status, items: [row], goal: { status: 'active', instanceId: 'f'.repeat(64), objective: 'Review current goal' },
  };
  const noPositiveProof = { ...observed, antigravityQueueComplete: undefined };
  try {
    const before = await read();
    for (const incomplete of [noPositiveProof, { ...observed, queueUnavailable: true }, { ...observed, truncated: true },
      { ...observed, threadId: 'wrong-thread' }, { ...observed, items: [row, row] }]) {
      readSource.mockResolvedValueOnce(incomplete);
      await expect(changeFeed('startSourceFeed')).rejects.toThrow();
      expect(await read()).toEqual(before);
    }
    const enabled = await changeFeed('startSourceFeed');
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockClear().mockResolvedValueOnce(noPositiveProof);
    await tickSourceWatch();
    expect(readSource).toHaveBeenCalledTimes(1);
    expect((await read()).revision).toBe(enabled.revision);
    readSource.mockResolvedValueOnce(observed).mockResolvedValueOnce(noPositiveProof);
    await tickSourceWatch();
    expect(readSource).toHaveBeenCalledTimes(3);
    expect((await read()).revision).toBe(enabled.revision);
    readSource.mockResolvedValue(observed);
    await tickSourceWatch();
    expect((await read()).queue?.map(item => item.source)).toEqual([
      { ...source, goalId: observed.goal!.instanceId }, { ...source, itemId: row.id },
    ]);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('requires Codex to confirm the presence or absence of a goal before enrolling a feed', async () => {
  const { host, source, status, read, readSource, changeFeed } = await setupSourceFeed();
  const items = [feedPrompt('existing-native')];
  try {
    const before = await read();
    readSource.mockResolvedValueOnce({ ...status, goal: undefined, items });
    await expect(changeFeed('startSourceFeed')).rejects.toThrow();
    expect(await read()).toEqual(before);
    readSource.mockResolvedValueOnce({ ...status, items });
    expect(await changeFeed('startSourceFeed')).toMatchObject({ sourceFeeds: [{ source }], queue: [], runs: [] });
  } finally { host.close(); }
});

it('checks a feed request against the current route before reading or changing the source', async () => {
  const { host, source, read, readSource, changeFeed } = await setupSourceFeed();
  try {
    const before = await read();
    const start = { action: 'startSourceFeed', workspaceId, revision: before.revision, routeKey: before.routeKey!, source } as const;
    await expect(host.request({ ...start, revision: start.revision - 1 })).rejects.toThrow();
    await expect(host.request({ ...start, routeKey: 'f'.repeat(64) })).rejects.toThrow();
    await expect(host.request({ ...start, source: { ...source, itemId: 'foreign-item' } as TeamFeedSource })).rejects.toThrow();
    expect(readSource).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);
    const enabled = await changeFeed('startSourceFeed');
    await expect(host.request({ ...start, action: 'stopSourceFeed' })).rejects.toThrow();
    expect((await read()).sourceFeeds).toEqual(enabled.sourceFeeds);
    expect(readSource).toHaveBeenCalledTimes(1);
  } finally { host.close(); }
});

it('rotates feeds across conversations even when a source read fails and the Team queue is empty', async () => {
  const { host, source, status, read, readSource, changeFeed, ask } = await setupSourceFeed();
  const second: TeamFeedSource = { ...source, sessionId: 'second-session', threadId: 'second-thread' };
  const secondStatus = { ...status, sessionId: second.sessionId, threadId: second.threadId };
  const pending = deferredReply<ObservedCodexNativeQueueStatus>();
  try {
    await changeFeed('startSourceFeed');
    readSource.mockResolvedValueOnce(secondStatus);
    const enabled = await changeFeed('startSourceFeed', host, second);
    expect(enabled.sourceFeeds).toEqual(expect.arrayContaining([{ source }, { source: second }]));
    expect(enabled.queue ?? []).toEqual([]);
    readSource.mockClear();
    const row = feedPrompt('second-only');
    readSource.mockImplementation((_id, link) => link.threadId === source.threadId ? pending.promise
      : Promise.resolve({ ...secondStatus, items: [row] }));
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(readSource.mock.calls).toEqual([[workspaceId, source]]);
    await vi.advanceTimersByTimeAsync(3 * sourceWatchIntervalMs);
    expect(readSource).toHaveBeenCalledTimes(1);
    pending.reject(new Error('Source offline'));
    await vi.advanceTimersByTimeAsync(0);
    await tickSourceWatch();
    expect(readSource.mock.calls.slice(1)).toEqual([[workspaceId, second], [workspaceId, second]]);
    expect(await read()).toMatchObject({ queuePaused: true, queue: [{ source: { ...second, itemId: row.id }, goal: row.text }] });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); pending.resolve(status); }
});

it.each(['native text changes', 'the local queue changes', 'the Team changes', 'the Team reviews a retained feed', 'the workspace scope changes',
  'the user stops the feed', 'the host closes'] as const)(
  'discards automatic admission when %s during confirmation', async change => {
    const { host, create, scope, source, status, read, save, readSource, changeFeed, ask, discover } = await setupSourceFeed();
    const row = feedPrompt('new');
    const latest = { ...status, items: [row] };
    const pending = deferredReply<ObservedCodexNativeQueueStatus>();
    try {
      const enabled = await changeFeed('startSourceFeed');
      readSource.mockClear().mockResolvedValueOnce(latest).mockReturnValueOnce(pending.promise);
      vi.useFakeTimers();
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      expect((await read()).revision).toBe(enabled.revision);

      let current = enabled;
      if (change === 'the local queue changes') {
        current = await host.request({ action: 'pauseQueue', workspaceId, revision: current.revision });
      } else if (change === 'the Team changes') {
        current = await save(current.revision, { supervisor: codexWorker, workers: [agy] });
        expect(current.sourceFeeds).toEqual([]);
      } else if (change === 'the Team reviews a retained feed') {
        current = await host.request({ action: 'applyQueueRecipients', workspaceId, revision: current.revision, routeKey: current.routeKey!,
          itemIds: [], policy: { supervisor: codexWorker, workers: [agy] }, retainFeeds: [source] });
        expect(current.sourceFeeds).toEqual([{ source }]);
      } else if (change === 'the workspace scope changes') {
        scope.mockReturnValue('replacement-scope');
      } else if (change === 'the user stops the feed') {
        readSource.mockRejectedValue(new Error('Source offline'));
        current = await changeFeed('stopSourceFeed');
        expect(current.sourceFeeds).toEqual([]);
      } else if (change === 'the host closes') host.close();
      const discoveries = discover.mock.calls.length;
      pending.resolve(change === 'native text changes' ? { ...status, items: [{ ...row, text: 'Changed at source' }] } : latest);
      await vi.advanceTimersByTimeAsync(0);
      expect(discover).toHaveBeenCalledTimes(discoveries);
      if (change === 'the workspace scope changes') scope.mockImplementation(id => id === workspaceId ? 'scope' : undefined);

      const reopened = create();
      try {
        const persisted = await reopened.request({ action: 'read', workspaceId });
        expect(persisted).toMatchObject({ revision: current.revision, sourceFeeds: current.sourceFeeds, runs: [] });
        expect(persisted.queue ?? []).toEqual([]);
      } finally { reopened.close(); }
      if (change === 'the Team changes' || change === 'the user stops the feed' || change === 'the host closes') {
        await tickSourceWatch();
        expect(readSource).toHaveBeenCalledTimes(2);
      } else if (change === 'the Team reviews a retained feed') {
        readSource.mockResolvedValue(latest);
        await tickSourceWatch();
        expect(await read()).toMatchObject({ queuePaused: true, runs: [], queue: [
          { supervisor: codexWorker, workers: [agy], source: { ...source, itemId: row.id }, goal: row.text },
        ] });
      }
      expect(ask).not.toHaveBeenCalled();
    } finally { host.close(); pending.resolve(latest); }
  },
);

async function setupMirroredFeed(sourceId: TeamFeedSource['sourceId'] = 'codex', mirror?: true) {
  const env = await setupSourceFeed(sourceId);
  const { source, status, readSource, host, changeFeed, read } = env;
  const a = feedPrompt('source-a', 'First linked prompt');
  const b = feedPrompt('source-b', 'Second linked prompt');
  const goalIdentity = sourceId === 'codex' ? { codexCreatedAt: 1_700_000_820 }
    : { instanceId: sourceId === 'claude-code' ? randomUUID() : 'd'.repeat(64) };
  const goal = { ...goalIdentity, objective: 'Verify the source goal', status: 'active' as const };
  const goalLink = 'instanceId' in goalIdentity ? { ...source, goalId: goalIdentity.instanceId } : { ...source, ...goalIdentity };
  const observed = { ...status, items: [a, b], goal };
  readSource.mockResolvedValue(observed);
  const enabled = await changeFeed('startSourceFeed', host, source, mirror);
  await host.request({ action: 'pauseQueue', workspaceId, revision: enabled.revision });
  const entries = [
    { id: randomUUID(), source: { ...source, itemId: a.id }, goal: a.text },
    { id: randomUUID(), goal: 'Independent Team prompt' },
    { id: randomUUID(), source: goalLink, goal: goal.objective },
    { id: randomUUID(), source: { ...source, itemId: b.id }, goal: b.text },
  ];
  for (const entry of entries) {
    const receipt = await host.request({ action: 'submit', workspaceId, routeKey: enabled.routeKey!, ...entry });
    expect(receipt.admission?.state).toBe('accepted');
  }
  return { ...env, a, b, observed, before: await read() };
}

it('retains reviewed feeds and rebinds only selected goals before continuing sync after restart', async () => {
  const { host, create, source, changeFeed, observed, readSource, dataRoot, ask, nativeWrites } = await setupMirroredFeed('codex', true);
  const dropped = { ...source, sessionId: 'other-session', threadId: 'other-thread' };
  let reopened: ObserveTeams | undefined;
  try {
    readSource.mockResolvedValueOnce({ ...dropped, state: 'ready', items: [], goal: null });
    const before = await changeFeed('startSourceFeed', host, dropped);
    const [first, local, goal, second] = before.queue!;
    const recipients = { supervisor: agy, workers: [codex] };
    const [savedFeed] = JSON.parse(statusFile(dataRoot)).sourceFeedState;
    const request = { action: 'applyQueueRecipients' as const, workspaceId, revision: before.revision, routeKey: before.routeKey!,
      itemIds: [first!.id, goal!.id, second!.id], policy: recipients, retainFeeds: [source] };
    readSource.mockClear().mockRejectedValue(new Error('Source offline'));
    const result = await host.request(request);
    expect(result).toMatchObject({ ...recipients, revision: before.revision + 1, queuePaused: true, queueFeedReview: true,
      sourceFeeds: [{ source, mirror: true }], runs: [] });
    expect(result.queue).toEqual([{ ...first, ...recipients }, local, { ...goal, ...recipients }, { ...second, ...recipients }]);
    expect(result.routeKey).not.toBe(before.routeKey);
    expect(JSON.parse(statusFile(dataRoot)).sourceFeedState).toEqual([{ ...savedFeed, routeKey: result.routeKey }]);
    expect(readSource).not.toHaveBeenCalled();
    host.close();

    reopened = create();
    const read = () => reopened!.request({ action: 'read', workspaceId });
    expect(await read()).toEqual(result);
    const newer = feedPrompt('new-after-transfer');
    readSource.mockResolvedValue({ ...observed, items: [observed.items![1]!, { ...observed.items![0]!, text: 'Edited linked prompt' }, newer],
      goal: { ...observed.goal, objective: 'Edited linked goal' } });
    vi.useFakeTimers();
    reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    const followed = await read();
    const addition = followed.queue?.at(-1);
    expect(addition).toMatchObject({ ...recipients, source: { ...source, itemId: newer.id }, goal: newer.text });
    expect(followed).toMatchObject({ queuePaused: true, runs: [], queue: [
      { ...second, ...recipients }, local, { ...goal, ...recipients, goal: 'Edited linked goal' },
      { ...first, ...recipients, goal: 'Edited linked prompt' }, addition,
    ] });
    await tickSourceWatch();
    expect(await read()).toEqual(followed);
    expect(readSource.mock.calls.every(([id, link]) => id === workspaceId && link.sessionId === source.sessionId)).toBe(true);
    for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
  } finally { reopened?.close(); host.close(); }
});

it('changes recipients for an existing feed with an empty unpaused queue and pauses future additions', async () => {
  const { host, source, status, readSource, changeFeed, ask, nativeWrites, read, policy, dataRoot } = await setupSourceFeed();
  const baseline = feedPrompt('previously-seen');
  const nextPrompt = feedPrompt('new-prompt');
  try {
    readSource.mockResolvedValue({ ...status, items: [baseline] });
    const before = await changeFeed('startSourceFeed');
    expect(before).toMatchObject({ queue: [], queuePaused: false, queueFeedReview: true });
    expect(await policy()).not.toHaveProperty('queueFeedReview');
    const recipients = { supervisor: agy, workers: [codex] };
    const saved = await host.request({ action: 'applyQueueRecipients', workspaceId, revision: before.revision,
      routeKey: before.routeKey!, itemIds: [], policy: recipients, retainFeeds: [source] });
    expect(saved).toMatchObject({ ...recipients, queue: [], queuePaused: true, sourceFeeds: [{ source }] });
    expect(saved.routeKey).not.toBe(before.routeKey);
    expect(statusFile(dataRoot)).not.toContain('queueFeedReview');
    vi.useFakeTimers();
    readSource.mockResolvedValue({ ...status, items: [baseline, nextPrompt] });
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    expect(await read()).toMatchObject({ queuePaused: true, runs: [], queue: [
      { ...recipients, source: { ...source, itemId: nextPrompt.id }, goal: nextPrompt.text },
    ] });
    for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('rejects invalid or stale retained feed selections without saving either policy or feeds', async () => {
  const { host, changeFeed, source, discover, readSource, dataRoot } = await setupSourceFeed();
  try {
    const before = await changeFeed('startSourceFeed');
    const request = { action: 'applyQueueRecipients' as const, workspaceId, revision: before.revision, routeKey: before.routeKey!,
      itemIds: [], policy: { supervisor: agy, workers: [codex] }, retainFeeds: [source] };
    const probes = discover.mock.calls.length;
    const stored = statusFile(dataRoot);
    const invalid = [{ retainFeeds: undefined }, { retainFeeds: [] }, { retainFeeds: Array(1) }, { retainFeeds: source },
      { retainFeeds: [source, { ...source }] }, { retainFeeds: [{ ...source, threadId: 'unregistered' }] },
      { retainFeeds: [{ ...source, mirror: true }] }, { policy: { supervisor: codex, workers: [agy], defaultForObserve: true } },
      { revision: before.revision - 1 }, { routeKey: 'f'.repeat(64) }, { itemIds: [randomUUID()] }];
    for (const override of invalid) await expect(host.request({ ...request, ...override } as ObserveTeamRequest)).rejects.toThrow();
    const { policy: _policy, ...withoutPolicy } = request;
    await expect(host.request(withoutPolicy)).rejects.toThrow('Invalid source feed review');
    expect(discover).toHaveBeenCalledTimes(probes);
    expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
    expect(statusFile(dataRoot)).toBe(stored);
  } finally { host.close(); }
});

it('keeps all ledgers when toggling the default route with or without a waiting recipient review', async () => {
  const { host, create, source, status, changeFeed, readSource, save, dataRoot, ask, nativeWrites } = await setupSourceFeed();
  const reopened = create();
  try {
    const initial = await host.request({ action: 'pauseQueue', workspaceId, revision: 1 });
    const queued = await host.request({ action: 'enqueue', workspaceId, revision: initial.revision, goal: 'Review with a new team' });
    const recipients = { supervisor: agy, workers: [codex, codexWorker] };
    await save(queued.revision, recipients);
    readSource.mockResolvedValueOnce({ ...status, items: [feedPrompt('seen')] });
    await changeFeed('startSourceFeed', host, source, true);
    const second = { ...source, sessionId: 'second-session', threadId: 'second-thread' };
    readSource.mockResolvedValueOnce({ ...status, ...second, items: [feedPrompt('also-seen')] });
    const before = await changeFeed('startSourceFeed', host, second);
    const ledgers = JSON.parse(statusFile(dataRoot)).sourceFeedState;
    readSource.mockClear();
    const defaultOn = await save(before.revision, { ...recipients, defaultForObserve: true });
    expect(defaultOn).toMatchObject({ defaultForObserve: true, sourceFeeds: before.sourceFeeds, queue: before.queue });
    expect(defaultOn.routeKey).not.toBe(before.routeKey);
    expect(JSON.parse(statusFile(dataRoot)).sourceFeedState).toEqual(ledgers.map((feed: object) => ({ ...feed, routeKey: defaultOn.routeKey })));
    const updated = await host.request({ action: 'applyQueueRecipients', workspaceId, revision: defaultOn.revision,
      routeKey: defaultOn.routeKey!, itemIds: [queued.queue![0]!.id], policy: { ...recipients, workers: [codexWorker, codex] } });
    expect(updated).not.toHaveProperty('defaultForObserve');
    expect(updated.routeKey).not.toBe(defaultOn.routeKey);
    expect(updated.queue).toEqual([{ ...queued.queue![0], supervisor: agy, workers: [codexWorker, codex] }]);
    expect(JSON.parse(statusFile(dataRoot)).sourceFeedState).toEqual(ledgers.map((feed: object) => ({ ...feed, routeKey: updated.routeKey })));
    expect(updated.sourceFeeds).toEqual(before.sourceFeeds);
    host.close();
    expect((await reopened.request({ action: 'read', workspaceId })).sourceFeeds).toEqual(before.sourceFeeds);
    expect(readSource).not.toHaveBeenCalled();
    for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
  } finally { reopened.close(); host.close(); }
});

it('rejects a retained feed review if the feed is stopped during recipient discovery', async () => {
  const { host, source, discover, read, changeFeed, ask, readSource, nativeWrites, dataRoot } = await setupSourceFeed();
  const probe = deferredReply<TeamRuntime[]>();
  try {
    const before = await changeFeed('startSourceFeed');
    discover.mockReturnValueOnce(probe.promise);
    const pending = host.request({ action: 'applyQueueRecipients', workspaceId, revision: before.revision, routeKey: before.routeKey!,
      itemIds: [], policy: { supervisor: agy, workers: [codex] }, retainFeeds: [source] });
    const rejection = expect(pending).rejects.toThrow('Team changed');
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    readSource.mockClear();
    const stopped = await host.request({ action: 'stopSourceFeed', workspaceId, revision: before.revision, routeKey: before.routeKey!, source });
    const stored = statusFile(dataRoot);
    probe.resolve(inventory);
    await rejection;
    expect(await read()).toEqual(stopped);
    expect(statusFile(dataRoot)).toBe(stored);
    for (const operation of [ask, readSource, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
  } finally { probe.resolve(inventory); host.close(); }
});

it.each(['codex', 'claude-code', 'antigravity'] as const)(
  'mirrors confirmed %s prompt edits, goal edits and prompt order in one paused revision after restart',
  async sourceId => {
    const { host, create, a, b, observed, before, source, readSource, changeFeed, ask, nativeWrites } =
      await setupMirroredFeed(sourceId, true);
    const [first, local, goal, second] = before.queue!;
    const newcomer = feedPrompt('source-new', 'New linked prompt');
    const edit = 'Revise the second linked prompt';
    const objective = 'Revise the existing goal';
    const latest = { ...observed, items: [{ ...b, text: edit }, newcomer, a], goal: { ...observed.goal, objective } };
    let reopened: ObserveTeams | undefined;
    try {
      expect(before.sourceFeeds).toEqual([{ source, mirror: true }]);
      host.close();
      reopened = create();
      const readReopened = () => reopened!.request({ action: 'read', workspaceId });
      expect((await readReopened()).sourceFeeds).toEqual([{ source, mirror: true }]);

      vi.useFakeTimers();
      readSource.mockClear().mockResolvedValue(latest);
      reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      const current = await readReopened();
      expect(current).toMatchObject({ revision: before.revision + 1, queuePaused: true, runs: [] });
      const added = current.queue?.find(item => item.source?.itemId === newcomer.id);
      expect(added).toMatchObject({ source: { ...source, itemId: newcomer.id }, goal: newcomer.text, supervisor: codex, workers: [agy] });
      expect(current.queue).toEqual([{ ...second, goal: edit }, local, { ...goal, goal: objective }, added, first]);
      await tickSourceWatch();
      expect(await readReopened()).toEqual(current);

      readSource.mockClear().mockRejectedValue(new Error('App closed'));
      const stopped = await changeFeed('stopSourceFeed', reopened);
      expect(stopped).toMatchObject({ sourceFeeds: [], queue: current.queue, queuePaused: true });
      expect(readSource).not.toHaveBeenCalled();
      readSource.mockResolvedValue({ ...latest, items: [a, { ...b, text: 'Change after stop' }, newcomer] });
      await tickSourceWatch();
      expect(await readReopened()).toEqual(stopped);
      for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
    } finally { reopened?.close(); host.close(); }
  },
);

it('keeps new-items-only feeds from changing existing prompts or goals', async () => {
  const { host, b, a, observed, before, source, read, readSource, ask } = await setupMirroredFeed();
  const newcomer = feedPrompt('source-new', 'New linked prompt');
  try {
    expect(before.sourceFeeds).toEqual([{ source }]);
    readSource.mockResolvedValue({ ...observed, items: [newcomer, { ...b, text: 'Edited prompt' }, a],
      goal: { ...observed.goal, objective: 'Edited goal' } });
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    const current = await read();
    expect(current.queue?.slice(0, -1)).toEqual(before.queue);
    expect(current.queue?.at(-1)).toMatchObject({ source: { ...source, itemId: newcomer.id }, goal: newcomer.text });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each(['the provider changes the order during confirmation', 'the provider edits an existing goal during confirmation',
  'the local item is removed during confirmation'] as const)(
  'discards the read when %s', async change => {
    const { host, observed, a, b, before, source, read, readSource, ask } = await setupMirroredFeed('codex', true);
    const pending = deferredReply<ObservedCodexNativeQueueStatus>();
    const latest = { ...observed, items: [{ ...b, text: 'Edited prompt' }, a],
      goal: { ...observed.goal, objective: 'Edited goal' } };
    try {
      readSource.mockClear().mockResolvedValueOnce(latest).mockReturnValueOnce(pending.promise);
      vi.useFakeTimers();
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      expect(await read()).toEqual(before);

      let expected = before;
      if (change === 'the local item is removed during confirmation') {
        expected = await host.request({ action: 'removeQueued', workspaceId, revision: before.revision, itemId: before.queue![1]!.id });
      }
      pending.resolve(change === 'the provider changes the order during confirmation'
        ? { ...latest, items: [...latest.items].reverse() }
        : change === 'the provider edits an existing goal during confirmation'
          ? { ...latest, goal: { ...latest.goal, objective: 'Another goal edit' } } : latest);
      await vi.advanceTimersByTimeAsync(0);
      expect(await read()).toEqual(expected);
      expect(ask).not.toHaveBeenCalled();
    } finally { host.close(); pending.resolve(latest); }
  },
);

it.each(['order changed', 'prompt changed', 'goal changed', 'source unavailable'] as const)(
  'keeps the Team queue paused on resume if its mirror reports %s', async change => {
    const { host, observed, a, b, before, source, read, readSource, ask, nativeWrites } = await setupMirroredFeed('codex', true);
    try {
      // Even a local head must not release a pending stale mirrored conversation.
      const [first, local, goal, second] = before.queue!;
      const reordered = await host.request({ action: 'reorderQueued', workspaceId, revision: before.revision,
        itemIds: [local!.id, first!.id, goal!.id, second!.id] });
      readSource.mockClear().mockResolvedValue(change === 'source unavailable' ? undefined
        : change === 'order changed' ? { ...observed, items: [b, a] }
          : change === 'prompt changed' ? { ...observed, items: [a, { ...b, text: 'Edited prompt' }] }
            : { ...observed, goal: { ...observed.goal, objective: 'Edited goal' } });
      await expect(host.request({ action: 'resumeQueue', workspaceId, revision: reordered.revision })).rejects.toThrow();
      expect(readSource).toHaveBeenCalledWith(workspaceId, source);
      expect(await read()).toEqual(reordered);
      for (const operation of [ask, ...nativeWrites]) expect(operation).not.toHaveBeenCalled();
    } finally { host.close(); }
  },
);

it('changes follow mode in place without losing unseen prompts, replaying the baseline or sending work', async () => {
  const { host, status, source, read, readSource, changeFeed, ask, nativeWrites } = await setupSourceFeed();
  const baseline = feedPrompt('original');
  const pending = feedPrompt('pending');
  const newer = feedPrompt('newer');
  try {
    readSource.mockResolvedValue({ ...status, items: [baseline] });
    const initial = await changeFeed('startSourceFeed');
    const toggle = { action: 'setSourceFeedMirror', workspaceId, source, routeKey: initial.routeKey! } as const;
    // The first source message is absent for the duration of reconfiguration.
    readSource.mockResolvedValue({ ...status, items: [pending] });
    const enabled = await host.request({ ...toggle, revision: initial.revision, mirror: true });
    expect(enabled).toEqual({ ...initial, revision: initial.revision + 1, sourceFeeds: [{ source, mirror: true }] });
    expect(await host.request({ ...toggle, revision: enabled.revision, mirror: true })).toEqual(enabled);
    vi.useFakeTimers();
    readSource.mockResolvedValue({ ...status, items: [baseline, pending] });
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    await tickSourceWatch();
    const accepted = await read();
    expect(accepted.queue?.map(item => item.goal)).toEqual([pending.text]);
    readSource.mockClear().mockRejectedValue(new Error('Offline'));
    const stopped = await host.request({ ...toggle, revision: accepted.revision, mirror: false });
    expect(readSource).not.toHaveBeenCalled();
    expect(stopped).toEqual({ ...accepted, revision: accepted.revision + 1, sourceFeeds: [{ source }] });
    readSource.mockResolvedValue({ ...status, items: [newer, { ...pending, text: 'Edited' }, baseline] });
    await tickSourceWatch();
    expect((await read()).queue?.map(item => item.goal)).toEqual([pending.text, newer.text]);
    for (const fn of [ask, ...nativeWrites]) expect(fn).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('rejects a mode change for a missing, stale, malformed or unverifiable source', async () => {
  const { host, read, readSource, source, changeFeed, status } = await setupSourceFeed();
  try {
    const before = await read();
    const request = { action: 'setSourceFeedMirror', workspaceId, mirror: true, routeKey: before.routeKey!, source } as const;
    await expect(host.request({ ...request, revision: before.revision })).rejects.toThrow();
    const watching = await changeFeed('startSourceFeed');
    await expect(host.request({ ...request, revision: before.revision })).rejects.toThrow();
    const change = { ...request, revision: watching.revision };
    for (const patch of [{ mirror: null }, { mirror: 'true' }, { mirror: 1 }, { mirror: undefined }, { extra: true }]) {
      await expect(host.request({ ...change, ...patch } as ObserveTeamRequest)).rejects.toThrow();
    }
    readSource.mockResolvedValue({ ...status, truncated: true });
    await expect(host.request(change)).rejects.toThrow();
    expect(await read()).toEqual(watching);
    const pending = deferredReply<ObservedCodexNativeQueueStatus>();
    readSource.mockReturnValueOnce(pending.promise);
    const enabling = host.request(change);
    const stopped = await changeFeed('stopSourceFeed');
    pending.resolve(status);
    await expect(enabling).rejects.toThrow();
    expect(await read()).toEqual(stopped);
    expect(stopped.sourceFeeds).toEqual([]);
  } finally { host.close(); }
});

it('rejects invalid source mirror flags without creating or deleting a feed', async () => {
  const { host, read, readSource, source, changeFeed } = await setupSourceFeed();
  try {
    const before = await read();
    const start = { action: 'startSourceFeed', workspaceId, revision: before.revision, routeKey: before.routeKey!, source } as const;
    for (const mirror of [false, 1, 'true', null, undefined]) {
      await expect(host.request({ ...start, mirror } as ObserveTeamRequest)).rejects.toThrow();
    }
    expect(readSource).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);

    const enabled = await changeFeed('startSourceFeed', host, source, true);
    await expect(host.request({ ...start, action: 'stopSourceFeed', revision: enabled.revision, mirror: true } as ObserveTeamRequest))
      .rejects.toThrow();
    expect(await read()).toEqual(enabled);
    expect(readSource).toHaveBeenCalledExactlyOnceWith(workspaceId, source);
  } finally { host.close(); }
});

it('continues syncing linked items after the feed reaches its tracked identity limit', async () => {
  const { host, observed, a, b, source, read, readSource, ask } = await setupMirroredFeed('codex', true);
  try {
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    for (let batch = 0; batch < Math.ceil(MAX_TEAM_FEED_KEYS / 48); batch++) {
      readSource.mockResolvedValue({ ...observed, items: [a, b,
        ...Array.from({ length: 48 }, (_, index) => feedPrompt(`limit-${batch}-${index}`, '/command'))] });
      await tickSourceWatch();
    }
    const full = await read();
    expect(full.sourceFeeds).toEqual([{ source, mirror: true, full: true }]);
    const [first, local, goal, second] = full.queue!;
    readSource.mockClear().mockResolvedValue({ ...observed, items: [b, { ...a, text: 'Edited after limit' }, feedPrompt('beyond-limit')] });
    await tickSourceWatch();
    expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
    expect(await read()).toMatchObject({ revision: full.revision + 1, sourceFeeds: full.sourceFeeds, queuePaused: true, runs: [],
      queue: [second, local, goal, { ...first, goal: 'Edited after limit' }] });
    expect((await read()).queue).toHaveLength(4);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('also checks the mirrored goal when resuming with a verified prompt order', async () => {
  const { host, observed, before, source, read, readSource, ask } = await setupMirroredFeed('codex', true);
  try {
    const first = before.queue![0]!;
    // The selected prompt order still agrees. The goal has changed independently.
    readSource.mockClear().mockResolvedValue({ ...observed, goal: { ...observed.goal, objective: 'An updated native goal' } });
    await expect(host.request({ action: 'resumeQueue', workspaceId, revision: before.revision, followOrderItemId: first.id }))
      .rejects.toThrow();
    expect(readSource).toHaveBeenCalledWith(workspaceId, source);
    expect(await read()).toEqual(before);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('pauses before starting another queued run if native order changed during the first run', async () => {
  const { host, observed, a, b, before, source, read, readSource, ask } = await setupMirroredFeed('codex', true);
  const reply = deferredReply();
  try {
    const [first, local, goal, second] = before.queue!;
    const queued = await host.request({ action: 'reorderQueued', workspaceId, revision: before.revision,
      itemIds: [local!.id, first!.id, goal!.id, second!.id] });
    ask.mockReturnValueOnce(reply.promise);
    const resumed = await host.request({ action: 'resumeQueue', workspaceId, revision: queued.revision });
    expect(resumed.queuePaused).toBe(false);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask.mock.calls[0]![1]).toContain(local!.goal);

    readSource.mockClear().mockResolvedValue({ ...observed, items: [b, a] });
    reply.resolve(final);
    await vi.waitFor(async () => expect(await read()).toMatchObject({ queuePaused: true, queue: [first, goal, second],
      runs: [{ id: local!.id, status: 'completed' }] }));
    expect(readSource).toHaveBeenCalledWith(workspaceId, source);
    expect(ask).toHaveBeenCalledTimes(1);
  } finally { host.close(); reply.resolve(final); }
});

it('links one queued local goal to a freshly revalidated identified active source and persists it', async () => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'link-session', threadId: 'link-thread', goalId: randomUUID() };
  const goal = 'Review the release notes';
  const status: ObservedCodexNativeQueueStatus = {
    sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [],
    goal: { objective: goal, status: 'active', instanceId: source.goalId },
  };
  const readSource = vi.fn(async () => status);
  const { host, create, ask, policy, read } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await policy();
    const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    expect(await host.request({ action: 'submit', workspaceId, routeKey: paused.routeKey!, id: itemId, goal })).toMatchObject({ admission: { state: 'accepted' } });
    const before = await read();
    const target: TeamGoalLinkTarget = { kind: 'link', source, status: 'active' };
    const linked = await host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target });
    expect(linked).toMatchObject({ revision: before.revision + 1, queuePaused: true,
      queue: [{ id: itemId, goal, source }] });
    expect(readSource).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
    const reopened = create();
    try {
      expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({ queuePaused: true, queue: [{ id: itemId, goal, source }] });
    } finally { reopened.close(); }
  } finally { host.close(); }
});

it.each(['identity', 'status'] as const)('rejects a queued goal link when the second source read changes %s', async changed => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'recheck-session', threadId: 'recheck-thread', goalId: randomUUID() };
  const goal = 'Keep the reviewed wording';
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [],
    goal: { objective: goal, status: 'active', instanceId: source.goalId } };
  const changedStatus: ObservedCodexNativeQueueStatus = changed === 'identity'
    ? { ...status, goal: { ...status.goal!, instanceId: randomUUID() } }
    : { ...status, goal: { ...status.goal!, status: 'paused' } };
  const readSource = vi.fn().mockResolvedValueOnce(status).mockResolvedValueOnce(changedStatus);
  const { host, policy, read, ask } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    const accepted = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal });
    const before = await read();
    const target: TeamGoalLinkTarget = { kind: 'link', source, status: 'active' };
    await expect(host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target })).rejects.toThrow();
    expect(readSource).toHaveBeenCalledTimes(2);
    expect(await read()).toMatchObject({ revision: accepted.revision, queuePaused: true, queue: [{ id: itemId, goal }] });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('leaves a queued item unchanged when a Codex goal creation is unconfirmed', async () => {
  const source = { sourceId: 'codex' as const, sessionId: 'create-session', threadId: 'create-thread' };
  const sourceRevision = 'b'.repeat(64);
  const readSource = vi.fn(async (): Promise<ObservedCodexNativeQueueStatus> => ({ sessionId: source.sessionId, threadId: source.threadId,
    state: 'ready', revision: sourceRevision, writeEnabled: true, items: [], goal: null }));
  const createTeamCodexGoal = vi.fn(async () => undefined);
  const { host, policy, read, ask } = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, undefined, createTeamCodexGoal);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID(), goal = 'Wait for confirmed native creation';
    const accepted = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal });
    const before = await read();
    const target: TeamGoalLinkTarget = { kind: 'create', source, sourceRevision };
    await expect(host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target })).rejects.toThrow();
    expect(createTeamCodexGoal).toHaveBeenCalledTimes(1);
    expect(await read()).toMatchObject({ revision: accepted.revision, queuePaused: true, queue: [{ id: itemId, goal }] });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('creates a paused Codex goal with the reviewed source revision and does not re-import it on activation', async () => {
  const feed: TeamFeedSource = { sourceId: 'codex', sessionId: 'create-roundtrip', threadId: 'create-thread' };
  const sourceRevision = 'c'.repeat(64);
  const createdAt = 1_700_000_920;
  const goal = 'Draft the migration summary';
  const empty: ObservedCodexNativeQueueStatus = { sessionId: feed.sessionId, threadId: feed.threadId, state: 'ready',
    revision: sourceRevision, writeEnabled: true, items: [], goal: null };
  const pausedGoal = codexGoalStatus(feed.sessionId, feed.threadId, goal, 'paused', createdAt);
  const activeGoal = codexGoalStatus(feed.sessionId, feed.threadId, goal, 'active', createdAt);
  const readSource = vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(pausedGoal)
    .mockResolvedValueOnce(pausedGoal).mockResolvedValue(activeGoal);
  const createTeamCodexGoal = vi.fn(async (_workspaceId: string, _source: TeamFeedSource, _goal: string,
    _revision: string, current: () => boolean) => current() ? pausedGoal : undefined);
  const { host, create, policy, read, ask } = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, undefined, createTeamCodexGoal);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    const accepted = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal });
    const before = await read();
    const target: TeamGoalLinkTarget = { kind: 'create', source: feed, sourceRevision };
    const linked = await host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target });
    const source: TeamSourceLink = { ...feed, codexCreatedAt: createdAt };
    expect(createTeamCodexGoal).toHaveBeenCalledTimes(1);
    expect(createTeamCodexGoal.mock.calls[0]?.slice(0, 4)).toEqual([workspaceId, feed, goal, sourceRevision]);
    expect(createTeamCodexGoal.mock.calls[0]?.[4]()).toBe(false);
    expect(linked).toMatchObject({ revision: accepted.revision + 1, queuePaused: true,
      queue: [{ id: itemId, goal, source }] });
    expect(ask).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const reopened = create();
    try {
      reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      await tickSourceWatch();
      const afterActivation = await reopened.request({ action: 'read', workspaceId });
      expect(afterActivation.queue).toEqual([{ ...linked.queue![0] }]);
      expect(afterActivation.revision).toBe(linked.revision);
      expect(readSource).toHaveBeenCalledWith(workspaceId, feed);
      expect(readSource).toHaveBeenCalledWith(workspaceId, source);
    } finally { reopened.close(); }
  } finally { host.close(); }
});

it.each([
  ['missing goal', undefined, undefined, false],
  ['read-only Codex', null, undefined, false],
  ['stale source revision', null, 'd'.repeat(64), true],
] as const)('does not create a Codex goal when the first read has %s', async (_label, nativeGoal, overrideRevision, expectWrite) => {
  const feed: TeamFeedSource = { sourceId: 'codex', sessionId: 'guard-create', threadId: 'guard-thread' };
  const sourceRevision = 'e'.repeat(64);
  const status: ObservedCodexNativeQueueStatus = { sessionId: feed.sessionId, threadId: feed.threadId, state: 'ready',
    revision: sourceRevision, ...(expectWrite ? { writeEnabled: true } : {}), items: [],
    ...(nativeGoal !== undefined ? { goal: nativeGoal } : {}) };
  const readSource = vi.fn(async () => status);
  const createTeamCodexGoal = vi.fn(async () => undefined);
  const { host, policy, read } = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, undefined, createTeamCodexGoal);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID(), goal = 'Do not overwrite native work';
    const accepted = await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal });
    const before = await read();
    const target: TeamGoalLinkTarget = { kind: 'create', source: feed, sourceRevision: overrideRevision ?? sourceRevision };
    await expect(host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target })).rejects.toThrow();
    expect(createTeamCodexGoal).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ revision: accepted.revision, queue: [{ id: itemId, goal }] });
  } finally { host.close(); }
});

it('accepts an identified active Antigravity goal when its prompt queue is unavailable', async () => {
  const source: TeamSourceLink = { sourceId: 'antigravity', sessionId: 'agy-link', threadId: 'agy-thread', goalId: 'f'.repeat(64) };
  const goal = 'Continue the active review';
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    items: [], queueUnavailable: true, goal: { objective: goal, status: 'active', instanceId: source.goalId } };
  const readSource = vi.fn(async () => status);
  const { host, policy, read, ask } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal });
    const before = await read();
    const target: TeamGoalLinkTarget = { kind: 'link', source, status: 'active' };
    const linked = await host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target });
    expect(linked.queue).toMatchObject([{ id: itemId, goal, source }]);
    expect(readSource).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('rejects a second queued item that would duplicate an existing native goal link', async () => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'duplicate-link', threadId: 'duplicate-thread', goalId: randomUUID() };
  const goal = 'One native goal, one local link';
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [],
    goal: { objective: goal, status: 'active', instanceId: source.goalId } };
  const readSource = vi.fn(async () => status);
  const { host, policy, read } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id, goal });
    const first = await read();
    const target: TeamGoalLinkTarget = { kind: 'link', source, status: 'active' };
    const linked = await host.request({ action: 'linkQueuedGoal', workspaceId, revision: first.revision, itemId: ids[0]!, target });
    await expect(host.request({ action: 'linkQueuedGoal', workspaceId, revision: linked.revision, itemId: ids[1]!, target })).rejects.toThrow();
    expect((await read()).queue).toMatchObject([{ id: ids[0], source }, { id: ids[1], goal }]);
  } finally { host.close(); }
});

it('cancels a create when workspace scope changes during the native write', async () => {
  const feed: TeamFeedSource = { sourceId: 'codex', sessionId: 'scope-create', threadId: 'scope-thread' };
  const sourceRevision = '9'.repeat(64);
  const goal = 'Keep this queued until the workspace is current';
  const empty: ObservedCodexNativeQueueStatus = { sessionId: feed.sessionId, threadId: feed.threadId, state: 'ready',
    revision: sourceRevision, writeEnabled: true, items: [], goal: null };
  const created = codexGoalStatus(feed.sessionId, feed.threadId, goal, 'paused', 1_700_000_921);
  const readSource = vi.fn(async () => empty);
  let changeScope = () => {};
  const createTeamCodexGoal = vi.fn(async (_workspaceId: string, _source: TeamFeedSource, _goal: string,
    _revision: string, _current: () => boolean) => { changeScope(); return created; });
  const env = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, undefined, createTeamCodexGoal);
  changeScope = () => env.scope.mockImplementation(() => 'replacement-scope');
  try {
    const initial = await env.policy();
    await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal });
    const before = await env.read();
    const target: TeamGoalLinkTarget = { kind: 'create', source: feed, sourceRevision };
    await expect(env.host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target })).rejects.toThrow();
    expect(createTeamCodexGoal).toHaveBeenCalledTimes(1);
    env.scope.mockImplementation(id => id === workspaceId ? 'scope' : undefined);
    expect(await env.read()).toMatchObject({ queue: [{ id: itemId, goal }] });
  } finally { env.host.close(); }
});

it('links a newly appended prompt only after exact native readback', async () => {
  const source: TeamFeedSource = { sourceId: 'codex', sessionId: 'sync-readback', threadId: 'sync-readback-thread' };
  const sourceRevision = 'e'.repeat(64);
  const beforeWrite: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    revision: sourceRevision, writeEnabled: true, addEnabled: true, items: [], goal: null };
  const afterWrite = { ...beforeWrite, revision: 'f'.repeat(64), items: [feedPrompt('native-written', 'Read back this prompt')] };
  let live = beforeWrite;
  const readSource = vi.fn(async () => live);
  const preparePromptSync = vi.fn(async () => async () => { live = afterWrite; return { outcome: 'confirmed' as const, nativeItemId: 'native-written' }; });
  const pendingNativeMove = vi.fn(async () => undefined);
  const { host, policy, read } = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, pendingNativeMove, undefined, preparePromptSync);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal: 'Read back this prompt' });
    const before = await read();
    const target: TeamHandoffTarget = { sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId };
    const plan = { source, entries: [{ itemId, goal: 'Read back this prompt' }], append: { target, revision: sourceRevision } };
    const result = await host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan });
    expect(result.queue).toMatchObject([{ id: itemId, goal: 'Read back this prompt', source: { ...source, itemId: 'native-written' } }]);
    expect(result.promptSyncReceipt).toMatchObject({ linkedIds: [itemId], outcome: 'confirmed' });
    expect(result.queueHandoff).toBeUndefined();
  } finally { host.close(); }
});

it('retains the confirmed first append when a second native write reports changed', async () => {
  const source: TeamFeedSource = { sourceId: 'codex', sessionId: 'sync-prefix', threadId: 'sync-prefix-thread' };
  const revision = '1'.repeat(64);
  let live: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    revision, writeEnabled: true, addEnabled: true, items: [], goal: null };
  const readSource = vi.fn(async () => live);
  let writes = 0;
  const preparePromptSync = vi.fn(async () => async () => {
    writes++;
    if (writes === 1) {
      live = { ...live, revision: '2'.repeat(64), items: [feedPrompt('native-prefix', 'Append one')] };
      return { outcome: 'confirmed' as const, nativeItemId: 'native-prefix' };
    }
    return 'changed' as const;
  });
  const pendingNativeMove = vi.fn(async () => undefined);
  const { host, policy, read } = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, pendingNativeMove, undefined, preparePromptSync);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const ids = [randomUUID(), randomUUID()];
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: ids[0]!, goal: 'Append one' });
    await read();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: ids[1]!, goal: 'Append two' });
    const before = await read();
    const target: TeamHandoffTarget = { sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId };
    const plan = { source, entries: [{ itemId: ids[0]!, goal: 'Append one' }, { itemId: ids[1]!, goal: 'Append two' }],
      append: { target, revision } };
    const result = await host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan });
    expect(result.queue).toMatchObject([{ id: ids[0], source: { ...source, itemId: 'native-prefix' } }, { id: ids[1], goal: 'Append two' }]);
    expect(result.promptSyncReceipt).toMatchObject({ linkedIds: [ids[0]], outcome: 'changed' });
    expect(result.queueHandoff).toBeUndefined();
    expect(writes).toBe(2);
  } finally { host.close(); }
});

it('keeps an append hold when workspace scope changes during the native write', async () => {
  const source: TeamFeedSource = { sourceId: 'codex', sessionId: 'sync-scope', threadId: 'sync-scope-thread' };
  const revision = '3'.repeat(64);
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    revision, writeEnabled: true, addEnabled: true, items: [], goal: null };
  const readSource = vi.fn(async () => status);
  let switchScope = () => {};
  const preparePromptSync = vi.fn(async () => async () => { switchScope(); return 'unknown' as const; });
  const pendingNativeMove = vi.fn(async () => undefined);
  const env = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, pendingNativeMove, undefined, preparePromptSync);
  try {
    const initial = await env.policy();
    await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal: 'Stay held on scope change' });
    const before = await env.read();
    const target: TeamHandoffTarget = { sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId };
    const plan = { source, entries: [{ itemId, goal: 'Stay held on scope change' }], append: { target, revision } };
    switchScope = () => env.scope.mockReturnValue('replacement-scope');
    await expect(env.host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan })).rejects.toThrow();
    env.scope.mockImplementation(id => id === workspaceId ? 'scope' : undefined);
    const held = await env.read();
    expect(held).toMatchObject({ queuePaused: true, queueHandoff: { itemId, target, link: true } });
    expect(preparePromptSync).toHaveBeenCalledTimes(1);
  } finally { env.host.close(); }
});

it('rejects malformed or stale link requests before reading the native source', async () => {
  const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'invalid-link', threadId: 'invalid-thread', goalId: randomUUID() };
  const status = linkedGoalStatus(source, 'A goal to link', 'active');
  const readSource = vi.fn(async () => status);
  const { host, policy, read } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal: 'A goal to link' });
    const before = await read();
    const target: TeamGoalLinkTarget = { kind: 'link', source, status: 'active' };
    const valid = { action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target } as const;
    await expect(host.request({ ...valid, extra: true } as ObserveTeamRequest)).rejects.toThrow();
    await expect(host.request({ ...valid, revision: before.revision - 1 })).rejects.toThrow();
    expect(readSource).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);
  } finally { host.close(); }
});

it('does not link a Codex goal when the native creation receipt has different text', async () => {
  const feed: TeamFeedSource = { sourceId: 'codex', sessionId: 'wrong-receipt', threadId: 'wrong-thread' };
  const sourceRevision = '8'.repeat(64);
  const goal = 'The local reviewed goal';
  const empty: ObservedCodexNativeQueueStatus = { sessionId: feed.sessionId, threadId: feed.threadId, state: 'ready',
    revision: sourceRevision, writeEnabled: true, items: [], goal: null };
  const readSource = vi.fn(async () => empty);
  const createTeamCodexGoal = vi.fn(async () => codexGoalStatus(feed.sessionId, feed.threadId, 'Different native text', 'paused', 1_700_000_922));
  const env = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, undefined, createTeamCodexGoal);
  try {
    const initial = await env.policy();
    await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal });
    const before = await env.read();
    const target: TeamGoalLinkTarget = { kind: 'create', source: feed, sourceRevision };
    await expect(env.host.request({ action: 'linkQueuedGoal', workspaceId, revision: before.revision, itemId, target })).rejects.toThrow();
    expect(createTeamCodexGoal).toHaveBeenCalledTimes(1);
    const unchanged = await env.read();
    expect(unchanged.queue).toMatchObject([{ id: itemId, goal }]);
    expect(unchanged.queue?.[0]).not.toHaveProperty('source');
  } finally { env.host.close(); }
});

it('links exact unique native prompt matches in reviewed Team order and leaves the queue paused', async () => {
  const sourceId = 'codex' as const;
  const source: TeamFeedSource = { sourceId, sessionId: 'sync-link', threadId: 'sync-link-thread' };
  const a = feedPrompt('native-a', 'Prompt A');
  const b = feedPrompt('native-b', 'Prompt B');
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    revision: 'a'.repeat(64), items: [a, b], goal: null };
  const readSource = vi.fn(async () => status);
  const { host, read, ask } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await host.request({ action: 'read', workspaceId });
    const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const ids = [randomUUID(), randomUUID()];
    await host.request({ action: 'submit', workspaceId, routeKey: paused.routeKey!, id: ids[0]!, goal: a.text });
    const afterA = await read();
    await host.request({ action: 'submit', workspaceId, routeKey: afterA.routeKey!, id: ids[1]!, goal: b.text });
    const before = await read();
    const plan = { source, entries: [{ itemId: ids[0]!, goal: a.text, nativeId: a.id }, { itemId: ids[1]!, goal: b.text, nativeId: b.id }] };
    await expect(host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision,
      plan: { ...plan, entries: [...plan.entries].reverse() } })).rejects.toThrow();
    expect(await read()).toEqual(before);
    const result = await host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan });
    expect(result.queue).toMatchObject([
      { id: ids[0], goal: a.text, source: { ...source, itemId: a.id } },
      { id: ids[1], goal: b.text, source: { ...source, itemId: b.id } },
    ]);
    expect(result.queuePaused).toBe(true);
    expect(result.queueReviewIds).toEqual(ids);
    expect(result.promptSyncReceipt).toMatchObject({ linkedIds: ids, outcome: 'confirmed' });
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each([
  ['duplicate native text', [feedPrompt('native-a', 'Same'), feedPrompt('native-b', 'Same')]],
  ['changed native text', [feedPrompt('native-a', 'Changed')]],
] as const)('does not link a prompt plan with %s', async (_case, nativeItems) => {
  const source: TeamFeedSource = { sourceId: 'codex', sessionId: 'sync-duplicate', threadId: 'sync-duplicate-thread' };
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    revision: 'b'.repeat(64), items: [...nativeItems], goal: null };
  const readSource = vi.fn(async () => status);
  const { host, read } = await setup(false, undefined, async () => true, undefined, readSource);
  try {
    const initial = await host.request({ action: 'read', workspaceId });
    const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: paused.routeKey!, id: itemId, goal: 'Same' });
    const before = await read();
    const plan = { source, entries: [{ itemId, goal: 'Same', nativeId: 'native-a' }] };
    await expect(host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan })).rejects.toThrow();
    expect((await read()).queue).toEqual(before.queue);
  } finally { host.close(); }
});

it.each(['changed', 'unknown'] as const)('keeps the confirmed prompt prefix and makes %s append recoverable', async outcome => {
  const source = { sourceId: 'codex' as const, sessionId: 'sync-source', threadId: 'sync-thread' };
  const sourceRevision = 'c'.repeat(64);
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    revision: sourceRevision, writeEnabled: true, addEnabled: true, items: [feedPrompt('native-a', 'Append prompt A')], goal: null };
  const readSource = vi.fn(async () => status);
  const preparePromptSync = vi.fn(async () => async () => outcome);
  const pendingNativeMove = vi.fn(async () => undefined);
  const env = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, pendingNativeMove, undefined, preparePromptSync);
  const { host, policy, read } = env;
  try {
    const initial = await policy();
    await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const firstId = randomUUID(), secondId = randomUUID();
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: firstId, goal: 'Append prompt A' });
    await host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: secondId, goal: 'Append prompt B' });
    const before = await read();
    const target = { sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId };
    const plan = { source, entries: [{ itemId: firstId, goal: 'Append prompt A', nativeId: 'native-a' }, { itemId: secondId, goal: 'Append prompt B' }],
      append: { target, revision: sourceRevision } };
    const result = await host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan });
    expect(preparePromptSync).toHaveBeenCalledTimes(1);
    expect(result.queuePaused).toBe(true);
    expect(result.queueReviewIds).toEqual([firstId]);
    if (outcome === 'unknown') {
      expect(result.queueHandoff).toMatchObject({ itemId: secondId, target, link: true });
      expect(result.promptSyncReceipt).toMatchObject({ linkedIds: [firstId], outcome: 'unknown' });
      host.close();
      const reopened = env.create();
      try {
        expect(await reopened.request({ action: 'read', workspaceId })).toMatchObject({
          queuePaused: true, queueHandoff: { itemId: secondId, target, link: true }, queueReviewIds: [firstId],
        });
        await expect(reopened.request({ action: 'syncQueuedPrompts', workspaceId, revision: result.revision, plan })).rejects.toThrow();
        expect(preparePromptSync).toHaveBeenCalledTimes(1);
      } finally { reopened.close(); }
    } else {
      expect(result.queue).toMatchObject([{ id: firstId, goal: 'Append prompt A', source: { ...source, itemId: 'native-a' } }, { id: secondId, goal: 'Append prompt B' }]);
      expect(result.promptSyncReceipt).toMatchObject({ linkedIds: [firstId], outcome: 'changed' });
    }
  } finally { host.close(); }
});

it.each([
  ['incomplete queue', { antigravityQueueComplete: undefined }],
  ['unavailable queue', { antigravityQueueComplete: true, queueUnavailable: true }],
] as const)('retains an Antigravity sync hold after recovery sees an %s', async (_label, invalidEvidence) => {
  const source: TeamFeedSource = { sourceId: 'antigravity', sessionId: 'sync-agy', threadId: 'sync-agy-thread' };
  const target: TeamHandoffTarget = { sourceId: 'antigravity', sessionId: source.sessionId, threadId: source.threadId, model: 'two' };
  const nativeId = 'native-appended';
  let status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    antigravityQueueComplete: true, antigravityEnqueue: { model: 'two', revision: 'd'.repeat(64) }, items: [] };
  const readSource = vi.fn(async () => status);
  const pendingNativeMove = vi.fn(async () => nativeId);
  const preparePromptSync = vi.fn(async () => async () => 'unknown' as const);
  const env = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, pendingNativeMove, undefined, preparePromptSync);
  const initial = await env.policy();
  try {
    await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal: 'Append to Antigravity' });
    const before = await env.read();
    const plan = { source, entries: [{ itemId, goal: 'Append to Antigravity' }], append: { target, revision: 'd'.repeat(64) } };
    const held = await env.host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan });
    expect(held.queueHandoff).toMatchObject({ itemId, target, link: true });
    status = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [{ id: nativeId, text: 'Append to Antigravity', nonTextItems: 0 }],
      ...invalidEvidence };
    const recovered = await env.host.request({ action: 'read', workspaceId });
    expect(recovered.queueHandoff).toMatchObject({ itemId, target, link: true });
    expect(recovered.queue).toMatchObject([{ id: itemId, goal: 'Append to Antigravity' }]);
    expect(pendingNativeMove).toHaveBeenCalledTimes(2);
    expect(preparePromptSync).toHaveBeenCalledTimes(1);
  } finally { env.host.close(); }
});

it('recovers an exact appended prompt link without preparing a second write', async () => {
  const source: TeamFeedSource = { sourceId: 'codex', sessionId: 'sync-recovery', threadId: 'sync-recovery-thread' };
  const revision = '4'.repeat(64);
  let status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    revision, writeEnabled: true, addEnabled: true, items: [], goal: null };
  const readSource = vi.fn(async () => status);
  const pendingNativeMove = vi.fn(async () => 'native-recovered');
  const preparePromptSync = vi.fn(async () => async () => 'unknown' as const);
  const env = await setup(false, undefined, async () => true, undefined, readSource,
    undefined, undefined, undefined, undefined, undefined, pendingNativeMove, undefined, preparePromptSync);
  try {
    const initial = await env.policy();
    await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
    const itemId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: itemId, goal: 'Recover this native append' });
    const before = await env.read();
    const target: TeamHandoffTarget = { sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId };
    const plan = { source, entries: [{ itemId, goal: 'Recover this native append' }], append: { target, revision } };
    const held = await env.host.request({ action: 'syncQueuedPrompts', workspaceId, revision: before.revision, plan });
    expect(held.queueHandoff).toMatchObject({ itemId, target, link: true });
    status = { ...status, revision: '5'.repeat(64), items: [feedPrompt('native-recovered', 'Recover this native append')] };
    const recovered = await env.host.request({ action: 'read', workspaceId });
    expect(recovered.queueHandoff).toBeUndefined();
    expect(recovered.queue).toMatchObject([{ id: itemId, goal: 'Recover this native append', source: { ...source, itemId: 'native-recovered' } }]);
    expect(recovered.handoffReceipt).toMatchObject({ itemId, outcome: 'confirmed', recoveredFrom: 'codex' });
    expect(pendingNativeMove).toHaveBeenCalledTimes(2);
    expect(preparePromptSync).toHaveBeenCalledTimes(1);
  } finally { env.host.close(); }
});

async function setupClaudePromptSync(goals: string[], items: ObservedCodexNativeQueueStatus['items'] = [], canRecover = true) {
  const source = { sourceId: 'claude-code' as const, sessionId: 'sync-claude', threadId: 'sync-claude-thread' };
  const revision = '1'.repeat(64);
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId,
    state: 'ready', items, claudeHandoff: { revision } };
  const readSource = vi.fn(async () => status);
  type Prepare = NonNullable<ConstructorParameters<typeof ObserveTeams>[15]>;
  const send = vi.fn<NonNullable<Awaited<ReturnType<Prepare>>>>(async () => 'confirmed');
  const preparePromptSync = vi.fn<Prepare>(async () => send);
  const completedClaudeMove = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[12]>>(async () => false);
  const env = await setup(false, undefined, async () => true, undefined, readSource, undefined, undefined, undefined,
    undefined, canRecover ? completedClaudeMove : undefined, undefined, undefined, preparePromptSync);
  const initial = await env.policy();
  await env.host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
  const entries = goals.map(goal => ({ itemId: randomUUID(), goal, move: true as const }));
  for (const { itemId, goal } of entries) await env.submit(initial.routeKey!, itemId, goal);
  const before = await env.read();
  const request = { action: 'syncQueuedPrompts' as const, workspaceId, revision: before.revision,
    plan: { source, entries, append: { target: source, revision } } };
  return { ...env, before, completedClaudeMove, entries, preparePromptSync, readSource, request, send, source, status };
}

it.each(['moves only', 'links and moves'] as const)('syncs paired Claude prompts with %s in Team order', async mode => {
  const mixed = mode === 'links and moves';
  const pending = feedPrompt('native-existing', 'Already pending in Claude');
  const goals = mixed ? ['First move', pending.text, 'Second move', 'Unselected'] : ['First move', 'Second move', 'Unselected'];
  const env = await setupClaudePromptSync(goals, mixed ? [pending] : []);
  const { host, before, entries, preparePromptSync, readSource, request, send, source, status } = env;
  try {
    const selected = entries.slice(0, -1).map(entry => mixed && entry.goal === pending.text
      ? { itemId: entry.itemId, goal: entry.goal, nativeId: pending.id } : entry);
    const moved = selected.filter(entry => 'move' in entry);
    const linkedIds: string[] = selected.filter(entry => 'nativeId' in entry).map(entry => entry.itemId);
    const nextRevision = '2'.repeat(64);
    send.mockImplementationOnce(async () => {
      readSource.mockResolvedValue({ ...status, claudeHandoff: { revision: nextRevision } });
      return 'confirmed';
    });
    expect(before.queueClaudeMoveSync).toBe(true);
    const result = await host.request({ ...request, plan: { ...request.plan, entries: selected } });
    expect(result.promptSyncReceipt).toEqual({ linkedIds, movedIds: moved.map(entry => entry.itemId), outcome: 'confirmed' });
    expect(result.queuePaused).toBe(true);
    expect(result.queueHandoff).toBeUndefined();
    expect(result.queueReviewIds ?? []).toEqual(linkedIds);
    expect(result.queue).toEqual(before.queue!.filter(row => !moved.some(entry => entry.itemId === row.id)).map(row =>
      linkedIds.includes(row.id) ? { ...row, source: { ...source, itemId: pending.id } } : row));
    expect(preparePromptSync).toHaveBeenCalledExactlyOnceWith(workspaceId, source, request.plan.append.revision, expect.any(Function));
    expect(send.mock.calls.map(([goal, revision]) => [goal, revision])).toEqual([
      ['First move', request.plan.append.revision], ['Second move', nextRevision],
    ]);
    expect(send.mock.calls[0]?.[3]).not.toEqual(send.mock.calls[1]?.[3]);
    expect(env.ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each(['move consent', 'exclusive pairing', 'recovery capability'] as const)('refuses a Claude sync without %s', async missing => {
  const env = await setupClaudePromptSync(['Keep this prompt local'], [], missing !== 'recovery capability');
  const { host, before, readSource, request, preparePromptSync, send, status } = env;
  try {
    if (missing === 'exclusive pairing') readSource.mockResolvedValue({ ...status, claudeHandoff: undefined });
    const entries = missing === 'move consent' ? env.entries.map(({ itemId, goal }) => ({ itemId, goal })) : env.entries;
    if (missing === 'recovery capability') expect(before.queueClaudeMoveSync).toBeUndefined();
    await expect(host.request({ ...request, plan: { ...request.plan, entries } })).rejects.toThrow();
    expect(await env.read()).toEqual(before);
    expect(preparePromptSync).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it.each(['pending rows change', 'native goal changes', 'next write is refused'] as const)('keeps the confirmed Claude prefix when %s', async change => {
  const pending = feedPrompt('native-existing', 'Already pending in Claude');
  const env = await setupClaudePromptSync([pending.text, 'Confirm this move', 'Keep this draft', 'Keep the last draft'], [pending]);
  const { host, before, entries, readSource, request, send, source, status } = env;
  try {
    const [first, moved, ...remaining] = entries;
    const { itemId, goal } = first!;
    const link = { itemId, goal, nativeId: pending.id };
    const next: ObservedCodexNativeQueueStatus = { ...status, claudeHandoff: { revision: '2'.repeat(64) } };
    if (change === 'pending rows change') next.items = [feedPrompt('native-new'), pending];
    if (change === 'native goal changes') next.goal = { instanceId: randomUUID(), objective: 'New Claude goal', status: 'active' };
    send.mockImplementationOnce(async () => { readSource.mockResolvedValue(next); return 'confirmed'; });
    send.mockResolvedValueOnce('changed');
    const result = await host.request({ ...request, plan: { ...request.plan, entries: [link, moved!, ...remaining] } });
    expect(result.promptSyncReceipt).toEqual({ linkedIds: [itemId], movedIds: [moved!.itemId], outcome: 'changed' });
    expect(result.queue).toEqual([{ ...before.queue![0], source: { ...source, itemId: pending.id } }, ...before.queue!.slice(2)]);
    expect(result.queuePaused).toBe(true);
    expect(result.queueReviewIds).toEqual([itemId]);
    expect(result.queueHandoff).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(change === 'next write is refused' ? 2 : 1);
    expect(env.ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('recovers an uncertain Claude sync move after restart without replaying the batch', async () => {
  const env = await setupClaudePromptSync(['Confirmed move', 'Recover this move', 'Unsent draft']);
  const { host, before, completedClaudeMove, dataRoot, entries, preparePromptSync, request, send, source } = env;
  try {
    send.mockResolvedValueOnce('confirmed').mockResolvedValueOnce('unknown');
    const held = await host.request(request);
    const itemId = entries[1]!.itemId;
    const marker = { itemId, target: source };
    const operationId = send.mock.calls[1]?.[3];
    expect(operationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(held.promptSyncReceipt).toEqual({ linkedIds: [], movedIds: [entries[0]!.itemId], outcome: 'unknown' });
    expect(held.queueHandoff).toEqual(marker);
    expect(held.queue).toEqual(before.queue!.slice(1));
    expect(JSON.stringify(held)).not.toContain(operationId);
    const stored = JSON.parse(readFileSync(path.join(dataRoot, readdirSync(dataRoot)[0]!), 'utf8'));
    expect(stored.queueHandoff).toEqual(marker);
    expect(stored.claudeMoveId).toBe(operationId);
    host.close();
    const reopened = env.create();
    try {
      const unresolved = await reopened.request({ action: 'read', workspaceId });
      expect(unresolved).toMatchObject({ queuePaused: true, queueHandoff: marker, queue: held.queue });
      expect(completedClaudeMove).toHaveBeenCalledWith(workspaceId, source, entries[1]!.goal, operationId);
      await expect(reopened.request({ ...request, revision: unresolved.revision,
        plan: { ...request.plan, entries: entries.slice(1) } })).rejects.toThrow();
      completedClaudeMove.mockResolvedValue(true);
      const recovered = await reopened.request({ action: 'read', workspaceId });
      expect(recovered.queueHandoff).toBeUndefined();
      expect(recovered.queuePaused).toBe(true);
      expect(recovered.queue).toEqual(before.queue!.slice(2));
      expect(recovered.handoffReceipt).toEqual({ itemId, outcome: 'confirmed' });
      expect(preparePromptSync).toHaveBeenCalledTimes(1);
      expect(send.mock.calls.map(([goal]) => goal)).toEqual(['Confirmed move', 'Recover this move']);
      expect(env.ask).not.toHaveBeenCalled();
    } finally { reopened.close(); }
  } finally { host.close(); }
});

it.each(['codex', 'claude-code', 'antigravity'] as const)(
  'links new identified %s prompts and active goals to unique waiting rows while paused', async sourceId => {
    const { host, source, status, read, readSource, submit, ask, nativeWrites } = await setupSourceFeed(sourceId);
    const baselinePrompt = feedPrompt('baseline-prompt', 'Already seen waiting text');
    const baselineGoal = goalOnlyEvidence(source, status, 1, 'Already seen goal');
    const newPrompt = feedPrompt('new-prompt', 'Match this prompt');
    const newGoal = goalOnlyEvidence(source, status, 2, 'Match this goal');
    const unmatched = feedPrompt('unmatched-prompt', 'Import this additively');
    try {
      const initial = await read();
      await host.request({ action: 'pauseQueue', workspaceId, revision: initial.revision });
      const ids = { baseline: randomUUID(), prompt: randomUUID(), goal: randomUUID(), untouched: randomUUID() };
      await submit(initial.routeKey!, ids.baseline, baselinePrompt.text);
      await submit(initial.routeKey!, ids.prompt, newPrompt.text);
      await submit(initial.routeKey!, ids.goal, newGoal.snapshot.goal.objective);
      await submit(initial.routeKey!, ids.untouched, 'Unrelated local task');
      const seeded = await read();
      const base = { ...status, goal: baselineGoal.snapshot.goal, items: [baselinePrompt] };
      readSource.mockResolvedValue(base);
      const started = await host.request({
        action: 'startSourceFeed', workspaceId, revision: seeded.revision, routeKey: seeded.routeKey!,
        source, mirror: true, matchWaiting: true,
      });
      expect(started).toMatchObject({
        sourceFeedMatching: true,
        sourceFeeds: [{ source, mirror: true, matchWaiting: true }],
      });
      const waitingById = new Map(started.queue!.map(item => [item.id, item]));
      vi.useFakeTimers();
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);

      await tickSourceWatch();
      expect((await read()).queue?.find(item => item.id === ids.baseline)?.source).toBeUndefined();

      readSource.mockClear().mockResolvedValue({
        ...status, goal: newGoal.snapshot.goal, items: [baselinePrompt, newPrompt, unmatched],
      });
      await tickSourceWatch();
      expect(readSource.mock.calls).toEqual([[workspaceId, source], [workspaceId, source]]);
      const after = await read();
      expect(after.queuePaused).toBe(true);
      expect(after.queue).toHaveLength(5);
      expect(after.queue?.find(item => item.id === ids.baseline)?.source).toBeUndefined();
      expect(after.queue?.find(item => item.id === ids.untouched)?.source).toBeUndefined();
      expect(after.queue?.find(item => item.id === ids.prompt)).toEqual({
        ...waitingById.get(ids.prompt)!, source: { ...source, itemId: newPrompt.id },
      });
      expect(after.queue?.find(item => item.id === ids.goal)).toEqual({
        ...waitingById.get(ids.goal)!, source: newGoal.linked,
      });
      expect(after.queue?.find(item => item.goal === unmatched.text)?.source).toEqual({ ...source, itemId: unmatched.id });
      expect(after.queueReviewIds).toEqual(expect.arrayContaining([ids.prompt, ids.goal]));
      for (const fn of [ask, ...nativeWrites]) expect(fn).not.toHaveBeenCalled();
    } finally { host.close(); }
  },
);

it('toggles source feed matching in place and preserves it across restart', async () => {
  const { host, create, source, status, readSource, changeFeed, submit, ask, nativeWrites } = await setupSourceFeed();
  let reopened: ObserveTeams | undefined;
  try {
    const watching = await changeFeed('startSourceFeed', host, source, true);
    const toggle = { action: 'setSourceFeedMatching', workspaceId, routeKey: watching.routeKey!, source } as const;
    await expect(host.request({ ...toggle, revision: watching.revision - 1, matchWaiting: true })).rejects.toThrow();
    for (const patch of [{ matchWaiting: 'true' }, { matchWaiting: null }, { matchWaiting: 1 }, { matchWaiting: undefined }]) {
      await expect(host.request({ ...toggle, revision: watching.revision, ...patch } as unknown as ObserveTeamRequest)).rejects.toThrow();
    }
    const enabled = await host.request({ ...toggle, revision: watching.revision, matchWaiting: true });
    expect(enabled).toMatchObject({
      revision: watching.revision + 1, sourceFeedMatching: true,
      sourceFeeds: [{ source, mirror: true, matchWaiting: true }],
    });
    expect(await host.request({ ...toggle, revision: enabled.revision, matchWaiting: true })).toEqual(enabled);

    readSource.mockClear().mockRejectedValue(new Error('Offline'));
    const disabled = await host.request({ ...toggle, revision: enabled.revision, matchWaiting: false });
    expect(readSource).not.toHaveBeenCalled();
    expect(disabled.sourceFeeds).toEqual([{ source, mirror: true }]);

    readSource.mockResolvedValue(status);
    const reenabled = await host.request({ ...toggle, revision: disabled.revision, matchWaiting: true });
    await host.request({ action: 'pauseQueue', workspaceId, revision: reenabled.revision });
    const rowId = randomUUID();
    await submit(reenabled.routeKey!, rowId, 'Survive restart match');
    host.close();

    reopened = create();
    const afterRestart = await reopened.request({ action: 'read', workspaceId });
    expect(afterRestart.sourceFeeds).toEqual([{ source, mirror: true, matchWaiting: true }]);
    vi.useFakeTimers();
    reopened.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockResolvedValue({ ...status, items: [feedPrompt('post-restart', 'Survive restart match')] });
    await tickSourceWatch();
    const linked = await reopened.request({ action: 'read', workspaceId });
    expect(linked.queuePaused).toBe(true);
    expect(linked.queue?.find(item => item.id === rowId)?.source).toEqual({ ...source, itemId: 'post-restart' });
    expect(linked.queueReviewIds).toContain(rowId);
    for (const fn of [ask, ...nativeWrites]) expect(fn).not.toHaveBeenCalled();
  } finally {
    reopened?.close();
    host.close();
  }
});

it('links a new identified goal to a unique waiting row in goals-only mode', async () => {
  const { host, source, status, read, readSource, submit, ask, nativeWrites } = await setupSourceFeed('claude-code');
  const existing = goalOnlyEvidence(source, status, 1, 'Seed goal');
  const next = goalOnlyEvidence(source, status, 2, 'Match goal only');
  try {
    readSource.mockResolvedValue(existing.snapshot);
    const before = await read();
    await host.request({ action: 'pauseQueue', workspaceId, revision: before.revision });
    const goalRowId = randomUUID();
    const promptRowId = randomUUID();
    await submit(before.routeKey!, goalRowId, next.snapshot.goal.objective);
    await submit(before.routeKey!, promptRowId, 'Ignore prompt in goals-only');
    const seeded = await read();
    const enabled = await host.request({
      action: 'startSourceFeed', workspaceId, revision: seeded.revision, routeKey: seeded.routeKey!,
      source, goalsOnly: true, matchWaiting: true,
    });
    expect(enabled.sourceFeeds).toEqual([{ source, goalsOnly: true, matchWaiting: true }]);
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockResolvedValue({ ...next.snapshot, items: [feedPrompt('ignored', 'Ignore prompt in goals-only')] });
    await tickSourceWatch();
    const after = await read();
    expect(after.queuePaused).toBe(true);
    expect(after.queue?.find(item => item.id === goalRowId)?.source).toEqual(next.linked);
    expect(after.queue?.find(item => item.id === promptRowId)?.source).toBeUndefined();
    expect(after.queueReviewIds).toContain(goalRowId);
    for (const fn of [ask, ...nativeWrites]) expect(fn).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('links a matching waiting row even when the queue is full', async () => {
  const { host, source, status, read, readSource, submit, ask, nativeWrites } = await setupSourceFeed();
  try {
    const before = await read();
    await host.request({ action: 'pauseQueue', workspaceId, revision: before.revision });
    const targetId = randomUUID();
    for (let i = 0; i < MAX_TEAM_QUEUED_GOALS - 1; i++) {
      await submit(before.routeKey!, randomUUID(), `Filler task ${i}`);
    }
    await submit(before.routeKey!, targetId, 'Match at full capacity');
    const full = await read();
    expect(full.queue).toHaveLength(MAX_TEAM_QUEUED_GOALS);
    const original = full.queue!.find(item => item.id === targetId)!;
    await host.request({
      action: 'startSourceFeed', workspaceId, revision: full.revision, routeKey: full.routeKey!,
      source, mirror: true, matchWaiting: true,
    });
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockResolvedValue({ ...status, items: [feedPrompt('full-match', 'Match at full capacity')] });
    await tickSourceWatch();
    const after = await read();
    expect(after.queue).toHaveLength(MAX_TEAM_QUEUED_GOALS);
    expect(after.queue?.find(item => item.id === targetId)).toEqual({
      ...original, source: { ...source, itemId: 'full-match' },
    });
    expect(after.queuePaused).toBe(true);
    expect(after.queueReviewIds).toContain(targetId);
    for (const fn of [ask, ...nativeWrites]) expect(fn).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('imports additively when multiple local waiting rows match the same text', async () => {
  const { host, source, status, read, readSource, submit, ask, nativeWrites } = await setupSourceFeed();
  try {
    const before = await read();
    await host.request({ action: 'pauseQueue', workspaceId, revision: before.revision });
    const firstId = randomUUID();
    const secondId = randomUUID();
    await submit(before.routeKey!, firstId, 'Ambiguous waiting prompt');
    await submit(before.routeKey!, secondId, 'Ambiguous waiting prompt');
    const seeded = await read();
    await host.request({
      action: 'startSourceFeed', workspaceId, revision: seeded.revision, routeKey: seeded.routeKey!,
      source, mirror: true, matchWaiting: true,
    });
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockResolvedValue({ ...status, items: [feedPrompt('ambig-1', 'Ambiguous waiting prompt')] });
    await tickSourceWatch();
    const after = await read();
    expect(after.queue).toHaveLength(3);
    expect(after.queue?.find(item => item.id === firstId)?.source).toBeUndefined();
    expect(after.queue?.find(item => item.id === secondId)?.source).toBeUndefined();
    expect(after.queue?.find(item => item.source?.itemId === 'ambig-1')?.goal).toBe('Ambiguous waiting prompt');
    for (const fn of [ask, ...nativeWrites]) expect(fn).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('gates a linked waiting row behind review after an active supervisor run completes', async () => {
  const { host, source, status, read, readSource, submit, ask, nativeWrites } = await setupSourceFeed();
  const reply = deferredReply();
  try {
    const before = await read();
    const enabled = await host.request({
      action: 'startSourceFeed', workspaceId, revision: before.revision, routeKey: before.routeKey!,
      source, mirror: true, matchWaiting: true,
    });
    ask.mockReturnValueOnce(reply.promise).mockResolvedValue(final);
    await submit(enabled.routeKey!, randomUUID(), 'Active supervisor task');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const waitingId = randomUUID();
    await submit(enabled.routeKey!, waitingId, 'Waiting task to link');
    vi.useFakeTimers();
    host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
    readSource.mockResolvedValue({ ...status, items: [feedPrompt('gate-1', 'Waiting task to link')] });
    await tickSourceWatch();
    const linked = await read();
    expect(linked.runs[0]?.status).toBe('running');
    expect(linked.queuePaused).toBe(true);
    expect(linked.queueReviewIds).toContain(waitingId);
    expect(linked.queue?.find(item => item.id === waitingId)?.source).toEqual({ ...source, itemId: 'gate-1' });
    reply.resolve(final);
    await vi.waitFor(async () => expect((await read()).runs[0]?.status).toBe('completed'));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(nativeWrites.every(fn => fn.mock.calls.length === 0)).toBe(true);
  } finally { host.close(); }
});

it.each(['Changed on reread', ' Consistent read required '])(
  'does not link or import when the second source read changes to "%s"', async changed => {
    const { host, source, status, read, readSource, submit, ask, nativeWrites } = await setupSourceFeed();
    try {
      const before = await read();
      await host.request({ action: 'pauseQueue', workspaceId, revision: before.revision });
      const rowId = randomUUID();
      await submit(before.routeKey!, rowId, 'Consistent read required');
      const seeded = await read();
      await host.request({
        action: 'startSourceFeed', workspaceId, revision: seeded.revision, routeKey: seeded.routeKey!,
        source, mirror: true, matchWaiting: true,
      });
      vi.useFakeTimers();
      host.startSourceWatch(() => [workspaceId], sourceWatchIntervalMs);
      readSource
        .mockResolvedValueOnce({ ...status, items: [feedPrompt('reread-1', 'Consistent read required')] })
        .mockResolvedValueOnce({ ...status, items: [feedPrompt('reread-1', changed)] });
      await tickSourceWatch();
      const after = await read();
      expect(after.queue).toHaveLength(1);
      expect(after.queue?.[0]?.source).toBeUndefined();
      expect(after.queueReviewIds).toBeUndefined();
      for (const fn of [ask, ...nativeWrites]) expect(fn).not.toHaveBeenCalled();
    } finally { host.close(); }
  });

async function setupCompletedCodexGoal(
  options: {
    nativeStatus?: 'active' | 'paused';
    sourceId?: TeamSourceLink['sourceId'];
    asPrompt?: boolean;
    controlSource?: ConstructorParameters<typeof ObserveTeams>[8];
  } = {},
) {
  const { nativeStatus = 'active', sourceId = 'codex', asPrompt = false } = options;
  const createdAt = 1_700_000_701;
  const sourceRevision = 'c'.repeat(64);
  const goal = 'Complete the verified linked Codex goal';
  const sessionId = `session-complete-${randomUUID()}`;
  const threadId = `thread-complete-${randomUUID()}`;
  const source: TeamSourceLink = sourceId === 'codex'
    ? (asPrompt ? { sourceId, sessionId, threadId, itemId: 'prompt-complete' } : { sourceId, sessionId, threadId, codexCreatedAt: createdAt })
    : { sourceId, sessionId, threadId, goalId: randomUUID() };
  let native: ObservedCodexNativeQueueStatus = sourceId === 'codex'
    ? {
      ...codexGoalStatus(sessionId, threadId, goal, 'active', createdAt),
      revision: sourceRevision,
      writeEnabled: true,
      ...(asPrompt ? { goal: undefined, items: [{ id: 'prompt-complete', text: goal, nonTextItems: 0, editable: true }] } : {}),
    }
    : linkedGoalStatus(source, goal, 'active');
  const readSource = vi.fn(async () => native);
  const validateSource = vi.fn(async () => true);
  const controlSource = options.controlSource ?? vi.fn(async (_workspace: string, _source: TeamSourceLink, _goal: string,
    intent: 'pause' | 'resume' | 'complete', _revision: string, _createdAt: number, current: () => boolean) => {
    expect(current()).toBe(true);
    if (intent === 'complete') native = { ...codexGoalStatus(sessionId, threadId, goal, 'complete', createdAt), revision: 'd'.repeat(64), writeEnabled: true };
    return 'confirmed' as const;
  });
  const env = await setup(false, undefined, validateSource, undefined, readSource, controlSource);
  env.ask.mockResolvedValueOnce(final);
  const initial = await env.policy();
  const runId = randomUUID();
  await env.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: runId, goal, source });
  await vi.waitFor(async () => expect((await env.read()).runs[0]).toMatchObject({ id: runId, status: 'completed' }));
  expect((await env.read()).runs[0]?.steps.at(-1)?.text).toBe('done');
  if (sourceId === 'codex' && !asPrompt && nativeStatus === 'paused') {
    native = { ...codexGoalStatus(sessionId, threadId, goal, 'paused', createdAt), revision: sourceRevision, writeEnabled: true };
  }
  return {
    ...env, runId, goal, source, createdAt, sourceRevision, readSource, validateSource, controlSource,
    getNative: () => native,
    setNative: (next: ObservedCodexNativeQueueStatus) => { native = next; },
  };
}

it.each(['active', 'paused'] as const)(
  'completes a verified %s linked Codex goal only on explicit review and reserves a revision without changing queue or history',
  async nativeStatus => {
    const env = await setupCompletedCodexGoal({ nativeStatus });
    try {
      expect(env.controlSource).not.toHaveBeenCalled();
      const paused = await env.host.request({ action: 'pauseQueue', workspaceId, revision: (await env.read()).revision });
      const queued = await env.host.request({ action: 'enqueue', workspaceId, revision: paused.revision, goal: 'Keep queued work intact' });
      const before = await env.read();
      expect(before.codexGoalCompletion).toBe(true);

      const completed = await env.host.request({
        action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: env.runId, sourceRevision: env.sourceRevision,
      });
      expect(env.controlSource).toHaveBeenCalledExactlyOnceWith(
        workspaceId, env.source, env.goal, 'complete', env.sourceRevision, env.createdAt, expect.any(Function),
      );
      expect(completed).toMatchObject({
        revision: before.revision + 1,
        goalCompletion: { runId: env.runId, sourceRevision: env.sourceRevision, outcome: 'confirmed' },
        queue: queued.queue,
        runs: before.runs,
      });
      expect(await env.read()).not.toHaveProperty('goalCompletion');

      await expect(env.host.request({
        action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: env.runId, sourceRevision: env.sourceRevision,
      })).rejects.toThrow();
      expect(env.controlSource).toHaveBeenCalledTimes(1);
    } finally {
      env.host.close();
    }
  },
);

it('rejects malformed completeCodexGoal requests, prompts, other providers and active runs without calling the writer', async () => {
  const goalEnv = await setupCompletedCodexGoal();
  const promptEnv = await setupCompletedCodexGoal({ asPrompt: true });
  const otherEnv = await setupCompletedCodexGoal({ sourceId: 'claude-code' });
  const activeSource: TeamSourceLink = { sourceId: 'codex', sessionId: 'session-complete-active', threadId: 'thread-complete-active', codexCreatedAt: 1_700_000_702 };
  const activeControl = vi.fn(async () => 'confirmed' as const);
  const activeEnv = await setup(false, undefined, async () => true, undefined,
    async () => ({ ...codexGoalStatus(activeSource.sessionId, activeSource.threadId, 'Still running', 'active', activeSource.codexCreatedAt), revision: 'e'.repeat(64), writeEnabled: true }),
    activeControl);
  const pending = deferredReply();
  activeEnv.ask.mockReturnValueOnce(pending.promise);
  try {
    const before = await goalEnv.read();
    const invalid: unknown[] = [
      { action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: goalEnv.runId, sourceRevision: 'C'.repeat(64) },
      { action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: goalEnv.runId, sourceRevision: 'short' },
      { action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: 'not-a-uuid', sourceRevision: goalEnv.sourceRevision },
      { action: 'completeCodexGoal', workspaceId, revision: -1, runId: goalEnv.runId, sourceRevision: goalEnv.sourceRevision },
      { action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: goalEnv.runId, sourceRevision: goalEnv.sourceRevision, source: goalEnv.source },
    ];
    for (const request of invalid) {
      await expect(goalEnv.host.request(request as ObserveTeamRequest)).rejects.toThrow();
    }
    expect(goalEnv.controlSource).not.toHaveBeenCalled();

    const promptBefore = await promptEnv.read();
    await expect(promptEnv.host.request({
      action: 'completeCodexGoal', workspaceId, revision: promptBefore.revision, runId: promptEnv.runId, sourceRevision: promptEnv.sourceRevision,
    })).rejects.toThrow();
    expect(promptEnv.controlSource).not.toHaveBeenCalled();

    const otherBefore = await otherEnv.read();
    await expect(otherEnv.host.request({
      action: 'completeCodexGoal', workspaceId, revision: otherBefore.revision, runId: otherEnv.runId, sourceRevision: otherEnv.sourceRevision,
    })).rejects.toThrow();
    expect(otherEnv.controlSource).not.toHaveBeenCalled();

    const activeRunId = randomUUID();
    const initial = await activeEnv.policy();
    await activeEnv.host.request({ action: 'submit', workspaceId, routeKey: initial.routeKey!, id: activeRunId, goal: 'Still running', source: activeSource });
    await vi.waitFor(() => expect(activeEnv.ask).toHaveBeenCalledTimes(1));
    const activeBefore = await activeEnv.read();
    await expect(activeEnv.host.request({
      action: 'completeCodexGoal', workspaceId, revision: activeBefore.revision, runId: activeRunId, sourceRevision: 'e'.repeat(64),
    })).rejects.toThrow();
    expect(activeControl).not.toHaveBeenCalled();
  } finally {
    pending.resolve(final);
    goalEnv.host.close();
    promptEnv.host.close();
    otherEnv.host.close();
    activeEnv.host.close();
  }
});

it.each(['missing stamp', 'changed stamp', 'changed text', 'closed goal', 'revision mismatch', 'write disabled'] as const)(
  'does not write completeCodexGoal when the source is stale (%s)',
  async condition => {
    const env = await setupCompletedCodexGoal();
    try {
      const current = env.getNative();
      if (condition === 'missing stamp') env.setNative({ ...current, goal: { objective: env.goal, status: 'active' } });
      if (condition === 'changed stamp') env.setNative({ ...current, goal: { objective: env.goal, status: 'active', codexCreatedAt: env.createdAt + 1 } });
      if (condition === 'changed text') env.setNative({ ...current, goal: { objective: 'Different raw goal text', status: 'active', codexCreatedAt: env.createdAt } });
      if (condition === 'closed goal') env.setNative({ ...current, goal: { objective: env.goal, status: 'complete', codexCreatedAt: env.createdAt } });
      if (condition === 'revision mismatch') env.setNative({ ...current, revision: 'f'.repeat(64) });
      if (condition === 'write disabled') env.setNative({ ...current, writeEnabled: false });

      const before = await env.read();
      const result = await env.host.request({
        action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: env.runId, sourceRevision: env.sourceRevision,
      });
      expect(env.controlSource).not.toHaveBeenCalled();
      expect(result.revision).toBe(before.revision);
      expect(result.goalCompletion).toEqual({ runId: env.runId, sourceRevision: env.sourceRevision, outcome: 'changed' });
    } finally {
      env.host.close();
    }
  },
);

it('returns unknown when the native completion receipt is dropped or reread becomes stale', async () => {
  const dropped = await setupCompletedCodexGoal({
    controlSource: vi.fn(async () => { throw new Error('dropped receipt'); }),
  });
  try {
    const before = await dropped.read();
    const reply = await dropped.host.request({
      action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: dropped.runId, sourceRevision: dropped.sourceRevision,
    });
    expect(reply).toMatchObject({
      revision: before.revision + 1,
      goalCompletion: { runId: dropped.runId, sourceRevision: dropped.sourceRevision, outcome: 'unknown' },
      runs: before.runs,
    });
    expect(dropped.controlSource).toHaveBeenCalledTimes(1);
    expect(await dropped.read()).not.toHaveProperty('goalCompletion');
  } finally {
    dropped.host.close();
  }

  const write = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const stale = await setupCompletedCodexGoal({
    controlSource: vi.fn(async () => write.promise),
  });
  try {
    const before = await stale.read();
    const pending = stale.host.request({
      action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: stale.runId, sourceRevision: stale.sourceRevision,
    });
    await vi.waitFor(() => expect(stale.controlSource).toHaveBeenCalledTimes(1));
    stale.scope.mockReturnValue('replacement scope');
    write.resolve('confirmed');
    await expect(pending).rejects.toThrow('Workspace changed');
  } finally {
    stale.host.close();
  }
});

it('rejects a second completeCodexGoal confirmation while the first write is in flight', async () => {
  const write = deferredReply<'confirmed' | 'changed' | 'unknown'>();
  const env = await setupCompletedCodexGoal({
    controlSource: vi.fn(async () => write.promise),
  });
  try {
    const before = await env.read();
    const first = env.host.request({
      action: 'completeCodexGoal', workspaceId, revision: before.revision, runId: env.runId, sourceRevision: env.sourceRevision,
    });
    await vi.waitFor(() => expect(env.controlSource).toHaveBeenCalledTimes(1));
    await expect(env.host.request({
      action: 'completeCodexGoal', workspaceId, revision: before.revision + 1, runId: env.runId, sourceRevision: env.sourceRevision,
    })).rejects.toThrow('Goal completion unavailable');
    write.resolve('confirmed');
    expect((await first).goalCompletion).toEqual({ runId: env.runId, sourceRevision: env.sourceRevision, outcome: 'confirmed' });
    expect(env.controlSource).toHaveBeenCalledTimes(1);
  } finally {
    env.host.close();
  }
});

function setupSupervisorThreads(
  conversationScope: (workspaceId: string, conversation: TeamFeedSource) => string | undefined = () => 'thread-scope',
  validateSource?: ConstructorParameters<typeof ObserveTeams>[5],
  readSource?: ConstructorParameters<typeof ObserveTeams>[7],
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'observe-team-threads-'));
  roots.push(directory);
  const scope = vi.fn((id: string): string | undefined => id === workspaceId ? 'scope' : undefined);
  const authorize = vi.fn(conversationScope);
  const ask = vi.fn<(target: TeamTarget, prompt: string, signal: AbortSignal) => Promise<string>>();
  const discover = vi.fn(async (): Promise<TeamRuntime[]> => inventory);
  const project = path.join(directory, 'project');
  const dataRoot = path.join(directory, 'data');
  mkdirSync(project);
  mkdirSync(dataRoot);
  const workspace = { id: workspaceId, profileId: 'default', name: 'Project', projectLocation: project,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const create = () => new ObserveTeams(dataRoot, scope, {
    ask, discover: async () => ({ runtimes: await discover() }),
  }, () => ({ dataRoot, workspaces: [workspace] }), undefined, validateSource, undefined, readSource, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined, undefined, authorize);
  const host = create();
  return { host, create, ask, discover, scope, authorize, dataRoot };
}

it('tracks bound supervisor thread entries, queue positions and answers across restart without clear IDs or discovery', async () => {
  const convA: TeamFeedSource = { sourceId: 'codex', sessionId: 'conv-a-session-private', threadId: 'conv-a-thread-private' };
  const convB: TeamFeedSource = { sourceId: 'codex', sessionId: 'conv-b-session-private', threadId: 'conv-b-thread-private' };
  const env = setupSupervisorThreads((id, conv) => id === workspaceId ? `${conv.sessionId}:${conv.threadId}` : undefined);
  const firstReply = deferredReply();
  env.ask.mockReturnValueOnce(firstReply.promise).mockResolvedValue(final);
  try {
    const saved = await env.host.request({ action: 'save', workspaceId, revision: 0, policy: { supervisor: codex, workers: [agy] } });
    expect(saved.supervisorThreads).toBe(true);
    const routeKey = saved.routeKey!;

    const runAId = randomUUID();
    const firstAccepted = await env.host.request({ action: 'submit', workspaceId, routeKey, id: runAId, goal: 'First from A', conversation: convA });
    expect(firstAccepted.admission).toMatchObject({ id: runAId, state: 'accepted', conversation: convA });
    await vi.waitFor(() => expect(env.ask).toHaveBeenCalledTimes(1));

    const paused = await env.host.request({ action: 'pauseQueue', workspaceId, revision: (await env.host.request({ action: 'policy', workspaceId })).revision });
    const legacyId = randomUUID();
    const queuedA1Id = randomUUID();
    const queuedBId = randomUUID();
    const queuedA2Id = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: legacyId, goal: 'Unbound legacy goal' });
    const queuedA1 = await env.host.request({ action: 'submit', workspaceId, routeKey, id: queuedA1Id, goal: 'Queued A one', conversation: convA });
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: queuedBId, goal: 'Queued B one', conversation: convB });
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: queuedA2Id, goal: 'Queued A two', conversation: convA });
    expect(queuedA1.admission).toMatchObject({ id: queuedA1Id, state: 'accepted', conversation: convA });
    expect(paused.queuePaused).toBe(true);

    firstReply.resolve(final);
    await vi.waitFor(async () => expect((await env.host.request({ action: 'read', workspaceId })).runs[0]).toMatchObject({ id: runAId, status: 'completed' }));

    const probesBefore = env.discover.mock.calls.length;
    const threadA = await env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convA });
    expect(threadA.activity?.paused).toBe(true);
    expect(threadA.supervisorThread).toEqual({
      conversation: convA,
      entries: [
        { id: runAId, goal: 'First from A', supervisor: codex, status: 'completed', answer: 'done' },
        { id: queuedA1Id, goal: 'Queued A one', supervisor: codex, status: 'queued', position: 2 },
        { id: queuedA2Id, goal: 'Queued A two', supervisor: codex, status: 'queued', position: 4 },
      ],
    });
    const threadB = await env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convB });
    expect(threadB.activity?.paused).toBe(true);
    expect(threadB.supervisorThread).toEqual({
      conversation: convB,
      entries: [
        { id: queuedBId, goal: 'Queued B one', supervisor: codex, status: 'queued', position: 3 },
      ],
    });

    const receiptA = await env.host.request({ action: 'receipt', workspaceId, routeKey, id: runAId, goal: 'First from A', conversation: convA });
    expect(receiptA.admission).toMatchObject({ id: runAId, state: 'accepted', conversation: convA });
    expect(env.discover).toHaveBeenCalledTimes(probesBefore);

    const persisted = statusFile(env.dataRoot);
    for (const secret of [convA.sessionId, convA.threadId, convB.sessionId, convB.threadId]) {
      expect(persisted).not.toContain(secret);
    }

    env.host.close();
    const reopened = env.create();
    try {
      const probesReopened = env.discover.mock.calls.length;
      const reloadedA = await reopened.request({ action: 'readSupervisorThread', workspaceId, conversation: convA });
      expect(reloadedA.activity?.paused).toBe(true);
      expect(reloadedA.supervisorThread).toEqual(threadA.supervisorThread);
      const reloadedB = await reopened.request({ action: 'readSupervisorThread', workspaceId, conversation: convB });
      expect(reloadedB.supervisorThread).toEqual(threadB.supervisorThread);
      expect((await reopened.request({ action: 'receipt', workspaceId, routeKey, id: queuedA1Id, goal: 'Queued A one', conversation: convA })).admission)
        .toMatchObject({ id: queuedA1Id, state: 'accepted', conversation: convA });
      expect(env.discover).toHaveBeenCalledTimes(probesReopened);
    } finally {
      reopened.close();
    }
  } finally {
    firstReply.resolve(final);
    env.host.close();
  }
});

it('keeps a recovered composer goal in its original conversation across restart', async () => {
  const env = setupSupervisorThreads();
  const conversation: TeamFeedSource = { sourceId: 'codex', sessionId: 'session-original', threadId: 'thread-original' };
  const runId = randomUUID(), goal = 'Check the output';
  env.ask.mockRejectedValueOnce(new Error('unavailable'));
  try {
    const saved = await env.host.request({ action: 'save', workspaceId, revision: 0, policy: { supervisor: codex, workers: [] } });
    await env.host.request({ action: 'submit', workspaceId, routeKey: saved.routeKey!, id: runId, goal, conversation });
    const failed = await vi.waitFor(async () => {
      const snapshot = await env.host.request({ action: 'read', workspaceId });
      expect(snapshot.runs[0]?.status).toBe('failed');
      return snapshot;
    });
    const recovered = await env.host.request({ action: 'recoverGoal', workspaceId, revision: failed.revision, runId });
    expect(recovered.queuePaused).toBe(true);
    env.host.close();
    const reopened = env.create();
    try {
      const read = async (target: TeamFeedSource) => (await reopened.request({
        action: 'readSupervisorThread', workspaceId, conversation: target,
      })).supervisorThread?.entries;
      expect(await read(conversation)).toEqual([
        { id: runId, goal, status: 'failed', supervisor: codex },
        { id: recovered.queue![0]!.id, goal, status: 'queued', supervisor: codex, position: 1 },
      ]);
      expect(await read({ ...conversation, threadId: 'other' })).toEqual([]);
      expect(env.ask).toHaveBeenCalledTimes(1);
    } finally { reopened.close(); }
  } finally { env.host.close(); }
});

it('rejects mismatched or mutually exclusive conversation bindings and blocks revoked thread reads', async () => {
  const convA: TeamFeedSource = { sourceId: 'codex', sessionId: 'conv-a-guard', threadId: 'thread-a-guard' };
  const convB: TeamFeedSource = { sourceId: 'codex', sessionId: 'conv-b-guard', threadId: 'thread-b-guard' };
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: convA.sessionId, threadId: convA.threadId, itemId: 'item-1' };
  let revokedA = false;
  const env = setupSupervisorThreads((id, conv) => {
    if (id !== workspaceId) return undefined;
    if (revokedA && conv.sessionId === convA.sessionId && conv.threadId === convA.threadId) return undefined;
    return `${conv.sessionId}:${conv.threadId}`;
  });
  try {
    const saved = await env.host.request({ action: 'save', workspaceId, revision: 0, policy: { supervisor: codex, workers: [agy] } });
    const routeKey = saved.routeKey!;
    await env.host.request({ action: 'pauseQueue', workspaceId, revision: saved.revision });

    const boundId = randomUUID();
    const legacyId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: boundId, goal: 'Bound goal', conversation: convA });
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: legacyId, goal: 'Legacy goal' });

    await expect(env.host.request({ action: 'submit', workspaceId, routeKey, id: randomUUID(), goal: 'Both', conversation: convA, source })).rejects.toThrow();
    await expect(env.host.request({ action: 'receipt', workspaceId, routeKey, id: boundId, goal: 'Bound goal', conversation: convA, source })).rejects.toThrow();

    expect(await env.host.request({ action: 'receipt', workspaceId, routeKey, id: boundId, goal: 'Bound goal', conversation: convB })).not.toHaveProperty('admission');
    expect(await env.host.request({ action: 'receipt', workspaceId, routeKey, id: boundId, goal: 'Bound goal' })).not.toHaveProperty('admission');
    expect(await env.host.request({ action: 'receipt', workspaceId, routeKey, id: legacyId, goal: 'Legacy goal', conversation: convA })).not.toHaveProperty('admission');

    const probes = env.discover.mock.calls.length;
    expect((await env.host.request({ action: 'policy', workspaceId, threadFor: convA })).supervisorThreads).toBe(true);
    revokedA = true;
    expect((await env.host.request({ action: 'policy', workspaceId, threadFor: convA })).supervisorThreads).toBeUndefined();
    await expect(env.host.request({ action: 'submit', workspaceId, routeKey, id: randomUUID(), goal: 'Blocked', conversation: convA })).rejects.toThrow();
    await expect(env.host.request({ action: 'receipt', workspaceId, routeKey, id: boundId, goal: 'Bound goal', conversation: convA })).rejects.toThrow();
    await expect(env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convA })).rejects.toThrow();
    await expect(env.host.request({ action: 'readSupervisorThread', workspaceId: 'elsewhere', conversation: convB })).rejects.toThrow();
    await expect(env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: { ...convB, itemId: 'bad' } as TeamFeedSource })).rejects.toThrow();
    expect((await env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convB })).supervisorThread?.entries).toEqual([]);
    expect(env.discover).toHaveBeenCalledTimes(probes);
    expect(env.ask).not.toHaveBeenCalled();
  } finally {
    env.host.close();
  }
});

it('rechecks the same watched session and saved supervisor after reserving a local outbox item', async () => {
  const conversation: TeamFeedSource = { sourceId: 'antigravity', sessionId: 'watched', threadId: 'original' };
  let authority = 'initial';
  const { host, ask } = setupSupervisorThreads(() => authority);
  try {
    const team = await host.request({ action: 'save', workspaceId, revision: 0, policy: { supervisor: codex, workers: [agy] } });
    const paused = await host.request({ action: 'pauseQueue', workspaceId, revision: team.revision });
    const route = { workspaceId, routeKey: team.routeKey! };
    const item = { id: randomUUID(), text: 'Review the draft' };
    const prepare = (verify = false) => host.prepareSupervisorTransfer(conversation.sessionId, route, conversation, item, verify)!;
    const stale = prepare();
    authority = 'reconnected';
    expect(await stale()).toBe('rejected');
    expect(await stale()).toBe('unknown');
    const replaced = prepare();
    const newTeam = await host.request({ action: 'save', workspaceId, revision: paused.revision, policy: { supervisor: agy, workers: [codex] } });
    expect(await replaced()).toBe('rejected');
    expect(prepare()).toBeUndefined();
    expect(await prepare(true)()).toBe('unknown');
    route.routeKey = newTeam.routeKey!;
    const move = prepare();
    expect(await move()).toBe('accepted');
    expect(await move()).toBe('unknown');
    expect(await prepare(true)()).toBe('accepted');
    item.text = 'Changed text';
    expect(await prepare(true)()).toBe('unknown');
    const state = await host.request({ action: 'read', workspaceId });
    expect(state.queue).toMatchObject([{ id: item.id, goal: 'Review the draft', supervisor: agy }]);
    expect(ask).not.toHaveBeenCalled();
  } finally { host.close(); }
});

it('projects native-linked goals and prompts into the matching supervisor thread without provider I/O', async () => {
  const convA: TeamFeedSource = { sourceId: 'codex', sessionId: 'linked-a-session', threadId: 'linked-a-thread' };
  const convB: TeamFeedSource = { sourceId: 'codex', sessionId: 'linked-b-session', threadId: 'linked-b-thread' };
  const convClaude: TeamFeedSource = { sourceId: 'claude-code', sessionId: 'linked-a-session', threadId: 'linked-a-thread' };
  const goalSourceA: TeamSourceLink = { ...convA, codexCreatedAt: 1_700_000_901 };
  const promptSourceA: TeamSourceLink = { ...convA, itemId: 'prompt-a-1' };
  const promptSourceB: TeamSourceLink = { ...convB, itemId: 'prompt-b-1' };
  const promptSourceClaude: TeamSourceLink = { ...convClaude, itemId: 'prompt-c-1' };
  const validateSource = vi.fn(async () => true);
  const readSource = vi.fn(async (_workspaceId: string, source: TeamSourceLink): Promise<ObservedCodexNativeQueueStatus> => {
    if (source.itemId === undefined) return codexGoalStatus(source.sessionId, source.threadId, 'Linked goal A', 'active', source.codexCreatedAt);
    return { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
      items: [{ id: source.itemId, text: source.itemId === 'prompt-a-1' ? 'Linked prompt A' : source.itemId === 'prompt-b-1' ? 'Linked prompt B' : 'Linked Claude prompt', nonTextItems: 0 }] };
  });
  const env = setupSupervisorThreads((id, conv) => id === workspaceId ? `${conv.sourceId}:${conv.sessionId}:${conv.threadId}` : undefined,
    validateSource, readSource);
  env.ask.mockResolvedValueOnce(delegate).mockResolvedValueOnce('{"action":"result","text":"evidence"}').mockResolvedValueOnce(final);
  try {
    const saved = await env.host.request({ action: 'save', workspaceId, revision: 0, policy: { supervisor: codex, workers: [agy] } });
    const routeKey = saved.routeKey!;
    const goalRunId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: goalRunId, goal: 'Linked goal A', source: goalSourceA });
    await vi.waitFor(async () => expect((await env.host.request({ action: 'read', workspaceId })).runs[0]).toMatchObject({ id: goalRunId, status: 'completed' }));

    const paused = await env.host.request({ action: 'pauseQueue', workspaceId, revision: (await env.host.request({ action: 'policy', workspaceId })).revision });
    expect(paused.queuePaused).toBe(true);
    const composerId = randomUUID();
    const otherId = randomUUID();
    const promptAId = randomUUID();
    const claudeId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: composerId, goal: 'Composer entry A', conversation: convA });
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: otherId, goal: 'Linked prompt B', source: promptSourceB });
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: promptAId, goal: 'Linked prompt A', source: promptSourceA });
    await env.host.request({ action: 'submit', workspaceId, routeKey, id: claudeId, goal: 'Linked Claude prompt', source: promptSourceClaude });

    const probesBefore = env.discover.mock.calls.length;
    const asksBefore = env.ask.mock.calls.length;
    const readsBefore = readSource.mock.calls.length;
    const validatesBefore = validateSource.mock.calls.length;
    const beforeDisk = statusFile(env.dataRoot);

    const threadA = await env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convA });
    expect(threadA.supervisorThread).toEqual({
      conversation: convA,
      entries: [
        { id: goalRunId, linked: 'goal', goal: 'Linked goal A', supervisor: codex, status: 'completed', answer: 'done' },
        { id: composerId, goal: 'Composer entry A', supervisor: codex, status: 'queued', position: 1 },
        { id: promptAId, linked: 'prompt', goal: 'Linked prompt A', supervisor: codex, status: 'queued', position: 3 },
      ],
    });
    const threadB = await env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convB });
    expect(threadB.supervisorThread).toEqual({
      conversation: convB,
      entries: [{ id: otherId, linked: 'prompt', goal: 'Linked prompt B', supervisor: codex, status: 'queued', position: 2 }],
    });
    const threadClaude = await env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convClaude });
    expect(threadClaude.supervisorThread).toEqual({
      conversation: convClaude,
      entries: [{ id: claudeId, linked: 'prompt', goal: 'Linked Claude prompt', supervisor: codex, status: 'queued', position: 4 }],
    });

    const serialized = JSON.stringify(threadA.supervisorThread);
    expect(serialized).not.toContain('evidence');
    expect(serialized).not.toContain('prompt-a-1');
    expect(serialized).not.toContain('codexCreatedAt');
    expect(serialized).not.toContain('linked-b-session');
    expect(env.discover).toHaveBeenCalledTimes(probesBefore);
    expect(env.ask).toHaveBeenCalledTimes(asksBefore);
    expect(readSource).toHaveBeenCalledTimes(readsBefore);
    expect(validateSource).toHaveBeenCalledTimes(validatesBefore);
    expect(statusFile(env.dataRoot)).toBe(beforeDisk);
  } finally {
    env.host.close();
  }
});

it('maps paused, limited, interrupted and completed linked sourceState evidence from saved state only', async () => {
  const convA: TeamFeedSource = { sourceId: 'codex', sessionId: 'state-a-session', threadId: 'state-a-thread' };
  const goalSource: TeamSourceLink = { ...convA, codexCreatedAt: 1_700_000_910 };
  const promptSource: TeamSourceLink = { ...convA, itemId: 'state-prompt-1' };
  const validateSource = vi.fn(async () => true);
  let liveGoalStatus: NonNullable<ObservedCodexNativeQueueStatus['goal']>['status'] = 'active';
  const readSource = vi.fn(async (_workspaceId: string, source: TeamSourceLink): Promise<ObservedCodexNativeQueueStatus> => {
    if (source.itemId === undefined) return codexGoalStatus(source.sessionId, source.threadId, 'Paused goal', liveGoalStatus, source.codexCreatedAt);
    return { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [{ id: source.itemId, text: 'Paused prompt', nonTextItems: 0 }] };
  });
  const env = setupSupervisorThreads((id, conv) => id === workspaceId ? `${conv.sessionId}:${conv.threadId}` : undefined,
    validateSource, readSource);
  try {
    const saved = await env.host.request({ action: 'save', workspaceId, revision: 0, policy: { supervisor: codex, workers: [agy] } });
    for (const [index, state] of (['paused', 'usageLimited', 'budgetLimited'] as const).entries()) {
      const reply = deferredReply();
      const source: TeamSourceLink = { ...convA, codexCreatedAt: 1_700_000_910 + index };
      liveGoalStatus = 'active';
      env.ask.mockReturnValueOnce(reply.promise);
      const runId = randomUUID();
      await env.host.request({ action: 'submit', workspaceId, routeKey: saved.routeKey!, id: runId, goal: 'Paused goal', source });
      await vi.waitFor(() => expect(env.ask).toHaveBeenCalledTimes(index + 1));
      liveGoalStatus = state;
      reply.resolve(final);
      await vi.waitFor(async () => expect((await env.host.request({ action: 'read', workspaceId })).runs[0]).toMatchObject({
        id: runId, status: 'paused', sourcePaused: true, ...(state !== 'paused' ? { sourceLimit: state } : {}),
      }));

      liveGoalStatus = 'active';
      const readsBefore = readSource.mock.calls.length;
      const probesBefore = env.discover.mock.calls.length;
      const pausedView = await env.host.request({ action: 'readSupervisorThread', workspaceId, conversation: convA });
      expect(pausedView.supervisorThread?.entries.at(-1)).toEqual({
        id: runId, linked: 'goal', sourceState: state, goal: 'Paused goal', supervisor: codex, status: 'paused',
      });
      expect(readSource).toHaveBeenCalledTimes(readsBefore);
      expect(env.discover).toHaveBeenCalledTimes(probesBefore);

      await env.host.request({ action: 'stop', workspaceId, runId });
      await vi.waitFor(async () => expect((await env.host.request({ action: 'read', workspaceId })).runs[0]).toMatchObject({ id: runId, status: 'stopped' }));
    }

    const file = path.join(env.dataRoot, readdirSync(env.dataRoot)[0]!);
    env.host.close();
    const ids = {
      goalChanged: randomUUID(), goalComplete: randomUUID(), goalBlocked: randomUUID(), goalCancelled: randomUUID(),
      promptChanged: randomUUID(), goalCompletedFlag: randomUUID(), goalPausedPromptIgnored: randomUUID(),
    };
    const recipients = { supervisor: codex, workers: [agy] };
    writeFileSync(file, JSON.stringify({
      revision: 5, supervisor: codex, workers: [agy],
      runs: [
        { id: ids.goalPausedPromptIgnored, goal: 'Completed with stale flags', status: 'completed', source: goalSource, sourceChanged: true, sourcePaused: true,
          recipients, steps: [{ role: 'supervisor', id: codex.id, model: codex.model, status: 'completed', text: 'final answer' }] },
        { id: ids.goalCompletedFlag, goal: 'Completed goal', status: 'completed', source: goalSource, recipients,
          steps: [{ role: 'supervisor', id: codex.id, model: codex.model, status: 'completed', text: 'done' }] },
        { id: ids.promptChanged, goal: 'Interrupted prompt', status: 'interrupted', source: promptSource, sourceChanged: true, sourceOutcome: 'complete', recipients, steps: [] },
        { id: ids.goalCancelled, goal: 'Cancelled goal', status: 'interrupted', source: goalSource, sourceChanged: true, sourceOutcome: 'cancelled', recipients, steps: [] },
        { id: ids.goalBlocked, goal: 'Blocked goal', status: 'interrupted', source: goalSource, sourceChanged: true, sourceOutcome: 'blocked', recipients, steps: [] },
        { id: ids.goalComplete, goal: 'Closed goal', status: 'interrupted', source: goalSource, sourceChanged: true, sourceOutcome: 'complete', recipients, steps: [] },
        { id: ids.goalChanged, goal: 'Changed goal', status: 'interrupted', source: goalSource, sourceChanged: true, recipients, steps: [] },
      ],
    }));
    const reopened = env.create();
    try {
      const probesBefore = env.discover.mock.calls.length;
      const asksBefore = env.ask.mock.calls.length;
      const thread = await reopened.request({ action: 'readSupervisorThread', workspaceId, conversation: convA });
      expect(thread.supervisorThread?.entries).toEqual([
        { id: ids.goalChanged, linked: 'goal', sourceState: 'changed', goal: 'Changed goal', supervisor: codex, status: 'interrupted' },
        { id: ids.goalComplete, linked: 'goal', sourceState: 'complete', goal: 'Closed goal', supervisor: codex, status: 'interrupted' },
        { id: ids.goalBlocked, linked: 'goal', sourceState: 'blocked', goal: 'Blocked goal', supervisor: codex, status: 'interrupted' },
        { id: ids.goalCancelled, linked: 'goal', sourceState: 'cancelled', goal: 'Cancelled goal', supervisor: codex, status: 'interrupted' },
        { id: ids.promptChanged, linked: 'prompt', sourceState: 'changed', goal: 'Interrupted prompt', supervisor: codex, status: 'interrupted' },
        { id: ids.goalCompletedFlag, linked: 'goal', goal: 'Completed goal', supervisor: codex, status: 'completed', answer: 'done' },
        { id: ids.goalPausedPromptIgnored, linked: 'goal', goal: 'Completed with stale flags', supervisor: codex, status: 'completed', answer: 'final answer' },
      ]);
      expect(env.discover).toHaveBeenCalledTimes(probesBefore);
      expect(env.ask).toHaveBeenCalledTimes(asksBefore);
    } finally {
      reopened.close();
    }
  } finally {
    env.host.close();
  }
});

it('deduplicates dual bindings and fails closed for invalid, conflicting, edit-path or recipientless records', async () => {
  const convA: TeamFeedSource = { sourceId: 'codex', sessionId: 'dup-a-session', threadId: 'dup-a-thread' };
  const convB: TeamFeedSource = { sourceId: 'codex', sessionId: 'dup-b-session', threadId: 'dup-b-thread' };
  const env = setupSupervisorThreads((id, conv) => id === workspaceId ? `${conv.sessionId}:${conv.threadId}` : undefined);
  try {
    const saved = await env.host.request({ action: 'save', workspaceId, revision: 0, policy: { supervisor: codex, workers: [agy] } });
    await env.host.request({ action: 'pauseQueue', workspaceId, revision: saved.revision });
    const seedId = randomUUID();
    await env.host.request({ action: 'submit', workspaceId, routeKey: saved.routeKey!, id: seedId, goal: 'Seed', conversation: convA });
    const file = path.join(env.dataRoot, readdirSync(env.dataRoot)[0]!);
    const keyA = (JSON.parse(statusFile(env.dataRoot)) as { conversationKeys: Record<string, string> }).conversationKeys[seedId]!;
    env.host.close();

    const withRecord = async (record: Record<string, unknown>, conversation: TeamFeedSource = convA) => {
      writeFileSync(file, JSON.stringify(record));
      const reopened = env.create();
      try { return await reopened.request({ action: 'readSupervisorThread', workspaceId, conversation }); }
      finally { reopened.close(); }
    };

    const dualId = randomUUID();
    const editRunId = randomUUID();
    const noRecipientsId = randomUUID();
    const validDual = {
      revision: 3, supervisor: codex, workers: [agy], queuePaused: true,
      conversationKeys: { [dualId]: keyA },
      runs: [
        { id: editRunId, goal: 'Edit run', status: 'completed', editPaths: ['secret.ts'],
          recipients: { supervisor: codex, workers: [agy] }, steps: [] },
        { id: noRecipientsId, goal: 'Legacy linked run', status: 'completed',
          source: { ...convA, itemId: 'legacy-item' }, steps: [] },
      ],
      queue: [
        { id: dualId, goal: 'Dual bound', supervisor: codex, workers: [agy], source: { ...convA, itemId: 'dual-item' } },
      ],
    };
    const threadA = await withRecord(validDual, convA);
    expect(threadA.supervisorThread?.entries).toEqual([
      { id: dualId, linked: 'prompt', goal: 'Dual bound', supervisor: codex, status: 'queued', position: 1 },
    ]);
    expect((await withRecord(validDual, convB)).supervisorThread?.entries).toEqual([]);
    expect(JSON.stringify(threadA.supervisorThread)).not.toContain('secret.ts');

    const conflictId = randomUUID();
    await expect(withRecord({
      revision: 1, supervisor: codex, workers: [agy], queuePaused: true, runs: [],
      conversationKeys: { [conflictId]: keyA },
      queue: [{ id: conflictId, goal: 'Conflicting binding', supervisor: codex, workers: [agy], source: { ...convB, itemId: 'conflict-item' } }],
    })).rejects.toThrow('Invalid saved conversation bindings');

    await expect(withRecord({
      revision: 1, supervisor: codex, workers: [agy],
      runs: [{ id: randomUUID(), goal: 'Linked edit run', status: 'completed', editPaths: ['secret.ts'],
        recipients: { supervisor: codex, workers: [agy] }, source: { ...convA, codexCreatedAt: 1_700_000_920 }, steps: [] }],
    })).rejects.toThrow('Invalid saved goal source');

    const invalidSourceId = randomUUID();
    await expect(withRecord({
      revision: 1, supervisor: codex, workers: [agy], queuePaused: true, runs: [],
      conversationKeys: { [invalidSourceId]: keyA },
      queue: [{ id: invalidSourceId, goal: 'Invalid source', supervisor: codex, workers: [agy], source: { ...convA, itemId: 'bad', extra: true } }],
    })).rejects.toThrow();

    expect(env.ask).not.toHaveBeenCalled();
  } finally {
    env.host.close();
  }
});
