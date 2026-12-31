import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentHostApi, TeamFeedSource, TeamThreadEntry } from '@extalia/platform';
import { MESSAGES } from '../src/i18n';
import {
  SupervisorThread,
  SupervisorThreadEntryRow,
  createSupervisorThreadPoller,
  isNearBottom,
  isUnauthorizedError,
  isValidThreadEntry,
  normalizeThreadEntries,
  parseSupervisorThreadSnapshot,
  readSupervisorThreadRequest,
  sameConversation,
  sameThreadState,
  type SupervisorThreadState,
} from '../src/observe/SupervisorThread';

const conversation: TeamFeedSource = {
  sourceId: 'codex',
  sessionId: 'session-a',
  threadId: 'thread-a',
};

const otherConversation: TeamFeedSource = {
  sourceId: 'codex',
  sessionId: 'session-b',
  threadId: 'thread-b',
};

const supervisor = { id: 'codex', model: 'gpt-5' };
const worker = { id: 'claude-code', model: 'sonnet' };

function makeEntry(overrides: Partial<TeamThreadEntry> = {}): TeamThreadEntry {
  return {
    id: 'entry-1',
    goal: 'Check the build output',
    supervisor,
    status: 'completed',
    answer: 'Build succeeded cleanly.',
    ...overrides,
  };
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: 'ws-1',
    revision: 3,
    supervisor: null,
    workers: [],
    runtimes: [],
    runs: [],
    supervisorThreads: true as const,
    activity: { queued: 1, paused: false },
    supervisorThread: {
      conversation,
      entries: [makeEntry()],
    },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SupervisorThread helpers', () => {
  it('builds a scoped readSupervisorThread request', () => {
    expect(readSupervisorThreadRequest('ws-1', conversation)).toEqual({
      action: 'readSupervisorThread',
      workspaceId: 'ws-1',
      conversation: {
        sourceId: 'codex',
        sessionId: 'session-a',
        threadId: 'thread-a',
      },
    });
  });

  it('checks exact conversation identity', () => {
    expect(sameConversation({ ...conversation }, conversation)).toBe(true);
    expect(sameConversation({ ...conversation, threadId: 'thread-other' }, conversation)).toBe(false);
    expect(sameConversation({ ...conversation, sessionId: 'session-other' }, conversation)).toBe(false);
    expect(sameConversation({ ...conversation, sourceId: 'claude-code' }, conversation)).toBe(false);
    expect(sameConversation({ ...conversation, extra: true }, conversation)).toBe(false);
    expect(sameConversation(null, conversation)).toBe(false);
  });

  it('validates thread entries strictly', () => {
    expect(isValidThreadEntry(makeEntry())).toBe(true);
    expect(isValidThreadEntry(makeEntry({ status: 'queued', position: 1, review: true, worker }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ status: 'queued', position: 0 }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ status: 'queued', position: 1.5 }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ review: false as unknown as true }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ status: 'unknown' as TeamThreadEntry['status'] }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ id: '' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ worker: { id: '', model: 'sonnet' } }))).toBe(false);

    // Valid linked and sourceState combinations
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'queued', position: 1 }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'prompt', status: 'queued', position: 2, review: true }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'paused', sourceState: 'paused' }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'paused', sourceState: 'usageLimited' }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'paused', sourceState: 'budgetLimited' }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'interrupted', sourceState: 'changed' }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'interrupted', sourceState: 'complete' }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'interrupted', sourceState: 'blocked' }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'interrupted', sourceState: 'cancelled' }))).toBe(true);
    expect(isValidThreadEntry(makeEntry({ linked: 'prompt', status: 'interrupted', sourceState: 'changed' }))).toBe(true);

    // Invalid linked and sourceState combinations (fail closed)
    expect(isValidThreadEntry(makeEntry({ linked: 'other' as TeamThreadEntry['linked'] }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ status: 'paused', sourceState: 'paused' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'completed', sourceState: 'complete' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'paused', sourceState: 'changed' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'paused', sourceState: 'complete' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'interrupted', sourceState: 'paused' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'goal', status: 'interrupted', sourceState: 'usageLimited' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'prompt', status: 'paused', sourceState: 'paused' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'prompt', status: 'interrupted', sourceState: 'complete' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'prompt', status: 'interrupted', sourceState: 'blocked' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'prompt', status: 'interrupted', sourceState: 'cancelled' }))).toBe(false);
    expect(isValidThreadEntry(makeEntry({ linked: 'prompt', status: 'completed', sourceState: 'changed' }))).toBe(false);
  });

  it('orders non-queued entries oldest-first and queued entries by ascending 1-based position', () => {
    const entries = [
      makeEntry({ id: 'run-1', status: 'completed' }),
      makeEntry({ id: 'q-3', status: 'queued', position: 3 }),
      makeEntry({ id: 'run-2', status: 'running' }),
      makeEntry({ id: 'q-1', status: 'queued', position: 1 }),
      makeEntry({ id: 'q-2', status: 'queued', position: 2 }),
    ];
    expect(normalizeThreadEntries(entries).map(item => item.id)).toEqual([
      'run-1',
      'run-2',
      'q-1',
      'q-2',
      'q-3',
    ]);
  });

  it('parses valid snapshots, checks capability, workspace, conversation identity, and paused state', () => {
    const parsed = parseSupervisorThreadSnapshot(
      makeSnapshot({
        activity: { queued: 2, paused: true },
        supervisorThread: {
          conversation,
          entries: [
            makeEntry({ id: 'run-1', status: 'completed' }),
            makeEntry({ id: 'q-2', status: 'queued', position: 2 }),
            makeEntry({ id: 'q-1', status: 'queued', position: 1, review: true }),
          ],
        },
      }),
      'ws-1',
      conversation,
    );
    expect(parsed).toEqual({
      kind: 'ready',
      paused: true,
      queuedCount: 2,
      entries: [
        makeEntry({ id: 'run-1', status: 'completed' }),
        makeEntry({ id: 'q-1', status: 'queued', position: 1, review: true }),
        makeEntry({ id: 'q-2', status: 'queued', position: 2 }),
      ],
    });

    expect(parseSupervisorThreadSnapshot(makeSnapshot({ supervisorThreads: undefined }), 'ws-1', conversation))
      .toEqual({ kind: 'unsupported' });
    expect(parseSupervisorThreadSnapshot(makeSnapshot({ workspaceId: undefined }), 'ws-1', conversation))
      .toEqual({ kind: 'error' });
    expect(parseSupervisorThreadSnapshot(makeSnapshot({ workspaceId: 'ws-other' }), 'ws-1', conversation))
      .toEqual({ kind: 'error' });
    expect(parseSupervisorThreadSnapshot(
      makeSnapshot({ supervisorThread: { conversation: otherConversation, entries: [] } }),
      'ws-1',
      conversation,
    )).toEqual({ kind: 'error' });
    expect(parseSupervisorThreadSnapshot(
      makeSnapshot({ supervisorThread: { conversation, entries: [{ bad: true }] } }),
      'ws-1',
      conversation,
    )).toEqual({ kind: 'error' });
  });

  it('classifies unauthorized errors and bottom scroll threshold', () => {
    expect(isUnauthorizedError({ status: 401 })).toBe(true);
    expect(isUnauthorizedError({ statusCode: 403 })).toBe(true);
    expect(isUnauthorizedError({ code: 'FORBIDDEN' })).toBe(true);
    expect(isUnauthorizedError(new Error('Unauthorized workspace access'))).toBe(true);
    expect(isUnauthorizedError(new Error('Conversation unavailable'))).toBe(true);
    expect(isUnauthorizedError(new Error('Network timeout'))).toBe(false);

    expect(sameThreadState(
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry()] },
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry()] },
    )).toBe(true);
    expect(sameThreadState(
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry()] },
      { kind: 'ready', paused: true, queuedCount: 0, entries: [makeEntry()] },
    )).toBe(false);
    expect(sameThreadState(
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry({ status: 'running' })] },
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry({ status: 'completed' })] },
    )).toBe(false);
    expect(sameThreadState(
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry({ linked: 'prompt' })] },
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry({ linked: 'goal' })] },
    )).toBe(false);
    expect(sameThreadState(
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry({ linked: 'goal', status: 'paused', sourceState: 'paused' })] },
      { kind: 'ready', paused: false, queuedCount: 0, entries: [makeEntry({ linked: 'goal', status: 'paused', sourceState: 'usageLimited' })] },
    )).toBe(false);

    expect(isNearBottom({ scrollHeight: 500, scrollTop: 300, clientHeight: 200 })).toBe(true);
    expect(isNearBottom({ scrollHeight: 500, scrollTop: 260, clientHeight: 200 })).toBe(true);
    expect(isNearBottom({ scrollHeight: 500, scrollTop: 200, clientHeight: 200 })).toBe(false);
  });
});

