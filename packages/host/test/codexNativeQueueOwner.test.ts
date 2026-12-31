import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ObservedCodexNativeQueueMutation } from '@extalia/platform';
import { createCodexObservedRpc } from '../src/codexObservedControl.js';
import { codexOwnerContinuity, mutateCodexNativeQueue, readCodexNativeQueueOwner, readCodexPendingHandoff } from '../src/codexNativeQueueOwner.js';

vi.mock('../src/codexObservedControl.js', () => ({ createCodexObservedRpc: vi.fn() }));
const roots: string[] = [], servers: Server[] = [];
const threadId = '11111111-1111-4111-8111-111111111111';
const revision = '1'.repeat(64);
const completion = { action: 'completeGoal', revision, objective: '  Finish reviewed work  ', codexCreatedAt: 1_700_000_120 } as const;
const creation = { action: 'saveGoal', revision, objective: 'Review pending work' } as const;
const creationStamp = 1_700_000_122;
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
  const state = { loaded: true, active: true, source: transcriptPath, model: 'test-model', provider: 'test-provider',
    queue: [row('a', 'Alpha'), row('b', 'Beta')], goal: null as ({
    threadId: string; objective: string; status: string; createdAt?: number; updatedAt?: number;
    tokenBudget?: number | null; tokensUsed?: number; timeUsedSeconds?: number;
  }) | null,
    unknownAdd: false, nextCursor: null as string | null };
  const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'initialize') return {};
    if (method === 'thread/loaded/list') return { data: state.loaded ? [threadId] : [] };
    if (method === 'thread/read') return { thread: { id: threadId, path: state.source, cwd: home, model: state.model,
      modelProvider: state.provider, status: { type: state.active ? 'active' : 'idle' } } };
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
      state.goal = { ...state.goal, threadId, objective: (params.objective as string | undefined) ?? state.goal!.objective, status: params.status as string,
        createdAt: state.goal?.createdAt ?? creationStamp };
      return { goal: structuredClone(state.goal) };
    }
    if (method === 'thread/goal/clear') {
      state.goal = null;
      return { cleared: true };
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
  expect(await f.mutate({ revision, action: 'saveGoal', objective: 'Edit the paused objective' })).toMatchObject({ goal: { objective: 'Edit the paused objective', status: 'paused' } });
  expect(await f.mutate({ revision, action: 'resumeGoal' })).toMatchObject({ goal: { objective: 'Edit the paused objective', status: 'active' } });
  await expect(f.mutate({ revision, action: 'saveGoal', objective: 'Replace while active' })).rejects.toMatchObject({ reason: 'input' });
  expect(await f.mutate({ revision, action: 'pauseGoal' })).toMatchObject({ goal: { objective: 'Edit the paused objective', status: 'paused' } });
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/goal/set').map(([, params]) => params)).toEqual([
    { threadId, origin: 'user', status: 'paused', objective: 'Deliver the task' },
    { threadId, origin: 'user', status: 'paused', objective: 'Edit the paused objective' },
    { threadId, origin: 'user', status: 'active' }, { threadId, origin: 'user', status: 'paused' },
  ]);
});

unixTest('creates a paused goal through the existing owner mutation with an exact receipt', async () => {
  const f = await fixture();
  f.state.active = false;
  const before = await f.read();
  const after = await mutateCodexNativeQueue({ ...f.options, requireEmptyGoal: true }, creation, before.ownerRevision!, async () => true);
  expect(after.goal).toEqual({ objective: creation.objective, status: 'paused', codexCreatedAt: creationStamp });
  expect(after.items).toEqual(before.items);
  expect(after.ownerRevision).not.toBe(before.ownerRevision);
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/goal/set')).toEqual([
    ['thread/goal/set', { threadId, origin: 'user', status: 'paused', objective: creation.objective }],
  ]);
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'turn/start' || method === 'thread/resume')).toEqual([]);
});

