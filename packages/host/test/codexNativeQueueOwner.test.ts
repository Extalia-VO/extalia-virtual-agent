import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ObservedCodexNativeQueueMutation } from '@extalia/platform';
import { createCodexObservedRpc } from '../src/codexObservedControl.js';
import { mutateCodexNativeQueue, readCodexNativeQueueOwner } from '../src/codexNativeQueueOwner.js';

vi.mock('../src/codexObservedControl.js', () => ({ createCodexObservedRpc: vi.fn() }));
const roots: string[] = [], servers: Server[] = [];
const threadId = '11111111-1111-4111-8111-111111111111';
const revision = '1'.repeat(64);
const row = (id: string, text: string) => ({ id, clientUserMessageId: `message-${id}`, input: [{ type: 'text', text }] });
const unixTest = it.skipIf(process.platform === 'win32');

afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })));
});

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'evq-'))); roots.push(home);
  const transcriptPath = path.join(home, 'rollout.jsonl');
  await writeFile(transcriptPath, '');
  const controlDir = path.join(home, 'app-server-control'), socket = path.join(controlDir, 'app-server-control.sock');
  await mkdir(controlDir, { mode: 0o700 });
  const server = createServer(); servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  await chmod(socket, 0o600);
  const options = { bin: process.execPath, env: { HOME: home }, codexHome: home, transcriptPath, threadId, cwd: home };
  const state = { loaded: true, active: true, source: transcriptPath, queue: [row('a', 'Alpha'), row('b', 'Beta')], goal: null as { threadId: string; objective: string; status: string } | null,
    unknownAdd: false, nextCursor: null as string | null };
  const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'initialize') return {};
    if (method === 'thread/loaded/list') return { data: state.loaded ? [threadId] : [] };
    if (method === 'thread/read') return { thread: { id: threadId, path: state.source, cwd: home, status: { type: state.active ? 'active' : 'idle' } } };
    if (method === 'thread/queue/list') return { data: structuredClone(state.queue), nextCursor: state.nextCursor };
    if (method === 'thread/goal/get') return { goal: structuredClone(state.goal) };
    if (method === 'thread/queue/add') {
      const added = { ...row('new', ''), clientUserMessageId: params.clientUserMessageId as string, input: params.input as ReturnType<typeof row>['input'] };
      state.queue.push(added);
      if (state.unknownAdd) throw new Error('Private connection diagnostic');
      return { queuedSubmission: added };
    }
    if (method === 'thread/queue/update') {
      const saved = state.queue.find(item => item.id === params.queuedSubmissionId)!;
      saved.input = params.input as ReturnType<typeof row>['input'];
      return { queuedSubmission: saved };
    }
    if (method === 'thread/queue/delete') {
      state.queue = state.queue.filter(item => item.id !== params.queuedSubmissionId);
      return { deleted: true };
    }
    if (method === 'thread/queue/reorder') {
      state.queue = (params.queuedSubmissionIds as string[]).map(id => state.queue.find(item => item.id === id)!);
      return {};
    }
    if (method === 'thread/goal/set') {
      state.goal = { threadId, objective: (params.objective as string | undefined) ?? state.goal!.objective, status: params.status as string };
      return { goal: state.goal };
    }
    throw new Error(`Unexpected ${method}`);
  });
  const rpc = { request, notify: vi.fn(async () => {}), respond: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  vi.mocked(createCodexObservedRpc).mockResolvedValue(rpc);
  const read = () => readCodexNativeQueueOwner(options);
  const mutate = async (input: ObservedCodexNativeQueueMutation, expected?: string, authorize = async () => true) =>
    mutateCodexNativeQueue(options, input, expected ?? (await read()).ownerRevision!, authorize);
  return { options, socket, state, rpc, read, mutate };
}

unixTest('reads and edits the existing owner queue through supported methods and returns the next source state', async () => {
  const f = await fixture();
  expect((await f.read()).items.map(item => item.id)).toEqual(['a', 'b']);
  expect((await f.mutate({ revision, action: 'add', text: 'External draft' })).items.at(-1)?.text).toBe('External draft');
  expect((await f.mutate({ revision, action: 'update', itemId: 'a', text: 'Edited' })).items[0]?.text).toBe('Edited');
  expect((await f.mutate({ revision, action: 'reorder', itemIds: ['new', 'b', 'a'] })).items.map(item => item.id)).toEqual(['new', 'b', 'a']);
  expect((await f.mutate({ revision, action: 'delete', itemId: 'b' })).items.map(item => item.id)).toEqual(['new', 'a']);
  expect(f.rpc.request.mock.calls.some(([method]) => ['turn/start', 'thread/resume', 'thread/queue/start'].includes(method))).toBe(false);
  expect(f.rpc.respond).not.toHaveBeenCalled();
  expect(createCodexObservedRpc).toHaveBeenCalledWith(expect.objectContaining({ socketPath: f.socket, env: { HOME: f.options.codexHome, CODEX_HOME: f.options.codexHome } }));
});

