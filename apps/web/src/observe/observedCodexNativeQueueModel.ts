import { validatedTeamProgress, validClaudeGoalId, type AgentHostApi, type ObservedCodexNativeGoal, type ObservedCodexNativeQueueMutation, type ObservedCodexNativeQueueStatus } from '@extalia/platform';
import { safeQueueThumbnail } from '@extalia/core';

export const CODEX_NATIVE_QUEUE_POLL_MS = 5000;
export const CODEX_NATIVE_QUEUE_LIMITS = { items: 50, text: 16000, bytes: 256 * 1024 } as const;
export function validAntigravityQueueText(text: string): boolean {
  return !!text.trim() && !/^\s*[/!]|\[\s*attached\s+file\s*:/iu.test(text) && !text.includes('\0')
    && text.length <= CODEX_NATIVE_QUEUE_LIMITS.text && new TextEncoder().encode(text).byteLength <= 16 * 1024;
}

export function isAntigravityNativeGoal(goal: ObservedCodexNativeGoal | null | undefined): goal is ObservedCodexNativeGoal & { instanceId: string } {
  return !!goal && typeof goal.instanceId === 'string' && goal.instanceId.length === 64 && /^[a-f0-9]{64}$/.test(goal.instanceId)
    && ['active', 'complete', 'cancelled'].includes(goal.status)
    && typeof goal.objective === 'string' && !!goal.objective.trim()
    && goal.objective.length <= CODEX_NATIVE_QUEUE_LIMITS.text && !goal.objective.includes('\0')
    && (goal.truncated === undefined || typeof goal.truncated === 'boolean');
}

export interface CodexNativeQueueView {
  phase: 'loading' | 'ready' | 'unavailable' | 'unsupported' | 'private' | 'paused';
  status?: ObservedCodexNativeQueueStatus;
  refreshing: boolean;
  writing?: boolean;
  notice?: 'changed' | 'uncertain' | 'saved' | 'observedComplete';
  antigravityRemoval?: AntigravityRemovalReview;
  antigravityRemoving?: boolean;
  antigravityRemovalNotice?: 'confirmed' | 'changed' | 'unknown';
}

interface AntigravityRemovalReview { itemId: string; revision: string; text: string }

/** Treat host responses as untrusted display data, including older or mismatched hosts. */
export function validateCodexNativeQueue(value: ObservedCodexNativeQueueStatus, sessionId: string, nativeSessionId: string, sourceId?: string): ObservedCodexNativeQueueStatus {
  if (!value || value.sessionId !== sessionId || sessionId.length > 256 || !['ready', 'unavailable', 'unsupported', 'private'].includes(value.state)
    || value.threadId !== undefined && (typeof value.threadId !== 'string' || value.threadId.length > 256 || value.threadId !== nativeSessionId)
    || value.truncated !== undefined && typeof value.truncated !== 'boolean'
    || value.queueUnavailable !== undefined && typeof value.queueUnavailable !== 'boolean') throw new Error('Invalid source queue');
  // Privacy and availability always win over any item body included by a peer.
  if (value.state !== 'ready') return { sessionId, state: value.state, items: [] };
  if (!Array.isArray(value.items) || value.observedAt !== undefined && (typeof value.observedAt !== 'string'
    || value.observedAt.length > 64 || !Number.isFinite(Date.parse(value.observedAt)))) throw new Error('Invalid source queue');
  const isAntigravity = sourceId === 'antigravity';
  const sourceGoal = value.goal;
  const goal = isAntigravity ? (value.threadId && isAntigravityNativeGoal(sourceGoal) ? sourceGoal : undefined)
    : sourceGoal?.instanceId === undefined || (sourceId === 'claude-code' && value.threadId && validClaudeGoalId(sourceGoal.instanceId))
      ? sourceGoal : undefined;
  if (!isAntigravity && goal != null && (typeof goal.objective !== 'string' || !goal.objective.trim() || goal.objective.length > CODEX_NATIVE_QUEUE_LIMITS.text
    || !['active', 'paused', 'complete', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status)
    || goal.truncated !== undefined && typeof goal.truncated !== 'boolean')) throw new Error('Invalid source goal');
  const grant = isAntigravity && value.threadId === nativeSessionId && !value.queueUnavailable && !value.truncated
    ? value.antigravityEnqueue : undefined;
  const antigravityEnqueue = grant && typeof grant.revision === 'string' && /^[a-f0-9]{64}$/.test(grant.revision)
    && typeof grant.model === 'string' && !!grant.model.trim() && grant.model.length <= 256
    && Array.from(grant.model).every(char => { const code = char.charCodeAt(0); return code >= 32 && (code < 127 || code > 159); })
    ? { revision: grant.revision, model: grant.model } : undefined;
  const claudeRevision = sourceId === 'claude-code' && value.threadId && value.threadId === nativeSessionId
    && !value.queueUnavailable && value.claudeHandoff?.revision;
  const revision = (sourceId === undefined || sourceId === 'codex') && value.threadId === nativeSessionId && value.writeEnabled === true && typeof value.revision === 'string'
    && /^[a-zA-Z0-9:_-]{1,256}$/.test(value.revision) ? value.revision : undefined;
  const encoder = new TextEncoder(), ids = new Set<string>();
  // Match the host budget: raw UTF-8 prompt text, before JSON escaping.
  const size = (text: string) => encoder.encode(text).byteLength;
  const header = { sessionId, state: 'ready' as const,
    ...(value.threadId ? { threadId: value.threadId } : {}), ...(value.observedAt ? { observedAt: value.observedAt } : {}) };
  let remaining: number = CODEX_NATIVE_QUEUE_LIMITS.bytes;
  let truncated = !!value.truncated;
  let thumbnailCount = 0, thumbnailBytes = 0;
  const items: ObservedCodexNativeQueueStatus['items'] = [];
  const sourceItems = isAntigravity && value.queueUnavailable ? [] : value.items;
  for (const item of sourceItems.slice(0, CODEX_NATIVE_QUEUE_LIMITS.items)) {
    if (!item || typeof item.id !== 'string' || !item.id || item.id.length > 256 || ids.has(item.id)
      || typeof item.text !== 'string' || !Number.isSafeInteger(item.nonTextItems) || item.nonTextItems < 0 || item.nonTextItems > 1024
      || item.truncated !== undefined && typeof item.truncated !== 'boolean') throw new Error('Invalid source queue');
    ids.add(item.id);
    let text = item.text.slice(0, CODEX_NATIVE_QUEUE_LIMITS.text);
    // Remove a split surrogate before enforcing the UTF-8 display budget.
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    if (size(text) > remaining) {
      let low = 0, high = text.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (size(text.slice(0, middle)) <= remaining) low = middle;
        else high = middle - 1;
      }
      text = text.slice(0, low);
      if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    }
    remaining -= size(text);
    const itemTruncated = !!item.truncated || text !== item.text;
    truncated ||= itemTruncated;
    let attachments: typeof item.attachments;
    if (item.attachments !== undefined) {
      if (!Array.isArray(item.attachments) || item.attachments.length > 8 || item.attachments.length > item.nonTextItems) throw new Error('Invalid queue attachments');
      attachments = item.attachments.map(file => {
        if (!file || !['image', 'audio', 'file', 'skill'].includes(file.kind)
          || file.name !== undefined && (typeof file.name !== 'string' || !file.name || file.name.length > 200 || /[/\\]/.test(file.name)
            || Array.from(file.name).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159))) throw new Error('Invalid queue attachment');
        let thumbnail = file.kind === 'image' ? safeQueueThumbnail(file.thumbnail) : undefined;
        if (thumbnail && (thumbnailCount >= 8 || thumbnailBytes + thumbnail.length > 256 * 1024)) thumbnail = undefined;
        if (thumbnail) { thumbnailCount++; thumbnailBytes += thumbnail.length; }
        return { kind: file.kind, ...(file.name ? { name: file.name } : {}), ...(thumbnail ? { thumbnail } : {}) };
      });
    }
    const removal = isAntigravity && value.threadId === nativeSessionId && value.threadId && !item.nonTextItems && !itemTruncated
      && item.id.trim() === item.id && Array.from(item.id).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
      && text.trim() && !text.includes('\0') && !/\[\s*attached\s+file\s*:/iu.test(text) ? item.antigravityRemoval : undefined;
    const removalRevision = removal?.revision;
    items.push({ id: item.id, text, nonTextItems: item.nonTextItems,
      ...(typeof removalRevision === 'string' && removalRevision.length === 64 && /^[a-f0-9]{64}$/.test(removalRevision)
        ? { antigravityRemoval: { revision: removalRevision } } : {}),
      ...(revision && item.editable === true && !itemTruncated && !item.nonTextItems ? { editable: true } : {}), ...(attachments?.length ? { attachments } : {}), ...(itemTruncated ? { truncated: true } : {}) });
    if (remaining <= 0) { truncated ||= items.length < sourceItems.length; break; }
  }
  truncated ||= sourceItems.length > items.length;
  if (truncated) for (const item of items) delete item.antigravityRemoval;
  const normalized: ObservedCodexNativeQueueStatus = { ...header, items,
    ...(!truncated && typeof claudeRevision === 'string' && /^[a-f0-9]{64}$/.test(claudeRevision)
      ? { claudeHandoff: { revision: claudeRevision } } : {}),
    ...(!truncated && !value.queueUnavailable && isAntigravity && value.threadId === nativeSessionId
      && value.antigravityQueueComplete === true ? { antigravityQueueComplete: true } : {}),
    ...(!truncated && antigravityEnqueue ? { antigravityEnqueue } : {}), ...(value.queueUnavailable === true ? { queueUnavailable: true } : {}), ...(truncated ? { truncated: true } : {}),
    ...(goal === null ? { goal: null } : goal ? { goal: { objective: goal.objective, status: goal.status,
      ...(sourceId === 'codex' && Number.isSafeInteger(goal.codexCreatedAt) && (goal.codexCreatedAt ?? 0) > 0
        ? { codexCreatedAt: goal.codexCreatedAt } : {}),
      ...(goal.instanceId ? { instanceId: goal.instanceId } : {}), ...(goal.truncated ? { truncated: true } : {}) } } : {}),
    ...(revision ? { revision, writeEnabled: true, ...(value.addEnabled === true ? { addEnabled: true } : {}), ...(!truncated && value.reorderEnabled === true && items.every(item => item.editable)
      ? { reorderEnabled: true } : {}) } : {}) };
  const teamProgress = validatedTeamProgress({ ...normalized, teamProgress: value.teamProgress }, sourceId ?? 'codex');
  return teamProgress ? { ...normalized, teamProgress } : normalized;
}

