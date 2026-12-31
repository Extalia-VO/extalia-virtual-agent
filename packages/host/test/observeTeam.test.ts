import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_TEAM_QUEUED_GOALS, type ObserveTeamRequest, type TeamRuntime, type TeamTarget } from '@extalia/platform';
import { ConsultationError, ObserveTeams } from '../src/observeTeam.js';
import * as observeEdits from '../src/observeEdits.js';

const codex = { id: 'c', model: 'one' };
const codexWorker = { id: 'c', model: 'another' };
const agy = { id: 'a', model: 'two' };
const inventory = [{ id: 'c', name: 'Codex', models: ['one', 'another'] }, { id: 'a', name: 'Antigravity', models: ['two', 'three'] }];
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function deferredReply<T = string>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const workspaceId = 'project';
async function setup(reverse = false) {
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
  }, () => ({ dataRoot, workspaces: [workspace] }));
  const host = create();
  const supervisor = reverse ? agy : codex;
  const workers = [reverse ? codex : agy];
  const save = (revision: number, policy = { supervisor, workers }) => host.request({ action: 'save', workspaceId, policy, revision });
  await save(0);
  const read = () => host.request({ action: 'read', workspaceId });
  const start = () => host.request({ action: 'start', workspaceId, goal: 'private goal', revision: 1 });
  const edit = (editPaths = ['sum.js']) => host.request({ action: 'start', workspaceId, goal: 'Fix sum', revision: 1, editPaths });
  return { host, create, ask, discover, scope, read, start, save, project, edit };
}
const delegate = '{"action":"delegate","index":0,"text":"check"}';
const final = '{"action":"final","text":"done"}';

it('reads only the saved team policy without discovering runtimes or exposing goals', async () => {
  const { host, create, discover, ask, read } = await setup();
  const first = deferredReply();
  ask.mockReturnValueOnce(first.promise);
  const running = await host.request({ action: 'enqueue', workspaceId, revision: 1, goal: 'First goal' });
  const pending = await host.request({ action: 'enqueue', workspaceId, revision: running.revision, goal: 'Later goal' });
  const reader = create();
  const probeCount = discover.mock.calls.length;
  expect(await reader.request({ action: 'policy', workspaceId })).toEqual({
    workspaceId, supervisor: codex, workers: [agy], revision: pending.revision + 1, runtimes: [], runs: [],
  });
  expect(discover).toHaveBeenCalledTimes(probeCount);
  await expect(reader.request({ action: 'policy', workspaceId: 'elsewhere' })).rejects.toThrow('Team workspace unavailable');
  expect((await read()).queue?.[0]?.goal).toBe('Later goal');
  host.close();
  first.resolve(final);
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

it.each(['missing worker', 'quota worker', 'quota supervisor', 'discovery failed'])('keeps queued targets paused and intact when %s', async issue => {
  const { host, ask, discover, read } = await setup();
  const quota = [{ scope: 'account', window: '5h', remainingPercent: 0 }] as const;
  if (issue === 'missing worker') discover.mockResolvedValue([inventory[0]!]);
  else if (issue === 'quota worker') discover.mockResolvedValue([inventory[0]!, { ...inventory[1]!, pausedModels: [agy.model] }]);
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
