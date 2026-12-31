import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  validTeamFeedSource,
  type AgentHostApi,
  type ObserveTeamRequest,
  type ObserveTeamSnapshot,
  type TeamFeedSource,
  type TeamTarget,
  type TeamThreadEntry,
} from '@extalia/platform';
import type { Messages } from '../i18n';
import './SupervisorThread.css';

export type SupervisorThreadState =
  | { kind: 'loading' }
  | { kind: 'unsupported' }
  | { kind: 'unauthorized' }
  | { kind: 'error' }
  | { kind: 'ready'; entries: TeamThreadEntry[]; paused: boolean; queuedCount: number };

const POLL_INTERVAL_MS = 2500;
const BOTTOM_THRESHOLD_PX = 48;

const VALID_STATUSES = new Set<TeamThreadEntry['status']>([
  'queued',
  'running',
  'paused',
  'completed',
  'failed',
  'stopped',
  'interrupted',
]);

const VALID_LINKED = new Set<NonNullable<TeamThreadEntry['linked']>>(['goal', 'prompt']);
const PAUSED_GOAL_STATES = new Set<NonNullable<TeamThreadEntry['sourceState']>>([
  'paused',
  'usageLimited',
  'budgetLimited',
]);
const INTERRUPTED_GOAL_STATES = new Set<NonNullable<TeamThreadEntry['sourceState']>>([
  'changed',
  'complete',
  'blocked',
  'cancelled',
]);

export function conversationKey(conversation: TeamFeedSource): string {
  return `${conversation.sourceId}\0${conversation.sessionId}\0${conversation.threadId}`;
}

export function sameConversation(a: unknown, b: TeamFeedSource): a is TeamFeedSource {
  return validTeamFeedSource(a)
    && a.sourceId === b.sourceId
    && a.sessionId === b.sessionId
    && a.threadId === b.threadId;
}

function isValidTarget(input: unknown): input is TeamTarget {
  if (!input || typeof input !== 'object') return false;
  const target = input as Partial<TeamTarget>;
  return typeof target.id === 'string' && target.id.length > 0
    && typeof target.model === 'string' && target.model.length > 0;
}

export function isValidThreadEntry(input: unknown): input is TeamThreadEntry {
  if (!input || typeof input !== 'object') return false;
  const entry = input as Partial<TeamThreadEntry>;
  if (typeof entry.id !== 'string' || !entry.id.length) return false;
  if (typeof entry.goal !== 'string') return false;
  if (!isValidTarget(entry.supervisor)) return false;
  if (typeof entry.status !== 'string' || !VALID_STATUSES.has(entry.status as TeamThreadEntry['status'])) return false;
  if (entry.position !== undefined && (!Number.isSafeInteger(entry.position) || entry.position < 1)) return false;
  if (entry.review !== undefined && entry.review !== true) return false;
  if (entry.worker !== undefined && !isValidTarget(entry.worker)) return false;
  if (entry.answer !== undefined && typeof entry.answer !== 'string') return false;
  if (entry.linked !== undefined && !VALID_LINKED.has(entry.linked)) return false;
  if (entry.sourceState !== undefined) {
    if (entry.linked === 'goal') {
      if (entry.status === 'paused') {
        if (!PAUSED_GOAL_STATES.has(entry.sourceState)) return false;
      } else if (entry.status === 'interrupted') {
        if (!INTERRUPTED_GOAL_STATES.has(entry.sourceState)) return false;
      } else {
        return false;
      }
    } else if (entry.linked === 'prompt') {
      if (entry.status !== 'interrupted' || entry.sourceState !== 'changed') return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Bound composer entries come oldest-first, then queued items in ascending 1-based queue position.
 */
export function normalizeThreadEntries(entries: readonly TeamThreadEntry[]): TeamThreadEntry[] {
  const nonQueued: TeamThreadEntry[] = [];
  const queued: TeamThreadEntry[] = [];
  for (const entry of entries) {
    if (entry.status === 'queued') queued.push(entry);
    else nonQueued.push(entry);
  }
  queued.sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER));
  return [...nonQueued, ...queued];
}

export function parseSupervisorThreadSnapshot(
  raw: unknown,
  workspaceId: string,
  conversation: TeamFeedSource,
): SupervisorThreadState {
  if (!raw || typeof raw !== 'object') return { kind: 'error' };
  const snapshot = raw as ObserveTeamSnapshot;
  if (snapshot.workspaceId !== workspaceId) {
    return { kind: 'error' };
  }
  if (snapshot.supervisorThreads !== true) {
    return { kind: 'unsupported' };
  }
  const thread = snapshot.supervisorThread;
  if (!thread || typeof thread !== 'object') return { kind: 'error' };
  if (!sameConversation(thread.conversation, conversation)) return { kind: 'error' };
  if (!Array.isArray(thread.entries) || !thread.entries.every(isValidThreadEntry)) {
    return { kind: 'error' };
  }
  const entries = normalizeThreadEntries(thread.entries);
  const queuedCount = entries.reduce((count, item) => count + (item.status === 'queued' ? 1 : 0), 0);
  return {
    kind: 'ready',
    entries,
    paused: snapshot.activity?.paused === true,
    queuedCount,
  };
}

function sameTarget(a: TeamTarget | undefined, b: TeamTarget | undefined): boolean {
  return a?.id === b?.id && a?.model === b?.model;
}

export function sameThreadState(a: SupervisorThreadState, b: SupervisorThreadState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== 'ready' || b.kind !== 'ready') return true;
  if (a.paused !== b.paused || a.queuedCount !== b.queuedCount || a.entries.length !== b.entries.length) {
    return false;
  }
  for (let i = 0; i < a.entries.length; i += 1) {
    const left = a.entries[i]!;
    const right = b.entries[i]!;
    if (left.id !== right.id
      || left.goal !== right.goal
      || left.status !== right.status
      || left.position !== right.position
      || left.review !== right.review
      || left.linked !== right.linked
      || left.sourceState !== right.sourceState
      || left.answer !== right.answer
      || !sameTarget(left.supervisor, right.supervisor)
      || !sameTarget(left.worker, right.worker)) {
      return false;
    }
  }
  return true;
}