unixTest.each(['existing', 'unavailable', 'truncated queue'] as const)('rejects create-only dispatch with %s state', async problem => {
  const f = await fixture();
  if (problem === 'existing') f.state.goal = { threadId, objective: creation.objective, status: 'paused', createdAt: creationStamp };
  if (problem === 'truncated queue') f.state.nextCursor = 'more-items';
  if (problem === 'unavailable') {
    const handler = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation((method, params) => method === 'thread/goal/get' ? Promise.resolve({}) : handler(method, params));
  }
  const before = await f.read();
  await expect(mutateCodexNativeQueue({ ...f.options, requireEmptyGoal: true }, creation, before.ownerRevision!, async () => true))
    .rejects.toMatchObject({ reason: 'stale' });
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/goal/set', expect.anything());
});

unixTest.each(['missing stamp', 'changed stamp', 'raw reply objective', 'raw readback objective', 'changed queue metadata', 'truncated queue', 'lost reply'] as const)(
  'rejects uncertainty without repeating create after %s', async problem => {
    const f = await fixture();
    const before = await f.read();
    const handler = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      const reply = await handler(method, params);
      if (method !== 'thread/goal/set') return reply;
      const goal = f.state.goal!;
      switch (problem) {
        case 'missing stamp': return { goal: { ...goal, createdAt: undefined } };
        case 'changed stamp': goal.createdAt = creationStamp + 1; break;
        case 'raw reply objective': return { goal: { ...goal, objective: goal.objective + '\uD800' } };
        case 'raw readback objective': goal.objective += '\uD800'; break;
        case 'changed queue metadata': f.state.queue[0]!.clientUserMessageId = 'different-message'; break;
        case 'truncated queue': f.state.nextCursor = 'more-items'; break;
        case 'lost reply': throw new Error('Owner connection closed');
      }
      return reply;
    });
    await expect(mutateCodexNativeQueue({ ...f.options, requireEmptyGoal: true }, creation, before.ownerRevision!, async () => true))
      .rejects.toMatchObject({ reason: 'unknown' });
    expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/goal/set')).toHaveLength(1);
  });

unixTest('clears a reviewed non-active goal on the owning server and verifies it without changing the queue', async () => {
  const f = await fixture();
  f.state.goal = { threadId, objective: 'Retire this objective', status: 'paused' };
  const before = await f.read();
  const result = await f.mutate({ revision, action: 'clearGoal' }, before.ownerRevision);
  expect(result.goal).toBeNull();
  expect(result.items.map(item => item.id)).toEqual(['a', 'b']);
  expect(f.rpc.request).toHaveBeenCalledWith('thread/goal/clear', { threadId, origin: 'user' });
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/queue/delete', expect.anything());
});

unixTest('refuses unknown, truncated, active, or stale goals before clearing', async () => {
  const f = await fixture();
  const noGoal = await f.read();
  await expect(f.mutate({ revision, action: 'clearGoal' }, noGoal.ownerRevision)).rejects.toMatchObject({ reason: 'unavailable' });
  f.state.goal = { threadId, objective: 'Active work', status: 'active' };
  const active = await f.read();
  await expect(f.mutate({ revision, action: 'clearGoal' }, active.ownerRevision)).rejects.toMatchObject({ reason: 'unavailable' });
  f.state.goal = { threadId, objective: 'x'.repeat(5000), status: 'paused' };
  const long = await f.read();
  await expect(f.mutate({ revision, action: 'clearGoal' }, long.ownerRevision)).rejects.toMatchObject({ reason: 'unavailable' });
  f.state.goal = { threadId, objective: 'Changed after review', status: 'paused' };
  await expect(f.mutate({ revision, action: 'clearGoal' }, long.ownerRevision)).rejects.toMatchObject({ reason: 'stale' });
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/goal/clear', expect.anything());
});

unixTest('requires clear acknowledgement and same-owner null goal readback', async () => {
  const f = await fixture();
  f.state.goal = { threadId, objective: 'Clear me', status: 'paused' };
  const handler = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => method === 'thread/goal/clear'
    ? { cleared: true } : handler(method, params));
  await expect(f.mutate({ revision, action: 'clearGoal' })).rejects.toMatchObject({ reason: 'unknown' });
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/goal/clear')).toHaveLength(1);
});

