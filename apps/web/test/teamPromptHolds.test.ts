import type { ObserveTeamSnapshot, ObservedCodexNativeQueueStatus, TeamSourceInspection } from '@extalia/platform';
import { describe, expect, it, vi } from 'vitest';
import { changePromptHold, confirmsPromptHold, nextPromptHold } from '../src/observe/teamPromptHolds';
import { validateCodexNativeQueue } from '../src/observe/observedCodexNativeQueueModel';

const policy = { supervisor: { id: 'codex', model: 'supervisor' }, workers: [{ id: 'claude-code', model: 'worker' }] };
const source = { sourceId: 'codex' as const, sessionId: 'watched', threadId: 'native', itemId: 'native-id' };
const item = { ...policy, id: 'saved', source, goal: 'Review the test report' };
const other = { ...policy, id: 'second', goal: 'Do not start' };
const before: ObserveTeamSnapshot = { ...policy, revision: 6, workspaceId: 'project', sourceLinks: true, queuePromptSync: true,
  queueSourceInspection: true, queue: [other, item], queuePaused: true, runs: [], runtimes: [], routeKey: 'current' };
const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [] };
const record = { item, position: 2, observedAt: 1000 };
const after = { ...before, revision: 7, queue: [other], heldPrompts: [record] };
const request = { workspaceId: 'project', revision: 6, itemId: item.id, action: 'holdMissingPrompt' } as const;

describe('linked prompt reconciliation', () => {
  it('only asks the host to verify an exact missing prompt from the current watched queue', () => {
    expect(nextPromptHold(before, 'project', 'codex', status)).toEqual(request);
    for (const patch of [{ truncated: true }, { queueUnavailable: true }, { threadId: 'other' },
      { items: [{ id: 'replacement', text: item.goal, nonTextItems: 0 }] }]) {
      expect(nextPromptHold(before, 'project', 'codex', { ...status, ...patch })).toBeUndefined();
    }
    for (const patch of [{ queuePromptSync: undefined }, { sourceLinks: undefined }, { supervisor: null },
      { heldPrompts: Array(20).fill(record) }, { queue: [{ ...item, source: { ...source, itemId: undefined } }] }]) {
      expect(nextPromptHold({ ...before, ...patch }, 'project', 'codex', status)).toBeUndefined();
    }
    expect(nextPromptHold(before, 'project', 'claude-code', status)).toBeUndefined();
    expect(nextPromptHold(before, 'elsewhere', 'codex', status)).toBeUndefined();
  });

  it('requires a scoped missing inspection and a watched conversation for a background prompt', () => {
    const rows = new Map<string, TeamSourceInspection>([[item.id, { itemId: item.id, state: 'missing' }]]);
    const open = () => () => {};
    expect(nextPromptHold(before, 'project', undefined, undefined, rows, open)).toEqual(request);
    expect(nextPromptHold(before, 'project', undefined, undefined, rows)).toBeUndefined();
    expect(nextPromptHold(before, 'project', 'codex', { ...status, state: 'unavailable' }, rows, open)).toBeUndefined();
    rows.set(item.id, { itemId: item.id, state: 'changed' });
    expect(nextPromptHold(before, 'project', undefined, undefined, rows, open)).toBeUndefined();
  });

  it('only carries Antigravity completeness from the bound, untruncated provider', () => {
    const read = (patch = {}, provider = 'antigravity') => validateCodexNativeQueue(
      { ...status, antigravityQueueComplete: true, ...patch }, 'watched', 'native', provider);
    expect(read().antigravityQueueComplete).toBe(true);
    expect(read({ truncated: true }).antigravityQueueComplete).toBeUndefined();
    expect(read({ queueUnavailable: true }).antigravityQueueComplete).toBeUndefined();
    expect(read({}, 'codex').antigravityQueueComplete).toBeUndefined();
  });

  it('requires a paused queue, exact saved copy, initial slot, unchanged recipients and matching route', () => {
    expect(confirmsPromptHold(before, after, request)).toBe(true);
    for (const patch of [{ revision: 9 }, { queuePaused: false }, { workspaceId: 'other' }, { routeKey: 'other' }, { queue: [] },
      { heldPrompts: [] }, { heldPrompts: [{ ...record, position: 1 }] }, { heldPrompts: [{ ...record, item: { ...item, workers: [] } }] },
      { heldPrompts: [{ ...record, item: { ...item, goal: 'Changed' } }] }]) {
      expect(confirmsPromptHold(before, { ...after, ...patch }, request)).toBe(false);
    }
    const restored = { ...before, revision: 8 };
    const restore = { ...request, revision: 7, action: 'restoreHeldPrompt' as const };
    expect(confirmsPromptHold(after, restored, restore)).toBe(true);
    expect(confirmsPromptHold(after, { ...restored, queue: [item, other] }, restore)).toBe(false);
    expect(confirmsPromptHold(after, { ...restored, queue: [other] }, { ...restore, action: 'dismissHeldPrompt' })).toBe(true);
  });

  it('reads once after a lost response and never replays a mutation', async () => {
    const rpc = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(after);
    expect(await changePromptHold(rpc, before, request)).toBe(after);
    expect(rpc.mock.calls).toEqual([[request], [{ action: 'read', workspaceId: 'project' }]]);
    const stale = vi.fn().mockResolvedValue(before);
    expect(await changePromptHold(stale, before, request)).toBeUndefined();
    expect(stale).toHaveBeenCalledTimes(2);
  });
});
