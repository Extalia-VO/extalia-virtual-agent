import type { ObservedCodexNativeQueueStatus, ObserveTeamRequest, ObserveTeamSnapshot, TeamSourceImport } from '@extalia/platform';
import { describe, expect, it, vi } from 'vitest';
import { confirmsSourceImport, importTeamSources, matchesSourceSelection } from '../src/observe/teamSourceImport';

const policy = { supervisor: { id: 'codex', model: 'supervisor' }, workers: [{ id: 'antigravity', model: 'worker' }] };
const scope = { sourceId: 'codex' as const, sessionId: 'observed', threadId: 'native' };
const status: ObservedCodexNativeQueueStatus = { ...scope, state: 'ready', goal: { objective: 'Review changes', status: 'active', codexCreatedAt: 11 },
  items: [{ id: 'first', text: 'Check scope', nonTextItems: 0 }, { id: 'last', text: 'Run tests', nonTextItems: 0 }] };
const entries: TeamSourceImport[] = [
  { id: 'review', goal: 'Review changes', source: { ...scope, codexCreatedAt: 11 } },
  { id: 'tests', goal: 'Run tests', source: { ...scope, itemId: 'last' } },
];
const existing = { ...policy, id: 'existing', goal: 'Independent work' };
const before: ObserveTeamSnapshot = { ...policy, workspaceId: 'workspace', revision: 3, queue: [existing], queuePaused: false,
  routeKey: 'original', runtimes: [], runs: [], sourceLinks: true, sourceInbox: true };
const after: ObserveTeamSnapshot = { ...before, revision: 4, routeKey: 'rotated', queuePaused: true,
  queue: [existing, ...entries.map(entry => ({ ...entry, ...policy }))] };

describe('source inbox admission', () => {
  it('submits a fresh ordered selection and verifies every row even when the receipt window rotates', async () => {
    expect(matchesSourceSelection(before, 'codex', status, entries)).toBe(true);
    expect(confirmsSourceImport(before, after, entries)).toBe(true);
    const rpc = vi.fn(async () => after);
    expect(await importTeamSources(rpc, before, entries)).toBe(after);
    expect(rpc).toHaveBeenCalledExactlyOnceWith({ action: 'importSourceQueue', workspaceId: before.workspaceId,
      revision: 3, routeKey: before.routeKey, entries });
  });

  it('never substitutes a new goal, unavailable session, different route or a changed selection', () => {
    const [first, last] = entries as [TeamSourceImport, TeamSourceImport];
    for (const selection of [[], [last, first], [first, first], [first, { ...last, id: first.id }],
      [{ ...first, id: existing.id }], [{ ...first, source: scope }], [{ ...last, goal: 'Changed' }]]) {
      expect(matchesSourceSelection(before, 'codex', status, selection)).toBe(false);
    }
    for (const patch of [{ sourceInbox: undefined }, { routeKey: undefined }, { supervisor: null },
      { sourceLinks: undefined }, { queue: Array(19).fill(existing) }]) {
      expect(matchesSourceSelection({ ...before, ...patch }, 'codex', status, entries)).toBe(false);
    }
    expect(matchesSourceSelection(before, 'claude-code', status, entries)).toBe(false);
    expect(matchesSourceSelection(before, 'codex', { ...status, state: 'private' }, entries)).toBe(false);
    expect(matchesSourceSelection(before, 'codex', { ...status, goal: { ...status.goal!, codexCreatedAt: 12 } }, entries)).toBe(false);
  });

  it('does not report a partial, changed, unpaused or wrongly scoped queue as the reviewed batch', () => {
    const [, first, last] = after.queue!;
    for (const patch of [{ workspaceId: 'other' }, { revision: 3 }, { queuePaused: false }, { workers: [] },
      { queue: [existing, first!] }, { queue: [existing, last!, first!] }, { queue: [{ ...existing, goal: 'Changed' }, first!, last!] },
      { queue: [existing, { ...first!, workers: [] }, last!] }, { queue: [existing, first!, { ...last!, source: scope }] }]) {
      expect(confirmsSourceImport(before, { ...after, ...patch }, entries)).toBe(false);
    }
  });

  it.each(['lost', 'incomplete', 'uncertain'])('checks a %s response with one read and no second import', async mode => {
    const rpc = vi.fn(async (request: ObserveTeamRequest) => {
      if (request.action === 'read') return mode === 'uncertain' ? before : after;
      if (mode === 'incomplete') return before;
      throw Error('Connection lost');
    });
    expect(await importTeamSources(rpc, before, entries)).toBe(mode === 'uncertain' ? undefined : after);
    expect(rpc.mock.calls.map(([request]) => request.action)).toEqual(['importSourceQueue', 'read']);
  });
});