unixTest.each(['active', 'paused'] as const)('completes the exact %s Codex goal while preserving the owner queue', async status => {
  const f = await fixture();
  f.state.goal = { threadId, objective: completion.objective, status, createdAt: completion.codexCreatedAt, tokenBudget: status === 'active' ? null : 100 };
  if (status === 'active') {
    const handler = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      const reply = await handler(method, params);
      if (method !== 'thread/goal/set') return reply;
      delete f.state.goal!.tokenBudget;
      return { goal: f.state.goal };
    });
  }
  const before = await f.read();
  const after = await f.mutate(completion, before.ownerRevision);
  expect(after.goal).toEqual({ objective: completion.objective, status: 'complete', codexCreatedAt: completion.codexCreatedAt });
  expect(after.items).toEqual(before.items);
  expect(after.ownerRevision).not.toBe(before.ownerRevision);
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/goal/set')).toEqual([
    ['thread/goal/set', { threadId, origin: 'user', status: 'complete' }],
  ]);
  expect(f.rpc.request.mock.calls.map(([method]) => method)).not.toContain('thread/goal/clear');
});

unixTest('rejects malformed or stale goal completion reviews before contacting the owner to write', async () => {
  const f = await fixture();
  f.state.goal = { threadId, objective: completion.objective, status: 'active', createdAt: completion.codexCreatedAt };
  const before = await f.read();
  const { codexCreatedAt: _codexCreatedAt, ...missingCreatedAt } = completion;
  for (const invalid of [missingCreatedAt, { ...completion, origin: 'agent' }, { ...completion, objective: ' ' },
    { ...completion, codexCreatedAt: 0 }, { ...completion, codexCreatedAt: 1.5 }, { ...completion, codexCreatedAt: Number.MAX_SAFE_INTEGER + 1 }]) {
    await expect(f.mutate(invalid as ObservedCodexNativeQueueMutation, before.ownerRevision)).rejects.toMatchObject({ reason: 'input' });
  }
  for (const stale of [{ ...completion, objective: completion.objective.trim() }, { ...completion, codexCreatedAt: completion.codexCreatedAt + 1 }]) {
    await expect(f.mutate(stale, before.ownerRevision)).rejects.toMatchObject({ reason: 'stale' });
  }
  await expect(f.mutate(completion, before.ownerRevision, async () => false)).rejects.toMatchObject({ reason: 'unavailable' });
  f.state.goal.createdAt = completion.codexCreatedAt + 1;
  await expect(f.mutate(completion, before.ownerRevision)).rejects.toMatchObject({ reason: 'stale' });
  f.state.goal.createdAt = 0;
  await expect(f.mutate(completion)).rejects.toMatchObject({ reason: 'stale' });
  f.state.goal.createdAt = completion.codexCreatedAt;
  f.state.goal.objective += '\uD800';
  await expect(f.mutate(completion)).rejects.toMatchObject({ reason: 'stale' });
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/goal/set', expect.anything());
});

unixTest.each(['blocked', 'usageLimited', 'budgetLimited', 'complete', 'missing', 'truncated goal', 'truncated queue'] as const)(
  'rejects completion when the owner reports %s', async state => {
    const f = await fixture();
    f.state.goal = state === 'missing' ? null : {
      threadId, createdAt: completion.codexCreatedAt, objective: state === 'truncated goal' ? 'x'.repeat(4_001) : completion.objective,
      status: state === 'truncated goal' || state === 'truncated queue' ? 'active' : state,
    };
    if (state === 'truncated queue') f.state.nextCursor = 'more-items';
    await expect(f.mutate(completion)).rejects.toMatchObject({ reason: 'unavailable' });
    expect(f.rpc.request).not.toHaveBeenCalledWith('thread/goal/set', expect.anything());
  });

