import { linkedCodexGoalState, teamSourceText } from '@extalia/platform';
import type {
  ObservedCodexNativeQueueStatus, SessionSummary, ObserveTeamRequest, ObserveTeamSnapshot, TeamSourceLink,
} from '@extalia/platform';
import { describe, expect, it, vi } from 'vitest';
import { canSubmitTeamGoal } from '../src/observe/ObserveTeam';
import {
  clearTeamGoalDraft, detachTeamGoalDraft, editTeamGoalDraft, emptyTeamGoalDraft, importTeamGoal, refreshTeamGoalDraft,
  queuedSourceSession, resolveImportedGoal, sameTeamSourceLink, teamSourceState,
} from '../src/observe/observeTeamGoals';
import { submitWithReceipt } from '../src/observe/teamAdmission';

const goal = 'Review the plan';
const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'observed-one', threadId: 'thread-one' };
const native: ObservedCodexNativeQueueStatus = {
  sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [], goal: { status: 'active', objective: goal },
};
const linkedGoal = { key: 'source-one', text: goal, source };
const follow = () => importTeamGoal(emptyTeamGoalDraft(), linkedGoal, true);
const antigravitySource = { ...source, sourceId: 'antigravity', goalId: 'a'.repeat(64) } as const satisfies TeamSourceLink;
const antigravityNative = {
  ...native, queueUnavailable: true, goal: { status: 'active', objective: goal, instanceId: antigravitySource.goalId },
} as const satisfies ObservedCodexNativeQueueStatus;
const newAntigravitySource = { ...antigravitySource, goalId: 'b'.repeat(64) };

it('recognizes a hold only for the same complete Codex goal and never grants dispatch while paused', () => {
  const paused = { ...native, goal: { status: 'paused' as const, objective: goal } };
  expect(linkedCodexGoalState(source, goal, native)).toBe('active');
  expect(linkedCodexGoalState(source, goal, paused)).toBe('paused');
  expect(teamSourceText(source, paused)).toBeUndefined();
  for (const snapshot of [undefined, { ...paused, state: 'private' as const }, { ...paused, threadId: 'other' },
    { ...paused, sessionId: 'other' }, { ...paused, goal: null }, { ...paused, goal: { ...paused.goal, truncated: true } },
    { ...paused, goal: { ...paused.goal, objective: 'Changed goal' } }, { ...paused, goal: { ...paused.goal, instanceId: 'a'.repeat(64) } },
    ...(['complete', 'cancelled', 'usageLimited', 'budgetLimited', 'blocked'] as const).map(status => ({ ...paused, goal: { status, objective: goal } }))]) {
    expect(linkedCodexGoalState(source, goal, snapshot)).toBe('changed');
  }
  expect(linkedCodexGoalState({ ...source, itemId: 'prompt' }, goal, paused)).toBe('changed');
  expect(linkedCodexGoalState({ ...source, sourceId: 'claude-code' }, goal, paused)).toBe('changed');
  expect(linkedCodexGoalState(antigravitySource, goal, antigravityNative)).toBe('changed');
});

