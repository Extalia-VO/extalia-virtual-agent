import { randomUUID } from 'node:crypto';
import { GLOBAL_OBSERVE_WORKSPACE_ID, type LearningMeetingResult, type LearningScheduleAction, type LearningScheduleJob, type LearningScheduleResult, type LearningScheduleSnapshot, type LearningSkillNotice, type ProjectKnowledgeBuildResult } from '@extalia/platform';

export interface ScheduledLearningInput {
  /** Immutable source invocation identity, also used to prevent repeated admission. */
  id: string;
  workspaceId: string;
  profileId: string;
  profileName: string;
  sessionId: string;
  /** The host proved this non-default profile belongs only to its isolated workspace. */
  independent?: boolean;
  kind?: LearningScheduleJob['kind'];
  workspaceName?: string;
  sessionName?: string;
  /** Restored quiet interval; an immediate action is never restored after restart. */
  delaySeconds?: 10 | 60 | 600;
  /** Persist the interval before acknowledging a snooze or admitting this entry. */
  persistDelay?(seconds: 60 | 600): Promise<void>;
  /** Retire unentered work after invalidation; shutdown and foreground interruption preserve it. */
  cancelPending?(): Promise<void>;
  /** Callers retain bounded evidence only; no source run or conversation-history closure. */
  execute(signal: AbortSignal): Promise<void>;
  validate(): Promise<boolean>;
  /** Foreground quiet-period readiness; false restarts the selected interval. */
  ready(): boolean;
  /** Transient local admission hold; false preserves the elapsed quiet interval. */
  admissionReady?(): boolean;
}

interface Entry {
  view: LearningScheduleJob;
  input?: ScheduledLearningInput;
  /** A snooze is a full idle interval, not a wall-clock deadline retained through work. */
  delayMs: number;
  immediate: boolean;
  /** The entry cannot enter validation while a durable schedule mutation is outstanding. */
  mutation?: Promise<void>;
  /** Bounded polling while a due job waits for transient local admission. */
  admissionRetryAt?: number;
  retiring?: boolean;
}
interface Active {
  entry: Entry;
  controller: AbortController;
  done: Promise<void>;
  generation: number;
  entered: boolean;
  interruption?: 'busy' | 'shutdown';
}
export interface LearningScheduleOptions {
  now?(): number;
  setTimer?(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimer?(timer: ReturnType<typeof setTimeout>): void;
  onChange?(snapshot: LearningScheduleSnapshot): void;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/\p{Cc}/u.test(value);
const keys = (value: Record<string, unknown>, required: string[], optional: string[] = []) => required.every(key => key in value) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
function meetingResult(value: unknown): value is LearningMeetingResult {
  if (!record(value) || !keys(value, ['outcome', 'knowledge'], ['meetingId', 'notePath', 'indexed', 'problem'])
    || !['completed', 'cancelled', 'failed', 'unknown'].includes(String(value.outcome))
    || !['saved', 'unavailable', 'failed'].includes(String(value.knowledge))) return false;
  if (value.meetingId !== undefined && !text(value.meetingId) || value.problem !== undefined && !text(value.problem, 1_000)) return false;
  return (value.knowledge === 'saved' ? text(value.notePath, 4_096) : value.notePath === undefined)
    && (value.indexed === undefined || value.knowledge === 'saved' && typeof value.indexed === 'boolean');
}
function skillNotice(value: unknown): value is LearningSkillNotice {
  if (!record(value) || !keys(value, ['id', 'profileId', 'workspaceId', 'sessionId', 'runId', 'createdAt', 'kind', 'packageId', 'revisionId', 'state', 'change', 'activationPerformed'], ['label', 'partial'])
    || !['id', 'profileId', 'workspaceId', 'sessionId', 'runId', 'packageId', 'revisionId', 'state'].every(key => text(value[key]))
    || !text(value.createdAt, 40) || !Number.isFinite(Date.parse(value.createdAt)) || value.kind !== 'skill-candidate'
    || value.activationPerformed !== false || !['new', 'revised', 'saved'].includes(String(value.change))) return false;
  return (value.label === undefined || text(value.label, 200)) && (value.partial === undefined || typeof value.partial === 'boolean');
}

function knowledgeResult(value: unknown): value is NonNullable<LearningScheduleResult['knowledge']> {
  if (!record(value) || !keys(value, ['status'], ['path', 'indexed']) || !['saved', 'failed', 'skipped'].includes(String(value.status))) return false;
  return (value.status === 'saved' ? text(value.path, 4096) : value.path === undefined)
    && (value.indexed === undefined || value.status === 'saved' && typeof value.indexed === 'boolean');
}

function projectResult(value: unknown): value is ProjectKnowledgeBuildResult {
  const required = ['status', 'inventory', 'read', 'unique', 'created', 'updated', 'unchanged', 'deduplicated', 'excluded', 'notes', 'topics', 'conflicts', 'modelRequests', 'synthesizedSources'];
  if (!record(value) || !keys(value, required, ['overviewPath', 'indexed', 'omittedCitations', 'modelSources', 'truncatedSources']) || !['saved', 'unchanged', 'partial', 'failed'].includes(String(value.status))) return false;
  if (!required.slice(1).every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0 && Number(value[key]) <= 100_000)) return false;
  if ((value.status === 'saved' || value.status === 'unchanged') && !text(value.overviewPath, 4096)) return false;
  if (['omittedCitations', 'modelSources', 'truncatedSources'].some(key => value[key] !== undefined && (!Number.isSafeInteger(value[key]) || Number(value[key]) < 0 || Number(value[key]) > 100_000))) return false;
  return (value.overviewPath === undefined || text(value.overviewPath, 4096)) && (value.indexed === undefined || typeof value.indexed === 'boolean');
}
const knowledgeUpdate = (kind: LearningScheduleJob['kind']) => kind === 'knowledge-meeting' || kind === 'knowledge-build';

/** Profile-aware admission queue. Nothing starts a Rust job or acquires a vault pin while waiting. */
export class LearningSchedule {
  private readonly entries = new Map<string, Entry>();
  /** Recent IDs only; durable publication receipts remain owned by Rust. */
  private readonly admitted = new Set<string>();
  private readonly epoch = randomUUID();
  private serial = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private timerGeneration = 0;
  private generation = 0;
  private foregroundHolds = 0;
  private readonly profileForegroundHolds = new Map<string, number>();
  private readonly pendingHooks = new Set<Promise<void>>();
  private active?: Active;
  private reconciling = false;
  private wakeAgain = false;
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<LearningScheduleOptions['setTimer']>;
  private readonly clearTimer: NonNullable<LearningScheduleOptions['clearTimer']>;

