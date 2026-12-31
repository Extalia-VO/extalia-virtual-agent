import { describe, expect, it } from 'vitest';
import {
  teamGoalResult, queuedGoalOutcome, validTeamSourceClosure, teamHandoffGrant, validTeamHandoffTarget, validTeamHandoffText, editableTeamCodexSource, linkedCodexGoalState, linkedPromptMissing, linkedTeamQueueOrder, linkedTeamReorder, linkedTeamGoalState, projectLinkedTeamQueueOrder, teamCodexGoalControl, teamSourceInbox, teamSourceText, validatedTeamProgress, validHoldablePrompt, validTeamSourceLink, withdrawableTeamSource,
  projectTeamFeedMirror, teamPromptSyncPlan, teamQueueGoalLink, teamFeedKey, teamFeedSnapshot, teamGoalFeedSnapshot, validTeamFeedSource, type TeamFeedSource, type TeamQueuedGoal, type TeamRun, type TeamSourceLink, type ObserveTeamSnapshot,
} from '../src/observeTeam.js';
import type { ObservedCodexNativeGoal, ObservedCodexNativeQueueStatus } from '../src/observedCodexNativeQueue.js';

const goal = 'Check a report';

it('binds Team moves to explicit native add grants and complete nonduplicate queues', () => {
  const revision = 'b'.repeat(64);
  const status: ObservedCodexNativeQueueStatus = { sessionId: 'session', threadId: 'thread', state: 'ready',
    items: [], revision, writeEnabled: true, addEnabled: true };
  const grant = teamHandoffGrant(goal, 'codex', status)!;
  expect(grant.revision).toBe(revision);
  expect(validTeamHandoffTarget({ ...grant.target, token: 'extra' })).toBe(false);
  expect(validTeamHandoffTarget({ ...grant.target, threadId: ' ' })).toBe(false);
  expect(teamHandoffGrant(goal, 'claude-code', status)).toBeUndefined();
  const paired = { ...status, claudeHandoff: { revision } };
  expect(teamHandoffGrant(goal, 'claude-code', paired)).toEqual({
    target: { sourceId: 'claude-code', sessionId: 'session', threadId: 'thread' }, revision,
  });
  expect(teamHandoffGrant(goal, 'claude-code', { ...paired, queueUnavailable: true })).toBeUndefined();
  expect(validTeamHandoffTarget({ ...grant.target, sourceId: 'claude-code', model: 'unreviewed' })).toBe(false);
  expect(teamHandoffGrant(goal, 'antigravity', status)).toBeUndefined();
  expect(teamHandoffGrant(goal, 'antigravity', { ...status, antigravityEnqueue: { revision, model: 'worker' } })?.target.model).toBe('worker');
  for (const patch of [{ addEnabled: false }, { writeEnabled: false }, { revision: 'old' }, { queueUnavailable: true },
    { truncated: true }, { items: [{ id: 'one', text: goal, nonTextItems: 0 }] }]) {
    expect(teamHandoffGrant(goal, 'codex', { ...status, ...patch })).toBeUndefined();
  }
  for (const invalid of ['', ' x', '/goal', '!echo', '[Attached file: example]', 'x'.repeat(8001), '界'.repeat(6000)])
    expect(validTeamHandoffText(invalid)).toBe(false);
});
const codex = { sourceId: 'codex', sessionId: 'observed', threadId: 'thread', codexCreatedAt: 123 } as const;
const claude = { sourceId: 'claude-code', sessionId: 'observed', threadId: 'thread' } as const;
const agy = { ...claude, sourceId: 'antigravity', goalId: 'a'.repeat(64) } as const;
const observed = (link: TeamSourceLink, status: ObservedCodexNativeGoal['status']): ObservedCodexNativeQueueStatus => ({
  state: 'ready', sessionId: link.sessionId, threadId: link.threadId, items: [], writeEnabled: true, revision: 'b'.repeat(64),
  goal: { objective: goal, status, instanceId: link.goalId, codexCreatedAt: link.codexCreatedAt },
});

describe('source progress after the supervisor finishes', () => {
  const supervisor = { id: 'codex', model: 'sample' };
  const run: TeamRun = { id: 'result', source: codex, status: 'completed', goal, recipients: { supervisor, workers: [] },
    steps: [{ ...supervisor, role: 'supervisor', status: 'completed', task: goal, text: 'Review the report.', name: 'Supervisor' }] };
  const team: ObserveTeamSnapshot = { runs: [run], codexGoalCompletion: true, supervisor, workers: [], revision: 1, runtimes: [], queue: [] };

  it('offers a separate review only for a complete, writable active or paused Codex source', () => {
    for (const state of ['active', 'paused'] as const) {
      const current = observed(codex, state);
      expect(teamGoalResult(team, run, 'codex', current)).toEqual({ state, sourceRevision: current.revision });
      for (const patch of [{ writeEnabled: false }, { revision: undefined }, { truncated: true }, { queueUnavailable: true }])
        expect(teamGoalResult(team, run, 'codex', { ...current, ...patch })).toEqual({ state });
    }
    for (const state of ['usageLimited', 'budgetLimited', 'blocked', 'complete'] as const)
      expect(teamGoalResult(team, run, 'codex', observed(codex, state))).toEqual({ state });
    for (const source of [agy, { ...claude, goalId: '11111111-1111-4111-8111-111111111111' }]) {
      for (const state of ['active', 'complete'] as const)
        expect(teamGoalResult(team, { ...run, source }, source.sourceId, observed(source, state))).toEqual({ state });
    }
  });

  it('does not infer completion from similar text, unverified IDs or a different session', () => {
    const status = observed(codex, 'active');
    for (const source of [{ ...codex, codexCreatedAt: 124 }, { ...codex, codexCreatedAt: undefined },
      { ...codex, threadId: 'other' }, { ...codex, sessionId: 'other' }, { ...claude, itemId: 'prompt' }])
      expect(teamGoalResult(team, { ...run, source }, 'codex', status)).toBeUndefined();
    expect(teamGoalResult(team, run, 'claude-code', status)).toBeUndefined();
    expect(teamGoalResult(team, run, 'codex', { ...status, goal: { ...status.goal!, objective: ' ' + goal } })).toBeUndefined();
    expect(teamGoalResult(team, { ...run, status: 'failed' }, 'codex', status)).toBeUndefined();
  });

  it('withholds the action during competing work or without the actual final answer', () => {
    const status = observed(codex, 'active');
    for (const patch of [{ codexGoalCompletion: undefined }, { runs: [{ ...run, id: 'newer' }, run] },
      { runs: [{ ...run, id: 'another', source: undefined, status: 'running' as const }, run] },
      { queue: [{ id: 'new', source: codex, supervisor, workers: [], goal }] }])
      expect(teamGoalResult({ ...team, ...patch }, run, 'codex', status)).toEqual({ state: 'active' });
    for (const patch of [{ recipients: undefined }, { steps: [] }, { steps: [{ ...run.steps[0]!, role: 'worker' as const }] },
      { steps: [{ ...run.steps[0]!, model: 'other' }] }, { steps: [{ ...run.steps[0]!, text: ' ' }] }])
      expect(teamGoalResult(team, { ...run, ...patch }, 'codex', status)).toEqual({ state: 'active' });
  });
});