unixTest.each(['reply thread', 'reply date', 'reply text', 'reply status', 'reply budget', 'readback date', 'readback status', 'readback text', 'readback budget',
  'replaced queue row', 'consumed queue row', 'reordered queue', 'truncated queue', 'lost acknowledgement'] as const)(
  'returns unknown without retry when goal completion encounters %s', async drift => {
    const f = await fixture();
    f.state.goal = { threadId, objective: completion.objective, status: 'paused', createdAt: completion.codexCreatedAt, tokenBudget: 100 };
    const handler = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      const reply = await handler(method, params);
      if (method !== 'thread/goal/set') return reply;
      const goal = f.state.goal!;
      switch (drift) {
        case 'reply thread': return { goal: { ...goal, threadId: 'other-thread' } };
        case 'reply date': return { goal: { ...goal, createdAt: completion.codexCreatedAt + 1 } };
        case 'reply text': return { goal: { ...goal, objective: completion.objective.trim() } };
        case 'reply status': return { goal: { ...goal, status: 'paused' } };
        case 'reply budget': return { goal: { ...goal, tokenBudget: 110 } };
        case 'readback date': goal.createdAt = completion.codexCreatedAt + 1; break;
        case 'readback status': goal.status = 'active'; break;
        case 'readback text': goal.objective = 'Changed in Codex'; break;
        case 'readback budget': goal.tokenBudget = 110; break;
        case 'replaced queue row': f.state.queue[0] = row('replacement', 'Alpha'); break;
        case 'consumed queue row': f.state.queue.pop(); break;
        case 'reordered queue': f.state.queue.reverse(); break;
        case 'truncated queue': f.state.nextCursor = 'more-items'; break;
        case 'lost acknowledgement': throw new Error('Local connection diagnostic');
      }
      return reply;
    });
    await expect(f.mutate(completion)).rejects.toMatchObject({ reason: 'unknown', message: expect.not.stringContaining('Local') });
    expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/goal/set')).toHaveLength(1);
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