  constructor(private readonly options: LearningScheduleOptions = {}) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? setTimeout;
    this.clearTimer = options.clearTimer ?? clearTimeout;
  }

  /** Includes asynchronous authorization and entered effects, until physical settlement. */
  get isBusy(): boolean { return this.active !== undefined; }

  snapshot(): LearningScheduleSnapshot {
    return { revision: `${this.epoch}:${this.serial}`, jobs: [...this.entries.values()].map(({ view, delayMs }) => ({ ...structuredClone(view), delaySeconds: Math.ceil(delayMs / 1_000) })), delaySeconds: 60, snoozeSeconds: 600 };
  }

  schedule(input: ScheduledLearningInput, options: { /** Coexist with a waiting job of the same source instead of replacing it. */ keepWaiting?: boolean } = {}): boolean {
    if (this.closed || this.admitted.has(input.id)) return false;
    const kind = input.kind ?? 'learning';
    // One waiting job per kind and source: new work resets that timer instead of stacking another job, and
    // skills learning and Knowledge updates reset independently. The shared observe workspace holds many
    // unrelated conversations, so it also separates by session.
    const sameSource = (entry: Entry) => entry.view.workspaceId === input.workspaceId
      && (input.workspaceId !== GLOBAL_OBSERVE_WORKSPACE_ID || entry.view.sessionId === input.sessionId);
    const replaced = knowledgeUpdate(kind)
      ? [...this.entries.values()].filter(entry => entry.view.state === 'scheduled' && knowledgeUpdate(entry.view.kind) && entry.view.workspaceId === input.workspaceId)
      : kind === 'learning'
        ? [...this.entries.values()].filter(entry => entry.view.state === 'scheduled' && (entry.view.kind ?? 'learning') === 'learning'
          && entry.view.profileId === input.profileId && sameSource(entry))
        : [];
    // Conversation-only turns keep the waiting job's richer tool evidence and only restart its timer.
    if (options.keepWaiting && replaced.length) {
      const waiting = replaced.at(-1)!;
      if (input.delaySeconds !== undefined) waiting.delayMs = input.delaySeconds * 1_000;
      // Restart the full quiet interval, as for any new foreground work.
      this.waitForIdle(waiting, true);
      // This turn's checkpoint is never scheduled: retire it so no orphan queued record stays behind, and keep
      // its id in the dedupe window. The turn was handled, so the caller must not report a full queue.
      this.admitted.add(input.id);
      this.trackHook(Promise.resolve().then(() => input.cancelPending?.()));
      this.changed(); this.wake();
      return true;
    }
    if ([...this.entries.values()].filter(entry => entry.view.state === 'scheduled').length - replaced.length >= 16) return false;
    const createdAt = new Date(this.now()).toISOString();
    const { id, workspaceId, profileId, profileName, sessionId, workspaceName, sessionName } = input;
    if (input.delaySeconds !== undefined && input.delaySeconds !== 60 && input.delaySeconds !== 600 && !(input.delaySeconds === 10 && knowledgeUpdate(kind))) throw new Error('Invalid learning quiet interval.');
    const delayMs = input.delaySeconds !== undefined ? input.delaySeconds * 1_000 : replaced.at(-1)?.delayMs ?? 60_000;
    // Replaced source identities remain in the bounded dedupe window. No old
    // callback can resurrect evidence superseded by the latest workspace work.
    for (const entry of replaced) {
      this.retirePending(entry);
      entry.view.state = 'cancelled'; entry.view.reason = 'changed';
      delete entry.input;
      this.entries.delete(entry.view.id);
    }
    this.admitted.add(id);
    this.entries.set(id, { input: { ...input }, delayMs, immediate: false, view: {
      id, workspaceId, profileId, profileName, sessionId, kind,
      ...(workspaceName ? { workspaceName } : {}), ...(sessionName ? { sessionName } : {}),
      state: 'scheduled', createdAt, dueAt: createdAt, waitingForIdle: true, reason: 'busy',
    } });
    for (const previous of this.admitted) {
      if (this.admitted.size <= 256) break;
      if (!this.entries.has(previous)) this.admitted.delete(previous);
    }
    this.changed();
    this.wake();
    return true;
  }