describe('reviewing outbound Team prompts', () => {
  const supervisor = { id: 'codex', model: 'sample' };
  const row = (id: string, text: string) => ({ id, goal: text, supervisor, workers: [] });
  const queue = [row('local-a', 'First'), row('local-b', 'Second'), row('local-c', 'Last')];
  const team: ObserveTeamSnapshot = { queue, queuePromptLink: true, queuePromptAppend: true, queuePaused: true, revision: 4,
    supervisor, workers: [], runs: [], runtimes: [] };
  const first = { id: 'native-a', text: 'First', nonTextItems: 0 };
  const status = { ...observed(codex, 'active'), goal: null, items: [first], addEnabled: true };

  it('distinguishes links from appends and keeps the selected Team order', () => {
    const result = teamPromptSyncPlan(team, 'codex', status, ['local-c', 'local-a']);
    const source = { sourceId: 'codex', sessionId: 'observed', threadId: 'thread' };
    expect(result).toEqual({ source, entries: [{ itemId: 'local-a', goal: 'First', nativeId: 'native-a' },
      { itemId: 'local-c', goal: 'Last' }], append: { target: source, revision: status.revision } });
    for (const ids of [[], ['unknown'], ['local-b', 'local-b'], ['local-c', 'unknown']])
      expect(teamPromptSyncPlan(team, 'codex', status, ids)).toBeUndefined();
    const full = { ...status, items: Array.from({ length: 49 }, (_, index) => ({ ...first, id: String(index), text: 'Task ' + index })) };
    expect(teamPromptSyncPlan(team, 'codex', full)?.entries).toHaveLength(3);
    expect(teamPromptSyncPlan(team, 'codex', full, ['local-b', 'local-c'])).toBeUndefined();
    expect(teamPromptSyncPlan(team, 'codex', full, ['local-b'])?.entries).toHaveLength(1);
  });

  it('offers an explicit Claude transfer only with both host support and a paired grant', () => {
    const capable = { ...team, queuePromptAppend: undefined, queueClaudeMoveSync: true as const };
    const revision = 'c'.repeat(64);
    const paired = { ...status, claudeHandoff: { revision } };
    const source = { sourceId: 'claude-code', sessionId: 'observed', threadId: 'thread' };
    const ids = ['local-c', 'local-a', 'local-b'];
    expect(teamPromptSyncPlan(capable, 'claude-code', paired, ids)).toEqual({
      source, append: { target: source, revision },
      entries: [{ itemId: 'local-a', goal: 'First', nativeId: first.id },
        { itemId: 'local-b', goal: 'Second', move: true }, { itemId: 'local-c', goal: 'Last', move: true }],
    });
    expect(teamPromptSyncPlan(team, 'claude-code', paired, ids)).toBeUndefined();
    expect(teamPromptSyncPlan(capable, 'claude-code', status, ids)).toBeUndefined();
    expect(teamPromptSyncPlan(capable, 'claude-code', { ...paired, truncated: true }, ids)).toBeUndefined();
    expect(teamPromptSyncPlan(capable, 'claude-code', { ...paired, claudeHandoff: { revision: 'invalid' } }, ids)).toBeUndefined();
    expect(teamPromptSyncPlan(capable, 'codex', paired, ids)).toBeUndefined();
    const duplicate = { ...paired, items: [first, { ...first, id: 'other' }] };
    expect(teamPromptSyncPlan(capable, 'claude-code', duplicate, ids)).toBeUndefined();
    expect(teamPromptSyncPlan(capable, 'claude-code', paired, ['local-a'])?.append).toBeUndefined();
  });

  it('supports exact read-only Claude links and requires a complete Antigravity queue with a pinned model for new prompts', () => {
    const paired = { ...status, claudeHandoff: { revision: 'c'.repeat(64) } };
    const existing = teamPromptSyncPlan(team, 'claude-code', paired);
    expect(existing?.entries).toEqual([{ itemId: 'local-a', goal: 'First', nativeId: first.id }]);
    expect(existing?.append).toBeUndefined();
    const active = { ...status, antigravityEnqueue: { revision: 'a'.repeat(64), model: 'worker' } };
    expect(teamPromptSyncPlan(team, 'antigravity', active)).toBeUndefined();
    const full = { ...active, antigravityQueueComplete: true as const };
    expect(teamPromptSyncPlan(team, 'antigravity', full)?.append?.target.model).toBe('worker');
    expect(teamPromptSyncPlan(team, 'antigravity', { ...full, antigravityEnqueue: undefined })?.entries).toHaveLength(1);
  });

  it('never substitutes a send for an ineligible, mixed, truncated, held or ambiguous native match', () => {
    const selected = ['local-a'];
    for (const items of [[first, { ...first, id: 'extra' }], [first, first], [{ ...first, text: 'First ' }],
      [{ ...first, nonTextItems: 1 }], [{ ...first, truncated: true }]])
      expect(teamPromptSyncPlan(team, 'codex', { ...status, items }, selected)).toBeUndefined();
    for (const patch of [{ queueUnavailable: true }, { truncated: true }, { goal: undefined }])
      expect(teamPromptSyncPlan(team, 'codex', { ...status, ...patch }, selected)).toBeUndefined();
    const linked = { ...queue[0]!, source: { sourceId: 'codex' as const, sessionId: 'observed', threadId: 'thread', itemId: first.id } };
    expect(teamPromptSyncPlan({ ...team, heldPrompts: [{ item: { ...linked, id: 'old' }, position: 1, observedAt: 1 }] },
      'codex', status, selected)).toBeUndefined();
    expect(teamPromptSyncPlan({ ...team, queue: [...queue, row('again', 'First')] }, 'codex', status, selected)).toBeUndefined();
    expect(teamPromptSyncPlan({ ...team, queuePaused: false }, 'codex', status)).toBeUndefined();
    expect(teamPromptSyncPlan({ ...team, queuePromptAppend: undefined }, 'codex', status, ['local-b'])).toBeUndefined();
  });
});

