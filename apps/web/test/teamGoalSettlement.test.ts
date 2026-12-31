import { describe, expect, it, vi } from 'vitest';
import type { ObservedCodexNativeQueueStatus, ObserveTeamSnapshot, TeamSourceClosure, TeamSourceInspection } from '@extalia/platform';
import { confirmsGoalSettlement, nextGoalSettlement, settleTeamGoal } from '../src/observe/teamGoalSettlement';

const policy = { supervisor: { id: 'codex', model: 'supervisor' }, workers: [{ id: 'claude-code', model: 'worker' }] };
const source = { sourceId: 'codex' as const, sessionId: 'watched', threadId: 'native', codexCreatedAt: 42 };
const goal = 'Review the test report';
const item = { ...policy, id: '00000000-0000-4000-8000-000000000012', source, goal };
const other = { ...policy, id: 'different', goal: 'Do not start' };
const before: ObserveTeamSnapshot = { ...policy, revision: 6, workspaceId: 'project', sourceLinks: true, queueGoalSettlement: true,
  queueSourceInspection: true, queue: [other, item], queuePaused: true, runs: [], runtimes: [], routeKey: 'current' };
const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [],
  goal: { objective: goal, status: 'complete', codexCreatedAt: source.codexCreatedAt } };
const receipt: TeamSourceClosure = { itemId: item.id, goal, source, observedAt: 1000, outcome: 'complete' };
const after: ObserveTeamSnapshot = { ...before, revision: 7, queue: [other], sourceClosures: [receipt] };
const request = { workspaceId: 'project', revision: 6, itemId: item.id, action: 'settleQueuedGoal', outcome: 'complete' } as const;

describe('observing terminal source goals before dispatch', () => {
  it('selects an identified native goal anywhere in the queue, sending only its Team reference and expected state', () => {
    expect(nextGoalSettlement(before, 'project', 'codex', status)).toEqual(request);
    expect(nextGoalSettlement(before, 'other', 'codex', status)).toBeUndefined();
    expect(nextGoalSettlement(before, 'project', 'claude-code', status)).toBeUndefined();
    for (const patch of [{ queueGoalSettlement: undefined }, { sourceLinks: undefined }, { supervisor: null },
      { queueHandoff: { itemId: other.id, target: source } }, { queue: [{ ...item, goal: 'Replaced' }] },
      { queue: [{ ...item, source: { ...source, codexCreatedAt: undefined } }] }]) {
      expect(nextGoalSettlement({ ...before, ...patch }, 'project', 'codex', status)).toBeUndefined();
    }
  });

  it('requires a current, navigable cross-session inspection and never overrides selected session evidence', () => {
    const inspections = new Map<string, TeamSourceInspection>([[item.id, { itemId: item.id, state: 'complete' }]]);
    const open = () => () => {};
    expect(nextGoalSettlement(before, 'project', undefined, undefined, inspections, open)).toEqual(request);
    expect(nextGoalSettlement(before, 'project', undefined, undefined, inspections)).toBeUndefined();
    expect(nextGoalSettlement(before, 'project', 'codex', { ...status, state: 'private' }, inspections, open)).toBeUndefined();
    expect(nextGoalSettlement(before, 'project', 'codex', { ...status, goal: null }, inspections, open)).toBeUndefined();
    for (const state of ['blocked', 'cancelled', 'paused', 'usageLimited', 'budgetLimited', 'changed', 'unavailable'] as const) {
      inspections.set(item.id, { itemId: item.id, state });
      expect(nextGoalSettlement(before, 'project', undefined, undefined, inspections, open)).toBeUndefined();
    }
  });

  it('verifies the exact native closure, independent waiting work and queue pause', () => {
    expect(confirmsGoalSettlement(before, after, request)).toBe(true);
    for (const patch of [{ revision: 8 }, { routeKey: 'other' }, { queuePaused: false }, { queue: [] },
      { queue: [{ ...other, workers: [] }] }, { sourceClosures: [] }, { workspaceId: 'other' },
      { sourceClosures: [{ ...receipt, goal: 'other' }] }, { sourceClosures: [{ ...receipt, source: { ...source, codexCreatedAt: 50 } }] }]) {
      expect(confirmsGoalSettlement(before, { ...after, ...patch }, request)).toBe(false);
    }
  });

  it('checks a durable receipt once after a lost response, without sending another transition', async () => {
    const rpc = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(after);
    expect(await settleTeamGoal(rpc, before, request)).toBe(after);
    expect(rpc.mock.calls).toEqual([[request], [{ action: 'read', workspaceId: 'project' }]]);
    const stale = vi.fn().mockResolvedValue(before);
    expect(await settleTeamGoal(stale, before, request)).toBeUndefined();
    expect(stale).toHaveBeenCalledTimes(2);
  });
});