  /** Only a snooze waits for its durable acknowledgement; no action waits for model execution. */
  async act(input: LearningScheduleAction): Promise<LearningScheduleSnapshot> {
    if (this.closed || input.revision !== this.snapshot().revision) throw new Error('Learning schedules changed. Refresh before trying again.');
    const entry = this.entries.get(input.id);
    if (!entry || entry.view.state !== 'scheduled') throw new Error('That learning job is no longer waiting.');
    if (entry.mutation) throw new Error('A learning schedule change is still being saved. Refresh after it finishes.');
    if (input.action !== 'snooze' && input.action !== 'run-now') throw new Error('Choose a supported learning action.');
    if (input.action === 'snooze' && entry.input?.persistDelay) {
      const persistDelay = entry.input.persistDelay;
      // Install the fence before subscribers or a retained timer can dispatch.
      this.stopTimer();
      entry.mutation = Promise.resolve().then(() => persistDelay(600));
      this.trackHook(entry.mutation);
      this.waitForIdle(entry, true);
      this.changed(); this.arm();
      try {
        await entry.mutation;
        if (this.closed || this.entries.get(input.id) !== entry || entry.view.state !== 'scheduled') {
          throw new Error('The learning schedule changed while its interval was being saved.');
        }
        entry.delayMs = 600_000;
        this.changed();
      } catch (error) {
        // A lost acknowledgement may have committed a new queue revision. Never
        // launch this closure with its previous revision, even if retirement fails.
        if (this.entries.get(input.id) === entry && entry.view.state === 'scheduled') this.terminal(entry, 'failed', 'failed');
        throw error;
      } finally {
        delete entry.mutation;
        this.wake(); this.arm();
      }
    } else {
      if (input.action === 'snooze') entry.delayMs = 600_000;
      entry.immediate = input.action === 'run-now';
      this.waitForIdle(entry, false);
      this.changed(); this.wake();
    }
    return this.snapshot();
  }

