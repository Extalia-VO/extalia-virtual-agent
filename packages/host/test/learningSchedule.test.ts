import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostPersistenceGate } from '../src/hostPersistenceGate.js';
import { LearningSchedule, type ScheduledLearningInput } from '../src/learningSchedule.js';
import { normalizeLearningScheduleAction, type LearningSkillNotice, type ProjectKnowledgeBuildResult } from '@extalia/platform';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function entry(id: string, overrides: Partial<ScheduledLearningInput> = {}): ScheduledLearningInput {
  return { id, workspaceId: 'workspace-a', profileId: 'profile-a', profileName: 'Research', sessionId: 'session-a',
    execute: vi.fn(async () => undefined), validate: vi.fn(async () => true), ready: () => true, ...overrides };
}

describe('learning admission schedule', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['knowledge-meeting', 'knowledge-build'] as const)('waits exactly ten quiet seconds for an explicit %s', async kind => {
    const queue = new LearningSchedule();
    const task = entry('manual-knowledge', { kind, delaySeconds: 10 });
    queue.schedule(task);
    expect(queue.snapshot().jobs[0]).toMatchObject({ delaySeconds: 10, dueAt: '2026-01-01T00:00:10.000Z' });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(task.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('preserves ten quiet seconds through unrelated persistence pulses and waits for their actual drain', async () => {
    const persistence = new HostPersistenceGate();
    const delays: number[] = [];
    const queue = new LearningSchedule({ setTimer: (callback, milliseconds) => {
      return setTimeout(() => { delays.push(milliseconds); callback(); }, milliseconds);
    } });
    persistence.onIdle(() => queue.wake());
    const task = entry('manual-admission', { kind: 'knowledge-meeting', independent: true, delaySeconds: 10,
      admissionReady: () => !persistence.isBusy });
    queue.schedule(task);
    const dueAt = queue.snapshot().jobs[0]!.dueAt;
    for (let pulse = 0; pulse < 3; pulse++) {
      await vi.advanceTimersByTimeAsync(2_000);
      const release = deferred<void>();
      const writing = persistence.run(() => release.promise);
      queue.wake();
      expect(queue.snapshot().jobs[0]).toMatchObject({ dueAt, waitingForIdle: false });
      await vi.advanceTimersByTimeAsync(100);
      release.resolve(); await writing;
    }
    await vi.advanceTimersByTimeAsync(2_700);
    const release = deferred<void>();
    const writing = persistence.run(() => release.promise);
    queue.wake();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'scheduled', dueAt, waitingForIdle: false });
    expect(task.validate).not.toHaveBeenCalled(); expect(task.execute).not.toHaveBeenCalled();
    // The due deadline gets bounded retries, never a recurring zero-delay timer.
    expect(delays.filter(milliseconds => milliseconds === 0)).toHaveLength(0);
    release.resolve(); await writing;
    await vi.advanceTimersByTimeAsync(0);
    expect(task.validate).toHaveBeenCalledTimes(1); expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('rechecks transient admission after asynchronous validation without restarting the quiet interval', async () => {
    const validation = deferred<boolean>();
    let admitted = true;
    const queue = new LearningSchedule();
    const task = entry('validation-admission', { kind: 'knowledge-meeting', delaySeconds: 10,
      admissionReady: () => admitted, validate: vi.fn(() => validation.promise) });
    queue.schedule(task);
    const dueAt = queue.snapshot().jobs[0]!.dueAt;
    await vi.advanceTimersByTimeAsync(10_000);
    admitted = false; validation.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(task.execute).not.toHaveBeenCalled();
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'scheduled', dueAt, waitingForIdle: false });
    admitted = true; queue.wake(); await vi.advanceTimersByTimeAsync(0);
    expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('restarts the full quiet interval for real foreground work even during a transient admission hold', async () => {
    let quiet = true, admitted = false;
    const queue = new LearningSchedule();
    const task = entry('foreground-admission', { kind: 'knowledge-meeting', delaySeconds: 10,
      ready: () => quiet, admissionReady: () => admitted });
    queue.schedule(task);
    await vi.advanceTimersByTimeAsync(11_000);
    quiet = false; queue.wake();
    expect(queue.snapshot().jobs[0]).toMatchObject({ waitingForIdle: true });
    await vi.advanceTimersByTimeAsync(1_000);
    quiet = true; admitted = true; queue.wake();
    expect(queue.snapshot().jobs[0]!.dueAt).toBe('2026-01-01T00:00:22.000Z');
    await vi.advanceTimersByTimeAsync(9_999); expect(task.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('reports the selected quiet interval while waiting and preserves a snoozed interval across conflicts', async () => {
    let ready = false;
    const queue = new LearningSchedule();
    const task = entry('delay-metadata', { ready: () => ready });
    queue.schedule(task);
    expect(queue.snapshot().jobs[0]).toMatchObject({ waitingForIdle: true, delaySeconds: 60 });
    await queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'snooze' });
    expect(queue.snapshot().jobs[0]).toMatchObject({ waitingForIdle: true, delaySeconds: 600 });
    ready = true; queue.wake();
    expect(queue.snapshot().jobs[0]).toMatchObject({ waitingForIdle: false, delaySeconds: 600 });
    ready = false; await queue.yieldForForeground('profile-a');
    expect(queue.snapshot().jobs[0]).toMatchObject({ waitingForIdle: true, delaySeconds: 600 });
    await queue.close();
  });

  it('restores the selected interval as a fresh quiet period and never persists Run now', async () => {
    const persistDelay = vi.fn(async () => undefined);
    const original = new LearningSchedule();
    const task = entry('durable-delay', { delaySeconds: 600, persistDelay, ready: () => false });
    original.schedule(task);
    await original.act({ id: task.id, revision: original.snapshot().revision, action: 'run-now' });
    expect(persistDelay).not.toHaveBeenCalled();
    await original.close();
    const restarted = new LearningSchedule();
    const restored = entry(task.id, { delaySeconds: 600 });
    restarted.schedule(restored);
    expect(restarted.snapshot().jobs[0]).toMatchObject({ delaySeconds: 600, dueAt: '2026-01-01T00:10:00.000Z' });
    await vi.advanceTimersByTimeAsync(599_999);
    expect(restored.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(restored.execute).toHaveBeenCalledTimes(1);
    await restarted.close();
  });

  it('fences due and retained timers until snooze is acknowledged while unrelated work can proceed', async () => {
    const persisted = deferred<void>();
    const callbacks: (() => void)[] = [];
    const queue = new LearningSchedule({ setTimer: (callback, milliseconds) => { callbacks.push(callback); return setTimeout(callback, milliseconds); } });
    const task = entry('persisting-delay', { persistDelay: vi.fn(() => persisted.promise) });
    const other = entry('other-durable', { profileId: 'profile-b', workspaceId: 'workspace-b', independent: true });
    queue.schedule(task); queue.schedule(other);
    await vi.advanceTimersByTimeAsync(59_999);
    const stale = callbacks.at(-1)!;
    let acknowledged = false;
    const snoozing = queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'snooze' }).then(value => { acknowledged = true; return value; });
    stale(); queue.wake();
    await expect(queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'run-now' })).rejects.toThrow('still being saved');
    await vi.advanceTimersByTimeAsync(600_001);
    expect(acknowledged).toBe(false);
    expect(task.validate).not.toHaveBeenCalled(); expect(task.execute).not.toHaveBeenCalled();
    expect(other.execute).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().jobs.find(job => job.id === task.id)).toMatchObject({ state: 'scheduled', delaySeconds: 60, waitingForIdle: true });
    persisted.resolve();
    const confirmed = await snoozing;
    expect(task.persistDelay).toHaveBeenCalledExactlyOnceWith(600);
    expect(confirmed.jobs.find(job => job.id === task.id)).toMatchObject({ delaySeconds: 600, dueAt: '2026-01-01T00:21:00.000Z' });
    await vi.advanceTimersByTimeAsync(599_999); expect(task.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('never executes a stale binding after a lost snooze acknowledgement or failed retirement', async () => {
    const persisted = deferred<void>();
    const queue = new LearningSchedule();
    const task = entry('ambiguous-delay', {
      persistDelay: () => persisted.promise,
      cancelPending: vi.fn(async () => { throw new Error('Queue revision changed.'); }),
    });
    queue.schedule(task);
    const snoozing = queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'snooze' });
    const rejected = expect(snoozing).rejects.toThrow('Acknowledgement lost');
    persisted.reject(new Error('Acknowledgement lost'));
    await rejected;
    queue.wake(); await vi.advanceTimersByTimeAsync(700_000);
    expect(task.execute).not.toHaveBeenCalled(); expect(task.validate).not.toHaveBeenCalled();
    expect(task.cancelPending).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'failed', reason: 'failed' });
    expect(queue.schedule(task)).toBe(false);
    await queue.close();
  });

  it('serializes invalidation after an in-flight delay update and drains retirement on close', async () => {
    const persisted = deferred<void>(), retired = deferred<void>();
    const effects: string[] = [];
    const queue = new LearningSchedule();
    const task = entry('invalidate-delay', {
      persistDelay: async () => { effects.push('persist-start'); await persisted.promise; effects.push('persist-confirmed'); },
      cancelPending: vi.fn(async () => { effects.push('retire'); await retired.promise; }),
    });
    queue.schedule(task);
    const snoozing = queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'snooze' });
    const rejected = expect(snoozing).rejects.toThrow('changed while');
    await Promise.resolve();
    queue.invalidatePending(); queue.invalidatePending();
    let closed = false;
    const closing = queue.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false); expect(task.cancelPending).not.toHaveBeenCalled();
    persisted.resolve(); await rejected;
    await vi.advanceTimersByTimeAsync(0);
    expect(effects).toEqual(['persist-start', 'persist-confirmed', 'retire']);
    expect(task.cancelPending).toHaveBeenCalledTimes(1); expect(closed).toBe(false);
    retired.resolve(); await closing;
    expect(task.execute).not.toHaveBeenCalled();
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'cancelled', reason: 'changed' });
  });

  it('preserves pending intent on shutdown and waits for a selected delay to settle', async () => {
    const persisted = deferred<void>();
    const queue = new LearningSchedule();
    const task = entry('shutdown-delay', { persistDelay: () => persisted.promise, cancelPending: vi.fn(async () => undefined) });
    queue.schedule(task);
    const snoozing = queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'snooze' });
    const rejected = expect(snoozing).rejects.toThrow('changed while');
    let closed = false;
    const closing = queue.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    persisted.resolve(); await rejected; await closing;
    expect(task.cancelPending).not.toHaveBeenCalled(); expect(task.execute).not.toHaveBeenCalled();
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'cancelled', reason: 'shutdown' });
  });

  it.each(['changed', 'validation', 'readiness', 'entered'] as const)('retires only unentered failed or changed work (%s)', async failure => {
    const queue = new LearningSchedule();
    const task = entry(`retirement-${failure}`, {
      cancelPending: vi.fn(async () => undefined),
      validate: async () => { if (failure === 'validation') throw new Error('Unavailable'); return failure !== 'changed'; },
      ready: () => { if (failure === 'readiness') throw new Error('Unavailable'); return true; },
      execute: vi.fn(async () => { throw new Error('Entered effect failed'); }),
    });
    queue.schedule(task); await vi.advanceTimersByTimeAsync(60_000); await queue.close();
    expect(task.cancelPending).toHaveBeenCalledTimes(failure === 'entered' ? 0 : 1);
    expect(task.execute).toHaveBeenCalledTimes(failure === 'entered' ? 1 : 0);
  });

  it.each([true, false])('keeps intent when shutdown interrupts validation returning %s', async valid => {
    const validation = deferred<boolean>();
    const queue = new LearningSchedule();
    const task = entry('shutdown-validation', { validate: () => validation.promise, cancelPending: vi.fn(async () => undefined) });
    queue.schedule(task); await vi.advanceTimersByTimeAsync(60_000);
    const closing = queue.close(); validation.resolve(valid); await closing;
    expect(task.cancelPending).not.toHaveBeenCalled(); expect(task.execute).not.toHaveBeenCalled();
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'cancelled', reason: 'shutdown' });
  });

  it('leaves empty and terminal-only wakes out of the busy lifetime and revision', async () => {
    const queue = new LearningSchedule();
    const empty = queue.snapshot(); queue.wake();
    expect(queue.snapshot()).toEqual(empty); expect(queue.isBusy).toBe(false);
    queue.schedule(entry('finished'));
    await vi.advanceTimersByTimeAsync(60_000);
    const finished = queue.snapshot(); queue.wake();
    expect(queue.snapshot()).toEqual(finished); expect(queue.isBusy).toBe(false);
    await queue.close();
  });

  it('waits for the authoritative deadline before validation or execution and clones snapshots', async () => {
    const queue = new LearningSchedule();
    const task = entry('run-a');
    expect(queue.schedule(task)).toBe(true);
    queue.snapshot().jobs[0]!.state = 'cancelled';
    await vi.advanceTimersByTimeAsync(59_999);
    expect(task.validate).not.toHaveBeenCalled();
    expect(task.execute).not.toHaveBeenCalled();
    expect(queue.isBusy).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(task.execute).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().jobs[0]!.state).toBe('completed');
    expect(queue.isBusy).toBe(false);
    await queue.close();
  });

  it('revision-checks snooze and run-now, admitting run-now without waiting for execution', async () => {
    const finish = deferred<void>();
    const queue = new LearningSchedule();
    const task = entry('run-a', { execute: vi.fn(() => finish.promise) });
    queue.schedule(task);
    const revision = queue.snapshot().revision;
    await queue.act({ id: task.id, revision, action: 'snooze' });
    expect(queue.snapshot().jobs[0]!.dueAt).toBe('2026-01-01T00:10:00.000Z');
    await expect(queue.act({ id: task.id, revision, action: 'run-now' })).rejects.toThrow(/changed/);
    await queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'run-now' });
    expect(task.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.isBusy).toBe(true);
    await expect(queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'snooze' })).rejects.toThrow(/no longer waiting/);
    finish.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('notifies idle observers only after the final physical effect settles', async () => {
    const finish = deferred<void>();
    const observed: boolean[] = [];
    const queue = new LearningSchedule({ onChange: () => observed.push(queue.isBusy) });
    queue.schedule(entry('run-idle', { execute: () => finish.promise }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(observed.at(-1)).toBe(true);
    finish.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(observed.at(-1)).toBe(false);
    expect(queue.snapshot().jobs[0]!.state).toBe('completed');
    await queue.close();
  });

  it('serializes work, bounds pending admissions, and deduplicates terminal sources', async () => {
    const finish = deferred<void>();
    const queue = new LearningSchedule();
    // Distinct profiles: jobs of the same profile and workspace replace each other (see the coalescing test below).
    const first = entry('run-0', { profileId: 'profile-0', execute: vi.fn(() => finish.promise) });
    queue.schedule(first);
    const later = Array.from({ length: 15 }, (_, index) => entry(`run-${index + 1}`, { profileId: `profile-${index + 1}` }));
    for (const task of later) expect(queue.schedule(task)).toBe(true);
    expect(queue.schedule(entry('overflow'))).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(later[0]!.execute).not.toHaveBeenCalled();
    expect(queue.schedule(first)).toBe(false);
    finish.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(later.at(-1)!.execute).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().jobs).toHaveLength(8);
    expect(queue.schedule(first)).toBe(false);
    await queue.close();
  });

  it('keeps one waiting learning job per profile and workspace, and skills and Knowledge reset independently', async () => {
    const queue = new LearningSchedule();
    const first = entry('learning-1', { execute: vi.fn(async () => undefined), cancelPending: vi.fn(async () => undefined) });
    const second = entry('learning-2');
    const meeting = entry('knowledge-1', { kind: 'knowledge-meeting', delaySeconds: 600 });
    const otherSession = entry('learning-3', { sessionId: 'session-b' });
    expect(queue.schedule(first)).toBe(true);
    expect(queue.schedule(meeting)).toBe(true);
    // Later work of the same source replaces the waiting job and retires its retained record.
    expect(queue.schedule(second)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.cancelPending).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().jobs.map(job => job.id).sort()).toEqual(['knowledge-1', 'learning-2']);
    // The same workspace and profile in another session still resets the one timer.
    expect(queue.schedule(otherSession)).toBe(true);
    expect(queue.snapshot().jobs.map(job => job.id).sort()).toEqual(['knowledge-1', 'learning-3']);
    // A different profile keeps its own job.
    expect(queue.schedule(entry('learning-4', { profileId: 'profile-b' }))).toBe(true);
    expect(queue.snapshot().jobs).toHaveLength(3);
    // The replaced source stays deduplicated, so it cannot be admitted again.
    expect(queue.schedule(first)).toBe(false);
    await queue.close();
  });

  it('keepWaiting restarts the waiting job timer, retires the new checkpoint and reports success', async () => {
    const queue = new LearningSchedule();
    const first = entry('learning-1');
    const talk = entry('learning-2', { cancelPending: vi.fn(async () => undefined) });
    expect(queue.schedule(first)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    // Handled, not "queue full": the waiting job stays and its quiet interval restarts from now.
    expect(queue.schedule(talk, { keepWaiting: true })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(talk.cancelPending).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().jobs.map(job => job.id)).toEqual(['learning-1']);
    // The original deadline (60 s after scheduling) passes without running; the restarted one runs.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(first.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.execute).toHaveBeenCalledTimes(1);
    expect(queue.schedule(talk)).toBe(false);
    await queue.close();
  });

  it('keepWaiting with nothing waiting schedules the job normally', async () => {
    const queue = new LearningSchedule();
    const task = entry('learning-solo', { cancelPending: vi.fn(async () => undefined) });
    expect(queue.schedule(task, { keepWaiting: true })).toBe(true);
    expect(queue.snapshot().jobs.map(job => job.id)).toEqual(['learning-solo']);
    expect(task.cancelPending).not.toHaveBeenCalled();
    await queue.close();
  });

  it('starts the full quiet interval from final idle rather than the old deadline', async () => {
    let ready = false;
    const queue = new LearningSchedule();
    const task = entry('run-a', { ready: () => ready });
    queue.schedule(task);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.snapshot().jobs[0]!.reason).toBe('busy');
    expect(queue.snapshot().jobs[0]!.waitingForIdle).toBe(true);
    expect(task.validate).not.toHaveBeenCalled();
    queue.deferWorkspace('workspace-a');
    ready = true; queue.wake();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(task.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('resets a selected ten-minute snooze after all workers settle, even beyond its former deadline', async () => {
    let workers = 0;
    const queue = new LearningSchedule();
    const second = entry('run-b');
    second.ready = () => workers === 0;
    queue.schedule(second);
    await queue.act({ id: second.id, revision: queue.snapshot().revision, action: 'snooze' });
    const staleRevision = queue.snapshot().revision;
    await vi.advanceTimersByTimeAsync(550_000);
    workers = 2; await queue.yieldForForeground();
    await vi.advanceTimersByTimeAsync(150_000);
    expect(second.execute).not.toHaveBeenCalled();
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'scheduled', reason: 'busy', waitingForIdle: true });
    await expect(queue.act({ id: second.id, revision: staleRevision, action: 'run-now' })).rejects.toThrow('changed');
    workers--; queue.wake(); await vi.advanceTimersByTimeAsync(100_000);
    expect(second.execute).not.toHaveBeenCalled();
    workers--; queue.wake();
    expect(queue.snapshot().jobs[0]).toMatchObject({ waitingForIdle: false, dueAt: '2026-01-01T00:23:20.000Z' });
    await vi.advanceTimersByTimeAsync(599_999); expect(second.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(second.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('keeps Run now waiting for ownership and discards immediate intent on a fresh task', async () => {
    let ready = false;
    const queue = new LearningSchedule();
    const first = entry('run-now', { ready: () => ready }); queue.schedule(first);
    await queue.act({ id: first.id, revision: queue.snapshot().revision, action: 'run-now' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(first.execute).not.toHaveBeenCalled(); expect(queue.snapshot().jobs[0]!.waitingForIdle).toBe(true);
    ready = true; queue.wake(); await vi.advanceTimersByTimeAsync(0);
    expect(first.execute).toHaveBeenCalledTimes(1);
    ready = false;
    const next = entry('next-task', { ready: () => ready }); queue.schedule(next);
    await queue.act({ id: next.id, revision: queue.snapshot().revision, action: 'run-now' });
    await queue.yieldForForeground();
    ready = true; queue.wake(); await vi.advanceTimersByTimeAsync(59_999);
    expect(next.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(next.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('ignores a timer callback retained before a snooze or foreground generation change', async () => {
    const callbacks: (() => void)[] = [];
    const queue = new LearningSchedule({ setTimer: (callback, milliseconds) => { callbacks.push(callback); return setTimeout(callback, milliseconds); } });
    const task = entry('stale-timer'); queue.schedule(task);
    const stale = callbacks[0]!;
    await queue.act({ id: task.id, revision: queue.snapshot().revision, action: 'snooze' });
    const current = queue.snapshot();
    stale();
    expect(queue.snapshot()).toEqual(current); expect(task.execute).not.toHaveBeenCalled();
    await queue.close();
  });

  it('coalesces only unentered meetings for the same workspace and retains the selected snooze', async () => {
    let ready = true;
    const queue = new LearningSchedule();
    const old = entry('meeting-old', { kind: 'knowledge-meeting', ready: () => ready });
    queue.schedule(old); await queue.act({ id: old.id, revision: queue.snapshot().revision, action: 'snooze' });
    for (let index = 0; index < 15; index++) queue.schedule(entry(`learning-${index}`, { profileId: `profile-${index}`, ready: () => ready }));
    ready = false; await queue.yieldForForeground();
    const latest = entry('meeting-latest', { kind: 'knowledge-meeting', workspaceName: 'Latest project', sessionId: 'session-latest', sessionName: 'Latest work', ready: () => ready });
    expect(queue.schedule(latest)).toBe(true);
    expect(queue.snapshot().jobs).toHaveLength(16);
    expect(queue.snapshot().jobs.some(job => job.id === old.id)).toBe(false);
    expect(queue.schedule(old)).toBe(false);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(old.execute).not.toHaveBeenCalled(); expect(latest.execute).not.toHaveBeenCalled();
    ready = true; queue.wake();
    expect(queue.snapshot().jobs.find(job => job.id === latest.id)).toMatchObject({ workspaceName: 'Latest project', sessionId: 'session-latest', sessionName: 'Latest work', dueAt: '2026-01-01T00:25:00.000Z', waitingForIdle: false });
    await vi.advanceTimersByTimeAsync(599_999); expect(latest.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(latest.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('replaces a pending review with one source build for the same workspace', async () => {
    const queue = new LearningSchedule();
    const old = entry('pending-review', { kind: 'knowledge-meeting' });
    const build = entry('source-build', { kind: 'knowledge-build', delaySeconds: 10 });
    queue.schedule(old); queue.schedule(build);
    expect(queue.snapshot().jobs.map(job => [job.id, job.kind])).toEqual([['source-build', 'knowledge-build']]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(old.execute).not.toHaveBeenCalled(); expect(build.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('retains acknowledged project output when indexing fails and rejects foreign or malformed receipts', async () => {
    const queue = new LearningSchedule(), finish = deferred<void>();
    const project: ProjectKnowledgeBuildResult = { status: 'saved', overviewPath: 'Projects/workspace-a/Knowledge/Overview.md',
      inventory: 3, read: 3, unique: 2, created: 6, updated: 0, unchanged: 0, deduplicated: 1, excluded: 0,
      notes: 6, topics: 1, conflicts: 0, modelRequests: 1, synthesizedSources: 2, omittedCitations: 0 };
    queue.schedule(entry('source-receipt', { kind: 'knowledge-build', delaySeconds: 10, execute: async () => {
      queue.recordResult('source-receipt', { project }); await finish.promise;
      queue.recordResult('source-receipt', { project: { ...project, status: 'partial', indexed: false }, problem: 'publication' });
      throw new Error('Index refresh failed after publication.');
    } }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'running', result: { project } });
    expect(() => queue.recordResult('source-receipt', { project: { ...project, read: -1 } })).toThrow('Invalid');
    expect(() => queue.recordResult('source-receipt', { project: { ...project, omittedCitations: 0.5 } })).toThrow('Invalid');
    expect(() => queue.recordResult('source-receipt', { project: { ...project, overviewPath: 'Projects/foreign/Knowledge/Overview.md' } })).toThrow('another workspace');
    expect(() => queue.recordResult('source-receipt', { project: { ...project, overviewPath: 'Projects/workspace-a/Knowledge/../Overview.md' } })).toThrow('another workspace');
    finish.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'partial', result: { project: { created: 6, indexed: false }, problem: 'publication' } });
    await queue.close();
  });

  it('aborts active knowledge work and drains a provider that ignores abort before yielding', async () => {
    let ready = true, signal!: AbortSignal;
    const finish = deferred<void>();
    const queue = new LearningSchedule();
    const active = entry('active-curator', { execute: vi.fn(async value => { signal = value; await finish.promise; }), ready: () => ready });
    const pending = entry('pending-meeting', { kind: 'knowledge-meeting', ready: () => ready });
    queue.schedule(active); queue.schedule(pending);
    await vi.advanceTimersByTimeAsync(60_000);
    ready = false;
    let yielded = false;
    const yielding = queue.yieldForForeground().then(() => { yielded = true; });
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(yielded).toBe(false); expect(queue.isBusy).toBe(true); expect(pending.execute).not.toHaveBeenCalled();
    finish.resolve(); await yielding;
    expect(queue.isBusy).toBe(false);
    expect(queue.snapshot().jobs.find(job => job.id === active.id)).toMatchObject({ state: 'cancelled', reason: 'busy' });
    expect(queue.schedule(active)).toBe(false);
    ready = true; queue.wake();
    await vi.advanceTimersByTimeAsync(59_999); expect(pending.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(pending.execute).toHaveBeenCalledTimes(1);
    expect(active.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('does not abort or await another profile\'s entered work when scoped foreground starts', async () => {
    const finish = deferred<void>();
    let signal!: AbortSignal;
    const queue = new LearningSchedule();
    const task = entry('unrelated-curator', { independent: true, execute: async value => { signal = value; await finish.promise; } });
    queue.schedule(task);
    await vi.advanceTimersByTimeAsync(60_000);
    await queue.yieldForForeground('profile-b');
    expect(signal.aborted).toBe(false);
    expect(queue.isBusy).toBe(true);
    expect(queue.snapshot().jobs[0]!.state).toBe('running');
    finish.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(queue.snapshot().jobs[0]!.state).toBe('completed');
    await queue.close();
  });

  it('keeps unrelated asynchronous validation valid across a scoped foreground yield', async () => {
    const validation = deferred<boolean>();
    const queue = new LearningSchedule();
    const task = entry('unrelated-validation', { independent: true, validate: () => validation.promise });
    queue.schedule(task); await vi.advanceTimersByTimeAsync(60_000);
    await queue.yieldForForeground('profile-b');
    validation.resolve(true); await vi.advanceTimersByTimeAsync(0);
    expect(task.execute).toHaveBeenCalledTimes(1);
    expect(queue.snapshot().jobs[0]!.state).toBe('completed');
    await queue.close();
  });

  it.each([undefined, false])('still aborts and drains an unproven other profile (independent: %s)', async independent => {
    const finish = deferred<void>();
    let signal!: AbortSignal;
    const queue = new LearningSchedule();
    const task = entry('shared-curator', { independent, execute: async value => { signal = value; await finish.promise; } });
    queue.schedule(task); await vi.advanceTimersByTimeAsync(60_000);
    let yielded = false;
    const yielding = queue.yieldForForeground('profile-b').then(() => { yielded = true; });
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(yielded).toBe(false); expect(queue.isBusy).toBe(true);
    const shared = entry('new-shared', { profileId: 'profile-c', workspaceId: 'workspace-c' });
    const isolated = entry('new-independent', { independent: true, profileId: 'profile-d', workspaceId: 'workspace-d' });
    queue.schedule(shared); queue.schedule(isolated);
    finish.resolve(); await yielding;
    expect(queue.snapshot().jobs.find(job => job.id === task.id)).toMatchObject({ state: 'cancelled', reason: 'busy' });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(shared.execute).not.toHaveBeenCalled(); expect(isolated.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(shared.execute).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(isolated.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it.each(['profile-a', undefined])('drains same-profile work for foreground scope %s without changing other deadlines', async scope => {
    const finish = deferred<void>();
    let signal!: AbortSignal;
    const queue = new LearningSchedule();
    const active = entry('same-profile', { execute: async value => { signal = value; await finish.promise; } });
    const other = entry('other-profile', { independent: true, profileId: 'profile-b', workspaceId: 'workspace-b' });
    queue.schedule(active); queue.schedule(other);
    await queue.act({ id: other.id, revision: queue.snapshot().revision, action: 'snooze' });
    const otherDeadline = queue.snapshot().jobs.find(job => job.id === other.id)!.dueAt;
    await vi.advanceTimersByTimeAsync(60_000);
    let yielded = false;
    const yielding = queue.yieldForForeground(scope).then(() => { yielded = true; });
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(yielded).toBe(false); expect(queue.isBusy).toBe(true);
    if (scope) expect(queue.snapshot().jobs.find(job => job.id === other.id)).toMatchObject({ dueAt: otherDeadline, waitingForIdle: false });
    else expect(queue.snapshot().jobs.find(job => job.id === other.id)!.waitingForIdle).toBe(true);
    finish.resolve(); await yielding;
    expect(queue.snapshot().jobs.find(job => job.id === active.id)).toMatchObject({ state: 'cancelled', reason: 'busy' });
    if (scope) expect(queue.snapshot().jobs.find(job => job.id === other.id)!.dueAt).toBe(otherDeadline);
    await queue.close();
  });

  it('preserves another profile\'s quiet interval and dispatches it past an earlier blocked entry', async () => {
    let ownReady = true;
    const queue = new LearningSchedule();
    const own = entry('own-first', { ready: () => ownReady });
    const other = entry('other-second', { independent: true, profileId: 'profile-b', workspaceId: 'workspace-b' });
    queue.schedule(own); queue.schedule(other);
    const deadline = queue.snapshot().jobs.find(job => job.id === other.id)!.dueAt;
    await vi.advanceTimersByTimeAsync(40_000);
    ownReady = false; await queue.yieldForForeground('profile-a');
    expect(queue.snapshot().jobs.find(job => job.id === other.id)).toMatchObject({ dueAt: deadline, waitingForIdle: false });
    expect(queue.snapshot().jobs.find(job => job.id === own.id)!.waitingForIdle).toBe(true);
    await vi.advanceTimersByTimeAsync(19_999); expect(other.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(other.execute).toHaveBeenCalledTimes(1);
    expect(own.execute).not.toHaveBeenCalled();
    ownReady = true; queue.wake();
    await vi.advanceTimersByTimeAsync(59_999); expect(own.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(own.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('fences asynchronous validation on foreground admission and resumes only an unentered source', async () => {
    let ready = true;
    const validation = deferred<boolean>();
    const queue = new LearningSchedule();
    const task = entry('validating', { ready: () => ready, validate: vi.fn(() => validation.promise) });
    queue.schedule(task); await vi.advanceTimersByTimeAsync(60_000);
    ready = false;
    let yielded = false;
    const yielding = queue.yieldForForeground().then(() => { yielded = true; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(yielded).toBe(false); expect(task.execute).not.toHaveBeenCalled();
    validation.resolve(true); await yielding;
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'scheduled', waitingForIdle: true, reason: 'busy' });
    ready = true; queue.wake(); await vi.advanceTimersByTimeAsync(59_999);
    expect(task.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(task.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it.each([false, true])('distinguishes curator-owned readiness pulses from real foreground work (foreground: %s)', async foreground => {
    let ready = true;
    const finish = deferred<void>();
    const queue = new LearningSchedule();
    const curator = entry('curator', { execute: () => finish.promise, ready: () => ready });
    const meeting = entry('meeting', { kind: 'knowledge-meeting', ready: () => ready });
    queue.schedule(curator); queue.schedule(meeting);
    await queue.act({ id: meeting.id, revision: queue.snapshot().revision, action: 'snooze' });
    const deadline = queue.snapshot().jobs.find(job => job.id === meeting.id)!.dueAt;
    await vi.advanceTimersByTimeAsync(60_000);
    ready = false; queue.wake();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(queue.snapshot().jobs.find(job => job.id === meeting.id)).toMatchObject({ dueAt: deadline, waitingForIdle: false });
    if (foreground) {
      const yielding = queue.yieldForForeground();
      expect(queue.snapshot().jobs.find(job => job.id === meeting.id)!.waitingForIdle).toBe(true);
      finish.resolve(); await yielding;
      await vi.advanceTimersByTimeAsync(30_000);
      ready = true; queue.wake();
      expect(queue.snapshot().jobs.find(job => job.id === meeting.id)!.dueAt).toBe('2026-01-01T00:13:30.000Z');
      await vi.advanceTimersByTimeAsync(599_999); expect(meeting.execute).not.toHaveBeenCalled();
    } else {
      ready = true; queue.wake();
      finish.resolve(); await vi.advanceTimersByTimeAsync(0);
      expect(queue.snapshot().jobs.find(job => job.id === meeting.id)!.dueAt).toBe(deadline);
      await vi.advanceTimersByTimeAsync(419_999); expect(meeting.execute).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1); expect(meeting.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('records positive partial receipts before a later failure without implying activation or saved knowledge', async () => {
    const finish = deferred<void>();
    const queue = new LearningSchedule();
    const skill: LearningSkillNotice = { id: 'skill-receipt', profileId: 'profile-a', workspaceId: 'workspace-a', sessionId: 'session-a', runId: 'partial', createdAt: new Date().toISOString(), kind: 'skill-candidate', packageId: 'package-a', revisionId: 'revision-a', state: 'quarantined', change: 'saved', activationPerformed: false, partial: true };
    const task = entry('partial', { execute: async () => {
      queue.recordResult('partial', { skill });
      await finish.promise;
      queue.recordResult('partial', { meeting: { outcome: 'completed', knowledge: 'failed', problem: 'Minutes export failed.' } });
      throw new Error('Cleanup failed after the candidate was saved.');
    } });
    expect(() => queue.recordResult(task.id, { skill })).toThrow('no longer');
    queue.schedule(task); await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'running', result: { skill } });
    const copy = queue.snapshot(); copy.jobs[0]!.result!.skill!.state = 'changed';
    skill.state = 'changed';
    expect(queue.snapshot().jobs[0]!.result!.skill!.state).toBe('quarantined');
    expect(() => queue.recordResult(task.id, { skill: { ...skill, profileId: 'foreign' } })).toThrow('another source');
    expect(() => queue.recordResult(task.id, { skill: { ...skill, activationPerformed: true } as unknown as LearningSkillNotice })).toThrow('Invalid');
    finish.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'partial', result: { skill: { state: 'quarantined', partial: true }, meeting: { outcome: 'completed', knowledge: 'failed' } } });
    expect(queue.snapshot().jobs[0]!.result!.meeting!.notePath).toBeUndefined();
    expect(() => queue.recordResult(task.id, { skill })).toThrow('no longer');
    await queue.close();
  });

  it('retains a real saved-note receipt arriving during physical cancellation drain', async () => {
    const finish = deferred<void>();
    const queue = new LearningSchedule();
    queue.schedule(entry('saved-late', { kind: 'knowledge-meeting', execute: async () => {
      await finish.promise;
      queue.recordResult('saved-late', { meeting: { outcome: 'cancelled', meetingId: 'meeting-a', knowledge: 'saved', notePath: 'Meetings/workspace-a/meeting-a.md' } });
    } }));
    await vi.advanceTimersByTimeAsync(60_000);
    const closing = queue.close(); finish.resolve(); await closing;
    expect(queue.snapshot().jobs[0]).toMatchObject({ state: 'cancelled', reason: 'shutdown', result: { meeting: { knowledge: 'saved', notePath: 'Meetings/workspace-a/meeting-a.md' } } });
  });

  it('cancels changed destinations before any effect and never automatically retries failures', async () => {
    const queue = new LearningSchedule();
    const changed = entry('changed', { validate: async () => false });
    const failed = entry('failed', { profileId: 'profile-b', execute: vi.fn(async () => { throw new Error('Unknown acknowledgement'); }) });
    queue.schedule(changed); queue.schedule(failed);
    await vi.advanceTimersByTimeAsync(60_010);
    expect(changed.execute).not.toHaveBeenCalled();
    expect(queue.snapshot().jobs.map(job => [job.state, job.reason])).toEqual([['cancelled', 'changed'], ['failed', 'failed']]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(failed.execute).toHaveBeenCalledTimes(1);
    await queue.close();
  });

  it('owns async validation and waits for shutdown without entering execution', async () => {
    const validation = deferred<boolean>();
    const queue = new LearningSchedule();
    const task = entry('run-a', { validate: () => validation.promise });
    queue.schedule(task);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.isBusy).toBe(true);
    let closed = false;
    const closing = queue.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(queue.isBusy).toBe(true);
    validation.resolve(true);
    await closing;
    expect(task.execute).not.toHaveBeenCalled();
    expect(queue.snapshot().jobs[0]!.reason).toBe('shutdown');
    expect(queue.isBusy).toBe(false);
  });

  it('does not release active ownership during invalidation or abort until effects physically settle', async () => {
    const finish = deferred<void>();
    let signal: AbortSignal | undefined;
    const queue = new LearningSchedule();
    queue.schedule(entry('active', { execute: async value => { signal = value; await finish.promise; } }));
    queue.schedule(entry('pending', { profileId: 'profile-b' }));
    await vi.advanceTimersByTimeAsync(60_000);
    queue.invalidatePending();
    expect(queue.snapshot().jobs[1]!.reason).toBe('changed');
    expect(queue.isBusy).toBe(true);
    let closed = false;
    const closing = queue.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(signal?.aborted).toBe(true);
    expect(queue.isBusy).toBe(true);
    expect(closed).toBe(false);
    finish.resolve();
    await closing;
    expect(queue.isBusy).toBe(false);
    expect(queue.schedule(entry('late'))).toBe(false);
  });

  it('observes thrown validation/readiness and presentation failures without dropping ownership', async () => {
    const queue = new LearningSchedule({ onChange: () => { throw new Error('Disconnected UI'); } });
    queue.schedule(entry('validation', { validate: async () => { throw new Error('Changed'); } }));
    queue.schedule(entry('readiness', { ready: () => { throw new Error('Unavailable'); } }));
    await vi.advanceTimersByTimeAsync(60_010);
    expect(queue.snapshot().jobs.every(job => job.state === 'failed')).toBe(true);
    expect(queue.isBusy).toBe(false);
    await queue.close();
  });

  it('rejects malformed public actions', () => {
    expect(normalizeLearningScheduleAction({ id: 'job', revision: 'revision', action: 'snooze' })).toEqual({ id: 'job', revision: 'revision', action: 'snooze' });
    expect(() => normalizeLearningScheduleAction({ id: 'job', revision: 'revision', action: 'cancel' })).toThrow();
    expect(() => normalizeLearningScheduleAction({ id: 'job', revision: 'revision', action: 'run-now', root: '/tmp/example' })).toThrow();
  });
});