describe('linking an existing Team goal', () => {
  it('offers a new paused goal only for a positively empty, writable Codex slot', () => {
    const empty = { ...observed(codex, 'active'), goal: null };
    expect(teamQueueGoalLink({ goal }, 'codex', empty)).toEqual({ kind: 'create', sourceRevision: empty.revision,
      source: { sourceId: 'codex', sessionId: 'observed', threadId: 'thread' } });
    for (const patch of [{ goal: undefined }, { revision: 'expired' }, { writeEnabled: false }, { queueUnavailable: true },
      { truncated: true }, { sessionId: '' }, { threadId: ' ' }])
      expect(teamQueueGoalLink({ goal }, 'codex', { ...empty, ...patch })).toBeUndefined();
    for (const sourceId of ['claude-code', 'antigravity'] as const)
      expect(teamQueueGoalLink({ goal }, sourceId, empty)).toBeUndefined();
    for (const text of ['!run', '/goal', '[Attached file: report]', 'x'.repeat(4001)])
      expect(teamQueueGoalLink({ goal: text }, 'codex', empty)).toBeUndefined();
    expect(teamQueueGoalLink({ goal, source: agy }, 'codex', empty)).toBeUndefined();
  });

  it('requires exact text and an identified eligible goal, independently of prompt access', () => {
    for (const source of [codex, agy, { ...claude, goalId: '12345678-abcd-abcd-abcd-123456789abc' }]) {
      const status = { ...observed(source, 'active'), queueUnavailable: true, writeEnabled: false };
      const derive = (snapshot: ObservedCodexNativeQueueStatus) => teamQueueGoalLink({ goal }, source.sourceId, snapshot);
      expect(derive(status)).toEqual({ kind: 'link', status: 'active', source });
      expect(derive(observed(source, 'paused'))).toEqual(source.sourceId === 'codex'
        ? { kind: 'link', status: 'paused', source } : undefined);
      for (const patch of [{ objective: goal + ' ' }, { objective: goal + ' changed' }, { truncated: true },
        { codexCreatedAt: undefined, instanceId: undefined }])
        expect(derive({ ...status, goal: { ...status.goal!, ...patch } })).toBeUndefined();
      for (const state of ['complete', 'usageLimited', 'budgetLimited', 'blocked', 'cancelled'] as const)
        expect(derive(observed(source, state))).toBeUndefined();
    }
  });
});

describe('verified absence of a linked prompt', () => {
  const source = { ...claude, sourceId: 'codex', itemId: 'original' } as const;
  const item: TeamQueuedGoal = { id: 'original-team-item', source, goal,
    supervisor: { id: 'supervisor', model: 'sample' }, workers: [] };
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [] };
  const neighbor = { id: 'neighbor', text: 'An unrelated prompt', nonTextItems: 0 };

  it.each(['codex', 'claude-code', 'antigravity'] as const)('accepts complete %s queues without the prompt', sourceId => {
    const linked = { ...item, source: { ...source, sourceId } };
    const complete = sourceId === 'antigravity' ? { ...status, antigravityQueueComplete: true as const } : status;
    expect(validHoldablePrompt(linked)).toBe(true);
    expect(linkedPromptMissing(linked, complete)).toBe(true);
    expect(linkedPromptMissing(linked, { ...complete, items: [neighbor, { id: 'media', text: '', nonTextItems: 1 }] })).toBe(true);
  });

  it('rejects nonprompt sources, unstable IDs and text that could not have been followed', () => {
    for (const invalid of [undefined, codex, claude, agy, { ...source, itemId: ' original ' },
      { ...source, itemId: '\u007foriginal' }, { ...source, itemId: 'a'.repeat(257) }, { ...source, sessionId: ' observed ' },
      { ...source, goalId: 'extra' }, { ...source, extra: 'field' },
      ...['queuedMessages-4', 'queuedUserInputs-2', 'step-0'].map(itemId => ({ ...source, sourceId: 'antigravity' as const, itemId })),
    ]) expect(validHoldablePrompt({ ...item, source: invalid })).toBe(false);
    for (const invalid of ['', ' ', ' x', 'a\0b', '[ Attached file: example ]', 'a'.repeat(8001)]) {
      expect(validHoldablePrompt({ ...item, goal: invalid })).toBe(false);
    }
  });

  it('requires the exact ready session and a complete queue with unambiguous identities and text', () => {
    expect(linkedPromptMissing(item)).toBe(false);
    for (const patch of [{ sessionId: 'other' }, { threadId: 'other' }, { state: 'private' as const },
      { state: 'unavailable' as const }, { threadId: undefined }, { queueUnavailable: true }, { truncated: true },
      { items: Array<ObservedCodexNativeQueueStatus['items'][number]>(1) },
      { items: Array.from({ length: 51 }, (_, i) => ({ ...neighbor, id: 'row-' + i })) },
      { items: [{ ...neighbor, truncated: true }] }, { items: [neighbor, { ...neighbor, text: 'Also unrelated' }] },
      { items: [{ ...neighbor, id: ' neighbor' }] }, { items: [{ ...neighbor, id: '' }] },
      { items: [{ ...neighbor, text: '' }] }, { items: [{ ...neighbor, nonTextItems: -1 }] },
      { items: [{ ...neighbor, attachments: [{ kind: 'file' as const }] }] },
      { items: [{ ...neighbor, id: source.itemId }] }, { items: [{ ...neighbor, id: source.itemId, text: goal }] },
      { items: [{ ...neighbor, text: '  ' + goal + '\n', nonTextItems: 1 }] },
    ]) expect(linkedPromptMissing(item, { ...status, ...patch })).toBe(false);

    const linked = { ...item, source: { ...source, sourceId: 'antigravity' as const } };
    expect(linkedPromptMissing(linked, status)).toBe(false);
    expect(linkedPromptMissing(linked, { ...status, antigravityQueueComplete: true, items: [
      { ...neighbor, id: 'queuedMessages-2' },
    ] })).toBe(false);
  });
});

