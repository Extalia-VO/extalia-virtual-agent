import type { ObservedCodexNativeQueueStatus, TeamRun } from '@extalia/platform';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { matchesTeamCodexGoalReview, TeamCodexGoalControl } from '../src/observe/TeamCodexGoalControl';

const source = { sourceId: 'codex', sessionId: 'watched-session', threadId: 'codex-thread' } as const;
const goal = { objective: 'Review the deployment plan', status: 'active', codexCreatedAt: 10 } as const;
const supervisor = { id: 'supervisor', model: 'model-one' };
const worker = { id: 'worker', model: 'model-two' };
const recipients = { supervisor, workers: [worker] };
const run: TeamRun = { id: 'team-run', goal: goal.objective, status: 'running', source, recipients, steps: [] };
const sourceRevision = 'a'.repeat(64);
const native = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [], goal,
  writeEnabled: true, revision: sourceRevision } satisfies ObservedCodexNativeQueueStatus;
const pausedRun = { ...run, status: 'paused' as const };
const pausedNative = { ...native, goal: { ...goal, status: 'paused' as const } };

function render(patch: Partial<ComponentProps<typeof TeamCodexGoalControl>> = {}) {
  return renderToStaticMarkup(createElement(TeamCodexGoalControl, {
    t: MESSAGES.en, run, revision: 4, sourceSnapshot: native, busy: false, onControl: vi.fn(), ...patch,
  }));
}

it('offers only the matching action and waits for an explicit review before showing confirmation', () => {
  const onControl = vi.fn();
  const copy = MESSAGES.en.observeTeam;
  const running = render({ onControl });
  expect(running).toContain(copy.codexPauseBoth);
  expect(running).not.toContain(copy.codexResumeBoth);
  expect(running).not.toContain(copy.codexPauseBothConfirm);
  expect(running).not.toContain(run.goal);
  const paused = render({ run: pausedRun, sourceSnapshot: pausedNative, onControl });
  expect(paused).toContain(copy.codexResumeBoth);
  expect(paused).not.toContain(copy.codexPauseBoth);
  expect(paused).not.toContain(copy.codexResumeBothConfirm);
  expect(render({ t: MESSAGES.id })).toContain('Jeda Codex dan Tim');
  expect(render({ t: MESSAGES.id, run: pausedRun, sourceSnapshot: pausedNative })).toContain('Lanjutkan Codex dan Tim');
  expect(onControl).not.toHaveBeenCalled();
});

it('keeps a busy control disabled and hides it without matching visible owner evidence', () => {
  const busy = render({ busy: true });
  expect(busy).toContain(MESSAGES.en.observeTeam.codexPauseBoth);
  expect(busy).toContain('disabled=""');
  for (const sourceSnapshot of [undefined, pausedNative, { ...native, state: 'private' as const },
    { ...native, state: 'unavailable' as const }, { ...native, writeEnabled: false }, { ...native, revision: undefined },
    { ...native, threadId: 'different-thread' }, { ...native, goal: { ...goal, codexCreatedAt: undefined } },
    { ...native, goal: { ...goal, objective: 'A different objective' } }]) {
    expect(render({ sourceSnapshot })).toBe('');
  }
  expect(render({ run: { ...run, source: { ...source, itemId: 'pending-prompt' } } })).toBe('');
  expect(render({ run: { ...run, recipients: undefined } })).toBe('');
});

it('invalidates a reviewed pause when the run, original goal identity, grant or recipients change', () => {
  const review = { intent: 'pause' as const, runId: run.id, revision: 4, goal: run.goal, goalCreatedAt: goal.codexCreatedAt,
    source, sourceRevision, recipients };
  expect(matchesTeamCodexGoalReview(review, { ...run }, 4, native)).toBe(true);
  expect(matchesTeamCodexGoalReview(review, run, 5, native)).toBe(false);
  expect(matchesTeamCodexGoalReview(review, { ...run, id: 'different-run' }, 4, native)).toBe(false);
  expect(matchesTeamCodexGoalReview(review, run, 4, { ...native, revision: 'b'.repeat(64) })).toBe(false);
  expect(matchesTeamCodexGoalReview(review, run, 4, { ...native, goal: { ...goal, codexCreatedAt: 11 } })).toBe(false);
  expect(matchesTeamCodexGoalReview(review, pausedRun, 4, pausedNative)).toBe(false);
  expect(matchesTeamCodexGoalReview(review, run, 4, undefined)).toBe(false);
  expect(matchesTeamCodexGoalReview(review, run, 4, { ...native, state: 'private' })).toBe(false);
  expect(matchesTeamCodexGoalReview(review, { ...run, recipients: { ...recipients, workers: [] } }, 4, native)).toBe(false);
  expect(matchesTeamCodexGoalReview(review, { ...run, recipients: { ...recipients, supervisor: { ...supervisor, model: 'different-model' } } }, 4, native)).toBe(false);
  expect(matchesTeamCodexGoalReview(review, { ...run, source: { ...source, sessionId: 'different-session' } }, 4,
    { ...native, sessionId: 'different-session' })).toBe(false);
  const otherGoal = { ...goal, objective: 'A different objective' };
  expect(matchesTeamCodexGoalReview(review, { ...run, goal: otherGoal.objective }, 4, { ...native, goal: otherGoal })).toBe(false);
});

it('requires both the same paused Codex goal and the same paused Team run to confirm resume', () => {
  const review = { intent: 'resume' as const, runId: run.id, revision: 4, goal: run.goal, goalCreatedAt: goal.codexCreatedAt,
    source, sourceRevision, recipients };
  expect(matchesTeamCodexGoalReview(review, pausedRun, 4, pausedNative)).toBe(true);
  expect(matchesTeamCodexGoalReview(review, pausedRun, 4, native)).toBe(false);
  expect(matchesTeamCodexGoalReview(review, run, 4, pausedNative)).toBe(false);
});
