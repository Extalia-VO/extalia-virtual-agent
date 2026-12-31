import { expect, it } from 'vitest';
import { teamSourceText, validTeamSourceLink, type TeamSourceLink } from '@extalia/platform';
import { readAntigravityGoal } from '../src/antigravityGoal.js';

const threadId = 'first', sessionId = 'observed';
const active = { '@type': 'type.googleapis.com/exa.cortex_pb.GoalState', state: 'STATE_ACTIVE',
  goalText: 'Check the report', startedAt: '2026-12-01T10:00:00.123456789Z', startStepIndex: '10' };
const sections = (...values: unknown[]) => ({ accumulatedSections: values.map(value => ({ items: [{ value }] })) });
const read = (...values: unknown[]) => readAntigravityGoal(sections(...values), threadId, 'trajectory');

it('binds one objective to its source and exact start, including sub-millisecond restarts', () => {
  const goal = read(active)!;
  expect(goal).toEqual({ objective: active.goalText, status: 'active', instanceId: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(read({ ...active, continuationCount: 2 }, active)).toEqual(goal);
  const link: TeamSourceLink = { sourceId: 'antigravity', sessionId, threadId, goalId: goal.instanceId };
  const status = { state: 'ready' as const, threadId, sessionId, items: [], goal, queueUnavailable: true };
  expect(teamSourceText(link, status)).toBe(active.goalText);
  for (const replacement of [
    read({ ...active, startedAt: '2026-12-01T10:00:00.123456790Z' }), read({ ...active, startStepIndex: '11' }),
    readAntigravityGoal(sections(active), 'another', 'trajectory'), readAntigravityGoal(sections(active), threadId, 'other'),
  ]) {
    expect(replacement?.instanceId).toBeDefined();
    expect(teamSourceText(link, { ...status, goal: replacement })).toBeUndefined();
  }
  for (const patch of [{ goalId: undefined }, { goalId: 'text' }, { itemId: 'entry' }, { sourceId: 'codex' }, { sourceId: 'claude-code' }]) {
    expect(validTeamSourceLink({ ...link, ...patch })).toBe(false);
  }
});

it('reads the most recent typed goal across sections without treating history or Markdown as active', () => {
  const past = { ...active, startedAt: '2026-11-30T10:00:00Z', state: 'STATE_COMPLETED' };
  expect(read(active, past)).toEqual(read(active));
  expect(read(past)?.status).toBe('complete');
  expect(read({ ...active, state: 'STATE_CANCELLED' }, past)?.status).toBe('cancelled');
  expect(read(past, { ...past, state: 'STATE_ACTIVE' })).toBeUndefined();
  expect(read(active, { ...past, state: 'STATE_ACTIVE' })).toBeUndefined();
  expect(read(active, { ...active, goalText: 'another' })).toBeUndefined();
  expect(read({ ...past, state: 'STATE_ACTIVE' }, { ...active, state: 'STATE_COMPLETED' })).toBeUndefined();
  expect(readAntigravityGoal({ accumulatedSections: [{ items: [{ renderInfo: { markdown: '/goal check' } }] }] }, threadId, 't')).toBeUndefined();
});

it('rejects incomplete evidence and masks credentials before preview', () => {
  for (const patch of [
    { '@type': 'other/exa.cortex_pb.GoalState' }, { state: 'STATE_UNKNOWN' }, { goalText: '  ' },
    { startedAt: '2026-02-30T01:00:00Z' }, { startedAt: undefined }, { startStepIndex: '9223372036854775808' },
    { startStepIndex: '-1' }, { continuationCount: -1 }, { state: 1 },
  ]) expect(read({ ...active, ...patch })).toBeUndefined();
  expect(read({ ...active, goalText: 'Check token=samplecredential' })).toMatchObject({ truncated: true, objective: 'Check token=[redacted]' });
  const text = 'a'.repeat(15999);
  expect(read({ ...active, goalText: text + '📋' })).toMatchObject({ truncated: true, objective: text });
});