describe('verified goal state in Team', () => {
  it.each([
    [codex, ['active', 'paused', 'blocked', 'complete', 'usageLimited', 'budgetLimited']],
    [claude, ['active', 'blocked', 'complete']],
    [agy, ['active', 'complete', 'cancelled']],
  ] as const)('reports only supported states for %o and admits active objectives only', (source, allowed) => {
    for (const status of ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete', 'cancelled'] as const) {
      const snapshot = observed(source, status);
      expect(linkedTeamGoalState(source, goal, snapshot)).toBe(allowed.some(s => s === status) ? status : 'changed');
      expect(teamSourceText(source, snapshot)).toBe(status === 'active' ? goal : undefined);
      expect(linkedTeamGoalState(source, 'Different', snapshot)).toBe('changed');
      expect(linkedTeamGoalState(source, goal, { ...snapshot, state: 'private' })).toBe('changed');
      expect(linkedTeamGoalState(source, goal, { ...snapshot, goal: { ...snapshot.goal!, truncated: true } })).toBe('changed');
      expect(linkedTeamGoalState(source, goal, { ...snapshot, threadId: 'another' })).toBe('changed');
    }
  });

  it('never assigns the outcome of another goal or a prompt to the original approval', () => {
    expect(linkedTeamGoalState(agy, goal, observed({ ...agy, goalId: 'f'.repeat(64) }, 'cancelled'))).toBe('changed');
    expect(linkedTeamGoalState({ ...claude, itemId: 'pending' }, goal, observed(claude, 'complete'))).toBe('changed');
    for (const stamp of [0, -42, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(validTeamSourceLink({ ...codex, codexCreatedAt: stamp })).toBe(false);
    }
    for (const other of [claude, agy, { ...codex, itemId: 'prompt' }]) {
      expect(validTeamSourceLink({ ...other, codexCreatedAt: 123 })).toBe(false);
    }
    expect(validTeamSourceLink(codex)).toBe(true);
    for (const stamp of [undefined, 124]) {
      const changed = { ...codex, codexCreatedAt: stamp };
      expect(linkedTeamGoalState(codex, goal, observed(changed, 'complete'))).toBe('changed');
      expect(teamSourceText(codex, observed(changed, 'active'))).toBeUndefined();
      expect(editableTeamCodexSource({ source: codex, goal }, observed(changed, 'paused'))).toBeUndefined();
    }
    expect(teamSourceText({ ...codex, codexCreatedAt: undefined }, observed(codex, 'active'))).toBe(goal);
  });

  it('never treats native limits as a grant to resume the original session', () => {
    const run: TeamRun = { id: 'held', status: 'paused', source: codex, sourcePaused: true, goal, steps: [],
      recipients: { supervisor: { id: 'supervisor', model: 'sample' }, workers: [] } };
    for (const limit of ['usageLimited', 'budgetLimited'] as const) {
      expect(linkedCodexGoalState(codex, goal, observed(codex, limit))).toBe('changed');
      expect(teamCodexGoalControl(run, observed(codex, limit))).toBeUndefined();
      expect(teamCodexGoalControl({ ...run, sourceLimit: limit }, observed(codex, 'paused'))).toBeUndefined();
    }
  });
});

it.each(['codex', 'antigravity'] as const)('requires an exact pending row and a matching %s withdrawal grant', sourceId => {
  const source = { ...claude, sourceId, itemId: 'pending' };
  const revision = 'c'.repeat(64);
  const base = { id: source.itemId, text: goal, nonTextItems: 0 };
  const row = sourceId === 'codex' ? { ...base, editable: true } : { ...base, antigravityRemoval: { revision } };
  const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready',
    items: [row], ...(sourceId === 'codex' ? { writeEnabled: true, revision } : {}) };
  const check = (patch: Partial<ObservedCodexNativeQueueStatus>) => withdrawableTeamSource({ source, goal }, { ...status, ...patch });
  expect(check({})).toEqual({ sourceId, revision });
  for (const patch of [{ items: [base] }, { items: [row, row] }, { truncated: true }, { queueUnavailable: true },
    { items: [{ ...row, nonTextItems: 1 }] }, { items: [{ ...row, text: ' ' + goal }] }, { threadId: 'other' },
    { items: [{ ...row, truncated: true }] }, { items: [{ ...row, text: 'changed' }] },
    { revision: 'invalid', items: [{ ...row, antigravityRemoval: { revision: 'invalid' } }] },
  ]) expect(check(patch)).toBeUndefined();
  expect(withdrawableTeamSource({ source: { ...claude, itemId: row.id }, goal }, status)).toBeUndefined();
  expect(withdrawableTeamSource({ source: codex, goal }, observed(codex, 'active'))).toBeUndefined();
});

