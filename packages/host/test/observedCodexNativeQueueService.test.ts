import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexNativeQueueError, type CodexNativeQueueOptions, type CodexNativeQueueResult } from '../src/codexNativeQueue.js';
import { codexOwnerContinuity, CodexNativeMutationError, type CodexNativeOwnerResult, type mutateCodexNativeQueue, type readCodexPendingHandoff } from '../src/codexNativeQueueOwner.js';
import { ObservedCodexNativeQueueService } from '../src/observedCodexNativeQueueService.js';
import type { ObservedCodexQueueTarget } from '../src/observedCodexQueueService.js';

const roots: string[] = [], services: ObservedCodexNativeQueueService[] = [];
const ID = 'observed-one', THREAD = '11111111-1111-4111-8111-111111111111';
const result = (): CodexNativeQueueResult => ({ items: [{ id: 'source-one', text: 'original waiting text', nonTextItems: 0 }] });
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
afterEach(async () => {
  await Promise.allSettled(services.splice(0).map(service => service.close()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function writableFixture() {
  const f = await fixture();
  const owner = { ...result(), ownerRevision: 'native-source-revision', goal: null };
  owner.items[0]!.editable = true;
  const readOwner = vi.fn(async (): Promise<CodexNativeOwnerResult> => owner);
  let authorized = true;
  const mutate = vi.fn<typeof mutateCodexNativeQueue>(async (_options, _input, _revision, authorize) => {
    if (!await authorize()) throw new CodexNativeMutationError('unavailable');
    return { ...owner, items: Array.from(owner.items) };
  });
  const readPendingHandoff = vi.fn<typeof readCodexPendingHandoff>(async () => undefined);
  const service = new ObservedCodexNativeQueueService({ ...f.options, target: id => {
    const target = f.options.target(id);
    return target && { ...target, transcriptPath: path.join(f.root, 'rollout.jsonl') };
  }, canWrite: () => authorized, readOwner, readPendingHandoff, mutate });
  services.push(service);
  return { ...f, service, readOwner, readPendingHandoff, mutate, allow: (next: boolean) => { authorized = next; } };
}

describe('creating a paused goal for a Team queue link', () => {
  const source = { sourceId: 'codex' as const, sessionId: ID, threadId: THREAD };
  const objective = 'Review the pending work';
  const saved = { objective, status: 'paused' as const, codexCreatedAt: 1_700_000_001 };

  it('returns the verified paused goal after a fresh owner read and one write', async () => {
    const f = await writableFixture();
    const reviewed = await f.service.status(ID);
    f.mutate.mockResolvedValueOnce({ items: reviewed.items, ownerRevision: 'saved-revision', goal: saved });
    const after = await f.service.createTeamGoal(source, objective, reviewed.revision!, () => true);
    expect(after).toMatchObject({ sessionId: ID, threadId: THREAD, state: 'ready', writeEnabled: true, items: reviewed.items, goal: saved });
    expect(after?.revision).not.toBe(reviewed.revision);
    expect(f.readOwner).toHaveBeenCalledTimes(2);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requireEmptyGoal: true, threadId: THREAD }),
      { action: 'saveGoal', objective, revision: reviewed.revision }, 'native-source-revision', expect.any(Function));
  });

  it.each([
    ['existing paused goal', { goal: { ...saved } }],
    ['goal read unavailable', { goal: undefined }],
    ['truncated queue', { truncated: true }],
    ['changed native revision', { ownerRevision: 'changed-revision' }],
  ] satisfies [string, Partial<CodexNativeQueueResult>][])('does not dispatch when fresh evidence reveals %s', async (_case, change) => {
    const f = await writableFixture();
    const reviewed = await f.service.status(ID);
    f.readOwner.mockResolvedValueOnce({ items: reviewed.items, ownerRevision: 'native-source-revision', goal: null, ...change });
    await expect(f.service.createTeamGoal(source, objective, reviewed.revision!, () => true)).resolves.toBeUndefined();
    expect(f.readOwner).toHaveBeenCalledTimes(2);
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('rejects a wrong target, ineligible input, revoked scope and read-only fallback', async () => {
    const f = await writableFixture();
    const { revision } = await f.service.status(ID);
    await expect(f.service.createTeamGoal({ ...source, threadId: 'other' }, objective, revision!, () => true)).resolves.toBeUndefined();
    await expect(f.service.createTeamGoal(source, '/command', revision!, () => true)).resolves.toBeUndefined();
    await expect(f.service.createTeamGoal(source, objective, revision!, () => false)).resolves.toBeUndefined();
    expect(f.readOwner).toHaveBeenCalledOnce();
    f.readOwner.mockRejectedValueOnce(new CodexNativeQueueError());
    f.read.mockResolvedValue({ ...result(), goal: null });
    await expect(f.service.createTeamGoal(source, objective, revision!, () => true)).resolves.toBeUndefined();
    f.allow(false);
    await expect(f.service.createTeamGoal(source, objective, revision!, () => true)).resolves.toBeUndefined();
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it.each([
    ['active', { goal: { ...saved, status: 'active' } }],
    ['wrong objective', { goal: { ...saved, objective: 'Other work' } }],
    ['missing stamp', { goal: { ...saved, codexCreatedAt: undefined } }],
    ['changed queue', { items: [] }],
    ['truncated readback', { truncated: true }],
  ] satisfies [string, Partial<CodexNativeQueueResult>][])('withholds the receipt on %s readback', async (_case, change) => {
    const f = await writableFixture();
    const reviewed = await f.service.status(ID);
    f.mutate.mockResolvedValueOnce({ items: reviewed.items, ownerRevision: 'saved-revision', goal: saved, ...change });
    await expect(f.service.createTeamGoal(source, objective, reviewed.revision!, () => true)).resolves.toBeUndefined();
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it.each(['unchanged native revision', 'lost acknowledgement'] as const)('prevents replay after %s', async issue => {
    const f = await writableFixture();
    const reviewed = await f.service.status(ID);
    if (issue === 'lost acknowledgement') f.mutate.mockRejectedValueOnce(new CodexNativeMutationError('unknown'));
    else f.mutate.mockResolvedValueOnce({ items: reviewed.items, ownerRevision: 'native-source-revision', goal: saved });
    const create = () => f.service.createTeamGoal(source, objective, reviewed.revision!, () => true);
    await expect(create()).rejects.toMatchObject({ reason: 'unknown' });
    await expect(create()).resolves.toBeUndefined();
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it('rechecks the Team route at owner dispatch and discards a late confirmation on revocation', async () => {
    const f = await writableFixture(), pending = deferred<CodexNativeQueueResult>();
    const reviewed = await f.service.status(ID);
    let inScope = true;
    f.mutate.mockReturnValueOnce(pending.promise);
    const create = f.service.createTeamGoal(source, objective, reviewed.revision!, () => inScope);
    await vi.waitFor(() => expect(f.mutate).toHaveBeenCalledOnce());
    inScope = false;
    await expect(f.mutate.mock.calls[0]![3]()).resolves.toBe(false);
    pending.resolve({ items: reviewed.items, ownerRevision: 'saved-revision', goal: saved });
    await expect(create).resolves.toBeUndefined();
    expect(f.mutate).toHaveBeenCalledOnce();
  });
});

describe('reviewed Team prompt synchronization with Codex', () => {
  const target = { sourceId: 'codex' as const, sessionId: ID, threadId: THREAD };
  const operations = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'] as const;
  const owner = { ...result(), goal: null, addEnabled: true, ownerRevision: 'before', [codexOwnerContinuity]: 'verified-owner' };

  it.each(['same owner', 'replaced owner', 'revoked permission'] as const)('continues on a fresh revision with %s', async mode => {
    const f = await writableFixture();
    let native = owner;
    f.readOwner.mockImplementation(async () => native);
    f.mutate.mockImplementation(async (_options, input, _revision, authorize) => {
      expect(await authorize()).toBe(true);
      if (input.action !== 'add') throw new Error('Unexpected mutation');
      const id = `item-${native.items.length}`;
      native = { ...native, ownerRevision: id, items: [...native.items, { id, text: input.text, nonTextItems: 0 }] };
      return native;
    });
    const first = await f.service.status(ID);
    const send = await f.service.prepareTeamPromptSync(target, first.revision!, () => true);
    expect(send).toBeTypeOf('function');
    expect(JSON.stringify(first)).not.toContain('verified-owner');
    await expect(send!('First prompt', first.revision!, () => true, operations[0])).resolves.toEqual({ outcome: 'confirmed', nativeItemId: 'item-1' });
    if (mode === 'replaced owner') native = { ...native, ownerRevision: 'replacement', [codexOwnerContinuity]: 'other' };
    const second = await f.service.status(ID, { fresh: true });
    if (mode === 'revoked permission') f.allow(false);
    await expect(send!('Second prompt', second.revision!, () => true, operations[1])).resolves.toEqual(mode === 'same owner'
      ? { outcome: 'confirmed', nativeItemId: 'item-2' } : 'changed');
    expect(f.mutate.mock.calls.map(([options]) => [options.handoffOperationId, options.expectedContinuity])).toEqual(mode === 'same owner'
      ? operations.map(id => [id, 'verified-owner']) : [[operations[0], 'verified-owner']]);
  });

  it('requires the reviewed revision and a verified owner proof to prepare a batch', async () => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue(owner);
    const { revision } = await f.service.status(ID);
    await expect(f.service.prepareTeamPromptSync(target, '0'.repeat(64), () => true)).resolves.toBeUndefined();
    f.readOwner.mockResolvedValue({ ...owner, [codexOwnerContinuity]: undefined });
    await expect(f.service.prepareTeamPromptSync(target, revision!, () => true)).resolves.toBeUndefined();
    expect(f.mutate).not.toHaveBeenCalled();
  });
});

describe('paused Team moves into Codex', () => {
  const target = { sourceId: 'codex' as const, sessionId: ID, threadId: THREAD };
  const text = 'Review pending work';
  const owner = { ...result(), goal: null, addEnabled: true, ownerRevision: 'before' };
  const added = { id: 'queued', text, nonTextItems: 0 };
  it.each(['append', 'consumed', 'changed neighbour', 'changed goal', 'reused id', 'wrong text', 'unchanged revision', 'lost reply'])(
    'only releases the Team row on exact owner readback (%s)', async kind => {
      const f = await writableFixture();
      f.readOwner.mockResolvedValue(owner);
      const { revision } = await f.service.status(ID);
      const row = kind === 'reused id' ? { ...added, id: owner.items[0]!.id } : kind === 'wrong text' ? { ...added, text: 'Other' } : added;
      f.mutate.mockResolvedValue({ ...owner, ownerRevision: kind === 'unchanged revision' ? 'before' : 'after',
        goal: kind === 'changed goal' ? { status: 'active', objective: 'Other' } : null,
        items: kind === 'consumed' ? owner.items : [...kind === 'changed neighbour' ? [] : owner.items, row] });
      if (kind === 'lost reply') f.mutate.mockRejectedValue(new CodexNativeMutationError('unknown'));
      const pending = vi.fn();
      expect(await f.service.handoff(target, text, revision!, () => true, pending)).toBe(kind === 'append' ? 'confirmed' : 'unknown');
      expect(pending.mock.calls).toEqual(kind === 'append' ? [[added.id]] : []);
      expect(f.mutate.mock.calls[0]?.[0].requirePendingAppend).toBe(true);
      expect(f.mutate).toHaveBeenCalledTimes(1);
      expect(f.mutate.mock.calls[0]?.[1]).toEqual({ action: 'add', text, revision });
    });
  const operationId = '22222222-2222-4222-8222-222222222222';

  it('binds the host handoff ID only after reviewing the target and revision', async () => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue(owner);
    const { revision } = await f.service.status(ID);
    expect(await f.service.handoff(target, text, revision!, () => true, undefined, 'malformed')).toBe('changed');
    expect(f.mutate).not.toHaveBeenCalled();
    f.mutate.mockResolvedValue({ ...owner, ownerRevision: 'after', items: [...owner.items, added] });
    expect(await f.service.handoff(target, text, revision!, () => true, undefined, operationId)).toBe('confirmed');
    expect(f.mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requirePendingAppend: true, handoffOperationId: operationId }),
      { action: 'add', text, revision }, 'before', expect.any(Function));
    const projected = await f.service.status(ID);
    expect(JSON.stringify(projected)).not.toContain(operationId);
    const publicInput = { action: 'add' as const, text: 'Separate prompt', revision: projected.revision!, operationId };
    await f.service.mutate(ID, publicInput);
    expect(f.mutate.mock.calls[1]?.[0]).not.toHaveProperty('handoffOperationId');
    expect(f.mutate.mock.calls[1]?.[1]).not.toHaveProperty('operationId');
  });

  it('reads pending evidence fresh without the display cache, fallback or a new write', async () => {
    const f = await writableFixture();
    const check = () => f.service.pendingTeamHandoff(target, text, operationId, () => true);
    f.readPendingHandoff.mockResolvedValue('receipt-item');
    await expect(check()).resolves.toBe('receipt-item');
    await expect(check()).resolves.toBe('receipt-item');
    expect(f.readPendingHandoff).toHaveBeenCalledTimes(2);
    expect(f.readPendingHandoff).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD, codexHome: f.root,
      transcriptPath: path.join(f.root, 'rollout.jsonl'), signal: expect.any(AbortSignal) }), operationId, text);
    expect(f.readOwner).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.mutate).not.toHaveBeenCalled();

    f.allow(false);
    await expect(check()).resolves.toBeUndefined();
    f.allow(true);
    await expect(f.service.pendingTeamHandoff({ ...target, threadId: 'other' }, text, operationId, () => true)).resolves.toBeUndefined();
    await expect(f.service.pendingTeamHandoff(target, text, 'malformed', () => true)).resolves.toBeUndefined();
    await expect(f.service.pendingTeamHandoff(target, '/command', operationId, () => true)).resolves.toBeUndefined();
    expect(f.readPendingHandoff).toHaveBeenCalledTimes(2);
    f.readPendingHandoff.mockRejectedValueOnce(new CodexNativeQueueError());
    await expect(check()).resolves.toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each(['privacy', 'owner change', 'route revoked', 'write permission', 'watch dropped'] as const)('discards a pending handoff receipt after %s changes during the read', async mode => {
      const f = await writableFixture(), pendingRead = deferred<string | undefined>();
      let inRoute = true;
      f.readPendingHandoff.mockReturnValueOnce(pendingRead.promise);
      const check = () => f.service.pendingTeamHandoff(target, text, operationId, () => inRoute);
      const pending = check();
      await vi.waitFor(() => expect(f.readPendingHandoff).toHaveBeenCalledOnce());
      expect(await check()).toBeUndefined();
      let dropping: Promise<void> | undefined;
      if (mode === 'privacy') { f.privacy(true); f.service.invalidatePrivacy(); }
      if (mode === 'owner change') f.change({ ...f.source(), sourceFingerprint: 'replaced-rollout' });
      if (mode === 'route revoked') inRoute = false;
      if (mode === 'write permission') f.allow(false);
      if (mode === 'watch dropped') dropping = f.service.drop(ID);
      pendingRead.resolve('receipt-item');
      await expect(pending).resolves.toBeUndefined();
      await dropping;
      expect(f.mutate).not.toHaveBeenCalled();
    });

  it('rejects stale grants, changed identities, duplicates and revoked routes before dispatch', async () => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue(owner);
    const { revision } = await f.service.status(ID);
    expect(await f.service.handoff({ ...target, threadId: 'other' }, text, revision!, () => true)).toBe('changed');
    expect(await f.service.handoff(target, text, revision!, () => false)).toBe('changed');
    expect(await f.service.handoff(target, owner.items[0]!.text, revision!, () => true)).toBe('changed');
    f.readOwner.mockResolvedValue({ ...owner, ownerRevision: 'other' });
    expect(await f.service.handoff(target, text, revision!, () => true)).toBe('changed');
    expect(f.mutate).not.toHaveBeenCalled();
  });
});

describe('explicit native Codex mutations', () => {
  it('requires an owner snapshot and independently checks opt-in before a mutation', async () => {
    const f = await writableFixture();
    f.allow(false);
    expect(await f.service.status(ID)).not.toHaveProperty('writeEnabled');
    expect(f.readOwner).not.toHaveBeenCalled();
    f.allow(true);
    const first = await f.service.status(ID);
    expect(first).toMatchObject({ writeEnabled: true, goal: null, revision: expect.any(String), reorderEnabled: true });
    f.allow(false);
    await expect(f.service.mutate(ID, { revision: first.revision!, action: 'saveGoal', objective: 'Review' })).rejects.toMatchObject({ reason: 'unavailable' });
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('retains queues and goals as read-only when the owner is unavailable', async () => {
    const f = await writableFixture();
    f.readOwner.mockRejectedValueOnce(new CodexNativeQueueError());
    f.read.mockResolvedValueOnce({ ...result(), goal: { objective: 'Saved goal', status: 'paused' } });
    const status = await f.service.status(ID);
    expect(status).toMatchObject({ state: 'ready', goal: { objective: 'Saved goal', status: 'paused' }, items: result().items });
    expect(status).not.toHaveProperty('revision');
  });

  it('consumes a revision on mutation, rejects duplicate retries and scopes edits to the observed binding', async () => {
    const f = await writableFixture(), status = await f.service.status(ID);
    const input = { action: 'add' as const, text: 'Draft', revision: status.revision! };
    const updated = await f.service.mutate(ID, input);
    expect(updated.revision).not.toBe(status.revision);
    expect(f.mutate).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD, codexHome: f.root }), input, 'native-source-revision', expect.any(Function));
    await expect(f.service.mutate(ID, input)).rejects.toMatchObject({ reason: 'stale' });
    f.change({ ...f.source(), sourceFingerprint: 'different-file' });
    await expect(f.service.mutate(ID, { ...input, revision: updated.revision! })).rejects.toMatchObject({ reason: 'stale' });
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it('withholds another write after a lost acknowledgement until explicit grant invalidation', async () => {
    const f = await writableFixture(), status = await f.service.status(ID);
    f.mutate.mockRejectedValueOnce(new CodexNativeMutationError('unknown'));
    await expect(f.service.mutate(ID, { revision: status.revision!, action: 'add', text: 'Only once' })).rejects.toMatchObject({ reason: 'unknown' });
    expect(await f.service.status(ID)).not.toHaveProperty('writeEnabled');
    f.service.invalidateWrites(ID);
    expect(await f.service.status(ID)).toMatchObject({ writeEnabled: true });
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it('revokes the write guard on privacy change and discards late replies', async () => {
    const f = await writableFixture(), status = await f.service.status(ID), write = deferred<CodexNativeQueueResult>();
    f.mutate.mockReturnValueOnce(write.promise);
    const pending = f.service.mutate(ID, { revision: status.revision!, action: 'add', text: 'Pending' });
    await vi.waitFor(() => expect(f.mutate).toHaveBeenCalledOnce());
    f.privacy(true); f.service.invalidatePrivacy();
    expect(await f.mutate.mock.calls[0]![3]()).toBe(false);
    expect(f.mutate.mock.calls[0]![0].signal?.aborted).toBe(true);
    write.resolve(result());
    expect(await pending).toEqual({ sessionId: ID, state: 'private', items: [] });
  });
});
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'extalia-native-queue-service-')); roots.push(root);
  let source: ObservedCodexQueueTarget | undefined = { threadId: THREAD, codexHome: root, cwd: root, sourceFingerprint: 'registered-source-inode-one', watching: true };
  let privacy = false, now = 1_700_000_000_000;
  const read = vi.fn(async (_options: CodexNativeQueueOptions): Promise<CodexNativeQueueResult> => result());
  const options = { env: { HOME: root, CODEX_HOME: path.join(root, 'wrong-profile'), EXTALIA_CODEX_BIN: process.execPath, PATH: '' },
    target: (id: string) => id === ID ? source : undefined, labelsOnly: () => privacy, read, now: () => now };
  const service = new ObservedCodexNativeQueueService(options); services.push(service);
  return { root, service, options, read, source: () => source!, change: (next: ObservedCodexQueueTarget | undefined) => { source = next; },
    privacy: (next: boolean) => { privacy = next; }, advance: (ms: number) => { now += ms; } };
}

describe('shared read-only native queue status', () => {
  it('coalesces fresh reads without reusing the display cache', async () => {
    const f = await fixture();
    expect((await f.service.status(ID)).items).toEqual(result().items);
    const pending = deferred<CodexNativeQueueResult>();
    f.read.mockReturnValueOnce(pending.promise);
    const requests = [f.service.status(ID, { fresh: true }), f.service.status(ID, { fresh: true })];
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2));
    pending.resolve({ items: [] });
    expect((await Promise.all(requests)).map(status => status.items)).toEqual([[], []]);
    expect((await f.service.status(ID)).items).toEqual([]);
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it('shares concurrent reads and five-second cache across views without requiring submission opt-in', async () => {
    const f = await fixture(), pending = deferred<CodexNativeQueueResult>(); f.read.mockReturnValueOnce(pending.promise);
    const views = [f.service.status(ID), f.service.status(ID), f.service.status(ID)];
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
    pending.resolve(result());
    const replies = await Promise.all(views);
    expect(replies).toEqual(Array(3).fill({ sessionId: ID, threadId: THREAD, state: 'ready', items: result().items, observedAt: '2023-11-14T22:13:20.000Z' }));
    replies[0]!.items[0]!.text = 'renderer mutation';
    expect((await f.service.status(ID)).items[0]?.text).toBe('original waiting text');
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.read).toHaveBeenCalledWith({ bin: process.execPath, env: f.options.env, codexHome: f.root, cwd: f.root, threadId: THREAD, signal: expect.any(AbortSignal) });
    f.advance(5000); await f.service.status(ID); expect(f.read).toHaveBeenCalledTimes(2);
  });
  it.each(['codexHome', 'threadId', 'sourceFingerprint', 'cwd'] as const)('never returns old text after source %s changes during a read', async field => {
    const f = await fixture(), pending = deferred<CodexNativeQueueResult>(); f.read.mockReturnValueOnce(pending.promise);
    const reply = f.service.status(ID); await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
    f.change({ ...f.source(), [field]: field === 'threadId' ? '22222222-2222-4222-8222-222222222222' : field === 'sourceFingerprint' ? 'new-source-inode' : path.join(f.root, 'replacement') });
    pending.resolve(result()); expect(await reply).toEqual({ sessionId: ID, state: 'unavailable', items: [] });
    expect((await f.service.status(ID)).state).toBe('ready'); expect(f.read).toHaveBeenCalledTimes(2);
  });
  it('never reuses cached text after source replacement and never reads unrelated or paused sources', async () => {
    const f = await fixture(); await f.service.status(ID);
    f.change({ ...f.source(), sourceFingerprint: 'new-inode' }); await f.service.status(ID);
    expect(f.read).toHaveBeenCalledTimes(2);
    f.change({ ...f.source(), watching: false });
    expect(await f.service.status(ID)).toEqual({ sessionId: ID, state: 'unavailable', items: [] });
    expect((await f.service.status('unrelated')).state).toBe('unavailable'); expect(f.read).toHaveBeenCalledTimes(2);
  });
  it('skips all content reads in labels-only mode and clears previous cache content', async () => {
    const f = await fixture(); f.privacy(true);
    expect(await f.service.status(ID)).toEqual({ sessionId: ID, state: 'private', items: [] }); expect(f.read).not.toHaveBeenCalled();
    f.privacy(false); await f.service.status(ID); expect(f.read).toHaveBeenCalledOnce();
    f.privacy(true); expect((await f.service.status(ID)).state).toBe('private');
    f.privacy(false); await f.service.status(ID); expect(f.read).toHaveBeenCalledTimes(2);
  });
  it('aborts and rejects late content through privacy on/off transitions even when the reader ignores abort', async () => {
    const f = await fixture(), pending = deferred<CodexNativeQueueResult>(); f.read.mockReturnValueOnce(pending.promise);
    const reply = f.service.status(ID); await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
    f.service.invalidatePrivacy(); f.privacy(true); f.privacy(false); f.service.invalidatePrivacy();
    expect(f.read.mock.calls[0]![0].signal?.aborted).toBe(true);
    pending.resolve(result()); expect((await reply).state).toBe('unavailable');
    await f.service.status(ID); expect(f.read).toHaveBeenCalledTimes(2);
  });
  it('checks labels-only again after read completion without relying on lifecycle notification', async () => {
    const f = await fixture(), pending = deferred<CodexNativeQueueResult>(); f.read.mockReturnValueOnce(pending.promise);
    const reply = f.service.status(ID); await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
    f.privacy(true); pending.resolve(result()); expect(await reply).toEqual({ sessionId: ID, state: 'private', items: [] });
  });
  it('drop blocks synchronously, awaits the admitted read and prevents resume from reviving its reply', async () => {
    const f = await fixture(), pending = deferred<CodexNativeQueueResult>(); f.read.mockReturnValueOnce(pending.promise);
    const reply = f.service.status(ID); await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
    let stopped = false; const stop = f.service.drop(ID).then(() => { stopped = true; });
    expect((await f.service.status(ID)).state).toBe('unavailable'); expect(stopped).toBe(false);
    expect(f.read.mock.calls[0]![0].signal?.aborted).toBe(true);
    f.service.resume(ID); pending.resolve(result());
    expect((await reply).state).toBe('unavailable'); await stop; expect(stopped).toBe(true);
    expect((await f.service.status(ID)).state).toBe('ready');
  });
  it('close revokes readers, waits for cleanup and permanently disables future reads', async () => {
    const f = await fixture(), pending = deferred<CodexNativeQueueResult>(); f.read.mockReturnValueOnce(pending.promise);
    const reply = f.service.status(ID); await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
    let closed = false; const close = f.service.close().then(() => { closed = true; });
    expect(closed).toBe(false); expect(f.read.mock.calls[0]![0].signal?.aborted).toBe(true);
    pending.resolve(result()); await close; expect((await reply).state).toBe('unavailable');
    expect((await f.service.status(ID)).state).toBe('unavailable'); expect(f.read).toHaveBeenCalledOnce();
  });
  it('briefly caches sanitized unsupported/error outcomes and never retries inside a request', async () => {
    const f = await fixture(); f.read.mockRejectedValueOnce(new CodexNativeQueueError('unsupported'));
    expect(await f.service.status(ID)).toEqual({ sessionId: ID, state: 'unsupported', items: [] });
    expect((await f.service.status(ID)).state).toBe('unsupported'); expect(f.read).toHaveBeenCalledOnce();
    f.advance(1000); f.read.mockRejectedValueOnce(new Error('/private/provider-secret'));
    expect(await f.service.status(ID)).toEqual({ sessionId: ID, state: 'unavailable', items: [] }); expect(f.read).toHaveBeenCalledTimes(2);
  });
  it('poisons further reads and reports lifecycle failure when actual cleanup is unconfirmed', async () => {
    const f = await fixture(); f.read.mockRejectedValueOnce(new CodexNativeQueueError('unavailable', true));
    expect((await f.service.status(ID)).state).toBe('unavailable'); f.advance(10_000);
    expect((await f.service.status(ID)).state).toBe('unavailable'); expect(f.read).toHaveBeenCalledOnce();
    await expect(f.service.drop(ID)).rejects.toMatchObject({ cleanupUnconfirmed: true });
    await expect(f.service.close()).rejects.toMatchObject({ cleanupUnconfirmed: true });
  });
  it('bounds concurrency to two profile readers while sharing an exact source across observation IDs', async () => {
    const f = await fixture(), pending = deferred<CodexNativeQueueResult>(); f.read.mockReturnValue(pending.promise);
    const source = f.source();
    const service = new ObservedCodexNativeQueueService({ ...f.options, target: id => ({ ...source, codexHome: id === 'alias' ? source.codexHome : path.join(f.root, id) }) }); services.push(service);
    const first = service.status('one'), second = service.status('two');
    expect((await service.status('three')).state).toBe('unavailable');
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2)); pending.resolve(result()); await Promise.all([first, second]);
    f.read.mockClear();
    await Promise.all([service.status(ID), service.status('alias')]); expect(f.read).toHaveBeenCalledTimes(2);
    // Both IDs deliberately map to a single exact source in this independent registry.
    const shared = new ObservedCodexNativeQueueService({ ...f.options, target: () => source }); services.push(shared); f.read.mockClear();
    await Promise.all([shared.status('one'), shared.status('two'), shared.status('three')]); expect(f.read).toHaveBeenCalledOnce();
  });
  it('fails safely on unavailable binaries or malformed host source bindings without fallback', async () => {
    const f = await fixture();
    const service = new ObservedCodexNativeQueueService({ ...f.options, env: { HOME: f.root, CODEX_HOME: f.root, EXTALIA_CODEX_BIN: path.join(f.root, 'missing'), PATH: '' } }); services.push(service);
    expect((await service.status(ID)).state).toBe('unavailable'); expect(f.read).not.toHaveBeenCalled();
    f.change({ ...f.source(), codexHome: '../wrong' }); expect((await f.service.status(ID)).state).toBe('unavailable'); expect(f.read).not.toHaveBeenCalled();
  });
});

