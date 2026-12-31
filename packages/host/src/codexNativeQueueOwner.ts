import { createHash, randomUUID } from 'node:crypto';
import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ObservedCodexNativeQueueMutation } from '@extalia/platform';
import { CODEX_NATIVE_GOAL_LIMIT, CodexNativeQueueError, projectCodexNativeGoal, projectCodexNativeQueue,
  type CodexNativeQueueOptions, type CodexNativeQueueResult } from './codexNativeQueue.js';
import { createCodexObservedRpc, type CodexObservedRpc } from './codexObservedControl.js';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined;
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && value.trim().length > 0 && !value.includes('\0');
const effects = new Set(['thread/queue/changed', 'thread/goal/updated', 'thread/goal/cleared', 'thread/status/changed', 'thread/closed']);

export class CodexNativeMutationError extends Error {
  constructor(readonly reason: 'stale' | 'unavailable' | 'input' | 'unknown', message?: string) {
    super(message ?? ({ stale: 'The Codex state changed. Refresh it and review your edit.', unavailable: 'Native Codex editing is unavailable for this source.',
      input: 'Choose a valid native Codex edit.', unknown: 'Codex may have applied the change. Check Codex before attempting another edit.' })[reason]);
    this.name = 'CodexNativeMutationError';
  }
}

export interface CodexNativeOwnerOptions extends CodexNativeQueueOptions { transcriptPath: string }
interface SocketPin { path: string; identity: string }

async function ownerSocket(codexHome: string): Promise<SocketPin> {
  // This is Codex's documented per-profile control socket. There is no fallback to an arbitrary socket.
  const directory = path.join(codexHome, 'app-server-control');
  const advertised = path.join(directory, 'app-server-control.sock');
  const uid = process.geteuid?.();
  if (uid === undefined || await realpath(directory) !== directory) throw new CodexNativeQueueError();
  const [root, parent, endpoint] = await Promise.all([lstat(codexHome), lstat(directory), lstat(advertised)]);
  if (!root.isDirectory() || !parent.isDirectory() || [root, parent].some(entry => entry.uid !== uid || (entry.mode & 0o022) !== 0)
    || endpoint.uid !== uid) throw new CodexNativeQueueError();
  const prefix = [root.dev, root.ino, parent.dev, parent.ino, endpoint.dev, endpoint.ino];
  if (endpoint.isSocket() && (endpoint.mode & 0o777) === 0o600) return { path: advertised, identity: JSON.stringify(prefix) };
  if (!endpoint.isSymbolicLink()) throw new CodexNativeQueueError();

  // Codex's Unix rendezvous indirection always lives in the host's protected, uid-specific /tmp directory.
  const tmp = await realpath('/tmp');
  const daemonDirectory = path.join(tmp, `codex-daemon-${uid}`);
  const target = await readlink(advertised);
  const name = path.basename(target);
  const expected = createHash('sha256').update(advertised).digest('hex');
  const legacyMacName = process.platform === 'darwin' && /^[0-9a-f]{16}$/.test(name);
  if (target !== path.join(daemonDirectory, name) || name !== expected && !legacyMacName) throw new CodexNativeQueueError();
  const [system, daemon, socket] = await Promise.all([lstat(tmp), lstat(daemonDirectory), lstat(target)]);
  if (!system.isDirectory() || system.uid !== 0 || (system.mode & 0o1000) === 0 || !daemon.isDirectory()
    || daemon.uid !== uid || (daemon.mode & 0o777) !== 0o700 || !socket.isSocket() || socket.uid !== uid
    || (socket.mode & 0o777) !== 0o600 || await realpath(target) !== target) throw new CodexNativeQueueError();
  return { path: target, identity: JSON.stringify([...prefix, target, daemon.dev, daemon.ino, socket.dev, socket.ino]) };
}

interface Owner {
  rpc: CodexObservedRpc;
  pin: SocketPin;
  active: boolean;
  changed(): boolean;
}

async function requireLoadedThread(rpc: CodexObservedRpc, threadId: string): Promise<void> {
  const limit = 100;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const loaded = object(await rpc.request('thread/loaded/list', { limit, ...(cursor ? { cursor } : {}) }));
    if (!Array.isArray(loaded?.data) || loaded.data.length > limit || !loaded.data.every(id => text(id, 256))) break;
    if (loaded.data.includes(threadId)) return;
    if (!text(loaded.nextCursor, 4096) || cursors.has(loaded.nextCursor)) break;
    cursor = loaded.nextCursor;
    cursors.add(cursor);
  }
  throw new CodexNativeQueueError();
}

