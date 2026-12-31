import path from 'node:path';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { editableTeamCodexSource, linkedCodexGoalState, linkedTeamGoalState, teamQueueGoalLink, validTeamFeedSource, validTeamSourceLink, validTeamHandoffTarget, type TeamFeedSource, type TeamHandoffTarget, teamHandoffGrant, validTeamHandoffText, withdrawableTeamSource, type ObservedCodexNativeQueueMutation, type ObservedCodexNativeQueueStatus, type TeamSourceLink } from '@extalia/platform';
import { CODEX_NATIVE_GOAL_LIMIT, CodexNativeQueueError, readCodexNativeQueue, type CodexNativeQueueResult } from './codexNativeQueue.js';
import { canReorderNativeQueue, checkedNativeMutation, codexOwnerContinuity, CodexNativeMutationError, mutateCodexNativeQueue, readCodexNativeQueueOwner,
  readCodexPendingHandoff, validCodexHandoffOperationId, type CodexNativeOwnerResult } from './codexNativeQueueOwner.js';
import { environmentValue, findExecutable } from './executableDiscovery.js';
import type { ObservedCodexQueueTarget } from './observedCodexQueueService.js';

type Target = ObservedCodexQueueTarget & { transcriptPath?: string };
interface Options {
  homeDirectory?: string;
  env: Readonly<Record<string, string | undefined>>;
  target(id: string): Target | undefined;
  labelsOnly(): boolean;
  canWrite?(id: string): boolean | Promise<boolean>;
  read?: typeof readCodexNativeQueue;
  readOwner?: typeof readCodexNativeQueueOwner;
  readPendingHandoff?: typeof readCodexPendingHandoff;
  mutate?: typeof mutateCodexNativeQueue;
  now?: () => number;
}
interface Reading<T = CodexNativeQueueResult> {
  abort: AbortController;
  ids: Set<string>;
  done: Promise<T>;
  checkedOwner?: boolean;
}
interface Cached { expires: number; observedAt: string; nonce: string; checkedOwner: boolean; result?: CodexNativeOwnerResult; failure?: 'unavailable' | 'unsupported' }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
function identity(source: Target | undefined): string | undefined {
  if (!source || !text(source.threadId, 36) || !UUID.test(source.threadId) || !text(source.codexHome, 4096) || !path.isAbsolute(source.codexHome)
    || !text(source.sourceFingerprint, 16_384) || source.cwd !== undefined && (!text(source.cwd, 4096) || !path.isAbsolute(source.cwd))) return undefined;
  return JSON.stringify([source.codexHome, source.threadId, source.sourceFingerprint, source.cwd, source.transcriptPath]);
}
function transcript(source: Target): string | undefined {
  const file = source.transcriptPath;
  if (!text(file, 4096) || !path.isAbsolute(file) || path.normalize(file) !== file) return undefined;
  const relative = path.relative(source.codexHome, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? file : undefined;
}

/** Memory-only inspection and explicit owner-bound edits shared by all views. */
export class ObservedCodexNativeQueueService {
  private readonly reads = new Map<string, Reading>();
  private readonly handoffReads = new Map<string, Reading<string | undefined>>();
  private readonly writes = new Map<string, Reading>();
  private readonly cache = new Map<string, Cached>();
  private readonly uncertain = new Set<string>();
  private readonly secret = randomBytes(32);
  private readonly blocked = new Set<string>();
  private readonly generations = new Map<string, number>();
  private privacyGeneration = 0;
  private closed = false;
  private cleanupFailed = false;
  private readonly now: () => number;

  constructor(private readonly options: Options) { this.now = options.now ?? Date.now; }
  private target(id: string) { try { return this.options.target(id); } catch { return undefined; } }
  private generation(id: string) { return this.generations.get(id) ?? 0; }
  private isPrivate() { return this.options.labelsOnly(); }
  private async authorized(id: string) { try { return await this.options.canWrite?.(id) === true; } catch { return false; } }
  private binary() { return findExecutable('codex', { env: this.options.env, platform: process.platform, homeDirectory: this.options.homeDirectory,
    override: environmentValue(this.options.env, 'EXTALIA_CODEX_BIN', process.platform) }); }
  private operations() { return [...this.reads.values(), ...this.handoffReads.values(), ...this.writes.values()]; }
  private atCapacity() { return this.reads.size + this.handoffReads.size + this.writes.size >= 2; }
  private trackFailure(error: unknown) { if (error instanceof CodexNativeQueueError && error.cleanupUnconfirmed) this.cleanupFailed = true; }
  private unavailable(id: string, state: 'unavailable' | 'unsupported' | 'private' = 'unavailable'): ObservedCodexNativeQueueStatus {
    return { sessionId: id, state, items: [] };
  }
  private current(id: string, key: string, generation: number, privacy: number): boolean {
    const source = this.target(id);
    return !this.closed && !this.cleanupFailed && !this.blocked.has(id) && this.generation(id) === generation
      && this.privacyGeneration === privacy && !this.isPrivate() && source?.watching === true && identity(source) === key;
  }
  private revision(id: string, key: string, cached: Cached): string {
    return createHmac('sha256', this.secret).update(JSON.stringify([id, key, this.generation(id), this.privacyGeneration, cached.nonce, cached.result?.ownerRevision])).digest('hex');
  }
  private remember(key: string, result: CodexNativeQueueResult | undefined, failure: Cached['failure'], checkedOwner: boolean): Cached {
    const previous = this.cache.get(key);
    const nonce = result?.ownerRevision && result.ownerRevision === previous?.result?.ownerRevision ? previous.nonce : randomUUID();
    const cached = { expires: this.now() + (result ? 5000 : 1000), observedAt: new Date(this.now()).toISOString(), nonce, result, failure, checkedOwner };
    this.cache.delete(key);
    if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, cached);
    return cached;
  }
  private project(id: string, key: string, source: Target, cached: Cached, authorized: boolean): ObservedCodexNativeQueueStatus {
    if (!cached.result) return this.unavailable(id, cached.failure);
    const writable = authorized && !!cached.result.ownerRevision && !this.uncertain.has(key) && !this.writes.has(key);
    const items = structuredClone(cached.result.items);
    if (!writable) for (const item of items) delete item.editable;
    return { sessionId: id, threadId: source.threadId, state: 'ready', items,
      observedAt: cached.observedAt, ...(cached.result.truncated ? { truncated: true } : {}),
      ...(cached.result.goal !== undefined ? { goal: structuredClone(cached.result.goal) } : {}),
      ...(writable ? { writeEnabled: true, revision: this.revision(id, key, cached), addEnabled: cached.result.addEnabled === true,
        reorderEnabled: canReorderNativeQueue(cached.result) } : {}) };
  }

  async status(id: string, { fresh = false } = {}): Promise<ObservedCodexNativeQueueStatus> {
    if (!text(id, 200)) throw new Error('Choose an observed Codex session.');
    if (this.closed || this.blocked.has(id) || this.cleanupFailed) return this.unavailable(id);
    const source = this.target(id), key = identity(source);
    if (!source || !key || !source.watching) return this.unavailable(id);
    if (this.isPrivate()) { this.invalidatePrivacy(); return this.unavailable(id, 'private'); }
    const generation = this.generation(id), privacy = this.privacyGeneration;
    const sourceFile = transcript(source);
    const authorized = !!sourceFile && await this.authorized(id);
    if (this.isPrivate()) { this.invalidatePrivacy(); return this.unavailable(id, 'private'); }
    if (!this.current(id, key, generation, privacy) || this.writes.has(key)) return this.unavailable(id);
    const cached = this.cache.get(key);
    if (!fresh && cached && cached.expires > this.now() && (!authorized || cached.checkedOwner)) return this.project(id, key, source, cached, authorized);
    let reading = this.reads.get(key);
    if (!reading) {
      // A stale operation retains its slot until actual process cleanup settles.
      if (this.handoffReads.has(key) || this.atCapacity()) return this.unavailable(id);
      const abort = new AbortController();
      reading = { abort, ids: new Set([id]), checkedOwner: authorized, done: Promise.resolve().then(async () => {
        const bin = await this.binary();
        if (!bin || abort.signal.aborted || !this.current(id, key, generation, privacy)) throw new CodexNativeQueueError();
        const options = { bin, codexHome: source.codexHome, env: this.options.env,
          ...(source.cwd ? { cwd: source.cwd } : {}), threadId: source.threadId, signal: abort.signal };
        if (authorized && sourceFile) {
          try { return await (this.options.readOwner ?? readCodexNativeQueueOwner)({ ...options, transcriptPath: sourceFile }); }
          catch (error) { this.trackFailure(error); }
        }
        if (abort.signal.aborted || !this.current(id, key, generation, privacy)) throw new CodexNativeQueueError();
        return (this.options.read ?? readCodexNativeQueue)(options);
      }) };
      const owned = reading;
      this.reads.set(key, owned);
      void owned.done.catch(error => this.trackFailure(error))
        .finally(() => { if (this.reads.get(key) === owned) this.reads.delete(key); });
    } else reading.ids.add(id);
    let result: CodexNativeQueueResult | undefined, failure: 'unavailable' | 'unsupported' | undefined;
    try { result = await reading.done; }
    catch (error) { failure = error instanceof CodexNativeQueueError ? error.state : 'unavailable'; }
    if (this.isPrivate()) { this.invalidatePrivacy(); return this.unavailable(id, 'private'); }
    if (!this.current(id, key, generation, privacy) || reading.abort.signal.aborted || this.writes.has(key)) return this.unavailable(id);
    const next = this.remember(key, result, failure, reading.checkedOwner === true);
    return this.project(id, key, source, next, authorized);
  }

  /** The original queue entry chooses the operation. A caller cannot substitute an arbitrary native action. */
  async editLinked(source: TeamSourceLink, original: string, goal: string, revision: string,
    current: () => boolean): Promise<'confirmed' | 'changed' | 'unknown'> {
    if (!validTeamSourceLink(source) || source.sourceId !== 'codex' || !current()
      || typeof goal !== 'string' || !goal || goal !== goal.trim() || goal === original || /\0|\[Attached file:/iu.test(goal)) return 'changed';
    const before = await this.status(source.sessionId, { fresh: true });
    const grant = editableTeamCodexSource({ source, goal: original }, before);
    if (!current() || !grant || grant.revision !== revision || goal.length > grant.maxLength) return 'changed';
    const input: ObservedCodexNativeQueueMutation = source.itemId !== undefined
      ? { action: 'update', itemId: source.itemId, revision, text: goal }
      : { action: 'saveGoal', revision, objective: goal };
    try {
      // mutate checks the owning socket, native revision, and exact changed row on readback.
      const after = await this.mutate(source.sessionId, input, current);
      const receipt = editableTeamCodexSource({ source, goal }, after);
      return current() && receipt && receipt.kind === grant.kind && receipt.revision !== revision ? 'confirmed' : 'unknown';
    } catch (error) {
      return error instanceof CodexNativeMutationError && ['input', 'stale'].includes(error.reason) ? 'changed' : 'unknown';
    }
  }

  async handoff(target: TeamHandoffTarget, goal: string, revision: string,
    current: () => boolean, onPending?: (itemId: string) => void, operationId?: string,
    expectedContinuity?: string): Promise<'confirmed' | 'changed' | 'unknown'> {
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'codex' || !current()
      || operationId !== undefined && !validCodexHandoffOperationId(operationId)) return 'changed';
    const { sessionId, threadId } = target;
    const before = await this.status(sessionId, { fresh: true });
    const grant = teamHandoffGrant(goal, 'codex', before);
    if (!current() || !grant || revision !== grant.revision || threadId !== before.threadId || sessionId !== before.sessionId) return 'changed';
    try {
      const after = await this.mutateOwner(sessionId, { action: 'add', text: goal, revision }, current, { handoffOperationId: operationId, expectedContinuity });
      const added = after.items.at(-1);
      // A consumed or concurrently edited queue cannot prove an exact append.
      const confirmed = current() && after.state === 'ready' && after.sessionId === sessionId && after.threadId === threadId
        && after.writeEnabled && !!after.revision && after.revision !== revision && !after.truncated && !after.queueUnavailable
        && after.items.length === before.items.length + 1 && !!added?.id && !before.items.some(row => row.id === added.id)
        && added.text === goal && !added.truncated && !added.nonTextItems && !added.attachments?.length
        && JSON.stringify(before.items) === JSON.stringify(after.items.slice(0, -1))
        && JSON.stringify(before.goal) === JSON.stringify(after.goal);
      if (!confirmed || !added) return 'unknown';
      onPending?.(added.id);
      return 'confirmed';
    } catch (error) {
      return error instanceof CodexNativeMutationError && ['input', 'stale'].includes(error.reason) ? 'changed' : 'unknown';
    }
  }

  /** Retain one verified owner and configured route throughout the reviewed append request. */
  async prepareTeamPromptSync(target: TeamHandoffTarget, revision: string, requestCurrent: () => boolean) {
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'codex' || !requestCurrent()) return;
    const { sessionId: id, threadId } = target;
    const source = this.target(id), key = identity(source);
    if (!key || source?.threadId !== threadId) return;
    const generation = this.generation(id), privacy = this.privacyGeneration;
    let revoked = false;
    const current = () => {
      revoked ||= !requestCurrent() || !this.current(id, key, generation, privacy);
      return !revoked;
    };
    if (!current()) return;
    const reviewed = await this.status(id, { fresh: true });
    const cached = this.cache.get(key), continuity = cached?.result?.[codexOwnerContinuity];
    if (!current() || !cached || !continuity || reviewed.state !== 'ready' || reviewed.sessionId !== id || reviewed.threadId !== threadId
      || this.revision(id, key, cached) !== revision || reviewed.revision !== revision || !reviewed.writeEnabled || !reviewed.addEnabled
      || reviewed.truncated || reviewed.queueUnavailable) return;
    const destination = { ...target };
    let first = true, sending = false;
    const used = new Set<string>();
    return async (goal: string, nextRevision: string, rowCurrent: () => boolean, operationId: string) => {
      if (!current() || !rowCurrent() || sending || used.has(operationId) || !validCodexHandoffOperationId(operationId)
        || first && nextRevision !== revision) return 'changed' as const;
      first = false;
      sending = true;
      used.add(operationId);
      let nativeItemId: string | undefined;
      const active = () => {
        revoked ||= !rowCurrent();
        return current();
      };
      try {
        const result = await this.handoff(destination, goal, nextRevision, active, id => { nativeItemId = id; }, operationId, continuity);
        if (result === 'confirmed' && nativeItemId && active()) return { outcome: 'confirmed', nativeItemId } as const;
        revoked = true;
        return result === 'changed' ? result : 'unknown' as const;
      } catch {
        revoked = true;
        return 'unknown' as const;
      } finally { sending = false; }
    };
  }

  /** Read a Team handoff by its host-issued ID. No mutation or fallback is permitted. */
  async pendingTeamHandoff(target: TeamHandoffTarget, goal: string, operationId: string, stillLinked: () => boolean): Promise<string | undefined> {
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'codex' || !validCodexHandoffOperationId(operationId)
      || !validTeamHandoffText(goal) || !stillLinked()) return;
    const { sessionId: id, threadId } = target;
    const source = this.target(id), key = identity(source), sourceFile = source && transcript(source);
    if (!source || !key || !sourceFile || source.threadId !== threadId
      || this.reads.has(key) || this.writes.has(key) || this.handoffReads.has(key) || this.atCapacity()) return;
    const generation = this.generation(id), privacy = this.privacyGeneration;
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && this.current(id, key, generation, privacy) && stillLinked();
    const authorize = async () => current() && await this.authorized(id) && current();
    const operation = { abort, ids: new Set([id]), done: Promise.resolve().then(async () => {
      if (!await authorize()) return;
      const bin = await this.binary();
      if (!bin || !current()) return;
      const read = this.options.readPendingHandoff ?? readCodexPendingHandoff;
      const itemId = await read({ bin, codexHome: source.codexHome, env: this.options.env,
        ...(source.cwd ? { cwd: source.cwd } : {}), transcriptPath: sourceFile, threadId, signal: abort.signal }, operationId, goal);
      return itemId && await authorize() ? itemId : undefined;
    }) };
    this.handoffReads.set(key, operation);
    try { return await operation.done; }
    catch (error) { this.trackFailure(error); return undefined; }
    finally { if (this.handoffReads.get(key) === operation) this.handoffReads.delete(key); }
  }

  async reorderLinked(source: TeamSourceLink, itemIds: string[], revision: string,
    current: () => boolean): Promise<'confirmed' | 'changed' | 'unknown'> {
    if (!validTeamSourceLink(source) || source.sourceId !== 'codex' || !source.itemId || !current()
      || !Array.isArray(itemIds) || itemIds.length < 2 || itemIds.length > 50 || new Set(itemIds).size !== itemIds.length) return 'changed';
    const order = [...itemIds];
    const before = await this.status(source.sessionId, { fresh: true });
    if (!current() || before.state !== 'ready' || before.threadId !== source.threadId || before.sessionId !== source.sessionId
      || !before.writeEnabled || !before.reorderEnabled || before.queueUnavailable || before.truncated
      || !revision || revision !== before.revision || order.length !== before.items.length || !order.includes(source.itemId)
      || order.every((id, i) => id === before.items[i]?.id)) return 'changed';
    const originals = new Map(before.items.map(row => [row.id, row]));
    const expected = order.map(id => originals.get(id));
    if (expected.some(row => !row || !row.editable || row.nonTextItems || row.attachments?.length || row.truncated)) return 'changed';
    try {
      const after = await this.mutate(source.sessionId, { action: 'reorder', itemIds: order, revision }, current);
      // A partially consumed queue can satisfy the native acknowledgement. A
      // paired reorder additionally needs the entire reviewed permutation.
      return current() && after.sessionId === source.sessionId && after.threadId === source.threadId && after.state === 'ready'
        && after.writeEnabled === true && !!after.revision && after.revision !== revision && !after.truncated && !after.queueUnavailable
        && JSON.stringify(after.items) === JSON.stringify(expected) && JSON.stringify(after.goal) === JSON.stringify(before.goal)
        ? 'confirmed' : 'unknown';
    } catch (error) {
      return error instanceof CodexNativeMutationError && ['input', 'stale'].includes(error.reason) ? 'changed' : 'unknown';
    }
  }

  async withdrawLinked(source: TeamSourceLink, original: string, revision: string,
    current: () => boolean): Promise<'confirmed' | 'changed' | 'unknown'> {
    if (!validTeamSourceLink(source) || source.sourceId !== 'codex' || !source.itemId || !current()) return 'changed';
    const before = await this.status(source.sessionId, { fresh: true });
    const grant = withdrawableTeamSource({ source, goal: original }, before);
    if (!current() || !grant || grant.revision !== revision) return 'changed';
    const expected = before.items.filter(row => row.id !== source.itemId);
    try {
      // The owner must confirm deletion by ID. A concurrent consumption of
      // another message also invalidates the reviewed queue for a paired write.
      const after = await this.mutate(source.sessionId, { action: 'delete', itemId: source.itemId, revision }, current);
      return current() && after.sessionId === source.sessionId && after.threadId === source.threadId && after.state === 'ready'
        && after.writeEnabled === true && !!after.revision && after.revision !== revision && !after.truncated && !after.queueUnavailable
        && JSON.stringify(after.items) === JSON.stringify(expected) ? 'confirmed' : 'unknown';
    } catch (error) {
      return error instanceof CodexNativeMutationError && ['input', 'stale'].includes(error.reason) ? 'changed' : 'unknown';
    }
  }

  async controlLinkedGoal(source: TeamSourceLink, goal: string, intent: 'pause' | 'resume' | 'complete', revision: string,
    createdAt: number, current: () => boolean): Promise<'confirmed' | 'changed' | 'unknown'> {
    const complete = intent === 'complete';
    if (!validTeamSourceLink(source) || source.sourceId !== 'codex' || source.itemId !== undefined
      || (intent !== 'pause' && intent !== 'resume' && !complete) || !Number.isSafeInteger(createdAt) || createdAt <= 0
      || (complete && source.codexCreatedAt !== createdAt)
      || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) return 'changed';
    let revoked = false;
    const active = () => {
      revoked ||= !current();
      return !revoked;
    };
    const link = { ...source };
    if (!active() || this.target(link.sessionId)?.threadId !== link.threadId) return 'changed';
    const before = await this.status(link.sessionId, { fresh: true });
    const state = linkedCodexGoalState(link, goal, before);
    if (!active() || before.writeEnabled !== true || before.revision !== revision || before.goal?.codexCreatedAt !== createdAt
      || (complete
        ? (state !== 'active' && state !== 'paused') || before.goal?.objective !== goal || before.truncated || before.queueUnavailable || !Array.isArray(before.items)
        : state !== (intent === 'pause' ? 'active' : 'paused'))) return 'changed';
    const input: ObservedCodexNativeQueueMutation = complete
      ? { action: 'completeGoal', objective: goal, codexCreatedAt: createdAt, revision }
      : { action: intent === 'pause' ? 'pauseGoal' : 'resumeGoal', revision };
    try {
      const after = await this.mutate(link.sessionId, input, active);
      const verified = active() && after.state === 'ready' && after.sessionId === link.sessionId && after.threadId === link.threadId
        && after.writeEnabled === true && !!after.revision && after.revision !== revision
        && after.goal?.codexCreatedAt === createdAt
        && (complete
          ? linkedTeamGoalState(link, goal, after) === 'complete' && after.goal?.objective === goal
            && !after.truncated && !after.queueUnavailable && JSON.stringify(after.items) === JSON.stringify(before.items)
          : linkedCodexGoalState(link, goal, after) === (intent === 'pause' ? 'paused' : 'active'));
      return verified ? 'confirmed' : 'unknown';
    } catch (error) {
      return error instanceof CodexNativeMutationError && ['input', 'stale'].includes(error.reason) ? 'changed' : 'unknown';
    }
  }

  /** Creates a paused goal only for the reviewed, still empty slot on the owning server. */
  async createTeamGoal(source: TeamFeedSource, goal: string, revision: string,
    current: () => boolean): Promise<ObservedCodexNativeQueueStatus | undefined> {
    if (!validTeamFeedSource(source) || source.sourceId !== 'codex' || !validTeamHandoffText(goal)
      || goal.length > CODEX_NATIVE_GOAL_LIMIT || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || !current()) return;
    const { sessionId, threadId } = source;
    if (this.target(sessionId)?.threadId !== threadId) return;
    const before = await this.status(sessionId, { fresh: true });
    const grant = teamQueueGoalLink({ goal }, 'codex', before);
    if (!current() || grant?.kind !== 'create' || grant.source.sessionId !== sessionId || grant.source.threadId !== threadId
      || grant.sourceRevision !== revision) return;
    const after = await this.mutateOwner(sessionId, { action: 'saveGoal', objective: goal, revision }, current, { requireEmptyGoal: true });
    const stamp = after.goal?.codexCreatedAt;
    if (current() && after.state === 'ready' && after.sessionId === sessionId && after.threadId === threadId
      && after.writeEnabled === true && after.revision && after.revision !== revision && !after.truncated && !after.queueUnavailable
      && after.goal?.status === 'paused' && after.goal.objective === goal && !after.goal.truncated
      && typeof stamp === 'number' && Number.isSafeInteger(stamp) && stamp > 0
      && JSON.stringify(after.items) === JSON.stringify(before.items)) return after;
  }

  async mutate(id: string, value: ObservedCodexNativeQueueMutation, stillLinked?: () => boolean): Promise<ObservedCodexNativeQueueStatus> {
    return this.mutateOwner(id, value, stillLinked);
  }

  private async mutateOwner(id: string, value: ObservedCodexNativeQueueMutation, stillLinked?: () => boolean,
    { handoffOperationId, requireEmptyGoal, expectedContinuity }: { handoffOperationId?: string; requireEmptyGoal?: true;
      expectedContinuity?: string } = {}): Promise<ObservedCodexNativeQueueStatus> {
    if (!text(id, 200)) throw new CodexNativeMutationError('input');
    const input = checkedNativeMutation(value), source = this.target(id), key = identity(source);
    const generation = this.generation(id), privacy = this.privacyGeneration;
    const sourceFile = source && transcript(source);
    if (!source || !key || !sourceFile || !this.current(id, key, generation, privacy) || this.uncertain.has(key)) throw new CodexNativeMutationError('unavailable');
    const cached = this.cache.get(key), ownerRevision = cached?.result?.ownerRevision;
    if (!cached || !ownerRevision || input.revision !== this.revision(id, key, cached)
      || expectedContinuity !== undefined && cached.result?.[codexOwnerContinuity] !== expectedContinuity) throw new CodexNativeMutationError('stale');
    if (this.writes.has(key) || this.reads.has(key) || this.handoffReads.has(key) || this.atCapacity()) throw new CodexNativeMutationError('unavailable');
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && this.current(id, key, generation, privacy) && (!stillLinked || stillLinked());
    const authorize = async () => current() && await this.authorized(id) && current();
    // Consume the renderer revision before any write can leave the host, including uncertain outcomes.
    this.cache.delete(key);
    const operation = { abort, ids: new Set([id]), done: Promise.resolve().then(async () => {
      if (!await authorize()) throw new CodexNativeMutationError('unavailable');
      const bin = await this.binary();
      if (!bin || !current()) throw new CodexNativeMutationError('unavailable');
      return (this.options.mutate ?? mutateCodexNativeQueue)({ bin, codexHome: source.codexHome, env: this.options.env,
        ...(stillLinked && input.action === 'add' ? { requirePendingAppend: true } : {}),
        ...(handoffOperationId ? { handoffOperationId } : {}),
        ...(expectedContinuity !== undefined ? { expectedContinuity } : {}),
        ...(requireEmptyGoal ? { requireEmptyGoal } : {}),
        ...(source.cwd ? { cwd: source.cwd } : {}), transcriptPath: sourceFile, threadId: source.threadId, signal: abort.signal }, input, ownerRevision, authorize);
    }) };
    this.writes.set(key, operation);
    let result: CodexNativeOwnerResult, stillAuthorized: boolean;
    try {
      result = await operation.done;
      if (stillLinked && (!result.ownerRevision || result.ownerRevision === ownerRevision)) throw new CodexNativeMutationError('unknown');
      if (expectedContinuity !== undefined && result[codexOwnerContinuity] !== expectedContinuity) throw new CodexNativeMutationError('unknown');
      stillAuthorized = await authorize();
    }
    catch (error) {
      this.trackFailure(error);
      if (error instanceof CodexNativeMutationError && error.reason === 'unknown') this.uncertain.add(key);
      throw error instanceof CodexNativeMutationError ? error : new CodexNativeMutationError('unavailable');
    } finally { if (this.writes.get(key) === operation) this.writes.delete(key); }
    if (!current() || !stillAuthorized) return this.unavailable(id, this.isPrivate() ? 'private' : 'unavailable');
    return this.project(id, key, source, this.remember(key, result, undefined, true), true);
  }

  /** Revoke a disabled submission grant before persistence yields. */
  invalidateWrites(id: string): void {
    this.generations.set(id, this.generation(id) + 1);
    const key = identity(this.target(id));
    if (!key) return;
    this.cache.delete(key);
    this.uncertain.delete(key);
    for (const operation of [this.writes.get(key), this.handoffReads.get(key)]) {
      if (operation?.ids.has(id)) operation.abort.abort();
    }
  }

  /** Synchronously revoke replies, discard content, then drain exact admitted readers. */
  async drop(id: string): Promise<void> {
    this.blocked.add(id); this.generations.set(id, this.generation(id) + 1);
    // Cache entries have no public identity; clear the bounded cache rather than retaining a reverse index.
    this.cache.clear();
    const reads = this.operations().filter(value => value.ids.has(id));
    for (const reading of reads) reading.abort.abort();
    await Promise.allSettled(reads.map(reading => reading.done));
    if (this.cleanupFailed) throw new CodexNativeQueueError('unavailable', true);
  }
  resume(id: string): void { this.blocked.delete(id); }
  /** Call synchronously before committing any privacy preference change. */
  invalidatePrivacy(): void {
    ++this.privacyGeneration; this.cache.clear();
    for (const reading of this.operations()) reading.abort.abort();
  }
  async close(): Promise<void> {
    this.closed = true; this.invalidatePrivacy();
    await Promise.allSettled(this.operations().map(reading => reading.done));
    if (this.cleanupFailed) throw new CodexNativeQueueError('unavailable', true);
  }
}