describe('linked queue order', () => {
  const revision = 'a'.repeat(64);
  const row = (id: string) => ({ id, text: 'Prompt ' + id, editable: true, nonTextItems: 0 });
  const status: ObservedCodexNativeQueueStatus = { sessionId: 'observed', threadId: 'thread', state: 'ready',
    items: ['A', 'fixed', 'B', 'C'].map(row), revision, writeEnabled: true, reorderEnabled: true };
  const plain = { id: 'independent', goal: 'Do something', supervisor: { id: 'worker', model: 'model' }, workers: [] };
  const linked = (id: string, sourceId: TeamSourceLink['sourceId'] = 'codex') => ({
    ...plain, id: 'team-' + id, goal: row(id).text, source: { ...claude, sourceId, itemId: id },
  });
  it.each(['codex', 'antigravity', 'claude-code'] as const)('reorders only matching %s slots, preserving goals and other sessions', provider => {
    const queue = [linked('C', provider), plain, linked('A', provider), { ...plain, id: 'goal', source: codex },
      { ...linked('Z'), source: { ...claude, sessionId: 'different', itemId: 'Z' } }, linked('B', provider)];
    const plan = linkedTeamQueueOrder(queue, status)!;
    expect(plan.itemId).toBe('team-C');
    expect(plan.teamItemIds).toEqual(['team-A', 'independent', 'team-B', 'goal', 'team-Z', 'team-C']);
    expect(plan.sourceItemIds).toEqual(['A', 'fixed', 'B', 'C']);
    expect(plan.codexItemIds).toEqual(provider === 'codex' ? ['C', 'fixed', 'A', 'B'] : undefined);
    expect(plan.sourceRevision).toBe(provider === 'codex' ? revision : undefined);
    expect(linkedTeamQueueOrder([linked('A', provider), plain, linked('B', provider)], status)).toBeUndefined();
  });

  it.each([codex, claude, agy])('verifies aligned $sourceId links even when unrelated prompts move', source => {
    const a = linked('A', source.sourceId), b = linked('B', source.sourceId);
    const otherSession = { ...a, id: 'other-session', source: { ...a.source, sessionId: 'different', threadId: 'unrelated' } };
    const queue = [a, plain, { ...plain, id: 'goal', goal, source }, otherSession, b];
    const goalStatus = { ...status, goal: observed(source, 'active').goal };
    for (const snapshot of [goalStatus, { ...goalStatus, items: ['C', 'A', 'B', 'fixed'].map(row) }]) {
      const plan = projectLinkedTeamQueueOrder(queue, snapshot);
      const sourceItemIds = snapshot.items.map(item => item.id);
      expect(plan).toEqual({ itemId: a.id, source: a.source, teamItemIds: queue.map(item => item.id), sourceItemIds,
        ...(source.sourceId === 'codex' ? { sourceRevision: revision, codexItemIds: sourceItemIds } : {}) });
      expect(linkedTeamQueueOrder(queue, snapshot)).toBeUndefined();
    }
  });

  it('rejects stale or ambiguous links even when the remaining native order is aligned', () => {
    const a = linked('A'), b = linked('B'), queue = [a, b];
    for (const patch of [{ state: 'private' as const }, { sessionId: 'other' }, { threadId: 'other' }, { queueUnavailable: true },
      { truncated: true }, { items: [row('A'), row('replacement')] }, { items: [row('A'), row('B'), row('B')] },
      { items: [row('A'), { ...row('replacement'), text: b.goal }] }, { items: [row('A'), { ...row('B'), text: ' ' + b.goal }] },
      { items: [row('A'), { ...row('B'), text: 'Changed' }] }, { items: [row('A'), { ...row('B'), truncated: true }] }]) {
      expect(projectLinkedTeamQueueOrder(queue, { ...status, ...patch })).toBeUndefined();
    }
    for (const wrongLink of [{ ...b.source, threadId: 'wrong' }, { ...b.source, sourceId: 'claude-code' as const },
      { ...b.source, itemId: a.source.itemId }]) {
      expect(projectLinkedTeamQueueOrder([a, { ...b, source: wrongLink }], status)).toBeUndefined();
    }
  });

  it('excludes even an unlinked Antigravity positional alias from the reviewed order', () => {
    const a = linked('A', 'antigravity'), c = linked('C', 'antigravity');
    const aliased = { ...status, items: [row('A'), row('queuedMessages-1'), row('C')] };
    expect(linkedTeamQueueOrder([c, a], aliased)).toBeUndefined();
    expect(projectLinkedTeamQueueOrder([a, c], aliased)).toBeUndefined();
  });

  it('can import order without native write authority and never projects a partial group', () => {
    const a = linked('A'), b = linked('B'), queue = [b, a];
    for (const patch of [{ writeEnabled: false }, { reorderEnabled: false }, { revision: 'bad' },
      { items: [row('A'), { ...row('fixed'), nonTextItems: 1 }, row('B')] }]) {
      const plan = linkedTeamQueueOrder(queue, { ...status, ...patch });
      expect(plan?.teamItemIds).toEqual([a.id, b.id]);
      expect(plan).not.toHaveProperty('sourceRevision');
      expect(plan).not.toHaveProperty('codexItemIds');
    }
    for (const bad of [[a], [b, a, linked('missing')], [b, a, { ...a, id: 'duplicate' }], [b, { ...a, id: b.id }],
      [b, linked('A', 'antigravity')], [b, { ...a, goal: 'Changed' }], [b, { ...a, source: { ...a.source, threadId: 'wrong' } }]]) {
      expect(linkedTeamQueueOrder(bad, status)).toBeUndefined();
    }
    for (const patch of [{ truncated: true }, { queueUnavailable: true }, { state: 'private' as const },
      { items: [row('A'), row('B'), row('B')] }, { items: [row('A'), { ...row('B'), text: ' Prompt B' }] },
      { items: [row('A'), { ...row('B'), nonTextItems: 1 }] }, { items: [row('A'), { ...row('B'), truncated: true }] }]) {
      expect(linkedTeamQueueOrder(queue, { ...status, ...patch })).toBeUndefined();
    }
  });

  it('moves only linked slots in both directions and keeps the original anchor', () => {
    const a = linked('A'), b = linked('B'), c = linked('C');
    const otherSession = { ...linked('Z'), source: { ...a.source, sessionId: 'different' } };
    const nativeGoal = { ...plain, id: 'goal', source: codex };
    const queue = [plain, a, nativeGoal, b, otherSession, c];
    const snapshot = { ...status, items: ['A', 'fixed', 'B', 'another-fixed', 'C'].map(row) };
    const sourceItemIds = snapshot.items.map(item => item.id);
    const anchor = { itemId: a.id, source: a.source, sourceRevision: revision, sourceItemIds };

    expect(linkedTeamReorder(queue, snapshot, c.id, a.id)).toEqual({ ...anchor,
      teamItemIds: [plain.id, c.id, nativeGoal.id, a.id, otherSession.id, b.id],
      codexItemIds: ['C', 'fixed', 'A', 'another-fixed', 'B'],
    });
    expect(linkedTeamReorder(queue, snapshot, a.id, c.id)).toEqual({ ...anchor,
      teamItemIds: [plain.id, b.id, nativeGoal.id, c.id, otherSession.id, a.id],
      codexItemIds: ['B', 'fixed', 'C', 'another-fixed', 'A'],
    });
    expect(queue).toEqual([plain, a, nativeGoal, b, otherSession, c]);
    expect(snapshot.items.map(item => item.id)).toEqual(sourceItemIds);

    for (const target of [a.id, plain.id, nativeGoal.id, otherSession.id, 'missing']) {
      expect(linkedTeamReorder(queue, snapshot, a.id, target)).toBeUndefined();
    }
    expect(linkedTeamReorder(queue, snapshot, plain.id, b.id)).toBeUndefined();
  });

  it('rejects unaligned, stale, malformed and unverifiable paired queue moves', () => {
    const a = linked('A'), b = linked('B'), c = linked('C');
    const queue = [a, b, c];
    const partialItems = Array<ObservedCodexNativeQueueStatus['items'][number]>(4);
    partialItems[0] = row('A');
    partialItems[2] = row('B');
    partialItems[3] = row('C');
    for (const patch of [{ state: 'private' as const }, { writeEnabled: false }, { reorderEnabled: false },
      { revision: undefined }, { revision: 'invalid' }, { truncated: true }, { queueUnavailable: true },
      { sessionId: 'other' }, { threadId: 'other' }, { items: [row('B'), row('A'), row('C')] },
      { items: [row('A'), row('B')] }, { items: partialItems }, { items: [row('A'), row('B'), row('C'), row('C')] },
      { items: [row('A'), row('B'), { ...row('C'), text: 'Changed' }] },
      { items: [...status.items, { ...row('unverified'), editable: false }] },
      { items: [...status.items, { ...row('attachment'), nonTextItems: 1, attachments: [{ kind: 'file' as const }] }] },
    ]) expect(linkedTeamReorder(queue, { ...status, ...patch }, a.id, b.id)).toBeUndefined();

    const partialQueue = Array<TeamQueuedGoal>(3);
    partialQueue[0] = a;
    partialQueue[2] = b;
    for (const bad of [partialQueue, [a, b, linked('missing')], [a, b, { ...c, id: a.id }],
      [a, b, { ...c, source: { ...c.source, threadId: 'wrong' } }],
      [a, b, linked('C', 'claude-code')], [linked('A', 'antigravity'), linked('B', 'antigravity')],
    ]) expect(linkedTeamReorder(bad, status, a.id, b.id)).toBeUndefined();
    expect(linkedTeamReorder(queue, undefined, a.id, b.id)).toBeUndefined();
  });
});