export function isUnauthorizedError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
    if (record.status === 401 || record.status === 403 || record.statusCode === 401 || record.statusCode === 403) {
      return true;
    }
    const code = typeof record.code === 'string' ? record.code.toLowerCase() : '';
    if (code === 'unauthorized' || code === 'forbidden' || code === 'permission_denied' || code === 'eacces') {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\b(401|403|unauthorized|forbidden|permission denied|not authorized|access denied|conversation unavailable)\b/i.test(message);
}

export function isNearBottom(metrics: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= BOTTOM_THRESHOLD_PX;
}

export function readSupervisorThreadRequest(
  workspaceId: string,
  conversation: TeamFeedSource,
): ObserveTeamRequest {
  return {
    action: 'readSupervisorThread',
    workspaceId,
    conversation: {
      sourceId: conversation.sourceId,
      sessionId: conversation.sessionId,
      threadId: conversation.threadId,
    },
  };
}

export interface SupervisorThreadProps {
  t: Messages;
  agents: AgentHostApi;
  workspaceId: string;
  conversation: TeamFeedSource;
  refreshKey: number;
  teamRevision?: number;
  onInspect: () => void;
}

function formatTarget(target: TeamTarget): string {
  return `${target.id} · ${target.model}`;
}

const SOURCE_STATE_TONE: Record<NonNullable<TeamThreadEntry['sourceState']>, 'warning' | 'danger' | 'complete'> = {
  paused: 'warning',
  usageLimited: 'warning',
  budgetLimited: 'warning',
  changed: 'danger',
  blocked: 'danger',
  cancelled: 'danger',
  complete: 'complete',
};

export function SupervisorThreadEntryRow({
  entry,
  copy,
}: {
  entry: TeamThreadEntry;
  copy: Messages['supervisorThread'];
}) {
  const isQueued = entry.status === 'queued';
  const statusLabel = isQueued && entry.position !== undefined
    ? copy.queuedPosition(entry.position)
    : copy.statuses[entry.status];
  const linkedLabel = entry.linked ? copy.linked[entry.linked] : undefined;
  const sourceStateLabel = entry.sourceState ? copy.sourceStates[entry.sourceState] : undefined;
  const answer = entry.status === 'completed' ? entry.answer : undefined;
  const fallbackText = !answer
    ? entry.status === 'queued'
      ? copy.waitingAnswer
      : entry.status === 'running'
        ? copy.runningAnswer
        : entry.status === 'paused' && !sourceStateLabel
          ? copy.pausedAnswer
          : undefined
    : undefined;
  const promptLabel = linkedLabel ?? copy.userLabel;

  return (
    <li className="supervisor-thread-entry">
      <article className={`supervisor-thread-prompt${entry.linked ? ' is-linked' : ''}`} aria-label={promptLabel}>
        <div className="supervisor-thread-prompt-head">
          {linkedLabel ? (
            <span className="supervisor-thread-pill is-linked">{linkedLabel}</span>
          ) : (
            <span className="supervisor-thread-role">{copy.userLabel}</span>
          )}
        </div>
        <p className="supervisor-thread-text">{entry.goal}</p>
      </article>

      <article
        className={`supervisor-thread-reply${isQueued ? ' is-queued' : ''}`}
        aria-label={copy.supervisorLabel}
      >
        <div className="supervisor-thread-reply-head">
          <span className="supervisor-thread-meta">
            <span className="supervisor-thread-role" style={{ margin: 0 }}>
              {copy.supervisorLabel}
            </span>
            <span aria-hidden="true">·</span>
            <span className="supervisor-thread-target">{formatTarget(entry.supervisor)}</span>
          </span>
          <div className="supervisor-thread-badges">
            <span className={`supervisor-thread-pill is-${entry.status}`}>
              {statusLabel}
            </span>
            {entry.review && (
              <span className="supervisor-thread-pill is-review">
                {copy.reviewBadge}
              </span>
            )}
          </div>
        </div>

        {sourceStateLabel && entry.sourceState && (
          <p className={`supervisor-thread-source-state is-tone-${SOURCE_STATE_TONE[entry.sourceState]}`}>
            {sourceStateLabel}
          </p>
        )}

        {entry.worker && (
          <div className="supervisor-thread-worker">
            <span>{copy.workerLabel}</span>
            <span aria-hidden="true">·</span>
            <span className="supervisor-thread-target">{formatTarget(entry.worker)}</span>
          </div>
        )}

        {answer ? (
          <p className="supervisor-thread-text">{answer}</p>
        ) : fallbackText ? (
          <p className="supervisor-thread-placeholder">{fallbackText}</p>
        ) : null}
      </article>
    </li>
  );
}

