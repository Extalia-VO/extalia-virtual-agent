import type { ObserveTeamSnapshot, TeamQueuedGoal, TeamSourceInspection, TeamSourceLink } from '@extalia/platform';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inspectionGroups, watchTeamSources } from '../src/observe/useTeamSourceInspections';

const workspaceId = 'workspace';
const revision = 12;
const source: TeamSourceLink = { sessionId: 'origin', threadId: 'thread', sourceId: 'codex' };
const goal: TeamQueuedGoal = {
  id: 'goal', goal: 'Initial', source, supervisor: { id: 'runtime', model: 'supervisor' }, workers: [],
};
const reply: ObserveTeamSnapshot = { workspaceId, revision, supervisor: null, workers: [], runtimes: [], runs: [],
  queuedSources: [{ itemId: 'goal', state: 'updated', text: 'Revised' }, { itemId: 'prompt', state: 'matches' }] };

let page: EventTarget & { hidden: boolean };
let stop: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', page);
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('groups by native session, skipping local, inaccessible, invalid and already displayed items', () => {
  const queue = [goal, { ...goal, id: 'prompt', source: { ...source, itemId: 'message' } },
    { ...goal, id: 'claude', source: { ...source, sourceId: 'claude-code' as const, sessionId: 'second' } },
    { ...goal, id: 'other', source: { ...source, threadId: 'other' } },
    { ...goal, id: 'displayed', source: { ...source, sessionId: 'selected' } },
    { ...goal, id: 'missing', source: { ...source, sessionId: 'missing' } },
    { ...goal, id: 'invalid', source: { ...source, threadId: '' } }, { ...goal, id: 'local', source: undefined }];
  expect(inspectionGroups({ ...reply, queue }, 'selected', link => link.sessionId === 'missing' ? undefined : () => {}))
    .toEqual([['goal', 'prompt'], ['claude'], ['other']]);
});

it('uses one read per session, scopes results to requested rows and clears stale text on failure', async () => {
  const read = vi.fn().mockResolvedValueOnce(reply).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ...reply, revision: 13 });
  let live: ReadonlyMap<string, TeamSourceInspection> = new Map();
  stop = watchTeamSources(read, workspaceId, revision, [['goal'], ['other']], view => { live = view; });
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledWith({ action: 'inspectQueuedSource', workspaceId, revision, itemId: 'goal' });
  expect([...live.values()]).toEqual([reply.queuedSources![0]]);
  await vi.advanceTimersByTimeAsync(400);
  expect(live.get('other')).toEqual({ itemId: 'other', state: 'unavailable' });
  await vi.advanceTimersByTimeAsync(6000);
  expect(live.get('goal')).toEqual({ itemId: 'goal', state: 'unavailable' });
  expect(read).toHaveBeenCalledTimes(3);
});

it('rejects ambiguous rows, missing rows and replies from another workspace', async () => {
  const read = vi.fn().mockResolvedValueOnce({ ...reply, queuedSources: Array(2).fill(reply.queuedSources![0]) })
    .mockResolvedValue({ ...reply, workspaceId: 'elsewhere' });
  const publish = vi.fn();
  stop = watchTeamSources(read, workspaceId, revision, [['goal', 'prompt']], publish);
  await vi.advanceTimersByTimeAsync(6000);
  expect(publish).toHaveBeenCalledTimes(2);
  for (const [view] of publish.mock.calls) expect([...view.values()].map(row => row.state)).toEqual(['unavailable', 'unavailable']);
});

it('expires review evidence while a slow read is pending and ignores it after the panel closes', async () => {
  let resolve!: (snapshot: ObserveTeamSnapshot) => void;
  const read = vi.fn().mockResolvedValueOnce(reply).mockReturnValue(new Promise<ObserveTeamSnapshot>(done => { resolve = done; }));
  const publish = vi.fn();
  stop = watchTeamSources(read, workspaceId, revision, [['goal']], publish);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith(new Map());
  stop();
  resolve(reply);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('drops a delayed reply across a tab visibility change and rechecks on return', async () => {
  let resolve!: (snapshot: ObserveTeamSnapshot) => void;
  const read = vi.fn().mockReturnValueOnce(new Promise<ObserveTeamSnapshot>(done => { resolve = done; })).mockResolvedValue(reply);
  const publish = vi.fn();
  stop = watchTeamSources(read, workspaceId, revision, [['goal']], publish);
  await vi.advanceTimersByTimeAsync(1);
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  resolve(reply);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenLastCalledWith(new Map());
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(1);
  expect(publish).toHaveBeenLastCalledWith(new Map([['goal', reply.queuedSources![0]]]));
});
