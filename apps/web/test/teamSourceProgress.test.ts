import { teamSourceInbox, type ObservedCodexNativeQueueStatus } from '@extalia/platform';
import { expect, it } from 'vitest';
import { validateCodexNativeQueue } from '../src/observe/observedCodexNativeQueueModel';

const workspace = { workspaceId: 'current', revision: 7 };
const progress = { ...workspace, sourceId: 'claude-code' as const, entries: [
  { state: 'running' as const }, { itemId: 'first', state: 'completed' as const },
] };
const status: ObservedCodexNativeQueueStatus = {
  state: 'ready', sessionId: 'observed', threadId: 'thread',
  goal: { status: 'active', objective: 'Review', instanceId: '00000000-0000-4000-8000-000000000003' },
  items: ['first', 'second'].map(id => ({ id, text: id, nonTextItems: 0 })), teamProgress: progress,
};
function read(patch: Partial<ObservedCodexNativeQueueStatus> = {}, sourceId = 'claude-code') {
  return validateCodexNativeQueue({ ...status, ...patch }, 'observed', 'thread', sourceId);
}

it('accepts a host verification hint only on a valid progress snapshot', () => {
  const checking = { ...progress, checking: true as const };
  expect(read({ teamProgress: checking }).teamProgress).toEqual(checking);
  expect(read({ teamProgress: { ...checking, checking: 'yes' as never } }).teamProgress).toBeUndefined();
  expect(read({ teamProgress: { ...checking, sourceId: 'antigravity' } }).teamProgress).toBeUndefined();
});

it('keeps the Team count scoped, freezes mismatched revisions and preserves native work', () => {
  const current = read();
  expect(current.teamProgress).toEqual(progress);
  expect(teamSourceInbox('claude-code', current, [], [], workspace).map(row => row.goal)).toEqual(['second']);
  expect(teamSourceInbox('claude-code', current, [], [], { ...workspace, revision: 8 })).toEqual([]);
  expect(teamSourceInbox('claude-code', current, [], [], { ...workspace, workspaceId: 'other' })).toHaveLength(3);
  expect(teamSourceInbox('claude-code', current, [], [])).toHaveLength(3);
  expect(teamSourceInbox('claude-code', read({ teamProgress: undefined }), [], [], workspace)).toHaveLength(3);
  expect(read({ state: 'private' })).toEqual({ state: 'private', sessionId: 'observed', items: [] });
  expect(read({}, 'codex').goal).toBeUndefined();
  expect(read({}, 'antigravity').goal).toBeUndefined();
  expect(read({ goal: { ...status.goal!, instanceId: 'a'.repeat(64) } }).goal).toBeUndefined();
});

it('drops mismatched, ambiguous or ineligible badges without losing native messages', () => {
  for (const patch of [
    { workspaceId: '' }, { sourceId: 'codex' }, { revision: -1 }, { extra: 'unexpected' },
    { entries: [progress.entries[0], progress.entries[0]] }, { entries: [{ state: 'done' }] },
    { entries: [{ itemId: 'missing', state: 'running' }] }, { entries: [{ state: 'running', text: 'unexpected' }] },
    { entries: Array(52).fill({ state: 'running' }) },
  ]) {
    const current = read({ teamProgress: { ...progress, ...patch } as typeof progress });
    expect(current.teamProgress).toBeUndefined();
    expect(current.items).toEqual(status.items);
  }
  expect(read({ truncated: true }).teamProgress).toBeUndefined();
  expect(read({ items: status.items.map(item => ({ ...item, nonTextItems: 1 })) }).teamProgress).toBeUndefined();
});

it('excludes only the transferred pending prompt and never accepts a transfer badge on a goal', () => {
  for (const state of ['review', 'forwarded'] as const) {
    const teamProgress = { ...workspace, sourceId: 'codex' as const, entries: [{ itemId: 'first', state }] };
    const goal = { status: 'active' as const, objective: 'first' };
    const current = read({ goal, teamProgress }, 'codex');
    expect(teamSourceInbox('codex', current, [], [], workspace).map(row => row.source.itemId)).toEqual([undefined, 'second']);
    expect(read({ goal, teamProgress: { ...teamProgress, entries: [{ state }] } }, 'codex').teamProgress).toBeUndefined();
  }
});