describe('Team draft linked to a native task', () => {
  it('tracks eligible text from the same source and keeps the last visible text while the source is paused or unavailable', () => {
    const linked = follow();
    const updated = refreshTeamGoalDraft(linked, { ...native, goal: { status: 'active', objective: 'Updated plan' } });
    expect(updated).toMatchObject({ text: 'Updated plan', source, revision: linked.revision });
    for (const snapshot of [
      undefined,
      { ...native, threadId: 'different-thread' },
      { ...native, sessionId: 'different-observation' },
      { ...native, state: 'private' as const },
      { ...native, goal: null },
      { ...native, goal: { status: 'paused' as const, objective: 'Paused plan' } },
    ]) expect(refreshTeamGoalDraft(updated, snapshot)).toBe(updated);
    expect(editTeamGoalDraft(updated, 'Local edit')).toBe(updated);
  });

  it('updates only a matching complete text queue item', () => {
    const queueSource = { ...source, sourceId: 'antigravity' as const, itemId: 'pending-one' };
    const item = { id: queueSource.itemId, text: 'Updated prompt', nonTextItems: 0 };
    const queued = importTeamGoal(emptyTeamGoalDraft(), { ...linkedGoal, source: queueSource }, true);
    expect(refreshTeamGoalDraft(queued, { ...native, items: [item] }).text).toBe(item.text);
    for (const snapshot of [
      { ...native, truncated: true, items: [item] },
      { ...native, queueUnavailable: true, items: [item] },
      { ...native, items: [item, item] },
      { ...native, items: [{ ...item, id: 'pending-two' }] },
      { ...native, items: [{ ...item, nonTextItems: 1 }] },
    ]) expect(refreshTeamGoalDraft(queued, snapshot)).toBe(queued);
  });

  it('retains the last draft text and requires a new link after an Antigravity goal is replaced', () => {
    const linked = importTeamGoal(emptyTeamGoalDraft(), { ...linkedGoal, source: antigravitySource }, true);
    const updated = { ...antigravityNative, goal: { ...antigravityNative.goal, objective: 'Updated plan' } };
    expect(refreshTeamGoalDraft(linked, updated)).toMatchObject({ text: 'Updated plan', source: antigravitySource });
    expect(sameTeamSourceLink(antigravitySource, { ...antigravitySource })).toBe(true);
    expect(sameTeamSourceLink(antigravitySource, newAntigravitySource)).toBe(false);
    expect(sameTeamSourceLink(antigravitySource, { ...antigravitySource, itemId: 'queue-item' })).toBe(false);
    for (const stale of [
      { ...antigravityNative, goal: { ...antigravityNative.goal, instanceId: newAntigravitySource.goalId } },
      { ...updated, goal: { ...updated.goal, instanceId: newAntigravitySource.goalId } },
      { ...updated, goal: { ...updated.goal, status: 'cancelled' as const } },
      { ...updated, goal: { ...updated.goal, status: 'complete' as const } },
    ]) {
      expect(refreshTeamGoalDraft(linked, stale)).toBe(linked);
      expect(teamSourceState(antigravitySource, stale)).toBe('changed');
      expect(detachTeamGoalDraft(linked, stale).text).toBe(goal);
    }
    const withoutIdentity = { ...updated, goal: { ...updated.goal, instanceId: undefined } };
    expect(refreshTeamGoalDraft(linked, withoutIdentity)).toBe(linked);
    expect(teamSourceState(antigravitySource, withoutIdentity)).toBe('unavailable');
    expect(importTeamGoal(emptyTeamGoalDraft(), {
      ...linkedGoal, source: { ...antigravitySource, goalId: undefined },
    }, true)).toEqual(emptyTeamGoalDraft());
  });

  it('keeps an independent consultation separate until the link is explicitly used or detached', () => {
    const local = editTeamGoalDraft(emptyTeamGoalDraft(), 'Independent text');
    const waiting = importTeamGoal(local, linkedGoal, true);
    expect(waiting).toMatchObject({ text: local.text, incoming: [linkedGoal] });
    expect(resolveImportedGoal(waiting, linkedGoal.key, true)).toBe(waiting);
    const linked = resolveImportedGoal(editTeamGoalDraft(waiting, ''), linkedGoal.key, true);
    expect(linked).toMatchObject({ text: goal, source, incoming: [] });

    const second = { key: 'copied', text: 'Source review copy' };
    const withCopy = importTeamGoal(linked, second, true);
    expect(resolveImportedGoal(withCopy, second.key, true)).toBe(withCopy);
    const detached = detachTeamGoalDraft(withCopy, { ...native, goal: { status: 'active', objective: 'Newest plan' } });
    expect(detached.source).toBeUndefined();
    expect(refreshTeamGoalDraft(detached, native)).toBe(detached);
    expect(resolveImportedGoal(detached, second.key, true).text).toBe('Newest plan\n\nSource review copy');
  });

  it('clears accepted drafts without resurrecting the handoff or erasing a newer draft', () => {
    const sent = follow();
    const updated = refreshTeamGoalDraft(sent, { ...native, goal: { status: 'active', objective: 'Updated plan' } });
    const accepted = clearTeamGoalDraft(updated, sent.revision);
    expect(accepted.text).toBe('');
    expect(accepted.source).toBeUndefined();
    expect(importTeamGoal(accepted, linkedGoal, true)).toBe(accepted);
    expect(refreshTeamGoalDraft(accepted, native)).toBe(accepted);

    const oldLocal = editTeamGoalDraft(emptyTeamGoalDraft(), goal);
    const edited = editTeamGoalDraft(editTeamGoalDraft(oldLocal, 'Another goal'), goal);
    expect(clearTeamGoalDraft(edited, oldLocal.revision)).toBe(edited);
  });
});