async function activeOwnerThread(rpc: CodexObservedRpc, options: CodexNativeOwnerOptions): Promise<boolean> {
  const thread = object(object(await rpc.request('thread/read', { threadId: options.threadId, includeTurns: false }))?.thread);
  // UUID ownership alone is insufficient when a Codex profile was copied.
  const status = object(thread?.status)?.type;
  if (thread?.id !== options.threadId || status !== 'idle' && status !== 'active' && status !== 'systemError' || !text(thread.path, 4096)
    || !path.isAbsolute(thread.path) || await realpath(thread.path) !== options.transcriptPath
    || options.cwd && (typeof thread.cwd !== 'string' || path.normalize(thread.cwd) !== path.normalize(options.cwd))) throw new CodexNativeQueueError();
  return status === 'active';
}

async function withOwner<T>(options: CodexNativeOwnerOptions, run: (owner: Owner) => Promise<T>): Promise<T> {
  let rpc: CodexObservedRpc | undefined, aborted = false, notifications = 0, changed = false;
  const abort = () => { aborted = true; void rpc?.close().catch(() => undefined); };
  const timer = setTimeout(abort, 10_000);
  options.signal?.addEventListener('abort', abort, { once: true });
  const check = () => { if (aborted || options.signal?.aborted) throw new CodexNativeQueueError(); };
  try {
    check();
    const pin = await ownerSocket(options.codexHome);
    check();
    rpc = await createCodexObservedRpc({ bin: options.bin, env: { ...options.env, CODEX_HOME: options.codexHome }, socketPath: pin.path,
      onClose: () => { aborted = true; }, onMessage: value => {
        const event = object(value);
        if (!event || event.id !== undefined || ++notifications > 128) { abort(); return; }
        if (typeof event.method === 'string' && effects.has(event.method) && object(event.params)?.threadId === options.threadId) changed = true;
      } });
    check();
    await rpc.request('initialize', { clientInfo: { name: 'extalia_native_queue', version: '1' }, capabilities: { experimentalApi: true } });
    await rpc.notify('initialized', {});
    await requireLoadedThread(rpc, options.threadId);
    const active = await activeOwnerThread(rpc, options);
    if ((await ownerSocket(options.codexHome)).identity !== pin.identity) throw new CodexNativeQueueError();
    check();
    changed = false;
    return await run({ rpc, pin, active, changed: () => aborted || changed || options.signal?.aborted === true });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    await rpc?.close().catch(() => { throw new CodexNativeQueueError('unavailable', true); });
  }
}

interface OwnerSnapshot {
  result: CodexNativeQueueResult;
  rows: ObjectValue[];
  rawGoal: ObjectValue | undefined;
}

async function readOwner(owner: Owner, threadId: string, active = owner.active): Promise<OwnerSnapshot> {
  const queue = await owner.rpc.request('thread/queue/list', { threadId, limit: 50 });
  const result = projectCodexNativeQueue(queue, true);
  const goal = await owner.rpc.request('thread/goal/get', { threadId }).catch(() => undefined);
  const projected = projectCodexNativeGoal(goal, threadId);
  if (projected !== undefined) result.goal = projected;
  result.addEnabled = active;
  const rawGoal = object(object(goal)?.goal);
  // Accounting can advance during the same goal. Bind edits to its identity, objective, status and budget.
  const goalRevision = rawGoal && projected ? [rawGoal.threadId, rawGoal.createdAt, rawGoal.objective, rawGoal.status, rawGoal.tokenBudget] : projected;
  // Keep raw queue rows in the revision so changes to rich text, media or item metadata are detected.
  result.ownerRevision = createHash('sha256').update(JSON.stringify([owner.pin.identity, queue, goalRevision])).digest('hex');
  return { result, rows: (queue as { data: ObjectValue[] }).data, rawGoal };
}

export function readCodexNativeQueueOwner(options: CodexNativeOwnerOptions): Promise<CodexNativeQueueResult> {
  return withOwner(options, async owner => {
    const { result } = await readOwner(owner, options.threadId);
    if (owner.changed()) throw new CodexNativeQueueError();
    return result;
  });
}