export interface ThreadPollerOptions {
  load: () => Promise<unknown>;
  isVisible: () => boolean;
  onResult: (state: SupervisorThreadState) => void;
  workspaceId: string;
  conversation: TeamFeedSource;
  intervalMs?: number;
}

/**
 * Coordinates scoped, non-overlapping reads with late-result discarding and visibility-aware polling.
 */
export function createSupervisorThreadPoller(options: ThreadPollerOptions) {
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  let disposed = false;
  let inFlight = false;
  let pendingRefresh = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const schedule = () => {
    clearTimer();
    if (disposed || !options.isVisible()) return;
    timer = setTimeout(() => {
      timer = undefined;
      void trigger();
    }, intervalMs);
  };

  const trigger = async (): Promise<void> => {
    if (disposed || !options.isVisible()) return;
    if (inFlight) {
      pendingRefresh = true;
      return;
    }
    inFlight = true;
    clearTimer();
    const requestGen = ++generation;
    let nextState: SupervisorThreadState;
    try {
      const raw = await options.load();
      if (disposed || requestGen !== generation) return;
      nextState = parseSupervisorThreadSnapshot(raw, options.workspaceId, options.conversation);
    } catch (error) {
      if (disposed || requestGen !== generation) return;
      nextState = isUnauthorizedError(error) ? { kind: 'unauthorized' } : { kind: 'error' };
    } finally {
      if (requestGen === generation) inFlight = false;
    }
    if (disposed || requestGen !== generation) return;
    options.onResult(nextState);
    if (pendingRefresh && options.isVisible()) {
      pendingRefresh = false;
      void trigger();
      return;
    }
    schedule();
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (!options.isVisible()) {
      clearTimer();
      return;
    }
    if (!inFlight && timer === undefined) {
      void trigger();
    }
  };

  const dispose = () => {
    disposed = true;
    generation += 1;
    pendingRefresh = false;
    clearTimer();
  };

  return { trigger, onVisibilityChange, dispose };
}

