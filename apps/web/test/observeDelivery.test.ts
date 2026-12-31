import { expect, it, vi } from 'vitest';
import type { AgentHostApi, ObserveTeamSnapshot, PromptQueueStatus, SessionSummary, TeamFeedSource } from '@extalia/platform';
import { boundSupervisorDestination, defaultToSupervisor, nativeDraftScope, nativeSubmissionReady, revealSupervisorDelivery, supervisorIdentity, plainNativeText, submitNativeText, submitSupervisorGoal } from '../src/observe/observeDelivery';
import { createCodexNativeQueueControl, validAntigravityQueueText } from '../src/observe/observedCodexNativeQueueModel';
import { composerDraftStore } from '../src/chat/composerDrafts';

const threadId = '11111111-1111-4111-8111-111111111111';
const session = { id: 'observed', control: 'observed', observation: { sourceId: 'codex', nativeSessionId: threadId,
  watching: true, status: 'watching' } } as SessionSummary;
const queue: PromptQueueStatus = { sessionId: session.id, supported: true, revision: 'q', items: [], maxTextLength: 16000, paused: false };
const policy = { supervisor: { id: 'codex', model: 'one' }, workers: [{ id: 'second', model: 'two' }] };
const target = { workspaceId: 'w', policy, onInspect: vi.fn() };
const before: ObserveTeamSnapshot = { workspaceId: 'w', revision: 2, ...policy, runs: [], queue: [], runtimes:
  [{ id: 'codex', models: ['one'], name: 'Codex' }, { id: 'second', models: ['two'], name: 'Worker' }] };
const goal = 'Review this change';
const entry = { id: 'new', goal, ...policy };
const after = { ...before, queue: [entry], revision: 3 };
const current = () => true;

it('routes only text to a matching active Codex owner and never drains a paused or pending outbox', async () => {
  const status = { sessionId: session.id, state: 'ready', threadId, items: [], revision: 'rev', writeEnabled: true, addEnabled: true };
  const mutateObservedCodexNativeQueue = vi.fn().mockResolvedValue({ ...status, revision: 'new' });
  const api = { observedCodexNativeQueueStatus: async () => status, mutateObservedCodexNativeQueue, changePromptQueue: vi.fn() };
  const control = createCodexNativeQueueControl(api as unknown as AgentHostApi, session.id, threadId, 'codex');
  const stop = control.start();
  try {
    await vi.waitFor(() => expect(control.getSnapshot().phase).toBe('ready'));
    const dest = { sessionId: session.id, revision: 'rev', threadId, control };
    expect(nativeSubmissionReady(session, queue, dest)).toBe(true);
    expect(nativeSubmissionReady(session, queue, { ...dest, threadId: 'other' })).toBe(false);
    expect(nativeSubmissionReady(session, queue, { ...dest, revision: 'old' })).toBe(false);
    expect(nativeSubmissionReady({ ...session, pendingApprovalId: 'permission' }, queue, dest)).toBe(false);
    // A never-used host queue starts paused, with no items to protect.
    expect(nativeSubmissionReady(session, { ...queue, paused: true }, dest)).toBe(true);
    expect(nativeSubmissionReady(session, { ...queue, paused: true, items: [{ id: '1', state: 'sent', createdAt: '', text: 'Previous' }] }, dest)).toBe(false);
    for (const state of ['pending', 'unknown', 'sending'] as const) {
      expect(nativeSubmissionReady(session, { ...queue, items: [{ id: '1', state, createdAt: '', text: 'First' }] }, dest)).toBe(false);
    }
    expect(await submitNativeText(dest, goal)).toBe('accepted');
    expect(mutateObservedCodexNativeQueue).toHaveBeenCalledExactlyOnceWith(session.id, { revision: 'rev', action: 'add', text: goal });
    expect(await submitNativeText(dest, goal)).toBe('failed');
    mutateObservedCodexNativeQueue.mockRejectedValueOnce(new Error('Lost receipt'));
    expect(await submitNativeText({ ...dest, revision: 'new' }, goal)).toBe('unknown');
    expect(mutateObservedCodexNativeQueue).toHaveBeenCalledTimes(2);
    expect(api.changePromptQueue).not.toHaveBeenCalled();
  } finally { stop(); }
});