export function checkedNativeMutation(value: unknown): ObservedCodexNativeQueueMutation {
  const input = object(value);
  const revision = input?.revision;
  if (!input || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw new CodexNativeMutationError('input');
  const { action } = input;
  if (action === 'add' && text(input.text, 16_000)) return { action, revision, text: input.text };
  if (action === 'update' && text(input.itemId, 256) && text(input.text, 16_000)) return { action, revision, itemId: input.itemId, text: input.text };
  if (action === 'delete' && text(input.itemId, 256)) return { action, revision, itemId: input.itemId };
  if (action === 'reorder' && Array.isArray(input.itemIds) && input.itemIds.length > 0 && input.itemIds.length <= 50
    && input.itemIds.every(id => text(id, 256)) && new Set(input.itemIds).size === input.itemIds.length) return { action, revision, itemIds: [...input.itemIds] };
  if (action === 'saveGoal' && text(input.objective, CODEX_NATIVE_GOAL_LIMIT)) return { action, revision, objective: input.objective.trim() };
  if (action === 'clearGoal' && Object.keys(input).sort().join(',') === 'action,revision') return { action, revision };
  if (action === 'completeGoal' && Object.keys(input).sort().join(',') === 'action,codexCreatedAt,objective,revision'
    && text(input.objective, CODEX_NATIVE_GOAL_LIMIT) && typeof input.codexCreatedAt === 'number'
    && Number.isSafeInteger(input.codexCreatedAt) && input.codexCreatedAt > 0)
    return { action, revision, objective: input.objective, codexCreatedAt: input.codexCreatedAt };
  if (action === 'pauseGoal' || action === 'resumeGoal') return { action, revision };
  throw new CodexNativeMutationError('input');
}

export function canReorderNativeQueue(result: CodexNativeQueueResult): boolean {
  return !result.truncated && result.items.every(item => item.editable === true);
}

function nativeRequest(threadId: string, { result: state, rawGoal }: OwnerSnapshot,
  input: ObservedCodexNativeQueueMutation): { method: string; params: ObjectValue } {
  const { action } = input;
  if (action === 'update' || action === 'delete') {
    const item = state.items.find(item => item.id === input.itemId);
    if (!item || !item.editable) throw new CodexNativeMutationError('stale');
    const params = { threadId, queuedSubmissionId: item.id };
    return action === 'update' ? { method: 'thread/queue/update', params: { ...params, input: [{ type: 'text', text: input.text, text_elements: [] }] } }
      : { method: 'thread/queue/delete', params };
  }
  if (action === 'add') {
    if (!state.addEnabled) throw new CodexNativeMutationError('unavailable', 'Codex native queue additions require an active turn.');
    return { method: 'thread/queue/add', params: { threadId, clientUserMessageId: randomUUID(), input: [{ type: 'text', text: input.text, text_elements: [] }] } };
  }
  if (action === 'reorder') {
    const known = new Set(state.items.map(item => item.id));
    if (!canReorderNativeQueue(state) || known.size !== input.itemIds.length || !input.itemIds.every(id => known.has(id))) throw new CodexNativeMutationError('stale');
    return { method: 'thread/queue/reorder', params: { threadId, queuedSubmissionIds: input.itemIds } };
  }
  if (state.goal === undefined || state.goal?.truncated) throw new CodexNativeMutationError('unavailable');
  const params = { threadId, origin: 'user' };
  if (action === 'saveGoal') {
    if (state.goal && state.goal.status !== 'paused') throw new CodexNativeMutationError('input', 'Pause the Codex goal before editing it.');
    return { method: 'thread/goal/set', params: { ...params, objective: input.objective, status: 'paused' } };
  }
  if (action === 'clearGoal') {
    if (!state.goal || state.goal.truncated || state.goal.status === 'active') throw new CodexNativeMutationError('unavailable');
    return { method: 'thread/goal/clear', params };
  }
  if (action === 'completeGoal') {
    const goal = state.goal;
    if (state.truncated || !goal || goal.status !== 'active' && goal.status !== 'paused') throw new CodexNativeMutationError('unavailable');
    if (goal.objective !== input.objective || rawGoal?.objective !== input.objective || goal.codexCreatedAt !== input.codexCreatedAt)
      throw new CodexNativeMutationError('stale');
    return { method: 'thread/goal/set', params: { ...params, status: 'complete' } };
  }
  if (action === 'pauseGoal' && state.goal?.status === 'active') return { method: 'thread/goal/set', params: { ...params, status: 'paused' } };
  if (action === 'resumeGoal' && state.goal?.status === 'paused') return { method: 'thread/goal/set', params: { ...params, status: 'active' } };
  throw new CodexNativeMutationError('stale');
}

function exactText(row: ObjectValue, expected: unknown): boolean {
  if (!Array.isArray(row.input) || row.input.length !== 1) return false;
  const item = object(row.input[0]);
  return item?.type === 'text' && item.text === expected
    && (item.text_elements === undefined || Array.isArray(item.text_elements) && item.text_elements.length === 0);
}

function verifyMutationReply(input: ObservedCodexNativeQueueMutation, params: ObjectValue, reply: ObjectValue,
  before: OwnerSnapshot): (after: OwnerSnapshot) => boolean {
  if (input.action === 'add' || input.action === 'update') {
    const row = object(reply.queuedSubmission);
    const clientId = input.action === 'add' ? params.clientUserMessageId : before.rows.find(item => item.id === input.itemId)?.clientUserMessageId;
    if (!row || !text(row.id, 256) || row.clientUserMessageId !== clientId || !exactText(row, input.text)
      || input.action === 'update' && row.id !== input.itemId
      || input.action === 'add' && before.rows.some(item => item.id === row.id)) throw new CodexNativeMutationError('unknown');
    // A confirmed item may already have been taken by Codex. If it is still present,
    // require the complete identity and text, including when only one of its IDs matches.
    return after => after.rows.filter(item => item.id === row.id || (typeof clientId === 'string' && item.clientUserMessageId === clientId))
      .every(item => item.id === row.id && item.clientUserMessageId === clientId && exactText(item, input.text));
  }
  if (input.action === 'delete') {
    if (reply.deleted !== true) throw new CodexNativeMutationError('unknown');
    return after => !after.rows.some(item => item.id === input.itemId);
  }
  if (input.action === 'reorder') {
    return after => {
      const expected = new Set(input.itemIds);
      const remaining = after.rows.filter(item => typeof item.id === 'string' && expected.has(item.id)).map(item => item.id);
      const visible = new Set(remaining);
      return input.itemIds.filter(id => visible.has(id)).every((id, index) => id === remaining[index]);
    };
  }
  if (input.action === 'clearGoal') {
    if (reply.cleared !== true) throw new CodexNativeMutationError('unknown');
    const beforeQueue = JSON.stringify(before.rows);
    return after => after.result.goal === null && JSON.stringify(after.rows) === beforeQueue;
  }
  if (input.action === 'completeGoal') {
    const budget = before.rawGoal?.tokenBudget ?? null;
    const matches = (goal?: ObjectValue) => !!goal && goal.threadId === params.threadId && goal.objective === input.objective
      && goal.createdAt === input.codexCreatedAt && goal.status === 'complete' && (goal.tokenBudget ?? null) === budget;
    if (!matches(object(reply.goal))) throw new CodexNativeMutationError('unknown');
    const beforeQueue = JSON.stringify(before.rows);
    return after => matches(after.rawGoal) && after.result.goal?.status === 'complete' && !after.result.goal.truncated
      && !after.result.truncated && JSON.stringify(after.rows) === beforeQueue;
  }
  const expectedObjective = input.action === 'saveGoal' ? input.objective : before.result.goal?.objective;
  const expectedStatus = params.status;
  const matches = (goal: CodexNativeQueueResult['goal']) => !!goal && !goal.truncated && goal.objective === expectedObjective && goal.status === expectedStatus;
  if (!matches(projectCodexNativeGoal(reply, params.threadId as string))) throw new CodexNativeMutationError('unknown');
  return after => matches(after.result.goal);
}

export async function mutateCodexNativeQueue(options: CodexNativeOwnerOptions & { requirePendingAppend?: boolean }, value: ObservedCodexNativeQueueMutation,
  expectedRevision: string, authorize: () => Promise<boolean>): Promise<CodexNativeQueueResult> {
  const input = value.action === 'completeGoal' ? checkedNativeMutation(value) : value;
  let sent = false;
  try {
    return await withOwner(options, async owner => {
      const current = await readOwner(owner, options.threadId);
      if (current.result.ownerRevision !== expectedRevision || owner.changed()) throw new CodexNativeMutationError('stale');
      const { method, params } = nativeRequest(options.threadId, current, input);
      if (input.action === 'add' && !await activeOwnerThread(owner.rpc, options)) throw new CodexNativeMutationError('stale');
      if ((await ownerSocket(options.codexHome)).identity !== owner.pin.identity || !(await authorize())) throw new CodexNativeMutationError('unavailable');
      if (owner.changed()) throw new CodexNativeMutationError('stale');
      sent = true;
      const reply = object(await owner.rpc.request(method, params));
      if (input.action === 'delete' && reply?.deleted === false) { sent = false; throw new CodexNativeMutationError('stale'); }
      if (!reply) throw new CodexNativeMutationError('unknown');
      const verifyReadback = verifyMutationReply(input, params, reply, current);
      const after = await readOwner(owner, options.threadId, await activeOwnerThread(owner.rpc, options));
      if (!verifyReadback(after)) throw new CodexNativeMutationError('unknown');
      if (input.action === 'completeGoal' && ((await ownerSocket(options.codexHome)).identity !== owner.pin.identity || options.signal?.aborted))
        throw new CodexNativeMutationError('unknown');
      // A consumed add followed by someone else's identical prompt is not a Team transfer receipt.
      if (options.requirePendingAppend && input.action === 'add' && after.rows.at(-1)?.id !== object(reply.queuedSubmission)?.id)
        throw new CodexNativeMutationError('unknown');
      return after.result;
    });
  } catch (error) {
    if (error instanceof CodexNativeQueueError && error.cleanupUnconfirmed) throw error;
    if (sent) throw new CodexNativeMutationError('unknown');
    throw error instanceof CodexNativeMutationError ? error : new CodexNativeMutationError('unavailable');
  }
}