describe('live supervisor inbox', () => {
  const text = (id: string) => ({ id, text: 'Review ' + id, nonTextItems: 0 });
  const items = [text('first'), text('second'), text('last')];
  const status = { ...observed(codex, 'active'), items };
  const pending = { sourceId: 'codex' as const, sessionId: codex.sessionId, threadId: codex.threadId };
  const runs: TeamRun[] = [{ id: 'run', goal, source: codex, status: 'running', steps: [] }];
  const queue = [{ id: 'queued', goal: 'Review first', source: { ...pending, itemId: 'first' },
    supervisor: { id: 'codex', model: 'sample' }, workers: [] }];

  it.each([codex, claude, agy])('includes only exact active and pending entries in source order for $sourceId', source => {
    const snapshot = { ...observed(source, 'active'), items };
    const candidates = teamSourceInbox(source.sourceId, snapshot, [], []);
    expect(candidates.map(item => item.goal)).toEqual([goal, 'Review first', 'Review second', 'Review last']);
    expect(candidates[0]?.source).toEqual(source);
    expect(candidates.slice(1).map(item => item.source)).toEqual(items.map(row => ({
      sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId, itemId: row.id,
    })));
    expect(JSON.stringify(candidates)).not.toMatch(/writeEnabled|revision|editable|Removal/);
  });

  it('reflects live native changes and drops only already queued or active links', () => {
    expect(teamSourceInbox('codex', status, queue, runs).map(item => item.goal)).toEqual(['Review second', 'Review last']);
    const next = { ...status, items: [text('new'), text('last'), text('first')] };
    expect(teamSourceInbox('codex', next, queue, [{ ...runs[0]!, status: 'paused' }]).map(item => item.goal))
      .toEqual(['Review new', 'Review last']);
    const completed = { ...runs[0]!, status: 'completed' as const };
    expect(teamSourceInbox('codex', next, queue, [completed]).map(row => row.goal)).toEqual(['Review new', 'Review last']);
    expect(teamSourceInbox('codex', next, queue, [{ ...completed, goal: 'Earlier text' }])[0]?.source).toEqual(codex);
    expect(teamSourceInbox('codex', next, queue, [{ ...completed, source: { ...codex, codexCreatedAt: 122 } }])[0]?.source).toEqual(codex);
    expect(teamSourceInbox('codex', next, queue, [{ ...completed, status: 'failed' }])[0]?.source).toEqual(codex);
    expect(teamSourceInbox('codex', { ...next, goal: { ...next.goal!, codexCreatedAt: 124 } }, queue, runs)[0]?.source.codexCreatedAt).toBe(124);
    expect(teamSourceInbox('codex', { ...next, goal: null }, queue, runs).map(item => item.source.itemId)).toEqual(['new', 'last']);
    expect(teamSourceInbox('codex', status, queue, [{ ...runs[0]!, source: pending }])).toHaveLength(2);
  });

  it('never promotes incomplete or ambiguous evidence and handles goal-only snapshots independently', () => {
    const inbox = (patch: Partial<ObservedCodexNativeQueueStatus>) => teamSourceInbox('codex', { ...status, ...patch }, [], []);
    for (const state of ['private', 'unsupported', 'unavailable'] as const) expect(inbox({ state })).toEqual([]);
    expect(inbox({ threadId: undefined })).toEqual([]);
    for (const patch of [{ truncated: true }, { queueUnavailable: true }, { items: Array(51).fill(text('test')) }]) {
      expect(inbox(patch)).toEqual([{ source: codex, goal }]);
    }
    for (const state of ['paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete', 'cancelled'] as const) {
      expect(inbox({ goal: { ...status.goal!, status: state } })).toHaveLength(3);
    }
    expect(inbox({ goal: { ...status.goal!, truncated: true }, items: [
      text('duplicate'), text('duplicate'), { ...text('image'), nonTextItems: 1 }, { ...text('file'), text: '[ Attached file: x]' },
      { ...text('incomplete'), truncated: true }, text(' '), text('ok'),
    ] })).toEqual([{ goal: 'Review ok', source: { ...pending, itemId: 'ok' } }]);
    expect(teamSourceInbox('antigravity', { ...status, items: [text('queuedMessages-0')] }, [], [])).toEqual([]);
  });

  it('keeps a held prompt out of the source inbox while its exact row is visible', () => {
    const teamProgress = { workspaceId: 'workspace', revision: 2, sourceId: 'codex', entries: [{ itemId: 'second', state: 'held' }] } as const;
    const snapshot = { ...status, teamProgress: { ...teamProgress, entries: [...teamProgress.entries] } };
    expect(validatedTeamProgress(snapshot, 'codex')).toEqual(teamProgress);
    expect(teamSourceInbox('codex', snapshot, [], [], { workspaceId: 'workspace', revision: 2 })
      .map(item => item.source.itemId)).toEqual([undefined, 'first', 'last']);
    expect(validatedTeamProgress({ ...snapshot, items: items.filter(row => row.id !== 'second') }, 'codex')).toBeUndefined();
    expect(validatedTeamProgress({ ...snapshot, teamProgress: { ...teamProgress, entries: [{ state: 'held' }] } }, 'codex'))
      .toBeUndefined();
  });
});

