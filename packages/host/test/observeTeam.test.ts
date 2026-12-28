import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { TeamTarget } from '@extalia/platform';
import { ObserveTeams } from '../src/observeTeam.js';

const codex = { id: 'c', model: 'one' };
const agy = { id: 'a', model: 'two' };
const inventory = [{ id: 'c', name: 'Codex', models: ['one'] }, { id: 'a', name: 'Antigravity', models: ['two', 'three'] }];
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function deferredReply() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}
const workspaceId = 'project';
async function setup(reverse = false) {
  const directory = mkdtempSync(path.join(tmpdir(), 'observe-team-'));
  roots.push(directory);
  const scope = vi.fn((id: string): string | undefined => id === workspaceId ? 'scope' : undefined);
  const ask = vi.fn<(target: TeamTarget, prompt: string, signal: AbortSignal) => Promise<string>>();
  const discover = vi.fn(async () => inventory);
  const project = path.join(directory, 'project');
  const dataRoot = path.join(directory, 'data');
  mkdirSync(project);
  mkdirSync(dataRoot);
  const workspace = { id: workspaceId, profileId: 'default', name: 'Project', projectLocation: project,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const create = () => new ObserveTeams(dataRoot, scope, { ask, discover }, () => ({ dataRoot, workspaces: [workspace] }));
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
  for (const workers of [[codex], [agy, agy], [{ ...agy, model: 'forged' }]])
    await expect(save(1, { supervisor: codex, workers })).rejects.toThrow();
  await expect(host.request({ action: 'read', workspaceId: 'elsewhere' })).rejects.toThrow();
  discover.mockResolvedValue([]);
  await expect(start()).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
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
