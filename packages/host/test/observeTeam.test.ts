import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_TEAM_QUEUED_GOALS, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest, type TeamPolicy, type TeamRuntime,
  type TeamSourceLink, type TeamTarget } from '@extalia/platform';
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
  readSource?: ConstructorParameters<typeof ObserveTeams>[7]) {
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
  }, () => ({ dataRoot, workspaces: [workspace] }), onIdle, validateSource, editSource, readSource);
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
    goal: { status: 'paused', objective: 'Hidden paused objective' },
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
  const { sourceLinks: _sourceLinks, ...view } = await cold.request({ action: 'policy', workspaceId });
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
    goal: { status: 'paused', instanceId: source.goalId, objective: 'Private paused objective' },
  };
  const nativeRead = vi.fn<NonNullable<ConstructorParameters<typeof ObserveTeams>[7]>>(async () => ready);
  const { host, read, policy } = await setup(false, undefined, async () => true, undefined, nativeRead);
  const routing = await policy();
  await host.request({ action: 'pauseQueue', workspaceId, revision: routing.revision });
  const itemId = randomUUID();
  await host.request({ action: 'submit', workspaceId, id: itemId, source, goal: 'Approved goal', routeKey: routing.routeKey! });
  const queued = await read();
  const request = { action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId } as const;
  await expect(host.request(request)).resolves.toMatchObject({ queuedSources: [{ itemId, state: 'paused' }] });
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
    expect(readSource.mock.calls.length).toBe(parkedReads);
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