describe('edits from a paused supervisor queue', () => {
  const link = { sourceId: 'codex', sessionId: ID, threadId: THREAD } as const;
  const prompt = { ...link, itemId: 'source-one' };
  const original = 'original waiting text';
  const goal = 'Updated objective';
  const live = () => true;
  const owner = (text: string, revision: string) => ({
    items: [{ id: prompt.itemId, text, editable: true, nonTextItems: 0 }], ownerRevision: revision,
  });

  it('edits one stable Codex prompt only once, and checks the exact readback', async () => {
    const f = await writableFixture();
    const before = await f.service.status(ID);
    f.mutate.mockResolvedValue(owner(goal, 'next'));
    expect(await f.service.editLinked(prompt, original, goal, before.revision!, live)).toBe('confirmed');
    expect(f.mutate).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD }),
      { action: 'update', itemId: prompt.itemId, text: goal, revision: before.revision }, 'native-source-revision', expect.any(Function));
    expect(await f.service.editLinked(prompt, original, goal, before.revision!, live)).toBe('changed');
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it('requires the same paused objective and never resumes or creates a goal', async () => {
    const f = await writableFixture();
    for (const status of ['active', 'complete', 'blocked', 'usageLimited', 'paused'] as const) {
      f.readOwner.mockResolvedValue({ items: [], ownerRevision: status, goal: { objective: original, status } });
      const before = await f.service.status(ID, { fresh: true });
      f.mutate.mockResolvedValue({ items: [], ownerRevision: 'next', goal: { objective: goal, status: 'paused' } });
      expect(await f.service.editLinked(link, original, goal, before.revision!, live)).toBe(status === 'paused' ? 'confirmed' : 'changed');
    }
    expect(f.mutate).toHaveBeenCalledOnce();
    expect(f.mutate.mock.calls[0]![1]).toEqual({ action: 'saveGoal', objective: goal, revision: expect.any(String) });
  });

  it('refuses changed or unavailable owner evidence, media, and unrelated sessions before dispatch', async () => {
    const f = await writableFixture();
    const before = await f.service.status(ID);
    for (const source of [{ ...prompt, sourceId: 'antigravity' as const }, { ...prompt, threadId: 'other' },
      { ...prompt, itemId: 'other' }, link]) {
      expect(await f.service.editLinked(source, original, goal, before.revision!, live)).toBe('changed');
    }
    for (const invalid of [original, '', goal + '\0', 'x'.repeat(8001), '[Attached file: file.png]']) {
      expect(await f.service.editLinked(prompt, original, invalid, before.revision!, live)).toBe('changed');
    }
    f.readOwner.mockResolvedValueOnce({ items: [{ ...owner(original, 'ignored').items[0]!, nonTextItems: 1 }], ownerRevision: 'native-source-revision' });
    expect(await f.service.editLinked(prompt, original, goal, before.revision!, live)).toBe('changed');
    f.readOwner.mockResolvedValueOnce(owner(original, 'new-owner'));
    expect(await f.service.editLinked(prompt, original, goal, before.revision!, live)).toBe('changed');
    f.allow(false);
    expect(await f.service.editLinked(prompt, original, goal, before.revision!, live)).toBe('changed');
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('rechecks the supervisor link inside the native owner authorization fence', async () => {
    const f = await writableFixture();
    const before = await f.service.status(ID);
    let current = true;
    f.mutate.mockImplementationOnce(async (_options, _edit, _revision, authorize) => {
      current = false;
      expect(await authorize()).toBe(false);
      throw new CodexNativeMutationError('unavailable');
    });
    expect(await f.service.editLinked(prompt, original, goal, before.revision!, () => current)).toBe('unknown');
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it.each(['different text', 'missing item', 'lost reply', 'unconfirmed revision'])('does not confirm %s', async fault => {
    const f = await writableFixture();
    const before = await f.service.status(ID);
    if (fault === 'lost reply') f.mutate.mockRejectedValueOnce(new CodexNativeMutationError('unknown'));
    else if (fault === 'missing item') f.mutate.mockResolvedValueOnce({ items: [], ownerRevision: 'next' });
    else f.mutate.mockResolvedValueOnce(owner(fault === 'different text' ? 'wrong goal' : goal,
      fault === 'unconfirmed revision' ? 'native-source-revision' : 'next'));
    expect(await f.service.editLinked(prompt, original, goal, before.revision!, live)).toBe('unknown');
    expect(f.mutate).toHaveBeenCalledOnce();
  });
});

describe('paired goal controls from a linked consultation', () => {
  const link = { sourceId: 'codex', sessionId: ID, threadId: THREAD } as const;
  const objective = 'Check an active report';
  const readback = (status: 'paused' | 'active', codexCreatedAt = 123, text = objective) => ({
    items: [], goal: { objective: text, status, codexCreatedAt }, ownerRevision: status,
  });
  const live = () => true;

  it.each(['pause', 'resume'] as const)('sends %s only once against the reviewed owner and objective', async intent => {
    const f = await writableFixture();
    const from = intent === 'pause' ? 'active' : 'paused', to = intent === 'pause' ? 'paused' : 'active';
    f.readOwner.mockResolvedValue(readback(from));
    const before = await f.service.status(ID);
    f.mutate.mockResolvedValue(readback(to));
    const send = () => f.service.controlLinkedGoal(link, objective, intent, before.revision!, 123, live);
    expect(await send()).toBe('confirmed');
    f.readOwner.mockResolvedValue(readback(to));
    expect(await send()).toBe('changed');
    expect(f.mutate).toHaveBeenCalledOnce();
    expect(f.mutate).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD }),
      { action: intent === 'pause' ? 'pauseGoal' : 'resumeGoal', revision: before.revision }, from, expect.any(Function));
  });

  it('rejects other goals, prompts, sessions, changed scopes and stale owner revisions before sending', async () => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue(readback('active'));
    const { revision } = await f.service.status(ID);
    for (const source of [{ ...link, sourceId: 'claude-code' as const }, { ...link, itemId: 'prompt' }, { ...link, threadId: 'other' }]) {
      expect(await f.service.controlLinkedGoal(source, objective, 'pause', revision!, 123, live)).toBe('changed');
    }
    for (const [goal, stamp, rev, current] of [[objective, 124, revision!, live], ['other', 123, revision!, live],
      [objective, 123, '0'.repeat(64), live], [objective, 123, revision!, () => false]] as const) {
      expect(await f.service.controlLinkedGoal(link, goal, 'pause', rev, stamp, current)).toBe('changed');
    }
    expect(await f.service.controlLinkedGoal(link, objective, 'resume', revision!, 123, live)).toBe('changed');
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('never confirms another goal or a missing acknowledgement after sending', async () => {
    for (const result of [readback('active', 124), readback('active', 123, 'Replacement'), readback('paused'), undefined]) {
      const f = await writableFixture();
      f.readOwner.mockResolvedValue(readback('paused'));
      const before = await f.service.status(ID);
      if (result) f.mutate.mockResolvedValue(result);
      else f.mutate.mockRejectedValue(new Error('lost'));
      expect(await f.service.controlLinkedGoal(link, objective, 'resume', before.revision!, 123, live)).toBe('unknown');
      expect(f.mutate).toHaveBeenCalledOnce();
    }
  });
});

describe('completing a linked Codex goal from Team', () => {
  const createdAt = 1_700_000_120;
  const link = { sourceId: 'codex', sessionId: ID, threadId: THREAD, codexCreatedAt: createdAt } as const;
  const objective = 'Finish the reviewed task';
  const items = [{ id: 'source-one', text: 'Keep pending prompt', nonTextItems: 0, editable: true }];
  const owner = (status: 'active' | 'paused' | 'complete' | 'blocked' | 'usageLimited' | 'budgetLimited',
    patch: Partial<CodexNativeOwnerResult> = {}): CodexNativeOwnerResult => ({
    items, goal: { objective, status, codexCreatedAt: createdAt }, ownerRevision: `${status}-rev`, ...patch,
  });
  const live = () => true;

  it.each(['active', 'paused'] as const)('completes one verified %s goal once while preserving the queue', async initial => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue(owner(initial));
    const before = await f.service.status(ID);
    const completed = owner('complete');
    f.mutate.mockResolvedValueOnce(completed);
    const send = () => f.service.controlLinkedGoal(link, objective, 'complete', before.revision!, createdAt, live);
    expect(await send()).toBe('confirmed');
    expect(f.mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: THREAD }),
      { action: 'completeGoal', objective, codexCreatedAt: createdAt, revision: before.revision }, `${initial}-rev`, expect.any(Function));
    f.readOwner.mockResolvedValue(completed);
    expect(await send()).toBe('changed');
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it('rejects unpinned, mismatched, truncated, non-writable or non-active/paused goals before dispatch', async () => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue(owner('active'));
    const { revision } = await f.service.status(ID);
    const unpinned = { sourceId: 'codex' as const, sessionId: ID, threadId: THREAD };
    for (const source of [unpinned, { ...link, codexCreatedAt: createdAt + 1 }, { ...link, sourceId: 'claude-code' as const },
      { ...unpinned, itemId: 'prompt' }, { ...link, threadId: 'other' }]) {
      expect(await f.service.controlLinkedGoal(source, objective, 'complete', revision!, createdAt, live)).toBe('changed');
    }
    for (const [goal, stamp, rev, current] of [
      ['other', createdAt, revision!, live],
      [` ${objective}`, createdAt, revision!, live],
      [objective, createdAt + 1, revision!, live],
      [objective, 0, revision!, live],
      [objective, createdAt, '0'.repeat(64), live],
      [objective, createdAt, revision!, () => false],
    ] as const) {
      expect(await f.service.controlLinkedGoal(link, goal, 'complete', rev, stamp, current)).toBe('changed');
    }
    for (const stale of [
      owner('active', { goal: { objective: ` ${objective} `, status: 'active', codexCreatedAt: createdAt } }),
      owner('active', { truncated: true }),
      owner('active', { goal: { objective, status: 'active', codexCreatedAt: createdAt, truncated: true } }),
      owner('active', { ownerRevision: 'other-rev' }),
      owner('complete'),
      owner('blocked'),
      owner('usageLimited'),
      owner('budgetLimited'),
      owner('active', { goal: null }),
    ]) {
      f.readOwner.mockResolvedValueOnce(stale);
      expect(await f.service.controlLinkedGoal(link, objective, 'complete', revision!, createdAt, live)).toBe('changed');
    }
    f.allow(false);
    expect(await f.service.controlLinkedGoal(link, objective, 'complete', revision!, createdAt, live)).toBe('changed');
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it.each([
    ['still active', owner('active', { ownerRevision: 'next-rev' })],
    ['paused readback', owner('paused', { ownerRevision: 'next-rev' })],
    ['cleared goal', owner('complete', { goal: null, ownerRevision: 'next-rev' })],
    ['replaced stamp', owner('complete', { goal: { objective, status: 'complete', codexCreatedAt: createdAt + 1 } })],
    ['changed text', owner('complete', { goal: { objective: `${objective} `, status: 'complete', codexCreatedAt: createdAt } })],
    ['truncated goal', owner('complete', { goal: { objective, status: 'complete', codexCreatedAt: createdAt, truncated: true } })],
    ['changed queue', owner('complete', { items: [] })],
    ['truncated queue', owner('complete', { truncated: true })],
    ['unchanged revision', owner('complete', { ownerRevision: 'active-rev' })],
    ['lost reply', new CodexNativeMutationError('unknown')],
    ['generic failure', new Error('dropped')],
  ] as const)('returns unknown without retry on %s', async (_label, outcome) => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue(owner('active'));
    const before = await f.service.status(ID);
    if (outcome instanceof Error) f.mutate.mockRejectedValueOnce(outcome);
    else f.mutate.mockResolvedValueOnce(outcome);
    expect(await f.service.controlLinkedGoal(link, objective, 'complete', before.revision!, createdAt, live)).toBe('unknown');
    expect(await f.service.controlLinkedGoal(link, objective, 'complete', before.revision!, createdAt, live)).toBe('changed');
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it.each(['workspace', 'auth', 'owner', 'privacy'] as const)('fails closed when %s changes during completion', async change => {
    const f = await writableFixture(), pending = deferred<CodexNativeOwnerResult>();
    f.readOwner.mockResolvedValue(owner('active'));
    const before = await f.service.status(ID);
    let inScope = true;
    f.mutate.mockReturnValueOnce(pending.promise);
    const completion = f.service.controlLinkedGoal(link, objective, 'complete', before.revision!, createdAt, () => inScope);
    await vi.waitFor(() => expect(f.mutate).toHaveBeenCalledOnce());
    if (change === 'workspace') inScope = false;
    if (change === 'auth') f.allow(false);
    if (change === 'owner') f.change({ ...f.source(), sourceFingerprint: 'replaced-owner' });
    if (change === 'privacy') { f.privacy(true); f.service.invalidatePrivacy(); }
    await expect(f.mutate.mock.calls[0]![3]()).resolves.toBe(false);
    pending.resolve(owner('complete'));
    expect(await completion).toBe('unknown');
    expect(f.mutate).toHaveBeenCalledOnce();
  });
});

describe('withdrawing one linked pending Codex prompt', () => {
  const source = { sourceId: 'codex', sessionId: ID, threadId: THREAD, itemId: 'source-one' } as const;
  const goal = 'original waiting text';
  const live = () => true;
  const other = { id: 'other', text: 'Keep pending', nonTextItems: 0, editable: true };
  it('binds the deletion to the exact owner revision and remaining queue', async () => {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue({ ownerRevision: 'owner', items: [{ ...result().items[0]!, editable: true }, other] });
    const before = await f.service.status(ID);
    const after = { ownerRevision: 'next', items: [other] };
    f.mutate.mockResolvedValue(after);
    expect(await f.service.withdrawLinked(source, goal, before.revision!, live)).toBe('confirmed');
    f.readOwner.mockResolvedValue(after);
    expect(await f.service.withdrawLinked(source, goal, before.revision!, live)).toBe('changed');
    expect(f.mutate).toHaveBeenCalledOnce();
    expect(f.mutate).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD }),
      { action: 'delete', itemId: source.itemId, revision: before.revision }, 'owner', expect.any(Function));
  });

  it('never deletes on mismatched evidence, lost permission or a different destination', async () => {
    const f = await writableFixture();
    const before = await f.service.status(ID);
    for (const changed of [{ ...source, threadId: 'another' }, { ...source, itemId: undefined },
      { ...source, sourceId: 'antigravity' as const }, { ...source, itemId: 'other' }]) {
      expect(await f.service.withdrawLinked(changed, goal, before.revision!, live)).toBe('changed');
    }
    expect(await f.service.withdrawLinked(source, goal + '!', before.revision!, live)).toBe('changed');
    expect(await f.service.withdrawLinked(source, goal, 'a'.repeat(64), live)).toBe('changed');
    expect(await f.service.withdrawLinked(source, goal, before.revision!, () => false)).toBe('changed');
    f.allow(false);
    expect(await f.service.withdrawLinked(source, goal, before.revision!, live)).toBe('changed');
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('treats a missing confirmation, concurrent consumption or changed neighbor as unknown', async () => {
    for (const items of [undefined, [], [{ ...other, text: 'Changed' }], result().items]) {
      const f = await writableFixture();
      f.readOwner.mockResolvedValue({ ownerRevision: 'owner', items: [{ ...result().items[0]!, editable: true }, other] });
      const before = await f.service.status(ID);
      if (items) f.mutate.mockResolvedValue({ ownerRevision: 'after', items });
      else f.mutate.mockRejectedValue(new CodexNativeMutationError('unknown'));
      expect(await f.service.withdrawLinked(source, goal, before.revision!, live)).toBe('unknown');
      expect(f.mutate).toHaveBeenCalledOnce();
    }
  });
});

describe('linked Codex order', () => {
  const source = { sourceId: 'codex', sessionId: ID, threadId: THREAD, itemId: 'one' } as const;
  const items = ['one', 'fixed', 'two'].map(id => ({ id, text: id + ' prompt', nonTextItems: 0, editable: true }));
  const after = [items[2]!, items[1]!, items[0]!], ids = after.map(row => row.id);
  async function ready() {
    const f = await writableFixture();
    f.readOwner.mockResolvedValue({ items, ownerRevision: 'previous' });
    const revision = (await f.service.status(ID)).revision!;
    return { ...f, revision };
  }
  it('sends the whole permutation to one original thread and consumes the grant', async () => {
    const f = await ready();
    const next = { items: after, ownerRevision: 'next' };
    f.mutate.mockResolvedValue(next);
    expect(await f.service.reorderLinked(source, ids, f.revision, () => true)).toBe('confirmed');
    expect(f.mutate).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD }),
      { action: 'reorder', itemIds: ids, revision: f.revision }, 'previous', expect.any(Function));
    f.readOwner.mockResolvedValue(next);
    expect(await f.service.reorderLinked(source, ids, f.revision, () => true)).toBe('changed');
    expect(f.mutate).toHaveBeenCalledOnce();
  });

  it('rejects stale, invalid, duplicate or partial permutations before dispatch', async () => {
    const f = await ready();
    for (const order of [['one', 'two'], ['one', 'one', 'two'], ['missing', 'fixed', 'one'], ['one', 'fixed', 'two']]) {
      expect(await f.service.reorderLinked(source, order, f.revision, () => true)).toBe('changed');
    }
    expect(await f.service.reorderLinked(source, ids, 'stale', () => true)).toBe('changed');
    expect(await f.service.reorderLinked({ ...source, threadId: 'wrong' }, ids, f.revision, () => true)).toBe('changed');
    expect(await f.service.reorderLinked(source, ids, f.revision, () => false)).toBe('changed');
    f.allow(false);
    expect(await f.service.reorderLinked(source, ids, f.revision, () => true)).toBe('changed');
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('does not confirm a consumed row, changed text, changed goal, missing revision or ambiguous response', async () => {
    for (const patch of [{ items }, { items: after.slice(1) }, { items: [{ ...after[0]!, text: 'changed' }, ...after.slice(1)] },
      { goal: null }, { ownerRevision: 'previous' }, { truncated: true }]) {
      const f = await ready();
      f.mutate.mockResolvedValue({ ownerRevision: 'next', items: after, ...patch });
      expect(await f.service.reorderLinked(source, ids, f.revision, () => true)).toBe('unknown');
      expect(f.mutate).toHaveBeenCalledOnce();
    }
    const f = await ready();
    f.mutate.mockRejectedValue(new CodexNativeMutationError('unknown'));
    expect(await f.service.reorderLinked(source, ids, f.revision, () => true)).toBe('unknown');
    expect(f.mutate).toHaveBeenCalledOnce();
  });
});