unixTest('finds a loaded thread on a later page and rejects a cyclic inventory', async () => {
  const f = await fixture();
  const handler = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation((method, params) => {
    if (method !== 'thread/loaded/list') return handler(method, params);
    return Promise.resolve(params.cursor ? { data: [threadId] } : { data: ['other-thread'], nextCursor: 'next' });
  });
  expect((await f.read()).items).toHaveLength(2);
  expect(f.rpc.request).toHaveBeenCalledWith('thread/loaded/list', { limit: 100, cursor: 'next' });
  f.rpc.request.mockClear().mockImplementation(async () => ({ data: ['other-thread'], nextCursor: 'loop' }));
  await expect(f.read()).rejects.toBeInstanceOf(Error);
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/loaded/list')).toHaveLength(2);
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/read', expect.anything());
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

unixTest('allows accounting changes but rejects a changed goal budget before a queue edit', async () => {
  const f = await fixture();
  f.state.goal = { threadId, objective: 'Same goal', status: 'active', createdAt: 1, updatedAt: 1, tokenBudget: 100, tokensUsed: 2, timeUsedSeconds: 3 };
  const before = await f.read();
  f.state.goal = { ...f.state.goal, updatedAt: 2, tokensUsed: 4, timeUsedSeconds: 5 };
  const edited = await f.mutate({ revision, action: 'update', itemId: 'a', text: 'Edited' }, before.ownerRevision);
  expect(edited.items[0]?.text).toBe('Edited');
  f.state.goal.tokenBudget = 200;
  await expect(f.mutate({ revision, action: 'update', itemId: 'a', text: 'Stale' }, edited.ownerRevision)).rejects.toMatchObject({ reason: 'stale' });
});

unixTest('rejects a mismatched goal mutation reply or fresh goal objective', async () => {
  const f = await fixture();
  const handler = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => method === 'thread/goal/set'
    ? { goal: { threadId, status: 'paused', objective: 'Unexpected reply' } }
    : handler(method, params));
  await expect(f.mutate({ revision, action: 'saveGoal', objective: 'Expected objective' })).rejects.toMatchObject({ reason: 'unknown' });
  f.rpc.request.mockImplementation(async (method, params) => {
    const reply = await handler(method, params);
    if (method === 'thread/goal/set') f.state.goal = { threadId, status: 'paused', objective: 'Changed in Codex' };
    return reply;
  });
  await expect(f.mutate({ revision, action: 'saveGoal', objective: 'Expected objective' })).rejects.toMatchObject({ reason: 'unknown' });
});

const handoffOperationId = '22222222-2222-4222-8222-222222222222';
const handoffText = 'Review the handoff';

unixTest.each(['model', 'provider'] as const)('binds the owner revision to the configured Codex %s', async field => {
  const f = await fixture();
  const before = await f.read();
  expect(before[codexOwnerContinuity]).toMatch(/^[a-f0-9]{64}$/);
  f.state[field] = 'replaced';
  const after = await f.read();
  expect(after.items).toEqual(before.items);
  expect(after.ownerRevision).not.toBe(before.ownerRevision);
  expect(after[codexOwnerContinuity]).not.toBe(before[codexOwnerContinuity]);
});

unixTest.each(['before', 'after'] as const)('halts a pinned Codex append when the configured model changes %s dispatch', async timing => {
  const f = await fixture();
  const before = await f.read();
  const handler = f.rpc.request.getMockImplementation()!;
  let threadReads = 0;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (timing === 'before' && method === 'thread/read' && ++threadReads === 2) f.state.model = 'different';
    const reply = await handler(method, params);
    if (timing === 'after' && method === 'thread/queue/add') f.state.model = 'different';
    return reply;
  });
  await expect(mutateCodexNativeQueue({ ...f.options, requirePendingAppend: true, handoffOperationId,
    expectedContinuity: before[codexOwnerContinuity] }, { revision, action: 'add', text: handoffText }, before.ownerRevision!, async () => true))
    .rejects.toMatchObject({ reason: timing === 'before' ? 'stale' : 'unknown' });
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(timing === 'before' ? 0 : 1);
});