describe('createSupervisorThreadPoller', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prevents overlapping requests and runs one follow-up refresh requested mid-flight', async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const load = vi.fn<() => Promise<unknown>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const results: SupervisorThreadState[] = [];

    const poller = createSupervisorThreadPoller({
      load,
      isVisible: () => true,
      onResult: state => results.push(state),
      workspaceId: 'ws-1',
      conversation,
      intervalMs: 1000,
    });

    const p1 = poller.trigger();
    const p2 = poller.trigger();
    expect(load).toHaveBeenCalledTimes(1);

    first.resolve(makeSnapshot());
    await p1;
    await p2;
    await Promise.resolve();

    expect(load).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(1);
    expect(results[0]?.kind).toBe('ready');

    second.resolve(makeSnapshot({ supervisorThread: { conversation, entries: [] } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(results).toHaveLength(2);
    poller.dispose();
  });

  it('discards late responses after dispose', async () => {
    const pending = deferred<unknown>();
    const onResult = vi.fn();
    const poller = createSupervisorThreadPoller({
      load: () => pending.promise,
      isVisible: () => true,
      onResult,
      workspaceId: 'ws-1',
      conversation,
    });

    const promise = poller.trigger();
    poller.dispose();
    pending.resolve(makeSnapshot());
    await promise;
    expect(onResult).not.toHaveBeenCalled();
  });

  it('pauses polling while hidden and resumes immediately when visible', async () => {
    let visible = false;
    const load = vi.fn<() => Promise<unknown>>().mockResolvedValue(makeSnapshot());
    const results: SupervisorThreadState[] = [];
    const poller = createSupervisorThreadPoller({
      load,
      isVisible: () => visible,
      onResult: state => results.push(state),
      workspaceId: 'ws-1',
      conversation,
      intervalMs: 500,
    });

    await poller.trigger();
    await vi.advanceTimersByTimeAsync(2000);
    expect(load).not.toHaveBeenCalled();

    visible = true;
    poller.onVisibilityChange();
    await Promise.resolve();
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);

    visible = false;
    poller.onVisibilityChange();
    await vi.advanceTimersByTimeAsync(2000);
    expect(load).toHaveBeenCalledTimes(1);
    poller.dispose();
  });

  it('emits unauthorized/error to clear stale state on failure or conversation mismatch', async () => {
    const load = vi.fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(makeSnapshot())
      .mockRejectedValueOnce(Object.assign(new Error('403 Forbidden'), { status: 403 }))
      .mockResolvedValueOnce(makeSnapshot({
        supervisorThread: { conversation: otherConversation, entries: [makeEntry({ id: 'wrong' })] },
      }));
    const results: SupervisorThreadState[] = [];
    const poller = createSupervisorThreadPoller({
      load,
      isVisible: () => true,
      onResult: state => results.push(state),
      workspaceId: 'ws-1',
      conversation,
      intervalMs: 1000,
    });

    await poller.trigger();
    await poller.trigger();
    await poller.trigger();

    expect(results.map(item => item.kind)).toEqual(['ready', 'unauthorized', 'error']);
    poller.dispose();
  });
});