export function codexGoalCompletion(status?: ObservedCodexNativeQueueStatus) {
  const goal = status?.goal;
  const created = goal?.codexCreatedAt;
  if (status?.state !== 'ready' || !status.threadId || !status.writeEnabled || !status.revision
    || status.queueUnavailable || status.truncated || !goal || goal.truncated || goal.instanceId !== undefined
    || (goal.status !== 'active' && goal.status !== 'paused') || !goal.objective.trim()
    || goal.objective.includes('\0') || goal.objective.length > 4_000
    || typeof created !== 'number' || !Number.isSafeInteger(created) || created <= 0) return;
  return { action: 'completeGoal' as const, revision: status.revision, objective: goal.objective, codexCreatedAt: created };
}

// Polling has no write side effects. Edits carry the revision visible when the editor opened.

export function createCodexNativeQueueControl(api: AgentHostApi, sessionId: string, nativeSessionId: string, sourceId?: string) {
  const resolveReader = () => sourceId === 'antigravity' || sourceId === 'claude-code'
    ? api.observedNativeQueueStatus
    : (api.observedCodexNativeQueueStatus ?? api.observedNativeQueueStatus);
  const read = resolveReader();
  const write = sourceId === 'codex' ? api.mutateObservedCodexNativeQueue : undefined;
  const enqueue = sourceId === 'antigravity' ? api.enqueueObservedAntigravity : undefined;
  const remove = sourceId === 'antigravity' ? api.removeObservedAntigravity : undefined;
  let writing = false;
  let consumedCompletion: string | undefined;
  let notice: CodexNativeQueueView['notice'];
  let removalNotice: CodexNativeQueueView['antigravityRemovalNotice'];
  let view: CodexNativeQueueView = { phase: read ? 'loading' : 'unsupported', refreshing: false };
  let active = false, disabled = false, visible = true, epoch = 0, reading = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const update = (next: CodexNativeQueueView) => { view = next; listeners.forEach(listener => listener()); };
  function invalidate() { ++epoch; reading = false; clearInterval(timer); timer = undefined; }
  function idlePhase(): CodexNativeQueueView['phase'] { return disabled ? 'paused' : read ? 'loading' : 'unsupported'; }
  function canRemoveAntigravity() {
    return !!remove && api.removeObservedAntigravity === remove && !!read && resolveReader() === read;
  }
  function matchesRemoval(review: AntigravityRemovalReview, status?: ObservedCodexNativeQueueStatus) {
    if (status?.state !== 'ready' || status.queueUnavailable || status.truncated || status.threadId !== nativeSessionId || status.sessionId !== sessionId) return false;
    return status.items.some(item => item.id === review.itemId && item.antigravityRemoval?.revision
      && item.antigravityRemoval.revision === review.revision && item.text === review.text);
  }
  const removalNoticeView = () => removalNotice ? { antigravityRemovalNotice: removalNotice } : {};
  function schedule() {
    clearInterval(timer); timer = undefined;
    if (active && !disabled && visible && read) {
      // A source may connect after Observe was opened. Back off while no owner is present.
      timer = setInterval(() => { void refresh(); }, view.phase === 'unsupported' ? 60_000 : CODEX_NATIVE_QUEUE_POLL_MS);
    }
  }
  async function refresh(manual = false) {
    if (!active || disabled || !visible || !read || reading || writing) return;
    if (resolveReader() !== read) {
      invalidate(); update({ phase: 'unavailable', refreshing: false }); return;
    }
    const generation = ++epoch; reading = true;
    update({ ...view, refreshing: true });
    try {
      const status = await read.call(api, sessionId);
      if (!active || disabled || !visible || epoch !== generation) return;
      if (resolveReader() !== read) {
        invalidate(); update({ phase: 'unavailable', refreshing: false }); return;
      }
      const safe = validateCodexNativeQueue(status, sessionId, nativeSessionId, sourceId);
      if (manual && safe.state === 'ready' && safe.threadId === nativeSessionId && !safe.queueUnavailable && !safe.truncated
        && removalNotice !== 'confirmed') removalNotice = undefined;
      // A read can show the same goal is complete even when the write reply was lost.
      // Never attribute the change to our request or treat the queue as confirmed.
      const previous = view.status?.goal;
      const observed = safe.state === 'ready' && safe.threadId === nativeSessionId && safe.goal?.status === 'complete'
        && !safe.goal.truncated && !!previous?.codexCreatedAt && safe.goal.codexCreatedAt === previous.codexCreatedAt
        && safe.goal.objective === previous.objective;
      if (notice === 'uncertain' && consumedCompletion && consumedCompletion === view.status?.revision
        && observed && safe.revision && safe.revision !== consumedCompletion) notice = 'observedComplete';
      if (notice === 'observedComplete' && !observed) notice = undefined;
      const review = view.antigravityRemoval;
      const current = review && canRemoveAntigravity() && matchesRemoval(review, safe) ? review : undefined;
      if (review && !current && safe.state === 'ready') removalNotice = 'changed';
      update({ phase: safe.state, status: safe, refreshing: false, ...(notice ? { notice } : {}),
        ...removalNoticeView(), ...(current ? { antigravityRemoval: current } : {}) });
      schedule();
    } catch {
      if (active && epoch === generation) update({ phase: 'unavailable', refreshing: false, ...removalNoticeView() });
    } finally { if (epoch === generation) reading = false; }
  }
  return {
    hasCapability: !!read,
    canMutate: !!write,
    get canRemoveAntigravity() { return canRemoveAntigravity(); },
    reviewAntigravityRemoval(review: AntigravityRemovalReview) {
      if (!active || disabled || !visible || writing || reading || !canRemoveAntigravity() || view.antigravityRemoval
        || (removalNotice && removalNotice !== 'confirmed') || !matchesRemoval(review, view.status)) return false;
      removalNotice = undefined;
      update({ ...view, antigravityRemoval: { ...review }, antigravityRemovalNotice: undefined });
      return true;
    },
    cancelAntigravityRemoval() {
      if (view.antigravityRemoval) update({ ...view, antigravityRemoval: undefined });
    },
    async removeAntigravity() {
      const review = view.antigravityRemoval;
      if (!active || disabled || !visible || writing || reading || !remove || !canRemoveAntigravity() || !review
        || !matchesRemoval(review, view.status) || typeof globalThis.crypto?.randomUUID !== 'function') return;
      const { revision, itemId } = review;
      const operationId = crypto.randomUUID();
      invalidate();
      const ticket = epoch;
      writing = true;
      update({ ...view, antigravityRemoval: undefined, antigravityRemoving: true, writing: true, refreshing: false });
      let outcome: NonNullable<CodexNativeQueueView['antigravityRemovalNotice']> = 'unknown';
      try {
        const receipt = await remove.call(api, sessionId, { operationId, revision, itemId });
        if (receipt?.sessionId === sessionId && receipt.threadId === nativeSessionId && receipt.operationId === operationId
          && (receipt.outcome === 'confirmed' || receipt.outcome === 'changed')) outcome = receipt.outcome;
      } catch {
        // An interrupted request may already have reached the original queue.
      } finally {
        writing = false;
        if (active) {
          removalNotice = ticket === epoch && canRemoveAntigravity() ? outcome : 'unknown';
          if (!disabled && visible) {
            update({ phase: idlePhase(), refreshing: false, ...removalNoticeView() });
            schedule();
            void refresh();
          }
        }
      }
    },
    get canEnqueueAntigravity() { return !!enqueue && api.enqueueObservedAntigravity === enqueue; },
    async enqueueAntigravity(revision: string, model: string, text: string): Promise<'accepted' | 'failed' | 'unknown'> {
      const grant = view.status?.antigravityEnqueue;
      if (!active || disabled || !visible || writing || view.antigravityRemoval || !enqueue || api.enqueueObservedAntigravity !== enqueue
        || resolveReader() !== read || view.phase !== 'ready' || grant?.revision !== revision || grant.model !== model
        || !validAntigravityQueueText(text) || typeof globalThis.crypto?.randomUUID !== 'function') return 'failed';
      const operationId = crypto.randomUUID();
      invalidate();
      writing = true;
      update({ ...view, writing: true, refreshing: false });
      try {
        const receipt = await enqueue.call(api, sessionId, { revision, text, operationId });
        if (receipt?.sessionId !== sessionId || receipt.threadId !== nativeSessionId || receipt.operationId !== operationId) return 'unknown';
        if (receipt.outcome === 'confirmed') return 'accepted';
        return receipt.outcome === 'changed' ? 'failed' : 'unknown';
      } catch {
        return 'unknown';
      } finally {
        writing = false;
        if (active && visible && !disabled) {
          // Require a fresh source read before enabling another submission.
          update({ phase: idlePhase(), refreshing: false });
          schedule();
          void refresh();
        }
      }
    },
    async mutate(input: ObservedCodexNativeQueueMutation): Promise<boolean> {
      if (!active || disabled || !visible || writing || !write || api.mutateObservedCodexNativeQueue !== write
        || resolveReader() !== read || !view.status?.writeEnabled || view.phase !== 'ready') return false;
      const before = view.status;
      const completion = input.action === 'completeGoal' ? codexGoalCompletion(before) : undefined;
      if (completion && completion.revision === consumedCompletion) return false;
      if (before.revision !== input.revision || (input.action === 'add' && !before.addEnabled)
        || (input.action === 'completeGoal' && (!completion || completion.objective !== input.objective
          || completion.codexCreatedAt !== input.codexCreatedAt))) {
        notice = 'changed'; update({ ...view, notice }); return false;
      }
      invalidate();
      const ticket = epoch;
      writing = true;
      notice = undefined;
      update({ ...view, notice, writing: true, refreshing: false });
      try {
        if (completion) consumedCompletion = completion.revision;
        const result = await write.call(api, sessionId, completion ?? input);
        if (!active || disabled || !visible || ticket !== epoch || api.mutateObservedCodexNativeQueue !== write) return false;
        const safe = validateCodexNativeQueue(result, sessionId, nativeSessionId, sourceId);
        if (safe.state !== 'ready' || safe.threadId !== nativeSessionId || resolveReader() !== read) throw new Error('No verified result');
        if (completion && (!safe.writeEnabled || !safe.revision || safe.revision === before.revision
          || safe.goal?.status !== 'complete' || safe.goal.truncated || safe.goal.codexCreatedAt !== completion.codexCreatedAt
          || safe.goal.objective !== completion.objective || safe.truncated || safe.queueUnavailable
          || JSON.stringify(safe.items) !== JSON.stringify(before.items))) throw new Error('Unconfirmed goal completion');
        notice = 'saved';
        update({ phase: safe.state, status: safe, refreshing: false, notice });
        return true;
      } catch {
        if (active && ticket === epoch) {
          notice = 'uncertain';
          update({ ...view, writing: false, notice });
        }
        return false;
      } finally {
        writing = false;
        if (active && visible && !disabled) {
          schedule();
          if (ticket !== epoch || notice === 'uncertain') void refresh();
        }
      }
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => view,
    start() {
      active = true; schedule(); void refresh();
      return () => { active = false; invalidate(); update({ phase: idlePhase(), refreshing: false }); };
    },
    refresh: () => refresh(true),
    refreshAfterTeamWrite() {
      // Discard a poll started before the Team write. Only an explicit manual
      // refresh may dismiss an unresolved native removal notice.
      if (!active || disabled || !visible || !read || writing) return;
      invalidate(); schedule(); return refresh();
    },
    setDisabled(next: boolean) {
      if (disabled === next) return;
      disabled = next; invalidate(); update({ phase: idlePhase(), refreshing: false }); schedule(); void refresh();
    },
    setVisible(next: boolean) {
      if (visible === next) return;
      visible = next; invalidate(); update({ phase: idlePhase(), refreshing: false }); schedule(); void refresh();
    },
  };
}
export type CodexNativeQueueControl = ReturnType<typeof createCodexNativeQueueControl>;