  /** Acknowledged artifacts remain visible even if later execution or cleanup fails. */
  recordResult(id: string, result: LearningScheduleResult): void {
    const entry = this.entries.get(id);
    if (!entry || this.active?.entry !== entry || !this.active.entered) throw new Error('That learning invocation is no longer recording results.');
    if (!record(result) || !keys(result, [], ['meeting', 'project', 'skill', 'knowledge', 'problem']) || Object.keys(result).length === 0
      || result.meeting !== undefined && !meetingResult(result.meeting) || result.skill !== undefined && !skillNotice(result.skill)
      || result.knowledge !== undefined && !knowledgeResult(result.knowledge)
      || result.project !== undefined && !projectResult(result.project)
      || result.problem !== undefined && !['connection', 'provider', 'timeout', 'invalid-request', 'authority', 'publication'].includes(String(result.problem)))
      throw new Error('Invalid learning artifact receipt.');
    if (result.skill && (result.skill.workspaceId !== entry.view.workspaceId || result.skill.profileId !== entry.view.profileId || result.skill.sessionId !== entry.view.sessionId))
      throw new Error('The learning receipt belongs to another source.');
    if (result.knowledge?.path && !result.knowledge.path.startsWith(`Learning/${entry.view.workspaceId}/`))
      throw new Error('The Knowledge receipt belongs to another workspace.');
    if (result.project && (entry.view.kind !== 'knowledge-build' || result.project.overviewPath && result.project.overviewPath !== `Projects/${entry.view.workspaceId}/Knowledge/Overview.md`))
      throw new Error('The project Knowledge receipt belongs to another workspace.');
    entry.view.result = { ...entry.view.result,
      ...(result.project ? { project: structuredClone(result.project) } : {}),
      ...(result.meeting ? { meeting: structuredClone(result.meeting) } : {}),
      ...(result.skill ? { skill: structuredClone(result.skill) } : {}),
      ...(result.knowledge ? { knowledge: structuredClone(result.knowledge) } : {}),
      ...(result.problem ? { problem: result.problem as LearningScheduleResult['problem'] } : {}),
    };
    this.changed();
  }

  /** Configuration mutations invalidate old destinations rather than redirecting source evidence. */
  invalidatePending(): void {
    for (const entry of this.entries.values()) if (entry.view.state === 'scheduled') this.terminal(entry, 'cancelled', 'changed');
    this.arm();
  }

  /** A fresh foreground prompt restarts the workspace's quiet period without changing provenance. */
  deferWorkspace(workspaceId: string): void {
    let changed = false;
    for (const entry of this.entries.values()) if (entry.view.state === 'scheduled' && entry.view.workspaceId === workspaceId) {
      this.waitForIdle(entry, true); changed = true;
    }
    if (changed) this.changed();
    this.wake();
  }

  /** Recheck real host lifetimes; empty or unchanged wakes do not claim busy ownership. */
  wake(): void {
    if (this.closed || ![...this.entries.values()].some(entry => entry.view.state === 'scheduled')) return;
    // A curator's own worker/pin/persistence pulses are not new foreground
    // activity. Explicit foreground yielding fences pending work separately.
    if (this.active) return;
    if (this.reconciling) { this.wakeAgain = true; return; }
    this.reconciling = true;
    try {
      for (const entry of this.entries.values()) {
        if (entry.view.state !== 'scheduled' || entry.mutation) continue;
        let ready: boolean;
        try { ready = !this.held(entry) && entry.input!.ready(); }
        catch { this.terminal(entry, 'failed', 'failed'); continue; }
        if (!ready) {
          if (!entry.view.waitingForIdle) { this.waitForIdle(entry, true); this.changed(); }
        } else if (entry.view.waitingForIdle) {
          entry.view.waitingForIdle = false;
          delete entry.view.reason;
          entry.view.dueAt = new Date(this.now() + (entry.immediate ? 0 : entry.delayMs)).toISOString();
          this.changed();
        }
        if (ready && entry.admissionRetryAt !== undefined) {
          try { if (entry.input!.admissionReady?.() !== false) delete entry.admissionRetryAt; }
          catch { this.terminal(entry, 'failed', 'failed'); }
        }
      }
      this.arm();
    } finally {
      this.reconciling = false;
      if (this.wakeAgain) { this.wakeAgain = false; this.wake(); }
    }
  }