it('sends text only to the explicitly selected Antigravity cascade and validates its receipt', async () => {
  const agy = { ...session, observation: { ...session.observation!, sourceId: 'antigravity' } };
  const grant = { revision: 'a'.repeat(64), model: 'Gemini' };
  const status = { sessionId: session.id, threadId, state: 'ready', items: [], antigravityEnqueue: grant };
  const enqueueObservedAntigravity = vi.fn(async (sessionId: string, input: { operationId: string }) =>
    ({ sessionId, threadId, operationId: input.operationId, outcome: 'confirmed' }));
  const api = { observedNativeQueueStatus: async () => status, enqueueObservedAntigravity,
    changePromptQueue: vi.fn(), mutateObservedCodexNativeQueue: vi.fn() };
  const control = createCodexNativeQueueControl(api as unknown as AgentHostApi, session.id, threadId, 'antigravity');
  const stop = control.start();
  try {
    const currentTarget = { sessionId: session.id, threadId, control, sourceId: 'antigravity' as const, ...grant };
    const changedTarget = { ...currentTarget, revision: 'b'.repeat(64) };
    await vi.waitFor(() => expect(nativeSubmissionReady(agy, queue, currentTarget)).toBe(true));
    expect(nativeSubmissionReady(agy, queue, changedTarget)).toBe(false);
    expect(nativeSubmissionReady(session, queue, currentTarget)).toBe(false);
    expect(nativeSubmissionReady(agy, { ...queue, items: [{ id: '1', state: 'pending', text: 'Older item', createdAt: '' }] }, currentTarget)).toBe(false);
    expect(nativeDraftScope('workspace', currentTarget)).not.toBe(nativeDraftScope('workspace', changedTarget));
    expect(nativeDraftScope('workspace', currentTarget)).not.toBe(nativeDraftScope('other-workspace', currentTarget));
    expect(await submitNativeText(currentTarget, '/goal Open a project')).toBe('failed');
    expect(await submitNativeText(changedTarget, goal)).toBe('failed');
    expect(enqueueObservedAntigravity).not.toHaveBeenCalled();
    expect(await submitNativeText(currentTarget, goal)).toBe('accepted');
    expect(enqueueObservedAntigravity).toHaveBeenCalledExactlyOnceWith(session.id,
      { revision: grant.revision, text: goal, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    enqueueObservedAntigravity.mockImplementationOnce(async (sessionId, input) => ({
      sessionId, threadId, operationId: input.operationId, outcome: 'changed',
    }));
    expect(await submitNativeText(currentTarget, goal)).toBe('failed');
    enqueueObservedAntigravity.mockImplementationOnce(async (sessionId, input) => ({
      sessionId, threadId: 'other', operationId: input.operationId, outcome: 'confirmed',
    }));
    expect(await submitNativeText(currentTarget, goal)).toBe('unknown');
    enqueueObservedAntigravity.mockResolvedValueOnce({ sessionId: session.id, threadId, operationId: 'other', outcome: 'confirmed' });
    expect(await submitNativeText(currentTarget, goal)).toBe('unknown');
    enqueueObservedAntigravity.mockRejectedValueOnce(new Error('Lost Antigravity receipt'));
    expect(await submitNativeText(currentTarget, goal)).toBe('unknown');
    control.setVisible(false);
    expect(await submitNativeText(currentTarget, goal)).toBe('failed');
    expect(enqueueObservedAntigravity).toHaveBeenCalledTimes(5);
    expect(api.changePromptQueue).not.toHaveBeenCalled();
    expect(api.mutateObservedCodexNativeQueue).not.toHaveBeenCalled();
  } finally { stop(); }
});

it.each([' /goal review', '!run', '[Attached file: a.png]', '[ attached  file : a.png]', '文'.repeat(6000)])('keeps Antigravity queue submissions within plain text limits %#', text => {
  expect(validAntigravityQueueText(text)).toBe(false);
});

it.each(['', ' ', 'x\0', 'x'.repeat(16001), '[Attached file: a.png]'])('rejects non-portable prompts before contacting a provider %#', async text => {
  const observeTeam = vi.fn();
  expect(plainNativeText(text)).toBe(false);
  expect(await submitSupervisorGoal({ observeTeam } as unknown as AgentHostApi, target, text, current)).toBe('failed');
  expect(observeTeam).not.toHaveBeenCalled();
});

it.each([true, false])('binds delivery to the saved team, even with a running task and paused=%s', async queuePaused => {
  const observeTeam = vi.fn().mockResolvedValueOnce({ ...before, runs: [{ id: 'old', status: 'running' }] })
    .mockResolvedValueOnce({ ...after, queuePaused });
  expect(await submitSupervisorGoal({ observeTeam } as unknown as AgentHostApi, target, goal, current)).toBe(queuePaused ? 'paused' : 'accepted');
  expect(observeTeam.mock.calls).toEqual([[{ action: 'read', workspaceId: 'w' }], [{ action: 'enqueue', workspaceId: 'w', goal, revision: 2 }]]);
});

it('accepts a newly admitted run but refuses old receipts, changed recipients, scope changes and lost replies', async () => {
  const observeTeam = vi.fn();
  const send = () => submitSupervisorGoal({ observeTeam } as unknown as AgentHostApi, target, goal, current);
  observeTeam.mockResolvedValueOnce(before).mockResolvedValueOnce({ ...after, queue: [], runs: [{ id: 'run', goal }] });
  expect(await send()).toBe('accepted');
  for (const patch of [{ workspaceId: 'other' }, { workers: [] }, { revision: NaN }, { queue: undefined }]) {
    observeTeam.mockResolvedValueOnce({ ...before, ...patch });
    expect(await send()).toBe('failed');
  }
  const active = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
  observeTeam.mockResolvedValueOnce(before);
  expect(await submitSupervisorGoal({ observeTeam } as unknown as AgentHostApi, target, goal, active)).toBe('failed');
  expect(observeTeam.mock.calls.filter(([request]) => request.action === 'enqueue')).toHaveLength(1);
  observeTeam.mockResolvedValueOnce({ ...before, queue: [entry] }).mockResolvedValueOnce(after);
  expect(await send()).toBe('unknown');
  observeTeam.mockResolvedValueOnce(before).mockRejectedValueOnce(new Error('No reply'));
  expect(await send()).toBe('unknown');
  expect(observeTeam).toHaveBeenCalledTimes(11);
});

it('keeps the chosen recipient and ambiguous message through remount until explicitly acknowledged', () => {
  const store = composerDraftStore({} as AgentHostApi);
  const draft = store.entry('same');
  draft.setDestination({ kind: 'team', scope: 'first' });
  draft.setText(goal);
  draft.beginSend('team')!.finish('unknown');
  const restored = store.entry('same');
  restored.setDestination({ kind: 'native', scope: 'another' });
  expect(restored.getSnapshot()).toMatchObject({ text: goal, direct: 'team', delivery: 'unknown', destination: { kind: 'team', scope: 'first' } });
  expect(restored.beginSend()).toBeUndefined();
  restored.allowRetry();
  const lease = restored.beginSend('team')!;
  restored.setText('Next goal');
  lease.finish('accepted');
  expect(restored.getSnapshot().text).toBe('Next goal');
});

it('releases the explicit Antigravity destination only when a receipt clears the same draft', () => {
  const draft = composerDraftStore({} as AgentHostApi).entry('antigravity');
  const destination = { kind: 'native' as const, scope: 'granted-antigravity-target' };
  draft.setDestination(destination);
  draft.setText(goal);
  const first = draft.beginSend('native')!;
  draft.setText('An unsent follow-up');
  first.finish('accepted', { clearDestinationOnAccept: true });
  expect(draft.getSnapshot()).toMatchObject({ text: 'An unsent follow-up', destination });
  draft.beginSend('native')!.finish('unknown', { clearDestinationOnAccept: true });
  expect(draft.getSnapshot()).toMatchObject({ text: 'An unsent follow-up', delivery: 'unknown', destination });
  draft.allowRetry();
  draft.beginSend('native')!.finish('accepted', { clearDestinationOnAccept: true });
  expect(draft.getSnapshot()).toEqual({ text: '', sending: false, direct: 'native', delivery: 'accepted' });
});

it('only defaults to a saved, confirmed workspace supervisor before typing or attaching a file', () => {
  const saved = { ...target, routeKey: 'saved', policy: { ...policy, defaultForObserve: true } };
  expect(defaultToSupervisor(saved, '', 0)).toBe(true);
  expect(defaultToSupervisor({ ...target, routeKey: 'manual' }, '', 0)).toBe(false);
  expect(defaultToSupervisor({ ...saved, routeKey: undefined }, '', 0)).toBe(false);
  expect(defaultToSupervisor(saved, 'already typed', 0)).toBe(false);
  expect(defaultToSupervisor(saved, '', 1)).toBe(false);
  expect(supervisorIdentity(saved)).not.toBe(supervisorIdentity({ ...saved, routeKey: 'new' }));
});

it.each(['accepted', 'paused', 'rejected', 'mismatch', 'workspace', 'changed', 'lost'])(
  'submits once and verifies a %s supervisor receipt without a second write', async mode => {
    const observeTeam = vi.fn(async (input: { id: string }) => {
      if (mode === 'lost') throw new Error('Missing receipt');
      return { ...before, workspaceId: mode === 'workspace' ? 'other' : 'w', routeKey: mode === 'changed' ? 'new' : 'saved',
        admission: { id: mode === 'mismatch' ? 'other' : input.id, state: mode === 'rejected' ? 'rejected' : 'accepted' },
        activity: { queued: 1, paused: mode === 'paused' } };
    });
    const outcome = await submitSupervisorGoal({ observeTeam } as unknown as AgentHostApi, { ...target, routeKey: 'saved' }, goal, current);
    expect(outcome).toBe(mode === 'accepted' || mode === 'paused' ? mode : mode === 'rejected' ? 'failed' : 'unknown');
    const submission = { action: 'submit', workspaceId: 'w', goal, id: expect.any(String), routeKey: 'saved' };
    expect(observeTeam).toHaveBeenNthCalledWith(1, submission);
    if (outcome === 'unknown') {
      expect(observeTeam).toHaveBeenCalledTimes(2);
      expect(observeTeam).toHaveBeenNthCalledWith(2, { ...submission, action: 'receipt', id: observeTeam.mock.calls[0]![0].id });
    } else expect(observeTeam).toHaveBeenCalledTimes(1);
  });

it.each(['promoted', 'paused', 'wrong route', 'wrong id', 'another host'])(
  'checks durable supervisor acceptance after a lost reply with %s', async mode => {
    const api = {} as AgentHostApi;
    const observeTeam = vi.fn(async (input: { action: string; id: string }) => {
      if (input.action === 'submit') {
        if (mode === 'another host') api.observeTeam = vi.fn();
        throw new Error('Lost response');
      }
      return { ...before, workspaceId: 'w', routeKey: 'new-policy',
        admission: { id: mode === 'wrong id' ? 'other' : input.id, state: 'accepted', verifiedRoute: mode === 'wrong route' ? 'other' : 'saved' },
        activity: { queued: 0, paused: mode === 'paused' } };
    });
    api.observeTeam = observeTeam as unknown as AgentHostApi['observeTeam'];
    const outcome = await submitSupervisorGoal(api, { ...target, routeKey: 'saved' }, goal, current);
    expect(outcome).toBe(mode === 'promoted' ? 'accepted' : mode === 'paused' ? 'paused' : 'unknown');
    expect(observeTeam.mock.calls.map(([input]) => input.action)).toEqual(mode === 'another host' ? ['submit'] : ['submit', 'receipt']);
    if (mode === 'another host') expect(api.observeTeam).not.toHaveBeenCalled();
  });

const conversation: TeamFeedSource = { sourceId: 'codex', sessionId: session.id, threadId };

it.each(['accepted', 'paused', 'rejected', 'missing', 'mismatch', 'unexpectedSource', 'lost'] as const)(
  'includes conversation in supervisor submit/receipt and verifies exact echo (%s)', async mode => {
    const observeTeam = vi.fn(async (input: { action: string; id: string }) => {
      if (mode === 'lost') throw new Error('Missing receipt');
      return {
        ...before,
        workspaceId: 'w',
        routeKey: 'saved',
        admission: {
          id: input.id,
          state: mode === 'rejected' ? 'rejected' : 'accepted',
          ...(input.action === 'receipt' ? { verifiedRoute: 'saved' } : {}),
          ...(mode === 'missing' || mode === 'rejected' ? {}
            : mode === 'mismatch' ? { conversation: { ...conversation, threadId: 'other' } }
              : { conversation: { ...conversation } }),
          ...(mode === 'unexpectedSource' ? { source: { ...conversation, itemId: 'p1' } } : {}),
        },
        activity: { queued: 1, paused: mode === 'paused' },
      };
    });
    const outcome = await submitSupervisorGoal(
      { observeTeam } as unknown as AgentHostApi,
      { ...target, routeKey: 'saved', conversation },
      goal,
      current,
    );
    expect(outcome).toBe(mode === 'accepted' || mode === 'paused' ? mode : mode === 'rejected' ? 'failed' : 'unknown');
    const submission = { action: 'submit', workspaceId: 'w', goal, id: expect.any(String), routeKey: 'saved', conversation };
    expect(observeTeam).toHaveBeenNthCalledWith(1, submission);
    if (outcome === 'unknown') {
      expect(observeTeam).toHaveBeenCalledTimes(2);
      expect(observeTeam).toHaveBeenNthCalledWith(2, { ...submission, action: 'receipt', id: observeTeam.mock.calls[0]![0].id });
    } else expect(observeTeam).toHaveBeenCalledTimes(1);
  });

it.each(['accepted', 'paused', 'mismatch'] as const)('reconciles a lost conversation-bound supervisor reply (%s)', async mode => {
  const observeTeam = vi.fn(async (input: { action: string; id: string; conversation?: TeamFeedSource }) => {
    if (input.action === 'submit') throw new Error('Lost reply');
    return {
      ...before,
      workspaceId: 'w',
      routeKey: 'rotated',
      admission: {
        id: input.id,
        state: 'accepted',
        verifiedRoute: 'saved',
        conversation: mode === 'mismatch' ? { ...conversation, sessionId: 'other' } : { ...conversation },
      },
      activity: { queued: 1, paused: mode === 'paused' },
    };
  });
  const outcome = await submitSupervisorGoal(
    { observeTeam } as unknown as AgentHostApi,
    { ...target, routeKey: 'saved', conversation },
    goal,
    current,
  );
  expect(outcome).toBe(mode === 'mismatch' ? 'unknown' : mode);
  expect(observeTeam.mock.calls.map(([input]) => input.action)).toEqual(['submit', 'receipt']);
  expect(observeTeam.mock.calls[1]![0].conversation).toEqual(conversation);
});

it('rejects malformed or unrouted conversation bindings before contacting the host and rejects unexpected echoes', async () => {
  const observeTeam = vi.fn(async (input: { action: string; id: string }) => ({
    ...before,
    workspaceId: 'w',
    routeKey: 'saved',
    admission: {
      id: input.id,
      state: 'accepted',
      ...(input.action === 'receipt' ? { verifiedRoute: 'saved' } : {}),
      conversation,
    },
    activity: { queued: 1, paused: false },
  }));
  const api = { observeTeam } as unknown as AgentHostApi;
  expect(await submitSupervisorGoal(api, { ...target, conversation }, goal, current)).toBe('failed');
  expect(await submitSupervisorGoal(api, { ...target, routeKey: 'saved', conversation: { ...conversation, threadId: '' } }, goal, current)).toBe('failed');
  expect(observeTeam).not.toHaveBeenCalled();
  // Unbound submission must reject an unexpected conversation echo without resending submit.
  expect(await submitSupervisorGoal(api, { ...target, routeKey: 'saved' }, goal, current)).toBe('unknown');
  expect(observeTeam.mock.calls.map(([input]) => input.action)).toEqual(['submit', 'receipt']);
  expect('conversation' in observeTeam.mock.calls[0]![0]).toBe(false);
  expect('conversation' in observeTeam.mock.calls[1]![0]).toBe(false);
});

it('binds conversation/onThread only to the matching eligible observed session without forcing target changes', () => {
  const onInspect = vi.fn(), onThread = vi.fn();
  const watched = { ...session, workspaceId: 'w' } as SessionSummary;
  const bound = { ...target, routeKey: 'saved', conversation, onInspect, onThread };
  expect(boundSupervisorDestination(watched, bound)).toBe(bound);
  expect(supervisorIdentity(bound)).toBe(supervisorIdentity({ ...target, routeKey: 'saved', onInspect }));
  expect(defaultToSupervisor({ ...bound, policy: { ...policy, defaultForObserve: true } }, 'draft', 0)).toBe(false);
  expect(defaultToSupervisor({ ...bound, policy: { ...policy, defaultForObserve: true } }, '', 1)).toBe(false);

  for (const [candidateSession, candidateDest] of [
    [{ ...watched, pendingApprovalId: 'approval' }, bound],
    [{ ...watched, id: 'other' }, bound],
    [{ ...watched, observation: { ...watched.observation!, nativeSessionId: 'other' } }, bound],
    [{ ...watched, observation: { ...watched.observation!, status: 'ended' } }, bound],
    [{ ...watched, observation: { ...watched.observation!, sourceId: 'gemini-cli' } }, bound],
    [watched, { ...bound, routeKey: undefined }],
    [watched, { ...target, routeKey: 'saved', onInspect, onThread }],
  ] as const) {
    const resolved = boundSupervisorDestination(candidateSession as SessionSummary, candidateDest);
    expect(resolved).toMatchObject({ workspaceId: 'w', policy, onInspect });
    expect(resolved?.conversation).toBeUndefined();
    expect(resolved?.onThread).toBeUndefined();
  }
  expect(boundSupervisorDestination({ ...watched, workspaceId: 'other' }, bound)).toBeUndefined();
});

it('reveals the supervisor thread only on confirmed accepted or paused outcomes and keeps inspector otherwise', () => {
  for (const outcome of ['accepted', 'paused', 'failed', 'unknown'] as const) {
    const onInspect = vi.fn(), onThread = vi.fn();
    revealSupervisorDelivery({ onInspect, onThread }, outcome);
    if (outcome === 'accepted' || outcome === 'paused') {
      expect(onThread).toHaveBeenCalledTimes(1);
      expect(onInspect).not.toHaveBeenCalled();
    } else {
      expect(onInspect).toHaveBeenCalledTimes(1);
      expect(onThread).not.toHaveBeenCalled();
    }

    const fallbackInspect = vi.fn();
    revealSupervisorDelivery({ onInspect: fallbackInspect }, outcome);
    expect(fallbackInspect).toHaveBeenCalledTimes(1);
  }
});
