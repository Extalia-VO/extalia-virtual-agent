import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexNativeQueueError, type CodexNativeQueueOptions, type CodexNativeQueueResult } from '../src/codexNativeQueue.js';
import { CodexNativeMutationError, type mutateCodexNativeQueue } from '../src/codexNativeQueueOwner.js';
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
  const readOwner = vi.fn(async (): Promise<CodexNativeQueueResult> => owner);
  let authorized = true;
  const mutate = vi.fn<typeof mutateCodexNativeQueue>(async (_options, _input, _revision, authorize) => {
    if (!await authorize()) throw new CodexNativeMutationError('unavailable');
    return { ...owner, items: Array.from(owner.items) };
  });
  const service = new ObservedCodexNativeQueueService({ ...f.options, target: id => {
    const target = f.options.target(id);
    return target && { ...target, transcriptPath: path.join(f.root, 'rollout.jsonl') };
  }, canWrite: () => authorized, readOwner, mutate });
  services.push(service);
  return { ...f, service, readOwner, mutate, allow: (next: boolean) => { authorized = next; } };
}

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
