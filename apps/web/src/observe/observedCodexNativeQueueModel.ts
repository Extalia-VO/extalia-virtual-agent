import type { AgentHostApi, ObservedCodexNativeQueueMutation, ObservedCodexNativeQueueStatus } from '@extalia/platform';
import { safeQueueThumbnail } from '@extalia/core';

export const CODEX_NATIVE_QUEUE_POLL_MS = 5000;
export const CODEX_NATIVE_QUEUE_LIMITS = { items: 50, text: 16000, bytes: 256 * 1024 } as const;
export interface CodexNativeQueueView {
  phase: 'loading' | 'ready' | 'unavailable' | 'unsupported' | 'private' | 'paused';
  status?: ObservedCodexNativeQueueStatus;
  refreshing: boolean;
  writing?: boolean;
  notice?: 'changed' | 'uncertain' | 'saved';
}

/** Treat host responses as untrusted display data, including older or mismatched hosts. */
export function validateCodexNativeQueue(value: ObservedCodexNativeQueueStatus, sessionId: string, nativeSessionId: string): ObservedCodexNativeQueueStatus {
  if (!value || value.sessionId !== sessionId || sessionId.length > 256 || !['ready', 'unavailable', 'unsupported', 'private'].includes(value.state)
    || value.threadId !== undefined && (typeof value.threadId !== 'string' || value.threadId.length > 256 || value.threadId !== nativeSessionId)
    || value.truncated !== undefined && typeof value.truncated !== 'boolean') throw new Error('Invalid source queue');
  // Privacy and availability always win over any item body included by a peer.
  if (value.state !== 'ready') return { sessionId, state: value.state, items: [] };
  if (!Array.isArray(value.items) || value.observedAt !== undefined && (typeof value.observedAt !== 'string'
    || value.observedAt.length > 64 || !Number.isFinite(Date.parse(value.observedAt)))) throw new Error('Invalid source queue');
  const goal = value.goal;
  if (goal != null && (typeof goal.objective !== 'string' || !goal.objective.trim() || goal.objective.length > 16000
    || !['active', 'paused', 'complete', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status)
    || goal.truncated !== undefined && typeof goal.truncated !== 'boolean')) throw new Error('Invalid source goal');
  const revision = value.threadId === nativeSessionId && value.writeEnabled === true && typeof value.revision === 'string'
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
  for (const item of value.items.slice(0, CODEX_NATIVE_QUEUE_LIMITS.items)) {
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
    items.push({ id: item.id, text, nonTextItems: item.nonTextItems,
      ...(revision && item.editable === true && !itemTruncated && !item.nonTextItems ? { editable: true } : {}), ...(attachments?.length ? { attachments } : {}), ...(itemTruncated ? { truncated: true } : {}) });
    if (remaining <= 0) { truncated ||= items.length < value.items.length; break; }
  }
  truncated ||= value.items.length > items.length;
  return { ...header, items, ...(truncated ? { truncated: true } : {}),
    ...(goal === null ? { goal: null } : goal ? { goal: { objective: goal.objective, status: goal.status, ...(goal.truncated ? { truncated: true } : {}) } } : {}),
    ...(revision ? { revision, writeEnabled: true, ...(value.addEnabled === true ? { addEnabled: true } : {}), ...(!truncated && value.reorderEnabled === true && items.every(item => item.editable)
      ? { reorderEnabled: true } : {}) } : {}) };
}

// Polling has no write side effects. Edits carry the revision visible when the editor opened.

export function createCodexNativeQueueControl(api: AgentHostApi, sessionId: string, nativeSessionId: string, sourceId?: string) {
  const resolveReader = () => sourceId === 'antigravity' || sourceId === 'claude-code'
    ? api.observedNativeQueueStatus
    : (api.observedCodexNativeQueueStatus ?? api.observedNativeQueueStatus);
  const read = resolveReader();
  const write = sourceId === 'codex' ? api.mutateObservedCodexNativeQueue : undefined;
  let writing = false;
  let notice: CodexNativeQueueView['notice'];
  let view: CodexNativeQueueView = { phase: read ? 'loading' : 'unsupported', refreshing: false };
  let active = false, disabled = false, visible = true, epoch = 0, reading = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const update = (next: CodexNativeQueueView) => { view = next; listeners.forEach(listener => listener()); };
  function invalidate() { ++epoch; reading = false; clearInterval(timer); timer = undefined; }
  function idlePhase(): CodexNativeQueueView['phase'] { return disabled ? 'paused' : read ? 'loading' : 'unsupported'; }
  function schedule() {
    clearInterval(timer); timer = undefined;
    if (active && !disabled && visible && read && view.phase !== 'unsupported') timer = setInterval(() => { void refresh(); }, CODEX_NATIVE_QUEUE_POLL_MS);
  }
  async function refresh() {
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
      const safe = validateCodexNativeQueue(status, sessionId, nativeSessionId);
      update({ phase: safe.state, status: safe, refreshing: false, ...(notice ? { notice } : {}) });
      schedule();
    } catch {
      if (active && epoch === generation) update({ phase: 'unavailable', refreshing: false });
    } finally { if (epoch === generation) reading = false; }
  }
  return {
    hasCapability: !!read,
    canMutate: !!write,
    async mutate(input: ObservedCodexNativeQueueMutation): Promise<boolean> {
      if (!active || disabled || !visible || writing || !write || api.mutateObservedCodexNativeQueue !== write
        || resolveReader() !== read || !view.status?.writeEnabled || view.phase !== 'ready') return false;
      if (view.status.revision !== input.revision || (input.action === 'add' && !view.status.addEnabled)) {
        notice = 'changed'; update({ ...view, notice }); return false;
      }
      invalidate();
      const ticket = epoch;
      writing = true;
      notice = undefined;
      update({ ...view, notice, writing: true, refreshing: false });
      try {
        const result = await write.call(api, sessionId, input);
        if (!active || disabled || !visible || ticket !== epoch || api.mutateObservedCodexNativeQueue !== write) return false;
        const safe = validateCodexNativeQueue(result, sessionId, nativeSessionId);
        if (safe.state !== 'ready') throw new Error('No verified result');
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
    refresh,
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