describe('native source feeds', () => {
  const source: TeamFeedSource = { sourceId: 'codex', sessionId: codex.sessionId, threadId: codex.threadId };
  const status = observed(codex, 'active');
  const text = (id: string, value = id) => ({ id, text: value, nonTextItems: 0 });
  const key = (itemId: string) => teamFeedKey({ ...source, itemId });

  const policy = { supervisor: { id: 'lead', model: 'supervisor' }, workers: [{ id: 'reviewer', model: 'worker' }] };
  const row = (id: string, link?: TeamSourceLink): TeamQueuedGoal => ({ id, source: link, goal: 'Before ' + id, ...policy });

  it.each([codex, { ...claude, goalId: '00000000-0000-4000-8000-000000000004' }, agy])(
    'mirrors active goal text and native prompt slots together without moving unrelated work for $sourceId', link => {
      const { sourceId, sessionId, threadId } = link;
      const feed = { sourceId, sessionId, threadId };
      const snapshot = { ...observed(link, 'active'), antigravityQueueComplete: true as const,
        items: [text('b', 'Revised B'), text('ignored'), text('a', 'Revised A')] };
      const queue = [row('A', { ...feed, itemId: 'a' }), row('goal', link), row('local'),
        row('unrelated', { ...feed, threadId: 'other', itemId: 'b' }), row('B', { ...feed, itemId: 'b' })];
      const next = projectTeamFeedMirror(queue, policy, feed, snapshot)!;
      expect(next.map(item => [item.id, item.goal])).toEqual([['B', 'Revised B'], ['goal', goal], ['local', 'Before local'],
        ['unrelated', 'Before unrelated'], ['A', 'Revised A']]);
      expect(next[0]?.workers).toBe(queue[4]?.workers);
      expect(next[1]?.source).toBe(link);
      expect(next[2]).toBe(queue[2]);
      expect(next[3]).toBe(queue[3]);
      expect(queue[0]?.goal).toBe('Before A');
      expect(projectTeamFeedMirror(next, policy, feed, snapshot)).toBe(next);
    });

  it('rejects ambiguous, inactive or substituted work instead of updating a partial batch', () => {
    const a = row('A', { ...source, itemId: 'a' });
    const queue = [a, row('goal', codex)];
    const data = { ...status, items: [text('a', 'Revised')] };
    for (const patch of [
      { goal: null }, { goal: observed(codex, 'paused').goal }, { goal: observed({ ...codex, codexCreatedAt: 456 }, 'active').goal },
      { items: [] }, { items: [text('a'), text('a')] }, { items: [text('a', '/goal')] },
      { items: [{ ...text('a'), nonTextItems: 1 }] }, { truncated: true },
    ]) expect(projectTeamFeedMirror(queue, policy, source, { ...data, ...patch })).toBeUndefined();
    expect(projectTeamFeedMirror(queue, { ...policy, workers: [] }, source, data)).toBeUndefined();
    expect(projectTeamFeedMirror([...queue, { ...a, id: 'B' }], policy, source, data)).toBeUndefined();
    expect(projectTeamFeedMirror([...queue, row('A')], policy, source, data)).toBeUndefined();
    expect(projectTeamFeedMirror([row('legacy', source)], policy, source, data)).toBeUndefined();
  });

  it.each([codex, { ...claude, goalId: '00000000-0000-4000-8000-000000000004' }, agy])(
    'isolates goal evidence from incomplete prompts without weakening full feeds for $sourceId', link => {
      const { sourceId, sessionId, threadId } = link;
      const source = { sourceId, sessionId, threadId };
      const active = { ...observed(link, 'active'), queueUnavailable: true, items: [text('ignored')] };
      expect(teamFeedSnapshot(source, active)).toBeUndefined();
      expect(teamGoalFeedSnapshot(source, active)).toEqual({ keys: [teamFeedKey(link)],
        candidates: [{ key: teamFeedKey(link), source: link, goal }] });
      expect(teamGoalFeedSnapshot(source, observed(link, 'complete'))).toEqual({ keys: [teamFeedKey(link)], candidates: [] });
      for (const patch of [{ state: 'private' as const }, { threadId: 'other' }, { sessionId: 'other' }, { goal: undefined },
        { goal: { ...active.goal!, truncated: true } }, { goal: { ...active.goal!, objective: ' /clear' } },
        { goal: { ...active.goal!, objective: '[ Attached file : note]' } }, { goal: { ...active.goal!, objective: ' ' } },
        { goal: { ...active.goal!, instanceId: undefined, codexCreatedAt: undefined } }])
        expect(teamGoalFeedSnapshot(source, { ...active, ...patch })).toBeUndefined();
    });

  it('records every identity and keeps eligible text in native order without provider progress', () => {
    const items = [text('z', '  Last ID first  '), text('command', ' /goal finish'), text('shell', '!ls'),
      { ...text('media', ''), nonTextItems: 1, attachments: [{ kind: 'file' as const }] },
      text('attachment-placeholder', '[ Attached file : example]'), text('too-long', 'a'.repeat(8001)), text('a', 'First ID last')];
    const teamProgress = { workspaceId: 'workspace', sourceId: 'codex' as const, revision: 1,
      entries: [{ itemId: 'z', state: 'queued' as const }] };
    const baseline = teamFeedSnapshot(source, { ...status, items, teamProgress });
    const goalKey = teamFeedKey(codex);
    expect(baseline).toEqual({ keys: [goalKey, ...items.map(({ id }) => key(id))], candidates: [
      { key: goalKey, source: codex, goal },
      { key: key('z'), source: { ...source, itemId: 'z' }, goal: 'Last ID first' },
      { key: key('a'), source: { ...source, itemId: 'a' }, goal: 'First ID last' },
    ] });
    const edited = teamFeedSnapshot(source, { ...observed(codex, 'paused'),
      items: [text('command', 'An edited command'), text('media', 'An edited attachment'), text('new', 'A new prompt')] });
    expect(edited?.keys).toEqual([goalKey, key('command'), key('media'), key('new')]);
    expect(edited?.candidates.filter(entry => !baseline?.keys.includes(entry.key)).map(entry => entry.goal)).toEqual(['A new prompt']);
    const replacement = teamFeedSnapshot(source, observed({ ...codex, codexCreatedAt: 124 }, 'active'));
    expect(replacement?.candidates[0]?.key).not.toBe(goalKey);
  });

  it('validates the exact source and rejects incomplete, duplicate, and unstable queue snapshots', () => {
    for (const invalid of [undefined, [], { ...source, sourceId: 'other' }, { ...source, itemId: 'extra' },
      { ...source, sessionId: ' observed' }, { ...source, threadId: 'thread\u007f' }, { ...source, sessionId: 'a'.repeat(257) }]) {
      expect(validTeamFeedSource(invalid)).toBe(false);
      expect(teamFeedSnapshot(invalid as TeamFeedSource, status)).toBeUndefined();
    }
    expect(validTeamFeedSource(source)).toBe(true);
    expect(teamFeedSnapshot(source)).toBeUndefined();
    for (const patch of [{ sessionId: 'other' }, { threadId: 'other' }, { state: 'private' as const },
      { queueUnavailable: true }, { truncated: true }, { items: Array<ObservedCodexNativeQueueStatus['items'][number]>(1) },
      { items: Array.from({ length: 51 }, (_, index) => text('row-' + index)) },
      { items: [text('same'), text('same', 'Same ID, different text')] }, { items: [text('')] },
      { items: [text(' leading-space')] }, { items: [{ ...text('row'), truncated: true }] },
      { items: [{ ...text('row'), nonTextItems: -1 }] }, { items: [{ ...text('row'), attachments: [{ kind: 'file' as const }] }] },
    ]) expect(teamFeedSnapshot(source, { ...status, ...patch })).toBeUndefined();
    const antigravity = { ...source, sourceId: 'antigravity' as const };
    const complete = { ...status, goal: undefined, antigravityQueueComplete: true as const };
    for (const id of ['queuedMessages-0', 'queuedUserInputs-1', 'step-2', 'event-3']) {
      expect(teamFeedKey({ ...antigravity, itemId: id })).toBeUndefined();
      expect(teamFeedSnapshot(antigravity, { ...complete, items: [text(id)] })).toBeUndefined();
    }
    expect(teamFeedSnapshot(antigravity, { ...complete, antigravityQueueComplete: undefined })).toBeUndefined();
    expect(teamFeedSnapshot(antigravity, complete)).toEqual({ keys: [], candidates: [] });
  });

  it('requires Codex to confirm an empty goal and tracks inactive identified goals', () => {
    expect(teamFeedSnapshot(source, { ...status, goal: undefined })).toBeUndefined();
    expect(teamFeedSnapshot(source, { ...status, goal: null })).toEqual({ keys: [], candidates: [] });
    const legacy = { ...status, goal: { status: 'active' as const, objective: goal } };
    expect(teamFeedKey(source)).toBeUndefined();
    expect(teamFeedSnapshot(source, legacy)).toBeUndefined();
    const cl = { ...claude, goalId: '00000000-0000-4000-8000-000000000004' };
    const ag = { sourceId: agy.sourceId, sessionId: agy.sessionId, threadId: agy.threadId };
    expect(teamFeedSnapshot(claude, { ...observed(cl, 'complete'), items: [text('event-19', 'Journal input')] })).toEqual({
      keys: [teamFeedKey(cl), teamFeedKey({ ...claude, itemId: 'event-19' })],
      candidates: [{ key: teamFeedKey({ ...claude, itemId: 'event-19' }), source: { ...claude, itemId: 'event-19' }, goal: 'Journal input' }],
    });
    const paused = teamFeedSnapshot(source, observed(codex, 'paused'));
    expect(paused).toEqual({ keys: [teamFeedKey(codex)], candidates: [] });
    expect(teamFeedSnapshot(source, status)?.candidates[0]?.key).toBe(paused?.keys[0]);
    expect(teamFeedSnapshot(ag, { ...observed(agy, 'cancelled'), antigravityQueueComplete: true }))
      .toEqual({ keys: [teamFeedKey(agy)], candidates: [] });
    expect(teamFeedKey({ ...source, itemId: String(codex.codexCreatedAt) })).not.toBe(teamFeedKey(codex));
    expect(teamFeedKey({ ...source, itemId: 'same' })).not.toBe(teamFeedKey({ ...claude, itemId: 'same' }));
  });
});