const supervisor = { id: 'runtime-one', model: 'model-one' };
const team: ObserveTeamSnapshot = {
  sourceLinks: true, workspaceId: 'project-one', revision: 1, routeKey: 'route-one', supervisor, workers: [],
  runtimes: [{ id: supervisor.id, name: 'Runtime', models: [supervisor.model] }], queue: [], runs: [],
};

describe('linked submission', () => {
  it('requires current eligible text, a live route, and a source-capable team queue', () => {
    const input = { snapshot: team, draft: team, goal, source, sourceSnapshot: native, running: false, busy: false };
    expect(canSubmitTeamGoal(input)).toBe(true);
    const blocked = [
      [undefined, 'unavailable'],
      [{ ...native, state: 'private' }, 'private'],
      [{ ...native, state: 'unsupported' }, 'unsupported'],
      [{ ...native, threadId: 'another-thread' }, 'changed'],
      [{ ...native, goal: null }, 'changed'],
      [{ ...native, goal: { status: 'paused', objective: goal } }, 'paused'],
      [{ ...native, goal: { status: 'active', objective: 'New plan' } }, 'ready'],
    ] as const;
    for (const [sourceSnapshot, status] of blocked) {
      expect(teamSourceState(source, sourceSnapshot)).toBe(status);
      expect(canSubmitTeamGoal({ ...input, sourceSnapshot })).toBe(false);
    }
    for (const snapshot of [
      { ...team, sourceLinks: undefined }, { ...team, queue: undefined }, { ...team, routeKey: undefined },
    ]) expect(canSubmitTeamGoal({ ...input, snapshot })).toBe(false);
    expect(canSubmitTeamGoal({ ...input, editMode: true, editPaths: ['src/example.ts'] })).toBe(false);
  });

  it('does not submit the same live goal twice across a Codex source upgrade', () => {
    const pinned = { ...source, codexCreatedAt: 123 };
    const input = { draft: team, goal, source: pinned, sourceSnapshot: { ...native, goal: { ...native.goal!, codexCreatedAt: 123 } },
      running: false, busy: false };
    for (const link of [source, pinned]) {
      const item = { id: 'in-progress', source: link, goal, supervisor, workers: [] };
      expect(canSubmitTeamGoal({ ...input, snapshot: { ...team, queue: [item] } })).toBe(false);
      for (const status of ['running', 'paused', 'completed'] as const) {
        const snapshot = { ...team, runs: [{ ...item, steps: [], status }] };
        expect(canSubmitTeamGoal({ ...input, snapshot })).toBe(status === 'completed');
      }
    }
    const prior = { id: 'old', source: { ...pinned, codexCreatedAt: 100 }, goal, supervisor, workers: [] };
    expect(canSubmitTeamGoal({ ...input, snapshot: { ...team, queue: [prior] } })).toBe(true);
  });

  it('blocks a stale Antigravity submission even when its replacement has the same objective', () => {
    const input = { snapshot: team, draft: team, goal, source: antigravitySource, running: false, busy: false };
    expect(canSubmitTeamGoal({ ...input, sourceSnapshot: antigravityNative })).toBe(true);
    const replacement = { ...antigravityNative, goal: { ...antigravityNative.goal, instanceId: newAntigravitySource.goalId } };
    expect(canSubmitTeamGoal({ ...input, sourceSnapshot: replacement })).toBe(false);
    expect(canSubmitTeamGoal({ ...input, source: newAntigravitySource, sourceSnapshot: replacement })).toBe(true);
    expect(canSubmitTeamGoal({ ...input, source, sourceSnapshot: antigravityNative })).toBe(false);
  });

  const request = {
    action: 'submit', workspaceId: 'project-one', routeKey: 'route-one', id: 'submission-one', goal, source, includeQueue: true,
  } as const satisfies ObserveTeamRequest;
  const accepted: ObserveTeamSnapshot = {
    ...team, admission: { id: request.id, state: 'accepted', source },
    queue: [{ id: request.id, goal, source, supervisor, workers: [] }],
  };
  const receipt: ObserveTeamSnapshot = {
    ...team, admission: { id: request.id, state: 'accepted', verifiedRoute: request.routeKey, source },
    activity: { queued: 1, paused: false },
  };

  it('accepts a matching full queue response without re-submitting or looking up a receipt', async () => {
    const rpc = vi.fn().mockResolvedValue(accepted);
    await expect(submitWithReceipt(rpc, request, () => true)).resolves.toEqual({ snapshot: accepted, reconciled: false });
    expect(rpc).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('reconciles a contradictory queue response with a lookup for the original linked request', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({ ...accepted, queue: [{ ...accepted.queue![0], source: undefined }] })
      .mockResolvedValueOnce(receipt);
    await expect(submitWithReceipt(rpc, request, () => true)).resolves.toEqual({ snapshot: receipt, reconciled: true });
    expect(rpc.mock.calls).toEqual([
      [request],
      [{ action: 'receipt', workspaceId: request.workspaceId, routeKey: request.routeKey, id: request.id, goal, source }],
    ]);
  });

  it('rejects a detached or cross-source receipt and ignores a delayed response for a closed scope', async () => {
    for (const receiptSource of [undefined, { ...source, sourceId: 'claude-code' as const }, { ...source, itemId: 'other-item' }]) {
      const rpc = vi.fn().mockRejectedValueOnce(new Error('Connection lost'))
        .mockResolvedValueOnce({ ...receipt, admission: { ...receipt.admission, source: receiptSource } });
      await expect(submitWithReceipt(rpc, request, () => true)).rejects.toThrow('Supervisor receipt unavailable');
      expect(rpc).toHaveBeenCalledTimes(2);
    }
    const rpc = vi.fn().mockResolvedValueOnce(accepted);
    await expect(submitWithReceipt(rpc, request, () => false)).rejects.toThrow('Supervisor scope changed');
    expect(rpc).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('reconciles only a receipt for the same Antigravity goal instance', async () => {
    const linkedRequest = { ...request, source: antigravitySource };
    const wrongQueue = {
      ...accepted, admission: { ...accepted.admission!, source: antigravitySource },
      queue: [{ ...accepted.queue![0], source: newAntigravitySource }],
    };
    const matchingReceipt = { ...receipt, admission: { ...receipt.admission!, source: antigravitySource } };
    const rpc = vi.fn().mockResolvedValueOnce(wrongQueue).mockResolvedValueOnce(matchingReceipt);
    await expect(submitWithReceipt(rpc, linkedRequest, () => true)).resolves.toEqual({ snapshot: matchingReceipt, reconciled: true });
    expect(rpc).toHaveBeenLastCalledWith({
      action: 'receipt', workspaceId: request.workspaceId, id: request.id, routeKey: request.routeKey, goal, source: antigravitySource,
    });

    const staleReceipt = { ...matchingReceipt, admission: { ...matchingReceipt.admission, source: newAntigravitySource } };
    const stale = vi.fn().mockResolvedValueOnce(wrongQueue).mockResolvedValueOnce(staleReceipt);
    await expect(submitWithReceipt(stale, linkedRequest, () => true)).rejects.toThrow('Supervisor receipt unavailable');
  });
});

it('attaches a reviewed Antigravity goal only to its unchanged, unlinked consultation draft', () => {
  const local = editTeamGoalDraft(emptyTeamGoalDraft(), goal);
  const incoming = { key: 'reviewed', text: goal, source: antigravitySource, attachMatchingDraft: true as const };
  const attached = importTeamGoal(local, incoming, true);
  expect(attached).toMatchObject({ text: goal, source: antigravitySource, incoming: [], revision: local.revision + 1 });
  expect(importTeamGoal(attached, incoming, true)).toBe(attached);
  expect(importTeamGoal(local, { ...incoming, attachMatchingDraft: undefined }, true).source).toBeUndefined();
  expect(importTeamGoal(local, incoming, false).source).toBeUndefined();
  for (const pending of [follow(), editTeamGoalDraft(local, goal + '!'), importTeamGoal(local, linkedGoal, true)]) {
    const result = importTeamGoal(pending, incoming, true);
    expect(result.source).toEqual(pending.source);
    expect(result).toMatchObject({ text: pending.text, incoming: [...pending.incoming, incoming] });
  }
});

it('opens only a unique, watched original in the same workspace with no outstanding approval', () => {
  const observation = { sourceId: source.sourceId, nativeSessionId: source.threadId, watching: true, status: 'watching' };
  const session = { control: 'observed', id: source.sessionId, workspaceId: 'workspace', observation } as SessionSummary;
  const lookup = (...sessions: SessionSummary[]) => queuedSourceSession(sessions, 'workspace', source);
  expect(lookup(session)).toBe(session);
  expect(lookup(session, { ...session, id: 'duplicate' })).toBeUndefined();
  for (const change of [{ workspaceId: 'other' }, { pendingApprovalId: 'pending' }, { id: 'reused' },
    { observation: { ...observation, watching: false } }, { observation: { ...observation, status: 'paused' } },
    { observation: { ...observation, nativeSessionId: 'other' } }, { observation: { ...observation, sourceId: 'claude-code' } }]) {
    expect(lookup({ ...session, ...change } as SessionSummary)).toBeUndefined();
  }
});

it('follows the same Codex creation through a limit without adopting a same-text replacement', () => {
  const pinned = { ...source, codexCreatedAt: 123 };
  const draft = importTeamGoal(emptyTeamGoalDraft(), { ...linkedGoal, source: pinned }, true);
  expect(sameTeamSourceLink(pinned, { ...pinned })).toBe(true);
  expect(sameTeamSourceLink(pinned, source)).toBe(false);
  for (const status of ['usageLimited', 'budgetLimited', 'complete', 'blocked'] as const) {
    const snapshot = { ...native, goal: { objective: goal, status, codexCreatedAt: 123 } };
    expect(teamSourceState(pinned, snapshot, goal)).toBe(status);
    expect(teamSourceState(pinned, snapshot, 'Unrelated')).toBe('changed');
    expect(refreshTeamGoalDraft(draft, snapshot)).toBe(draft);
    const other = { ...snapshot, goal: { ...snapshot.goal, codexCreatedAt: 456 } };
    expect(teamSourceState(pinned, other, goal)).toBe('changed');
  }
  const replacement = { ...native, goal: { objective: 'Replacement', status: 'active' as const, codexCreatedAt: 456 } };
  expect(refreshTeamGoalDraft(draft, replacement)).toBe(draft);
  expect(teamSourceState(pinned, replacement, goal)).toBe('changed');
  expect(teamSourceState(antigravitySource, { ...antigravityNative,
    goal: { ...antigravityNative.goal, status: 'cancelled' } }, goal)).toBe('cancelled');
});