unixTest('saves a paused goal and only activates it on explicit resume', async () => {
  const f = await fixture();
  expect(await f.mutate({ revision, action: 'saveGoal', objective: 'Deliver the task' })).toMatchObject({ goal: { objective: 'Deliver the task', status: 'paused' } });
  expect(await f.mutate({ revision, action: 'resumeGoal' })).toMatchObject({ goal: { objective: 'Deliver the task', status: 'active' } });
  await expect(f.mutate({ revision, action: 'saveGoal', objective: 'Replace while active' })).rejects.toMatchObject({ reason: 'input' });
  expect(await f.mutate({ revision, action: 'pauseGoal' })).toMatchObject({ goal: { objective: 'Deliver the task', status: 'paused' } });
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/goal/set').map(([, params]) => params)).toEqual([
    { threadId, origin: 'user', status: 'paused', objective: 'Deliver the task' },
    { threadId, origin: 'user', status: 'active' }, { threadId, origin: 'user', status: 'paused' },
  ]);
});

unixTest('rejects a disconnected owner and a same-UUID rollout from another profile', async () => {
  const f = await fixture();
  f.state.loaded = false;
  await expect(f.read()).rejects.toBeInstanceOf(Error);
  expect(f.rpc.request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'thread/loaded/list']);
  f.state.loaded = true;
  f.state.source = path.join(f.options.codexHome, 'copy.jsonl'); await writeFile(f.state.source, '');
  await expect(f.read()).rejects.toBeInstanceOf(Error);
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/queue/list', expect.anything());
});

unixTest('rejects untrusted socket aliases before opening a connection', async () => {
  const f = await fixture();
  const unrelated = path.join(f.options.codexHome, 'unrelated.sock');
  const server = createServer(); servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(unrelated, resolve); });
  await chmod(unrelated, 0o600);
  await rm(f.socket);
  await symlink(unrelated, f.socket);
  await expect(f.read()).rejects.toBeInstanceOf(Error);
  expect(createCodexObservedRpc).not.toHaveBeenCalled();
});

unixTest('rejects idle additions before a native queue wake', async () => {
  const f = await fixture();
  const active = await f.read();
  expect(active.addEnabled).toBe(true);
  f.state.active = false;
  expect((await f.read()).addEnabled).toBe(false);
  await expect(f.mutate({ revision, action: 'add', text: 'Not while idle' }, active.ownerRevision)).rejects.toMatchObject({ reason: 'unavailable' });
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/queue/add', expect.anything());
});

unixTest('rejects external source changes, changed authorization, and unsafe item or pagination edits before writing', async () => {
  const f = await fixture(), original = await f.read();
  f.state.queue[0]!.input[0]!.text = 'External edit';
  await expect(f.mutate({ revision, action: 'update', itemId: 'a', text: 'Stale edit' }, original.ownerRevision)).rejects.toMatchObject({ reason: 'stale' });
  await expect(f.mutate({ revision, action: 'delete', itemId: 'b' }, undefined, async () => false)).rejects.toMatchObject({ reason: 'unavailable' });
  f.state.queue[0]!.input.push({ type: 'text', text: 'Separate part' });
  await expect(f.mutate({ revision, action: 'delete', itemId: 'a' })).rejects.toMatchObject({ reason: 'stale' });
  f.state.nextCursor = 'next';
  await expect(f.mutate({ revision, action: 'reorder', itemIds: ['b', 'a'] })).rejects.toMatchObject({ reason: 'stale' });
  expect(f.rpc.request.mock.calls.every(([method]) => !['thread/queue/add', 'thread/queue/update', 'thread/queue/delete', 'thread/queue/reorder'].includes(method))).toBe(true);
});

unixTest('does not retry a mutation after a lost acknowledgement', async () => {
  const f = await fixture();
  f.state.unknownAdd = true;
  await expect(f.mutate({ revision, action: 'add', text: 'Once only' })).rejects.toMatchObject({ reason: 'unknown', message: expect.not.stringContaining('Private') });
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
  expect((await f.read()).items.filter(item => item.text === 'Once only')).toHaveLength(1);
});