export function SupervisorThread({
  t,
  agents,
  workspaceId,
  conversation,
  refreshKey,
  teamRevision,
  onInspect,
}: SupervisorThreadProps) {
  const titleId = useId();
  const copy = t.supervisorThread;
  const scopeKey = `${workspaceId}\0${conversationKey(conversation)}`;

  const [scopedState, setScopedState] = useState<{ scopeKey: string; value: SupervisorThreadState }>(() => ({
    scopeKey,
    value: typeof agents.observeTeam === 'function' ? { kind: 'loading' } : { kind: 'unsupported' },
  }));
  const [scopedPin, setScopedPin] = useState<{ scopeKey: string; pinned: boolean }>({ scopeKey, pinned: true });

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const pollerRef = useRef<ReturnType<typeof createSupervisorThreadPoller> | null>(null);
  const mountedTriggerRef = useRef({ scopeKey, refreshKey, teamRevision });

  const observeTeam = agents.observeTeam;
  const { sourceId, sessionId, threadId } = conversation;

  const state = useMemo<SupervisorThreadState>(() => {
    if (typeof observeTeam !== 'function') return { kind: 'unsupported' };
    return scopedState.scopeKey === scopeKey ? scopedState.value : { kind: 'loading' };
  }, [observeTeam, scopeKey, scopedState]);
  const pinned = scopedPin.scopeKey === scopeKey ? scopedPin.pinned : true;

  const updatePinned = useCallback((value: boolean) => {
    pinnedRef.current = value;
    setScopedPin(prev => (prev.scopeKey === scopeKey && prev.pinned === value ? prev : { scopeKey, pinned: value }));
  }, [scopeKey]);

  // Poll scoped readSupervisorThread while visible with no overlap and late-result discarding.
  useEffect(() => {
    pinnedRef.current = true;
    if (typeof observeTeam !== 'function') {
      pollerRef.current?.dispose();
      pollerRef.current = null;
      return;
    }

    const scopedConversation: TeamFeedSource = { sourceId, sessionId, threadId };
    const poller = createSupervisorThreadPoller({
      workspaceId,
      conversation: scopedConversation,
      load: () => observeTeam(readSupervisorThreadRequest(workspaceId, scopedConversation)),
      isVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
      onResult: next => setScopedState(prev => (
        prev.scopeKey === scopeKey && sameThreadState(prev.value, next)
          ? prev
          : { scopeKey, value: next }
      )),
    });
    pollerRef.current = poller;

    void poller.trigger();

    const handleVisibility = () => poller.onVisibilityChange();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      poller.dispose();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [observeTeam, scopeKey, sourceId, sessionId, threadId, workspaceId]);

  // Refresh without overlapping when refreshKey or teamRevision advances within the same scope.
  useEffect(() => {
    const prev = mountedTriggerRef.current;
    mountedTriggerRef.current = { scopeKey, refreshKey, teamRevision };
    if (prev.scopeKey !== scopeKey) return;
    if (prev.refreshKey === refreshKey && prev.teamRevision === teamRevision) return;
    void pollerRef.current?.trigger();
  }, [scopeKey, refreshKey, teamRevision]);

  // Pin scroll to bottom when already at bottom; preserve reader position otherwise.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const follow = () => {
      if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    };
    follow();
    // A resized inspector or keyboard can shorten the viewport after a reply.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [state, scopeKey]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    updatePinned(isNearBottom(el));
  }, [updatePinned]);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    updatePinned(true);
    if (el) el.scrollTop = el.scrollHeight;
  }, [updatePinned]);

  const handleRetry = useCallback(() => {
    void pollerRef.current?.trigger();
  }, []);

  const ready = state.kind === 'ready' ? state : undefined;

  return (
    <section className="supervisor-thread" aria-labelledby={titleId}>
      <header className="supervisor-thread-header">
        <div className="supervisor-thread-heading-group">
          <h3 id={titleId} className="supervisor-thread-title">{copy.title}</h3>
          {ready && (ready.paused || ready.queuedCount > 0) && (
            <div className="supervisor-thread-pills">
              {ready.paused && (
                <span className="supervisor-thread-pill is-paused">{copy.queuePaused}</span>
              )}
              {ready.queuedCount > 0 && (
                <span className="supervisor-thread-pill">{copy.queuedCount(ready.queuedCount)}</span>
              )}
            </div>
          )}
        </div>
        <button type="button" className="supervisor-thread-btn" onClick={onInspect}>
          {copy.inspectTeam}
        </button>
      </header>

      <p className="supervisor-thread-note">{copy.separateHistory}</p>

      {state.kind === 'loading' && (
        <div className="supervisor-thread-state" role="status" aria-live="polite">
          <p>{copy.loading}</p>
        </div>
      )}

      {state.kind === 'unsupported' && (
        <div className="supervisor-thread-state" role="status">
          <p>{copy.unsupported}</p>
        </div>
      )}

      {state.kind === 'unauthorized' && (
        <div className="supervisor-thread-state is-error" role="alert">
          <p>{copy.unauthorized}</p>
          <button type="button" className="supervisor-thread-btn" onClick={handleRetry}>
            {copy.retry}
          </button>
        </div>
      )}

      {state.kind === 'error' && (
        <div className="supervisor-thread-state is-error" role="alert">
          <p>{copy.error}</p>
          <button type="button" className="supervisor-thread-btn" onClick={handleRetry}>
            {copy.retry}
          </button>
        </div>
      )}

      {ready && ready.entries.length === 0 && (
        <div className="supervisor-thread-state" role="status">
          <p>{copy.empty}</p>
        </div>
      )}

      {ready && ready.entries.length > 0 && (
        <div className="supervisor-thread-viewport-wrap">
          <div
            ref={scrollRef}
            className="supervisor-thread-scroll"
            onScroll={handleScroll}
          >
            <ol
              className="supervisor-thread-list"
              role="log"
              aria-live="polite"
              aria-relevant="additions text"
              aria-label={copy.logLabel}
            >
              {ready.entries.map(entry => (
                <SupervisorThreadEntryRow key={entry.id} entry={entry} copy={copy} />
              ))}
            </ol>
          </div>

          {!pinned && (
            <button
              type="button"
              className="supervisor-thread-btn supervisor-thread-jump"
              onClick={jumpToLatest}
            >
              {copy.jumpToLatest}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