it('follows only the reviewed Claude goal instance, even when a replacement repeats the text', () => {
  const source = { ...claude, goalId: '00000000-0000-4000-8000-000000000001' };
  const replacement = { ...source, goalId: '00000000-0000-4000-8000-000000000002' };
  expect(teamSourceInbox('claude-code', observed(source, 'active'), [], [])).toEqual([{ source, goal }]);
  expect(linkedTeamGoalState(source, goal, observed(source, 'complete'))).toBe('complete');
  for (const other of [claude, replacement]) {
    expect(teamSourceText(source, observed(other, 'active'))).toBeUndefined();
    expect(linkedTeamGoalState(source, goal, observed(other, 'complete'))).toBe('changed');
  }
  for (const invalid of [{ ...source, itemId: 'prompt' }, { ...source, goalId: agy.goalId },
    { ...agy, goalId: source.goalId }, { ...codex, goalId: source.goalId }]) expect(validTeamSourceLink(invalid)).toBe(false);
});

describe('terminal outcomes for waiting source goals', () => {
  const pinned = { ...claude, goalId: '00000000-0000-4000-8000-000000000004' };
  const item = { id: '00000000-0000-4000-8000-000000000005', goal, supervisor: { id: 'provider', model: 'model' }, workers: [] };
  it.each([codex, pinned, agy])('only archives exact identified $sourceId goals with decisive evidence', source => {
    const queued = { ...item, source };
    const status = observed(source, 'complete');
    expect(queuedGoalOutcome(queued, status)).toBe('complete');
    expect(queuedGoalOutcome(queued, observed(source, 'cancelled'))).toBe(source === agy ? 'cancelled' : undefined);
    for (const state of ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited'] as const)
      expect(queuedGoalOutcome(queued, observed(source, state))).toBeUndefined();
    for (const patch of [{ state: 'private' as const }, { threadId: 'other' }, { sessionId: 'other' }, { goal: null },
      { goal: { ...status.goal!, truncated: true } }, { goal: { ...status.goal!, objective: 'Changed' } },
      { goal: { ...status.goal!, codexCreatedAt: 99 } }, { goal: { ...status.goal!, instanceId: 'f'.repeat(64) } }])
      expect(queuedGoalOutcome(queued, { ...status, ...patch })).toBeUndefined();
    expect(queuedGoalOutcome({ ...queued, source: { ...source, itemId: 'prompt' } }, status)).toBeUndefined();
    const receipt = { itemId: item.id, goal, source, observedAt: 1000, outcome: 'complete' };
    expect(validTeamSourceClosure(receipt)).toBe(true);
    for (const patch of [{ observedAt: 0 }, { observedAt: Infinity }, { outcome: 'blocked' }, { source: claude },
      { goal: '  ' }, { itemId: 'missing' }, { unrelated: 'unexpected' }])
      expect(validTeamSourceClosure({ ...receipt, ...patch })).toBe(false);
  });
  it('does not close legacy goals by text alone', () => {
    for (const source of [claude, { ...codex, codexCreatedAt: undefined }])
      expect(queuedGoalOutcome({ ...item, source }, observed(source, 'complete'))).toBeUndefined();
  });
});