  /**
   * Foreground ownership must be reserved before calling. Fence timers before
   * the first await, abort the conflicting executor, and await its actual effects.
   * A profile scope leaves independent other profiles' deadlines and work intact.
   * Unproven/shared jobs retain the global foreground conflict boundary.
   */
  async yieldForForeground(profileId?: string): Promise<void> {
    if (this.closed) throw new Error('The learning schedule is closing.');
    if (profileId === undefined) { this.foregroundHolds++; this.generation++; }
    else this.profileForegroundHolds.set(profileId, (this.profileForegroundHolds.get(profileId) ?? 0) + 1);
    this.stopTimer();
    let changed = false;
    for (const entry of this.entries.values()) if (entry.view.state === 'scheduled' && this.conflicts(entry, profileId)) {
      this.waitForIdle(entry, true); changed = true;
    }
    const active = this.active && this.conflicts(this.active.entry, profileId) ? this.active : undefined;
    if (active) { active.interruption = 'busy'; active.controller.abort(); }
    if (changed) this.changed();
    this.arm();
    try {
      await active?.done;
      if (this.closed) throw new Error('The learning schedule is closing.');
    } finally {
      if (profileId === undefined) this.foregroundHolds--;
      else {
        const remaining = this.profileForegroundHolds.get(profileId)! - 1;
        if (remaining) this.profileForegroundHolds.set(profileId, remaining);
        else this.profileForegroundHolds.delete(profileId);
      }
      this.wake();
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true; this.generation++; this.stopTimer();
    for (const entry of this.entries.values()) if (entry.view.state === 'scheduled') this.terminal(entry, 'cancelled', 'shutdown');
    if (this.active) { this.active.interruption = 'shutdown'; this.active.controller.abort(); }
    const active = this.active?.done;
    return this.closePromise = (async () => {
      await active;
      // An active validation can add retirement after close began. A delay
      // acknowledgement can likewise release its already-queued retirement.
      while (this.pendingHooks.size) await Promise.all([...this.pendingHooks]);
    })();
  }

  private changed(): void {
    this.serial++;
    try { this.options.onChange?.(this.snapshot()); } catch { /* Presentation cannot release job ownership. */ }
  }

  private terminal(entry: Entry, state: 'completed' | 'failed' | 'cancelled', reason?: LearningScheduleJob['reason']): void {
    if ((reason === 'changed' || state === 'failed') && !(this.active?.entry === entry && this.active.entered)) this.retirePending(entry);
    const partial = state === 'failed' && (entry.view.result?.knowledge?.status === 'saved' || entry.view.result?.skill
      || entry.view.result?.meeting?.knowledge === 'saved' || Boolean(entry.view.result?.project && (entry.view.result.project.created + entry.view.result.project.updated + entry.view.result.project.unchanged > 0)));
    entry.view.state = partial ? 'partial' : state;
    entry.view.waitingForIdle = false;
    if (reason) entry.view.reason = reason; else delete entry.view.reason;
    delete entry.input;
    const terminal = [...this.entries.values()].filter(item => !['scheduled', 'running'].includes(item.view.state));
    for (const old of terminal.slice(0, Math.max(0, terminal.length - 8))) this.entries.delete(old.view.id);
    this.changed();
  }

  private trackHook(effect: Promise<void>): void {
    // A failed storage acknowledgement leaves persisted state for reconciliation;
    // it cannot turn retirement into a new execution or an unhandled rejection.
    const settled = effect.catch(() => undefined);
    this.pendingHooks.add(settled);
    void settled.then(() => this.pendingHooks.delete(settled));
  }

  private retirePending(entry: Entry): void {
    if (entry.retiring || !entry.input?.cancelPending) return;
    entry.retiring = true;
    const cancelPending = entry.input.cancelPending;
    const previous = entry.mutation;
    this.trackHook(Promise.resolve(previous).catch(() => undefined).then(() => cancelPending()));
  }

  private stopTimer(): void {
    this.timerGeneration++;
    if (this.timer !== undefined) { this.clearTimer(this.timer); this.timer = undefined; }
  }

  private arm(): void {
    this.stopTimer();
    if (this.closed || this.active || this.foregroundHolds) return;
    const waiting = [...this.entries.values()].filter(entry => entry.view.state === 'scheduled' && !entry.mutation);
    if (!waiting.length) return;
    const next = Math.min(...waiting.map(entry => entry.view.waitingForIdle ? this.now() + 1_000
      : Math.max(Date.parse(entry.view.dueAt), entry.admissionRetryAt ?? 0)));
    const generation = this.timerGeneration;
    this.timer = this.setTimer(() => {
      if (generation !== this.timerGeneration) return;
      this.timer = undefined;
      this.wake(); this.dispatch();
    }, Math.max(0, next - this.now()));
    this.timer.unref?.();
  }

  private waitForIdle(entry: Entry, resetImmediate: boolean): void {
    delete entry.admissionRetryAt;
    entry.view.state = 'scheduled';
    entry.view.waitingForIdle = true;
    entry.view.reason = 'busy';
    entry.view.dueAt = new Date(this.now()).toISOString();
    if (resetImmediate) entry.immediate = false;
  }

  private held(entry: Entry): boolean {
    return this.foregroundHolds > 0 || this.profileForegroundHolds.has(entry.view.profileId)
      || this.profileForegroundHolds.size > 0 && entry.input?.independent !== true;
  }

  private conflicts(entry: Entry, profileId?: string): boolean {
    return profileId === undefined || entry.view.profileId === profileId || entry.input?.independent !== true;
  }

  private dispatch(): void {
    if (this.closed || this.active || this.foregroundHolds) return;
    const due = [...this.entries.values()].filter(entry => entry.view.state === 'scheduled' && !entry.mutation && !entry.view.waitingForIdle && Date.parse(entry.view.dueAt) <= this.now());
    for (const entry of due) {
      const input = entry.input!;
      let ready: boolean;
      try { ready = !this.held(entry) && input.ready(); } catch { this.terminal(entry, 'failed', 'failed'); continue; }
      if (!ready) { this.waitForIdle(entry, true); this.changed(); continue; }
      try {
        if (input.admissionReady?.() === false) { entry.admissionRetryAt = this.now() + 1_000; continue; }
      } catch { this.terminal(entry, 'failed', 'failed'); continue; }
      delete entry.admissionRetryAt;
      const controller = new AbortController();
      const active: Active = { entry, controller, done: Promise.resolve(), generation: this.generation, entered: false };
      // Defer the callback to install ownership before authorization starts or subscribers react.
      active.done = Promise.resolve().then(async () => {
        try {
          if (controller.signal.aborted || active.generation !== this.generation) { this.interrupted(active); return; }
          const valid = await input.validate();
          if (controller.signal.aborted || active.generation !== this.generation) { this.interrupted(active); return; }
          if (!valid) { this.terminal(entry, 'cancelled', 'changed'); return; }
          if (this.held(entry) || !input.ready()) { this.waitForIdle(entry, true); this.changed(); return; }
          if (input.admissionReady?.() === false) {
            entry.view.state = 'scheduled';
            entry.admissionRetryAt = this.now() + 1_000;
            this.changed(); return;
          }
          active.entered = true;
          await input.execute(controller.signal);
          if (controller.signal.aborted) this.interrupted(active);
          else this.terminal(entry, 'completed');
        } catch {
          if (controller.signal.aborted) this.interrupted(active);
          else this.terminal(entry, 'failed', 'failed');
        } finally {
          if (this.active === active) this.active = undefined;
          this.changed();
          this.wake(); this.arm();
        }
      });
      this.active = active;
      entry.view.state = 'running';
      entry.view.waitingForIdle = false;
      delete entry.view.reason;
      this.changed();
      return;
    }
    this.arm();
  }

  private interrupted(active: Active): void {
    if (!this.closed && active.interruption === 'busy' && !active.entered) {
      // Validation owns no provider or publication. Only this unentered case
      // can safely resume; executed or uncertain sources are never replayed.
      this.waitForIdle(active.entry, true); this.changed();
    } else this.terminal(active.entry, 'cancelled', active.interruption ?? 'shutdown');
  }
}