describe('SupervisorThread component & copy', () => {
  it('renders loading state when observeTeam is available and unsupported state otherwise', () => {
    const withTeam = { observeTeam: vi.fn() } as unknown as AgentHostApi;
    const withoutTeam = {} as AgentHostApi;

    const loadingHtml = renderToStaticMarkup(createElement(SupervisorThread, {
      t: MESSAGES.en,
      agents: withTeam,
      workspaceId: 'ws-1',
      conversation,
      refreshKey: 0,
      teamRevision: 1,
      onInspect: () => {},
    }));
    expect(loadingHtml).toContain(MESSAGES.en.supervisorThread.title);
    expect(loadingHtml).toContain(MESSAGES.en.supervisorThread.inspectTeam);
    expect(loadingHtml).toContain(MESSAGES.en.supervisorThread.separateHistory);
    expect(loadingHtml).toContain(MESSAGES.en.supervisorThread.loading);

    const unsupportedHtml = renderToStaticMarkup(createElement(SupervisorThread, {
      t: MESSAGES.id,
      agents: withoutTeam,
      workspaceId: 'ws-1',
      conversation,
      refreshKey: 0,
      onInspect: () => {},
    }));
    expect(unsupportedHtml).toContain(MESSAGES.id.supervisorThread.title);
    expect(unsupportedHtml).toContain(MESSAGES.id.supervisorThread.unsupported);
    expect(unsupportedHtml).toContain(MESSAGES.id.supervisorThread.inspectTeam);
  });

  it('renders linked origin and source state cues accessibly without raw metadata', () => {
    const unlinkedHtml = renderToStaticMarkup(createElement(SupervisorThreadEntryRow, {
      entry: makeEntry(),
      copy: MESSAGES.en.supervisorThread,
    }));
    expect(unlinkedHtml).not.toContain('is-linked');
    expect(unlinkedHtml).not.toContain('supervisor-thread-source-state');
    expect(unlinkedHtml).toContain(`aria-label="${MESSAGES.en.supervisorThread.userLabel}"`);

    const pausedGoalHtml = renderToStaticMarkup(createElement(SupervisorThreadEntryRow, {
      entry: makeEntry({
        id: 'goal-paused',
        linked: 'goal',
        status: 'paused',
        sourceState: 'budgetLimited',
        answer: 'Unverified draft',
      }),
      copy: MESSAGES.en.supervisorThread,
    }));
    expect(pausedGoalHtml).toContain(MESSAGES.en.supervisorThread.linked.goal);
    expect(pausedGoalHtml).toContain(MESSAGES.en.supervisorThread.sourceStates.budgetLimited);
    expect(pausedGoalHtml).not.toContain(MESSAGES.en.supervisorThread.pausedAnswer);
    expect(pausedGoalHtml).toContain(
      `aria-label="${MESSAGES.en.supervisorThread.linked.goal}"`,
    );
    expect(pausedGoalHtml).not.toContain(`>${MESSAGES.en.supervisorThread.userLabel}<`);
    expect(pausedGoalHtml).not.toContain('budgetLimited');
    expect(pausedGoalHtml).not.toContain('Unverified draft');

    const interruptedPromptHtml = renderToStaticMarkup(createElement(SupervisorThreadEntryRow, {
      entry: makeEntry({
        id: 'prompt-interrupted',
        linked: 'prompt',
        status: 'interrupted',
        sourceState: 'changed',
        review: true,
        answer: undefined,
      }),
      copy: MESSAGES.id.supervisorThread,
    }));
    expect(interruptedPromptHtml).toContain(MESSAGES.id.supervisorThread.linked.prompt);
    expect(interruptedPromptHtml).toContain(MESSAGES.id.supervisorThread.sourceStates.changed);
    expect(interruptedPromptHtml).toContain(MESSAGES.id.supervisorThread.reviewBadge);
    expect(interruptedPromptHtml).toContain(
      `aria-label="${MESSAGES.id.supervisorThread.linked.prompt}"`,
    );
    expect(interruptedPromptHtml).not.toContain(`>${MESSAGES.id.supervisorThread.userLabel}<`);

    const pausedGoalNoReasonHtml = renderToStaticMarkup(createElement(SupervisorThreadEntryRow, {
      entry: makeEntry({
        id: 'goal-paused-no-reason',
        linked: 'goal',
        status: 'paused',
        answer: undefined,
      }),
      copy: MESSAGES.en.supervisorThread,
    }));
    expect(pausedGoalNoReasonHtml).toContain(MESSAGES.en.supervisorThread.pausedAnswer);

    const queuedLinkedHtml = renderToStaticMarkup(createElement(SupervisorThreadEntryRow, {
      entry: makeEntry({
        id: 'goal-queued',
        linked: 'goal',
        status: 'queued',
        position: 2,
        answer: undefined,
      }),
      copy: MESSAGES.en.supervisorThread,
    }));
    expect(queuedLinkedHtml).toContain(MESSAGES.en.supervisorThread.linked.goal);
    expect(queuedLinkedHtml).toContain(MESSAGES.en.supervisorThread.queuedPosition(2));
    expect(queuedLinkedHtml).not.toContain('supervisor-thread-source-state');
  });

  it('rejects snapshots with invalid linked/sourceState combinations', () => {
    expect(parseSupervisorThreadSnapshot(
      makeSnapshot({
        supervisorThread: {
          conversation,
          entries: [makeEntry({ linked: 'prompt', status: 'interrupted', sourceState: 'cancelled' })],
        },
      }),
      'ws-1',
      conversation,
    )).toEqual({ kind: 'error' });

    const validParsed = parseSupervisorThreadSnapshot(
      makeSnapshot({
        supervisorThread: {
          conversation,
          entries: [makeEntry({ linked: 'goal', status: 'interrupted', sourceState: 'complete' })],
        },
      }),
      'ws-1',
      conversation,
    );
    expect(validParsed.kind).toBe('ready');
  });

  it('provides matching English and Indonesian copy', () => {
    expect(Object.keys(MESSAGES.id.supervisorThread).sort()).toEqual(
      Object.keys(MESSAGES.en.supervisorThread).sort(),
    );
    expect(Object.keys(MESSAGES.id.supervisorThread.statuses).sort()).toEqual(
      Object.keys(MESSAGES.en.supervisorThread.statuses).sort(),
    );
    expect(Object.keys(MESSAGES.id.supervisorThread.linked).sort()).toEqual(
      Object.keys(MESSAGES.en.supervisorThread.linked).sort(),
    );
    expect(Object.keys(MESSAGES.id.supervisorThread.sourceStates).sort()).toEqual(
      Object.keys(MESSAGES.en.supervisorThread.sourceStates).sort(),
    );
  });
});