unixTest('recovers an owner-verified pending Team append after losing its reply', async () => {
  const f = await fixture();
  const before = await f.read();
  f.state.unknownAdd = true;
  await expect(mutateCodexNativeQueue({ ...f.options, requirePendingAppend: true, handoffOperationId },
    { revision, action: 'add', text: handoffText }, before.ownerRevision!, async () => true)).rejects.toMatchObject({ reason: 'unknown' });
  expect(f.rpc.request).toHaveBeenCalledWith('thread/queue/add', { threadId, clientUserMessageId: handoffOperationId,
    input: [{ type: 'text', text: handoffText, text_elements: [] }] });
  expect(await readCodexPendingHandoff(f.options, handoffOperationId, handoffText)).toBe('new');
  expect(JSON.stringify(await f.read())).not.toContain(handoffOperationId);
  f.state.queue.pop();
  f.state.queue.push(row('different', handoffText));
  expect(await readCodexPendingHandoff(f.options, handoffOperationId, handoffText)).toBeUndefined();
  expect(f.rpc.request.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
});

unixTest('rejects invalid or previously used handoff IDs before writing', async () => {
  const f = await fixture(), before = await f.read();
  const input = { revision, action: 'add' as const, text: handoffText };
  const attempt = (operationId: string, expected = before.ownerRevision!) => mutateCodexNativeQueue({
    ...f.options, requirePendingAppend: true, handoffOperationId: operationId,
  }, input, expected, async () => true);
  await expect(attempt('untrusted')).rejects.toMatchObject({ reason: 'input' });
  f.state.queue[0]!.clientUserMessageId = handoffOperationId;
  await expect(attempt(handoffOperationId, (await f.read()).ownerRevision)).rejects.toMatchObject({ reason: 'stale' });
  f.state.queue[0] = row(handoffOperationId, 'Reserved ID in another namespace');
  await expect(attempt(handoffOperationId, (await f.read()).ownerRevision)).rejects.toMatchObject({ reason: 'stale' });
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/queue/add', expect.anything());
});

unixTest('refuses truncated, mixed, duplicate and aliased receipt rows', async () => {
  const f = await fixture();
  const receipt = { ...row('receipt', handoffText), clientUserMessageId: handoffOperationId };
  f.state.queue = [receipt];
  const readReceipt = () => readCodexPendingHandoff(f.options, handoffOperationId, handoffText);
  expect(await readReceipt()).toBe('receipt');
  f.state.nextCursor = 'more';
  expect(await readReceipt()).toBeUndefined();
  f.state.nextCursor = null;
  for (const replacement of [
    { ...receipt, input: [{ type: 'text', text: `${handoffText} ` }] },
    { ...receipt, input: [...receipt.input, { type: 'image', text: '' }] },
    { ...receipt, input: [{ ...receipt.input[0]!, text_elements: [{ byteRange: { start: 0, end: 3 } }] }] },
    { ...receipt, id: handoffOperationId },
    { ...receipt, input: [{ ...receipt.input[0]!, mention: 'other-source' }] },
    { ...receipt, messageId: 'alternate' },
  ]) {
    f.state.queue = [replacement];
    expect(await readReceipt()).toBeUndefined();
  }
  for (const other of [
    { ...row('duplicate-operation', handoffText), clientUserMessageId: handoffOperationId },
    { ...row('target-alias', 'Other'), clientUserMessageId: receipt.id },
    row(handoffOperationId, 'Other'),
  ]) {
    f.state.queue = [receipt, other];
    expect(await readReceipt()).toBeUndefined();
  }
});

unixTest('drops handoff receipt evidence if the owner thread changes while reading', async () => {
  const f = await fixture();
  f.state.queue = [{ ...row('receipt', handoffText), clientUserMessageId: handoffOperationId }];
  const replacement = path.join(f.options.codexHome, 'moved-rollout.jsonl');
  await writeFile(replacement, '');
  const handle = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation((method, params) => {
    if (method === 'thread/queue/list') f.state.source = replacement;
    return handle(method, params);
  });
  await expect(readCodexPendingHandoff(f.options, handoffOperationId, handoffText)).rejects.toBeInstanceOf(Error);
  expect(f.rpc.request).not.toHaveBeenCalledWith('thread/queue/add', expect.anything());
});

unixTest('does not attribute an identical replacement to an already consumed Team append', async () => {
  const f = await fixture();
  const handler = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    const reply = await handler(method, params);
    if (method === 'thread/queue/add') {
      f.state.queue.pop();
      f.state.queue.push(row('replacement', 'Identical'));
    }
    return reply;
  });
  await expect(mutateCodexNativeQueue({ ...f.options, requirePendingAppend: true }, { revision, action: 'add', text: 'Identical' },
    (await f.read()).ownerRevision!, async () => true)).rejects.toMatchObject({ reason: 'unknown' });
});

unixTest('checks queue identity and readback order and accepts a confirmed immediately consumed add', async () => {
  const f = await fixture();
  const handler = f.rpc.request.getMockImplementation()!;
  f.rpc.request.mockImplementation(async (method, params) => {
    if (method === 'thread/queue/reorder') return {};
    if (method === 'thread/queue/update') return { queuedSubmission: { ...row('a', 'Edited'), clientUserMessageId: 'wrong-id' } };
    const reply = await handler(method, params);
    if (method === 'thread/queue/add') f.state.queue.pop();
    return reply;
  });
  await expect(f.mutate({ revision, action: 'update', itemId: 'a', text: 'Edited' })).rejects.toMatchObject({ reason: 'unknown' });
  await expect(f.mutate({ revision, action: 'reorder', itemIds: ['b', 'a'] })).rejects.toMatchObject({ reason: 'unknown' });
  expect((await f.mutate({ revision, action: 'add', text: 'Consumed' })).items).toHaveLength(2);
});
