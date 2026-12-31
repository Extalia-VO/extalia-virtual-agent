import type {
  ObservedCodexNativeQueueStatus,
  ObserveTeamSnapshot,
  TeamRun,
  TeamSourceLink,
} from '@extalia/platform';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import {
  finalSupervisorAnswer,
  matchesGoalCompletionReview,
  TeamGoalResult,
} from '../src/observe/TeamGoalResult';

const supervisor = { id: 'supervisor', model: 'model-one' };
const worker = { id: 'worker', model: 'model-two' };
const recipients = { supervisor, workers: [worker] };
const sourceRevision = 'a'.repeat(64);
const answerText = 'Final verified supervisor response.';
const objective = 'Verify deployment checklist';
const claudeGoalId = '11111111-2222-3333-4444-555555555555';
const antigravityGoalId = 'b'.repeat(64);

const codexSource: TeamSourceLink = {
  sourceId: 'codex',
  sessionId: 'codex-session',
  threadId: 'codex-thread',
  codexCreatedAt: 100,
};
const claudeSource: TeamSourceLink = {
  sourceId: 'claude-code',
  sessionId: 'claude-session',
  threadId: 'claude-thread',
  goalId: claudeGoalId,
};
const antigravitySource: TeamSourceLink = {
  sourceId: 'antigravity',
  sessionId: 'antigravity-session',
  threadId: 'antigravity-thread',
  goalId: antigravityGoalId,
};

function makeRun(source: TeamSourceLink | undefined = codexSource, patch: Partial<TeamRun> = {}): TeamRun {
  return {
    id: 'team-run-1',
    goal: objective,
    status: 'completed',
    source,
    recipients,
    steps: [
      { ...worker, name: 'Worker', role: 'worker', task: 'Check logs', status: 'completed', text: 'Worker notes' },
      { ...supervisor, name: 'Supervisor', role: 'supervisor', task: 'Review', status: 'completed', text: answerText },
    ],
    ...patch,
  };
}

function makeSnapshot(run: TeamRun, patch: Partial<ObserveTeamSnapshot> = {}): ObserveTeamSnapshot {
  return {
    workspaceId: 'ws-1',
    routeKey: 'route-1',
    revision: 4,
    codexGoalCompletion: true,
    supervisor,
    workers: [worker],
    runtimes: [],
    runs: [run],
    ...patch,
  };
}

function makeStatus(
  source: TeamSourceLink,
  goalState: NonNullable<ObservedCodexNativeQueueStatus['goal']>['status'] = 'active',
  patch: Partial<ObservedCodexNativeQueueStatus> = {},
): ObservedCodexNativeQueueStatus {
  const goal = source.sourceId === 'codex'
    ? { objective, status: goalState, codexCreatedAt: source.codexCreatedAt }
    : { objective, status: goalState, instanceId: source.goalId };
  return {
    sessionId: source.sessionId,
    threadId: source.threadId,
    state: 'ready',
    items: [],
    goal,
    ...(source.sourceId === 'codex' ? { writeEnabled: true, revision: sourceRevision } : {}),
    ...(source.sourceId === 'antigravity' ? { antigravityQueueComplete: true } : {}),
    ...patch,
  };
}

function render(patch: Partial<ComponentProps<typeof TeamGoalResult>> = {}) {
  const run = patch.run ?? makeRun(codexSource);
  return renderToStaticMarkup(createElement(TeamGoalResult, {
    t: MESSAGES.en,
    snapshot: patch.snapshot ?? makeSnapshot(run),
    run,
    sourceId: patch.sourceId ?? run.source?.sourceId,
    status: 'status' in patch ? patch.status : makeStatus(run.source ?? codexSource),
    busy: false,
    onComplete: vi.fn(async () => true),
    ...patch,
  }));
}

describe('TeamGoalResult (real platform teamGoalResult)', () => {
  it('renders nothing without a matching identified completed goal and no cross-session link', () => {
    expect(render({ run: makeRun(undefined), sourceId: undefined })).toBe('');
    expect(render({ run: makeRun(codexSource, { status: 'running' }) })).toBe('');
    expect(render({ run: makeRun(codexSource, { editPaths: ['a.ts'] }) })).toBe('');
    expect(render({ status: undefined })).toBe('');
  });

  it('renders source status badges for all providers in English and Indonesian without conflating Team completion', () => {
    const providers = [
      { source: codexSource, label: 'Codex', states: ['active', 'paused', 'blocked', 'complete', 'usageLimited', 'budgetLimited'] as const },
      { source: claudeSource, label: 'Claude Code', states: ['active', 'blocked', 'complete'] as const },
      { source: antigravitySource, label: 'Antigravity', states: ['active', 'cancelled', 'complete'] as const },
    ];
    for (const provider of providers) {
      for (const state of provider.states) {
        const run = makeRun(provider.source);
        const status = makeStatus(provider.source, state);
        const en = render({ run, status, sourceId: provider.source.sourceId });
        expect(en).toContain(provider.label);
        expect(en).toContain(MESSAGES.en.observeTeam.sourceGoalStates[state]);
        expect(en).toContain(`data-source-state="${state}"`);
        if (provider.source.sourceId !== 'codex') {
          expect(en).not.toContain(MESSAGES.en.observeTeam.codexCompleteAction);
        }

        const id = render({ t: MESSAGES.id, run, status, sourceId: provider.source.sourceId });
        expect(id).toContain(provider.label);
        expect(id).toContain(MESSAGES.id.observeTeam.sourceGoalStates[state]);
      }
    }
  });

  it('renders navigate-only without badge or write action when another linked session is accessible and teamGoalResult is undefined', () => {
    const openSource = vi.fn(() => vi.fn());
    const otherSessionStatus = makeStatus(claudeSource, 'active', { sessionId: 'other-session' });
    const run = makeRun(claudeSource);
    const html = render({ run, status: otherSessionStatus, sourceId: 'claude-code', openSource });
    expect(html).toContain(MESSAGES.en.observeTeam.queueOpenSource);
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain(MESSAGES.en.observeTeam.codexCompleteAction);

    // Same session or no handler hides the button
    expect(render({ run, status: makeStatus(claudeSource), sourceId: 'claude-code', openSource }))
      .not.toContain(MESSAGES.en.observeTeam.queueOpenSource);
    expect(render({ run, status: otherSessionStatus, sourceId: 'claude-code', openSource: () => undefined })).toBe('');
  });

  it('offers explicit Codex completion review only when the real platform returns sourceRevision and last step is supervisor', () => {
    const onComplete = vi.fn(async () => true);
    const html = render({ onComplete });
    expect(html).toContain(MESSAGES.en.observeTeam.codexCompleteAction);
    expect(html).not.toContain(MESSAGES.en.observeTeam.codexCompleteConfirm);
    expect(onComplete).not.toHaveBeenCalled();

    // Busy disables action
    expect(render({ busy: true, onComplete })).toContain('disabled=""');

    // Missing capability flag or writeEnabled hides action while keeping status badge
    const readOnly = render({ snapshot: makeSnapshot(makeRun(), { codexGoalCompletion: undefined }), onComplete });
    expect(readOnly).toContain(MESSAGES.en.observeTeam.sourceGoalStates.active);
    expect(readOnly).not.toContain(MESSAGES.en.observeTeam.codexCompleteAction);

    const notWritable = render({ status: makeStatus(codexSource, 'active', { writeEnabled: false }), onComplete });
    expect(notWritable).toContain(MESSAGES.en.observeTeam.sourceGoalStates.active);
    expect(notWritable).not.toContain(MESSAGES.en.observeTeam.codexCompleteAction);

    // Earlier supervisor answer followed by a worker step must NOT qualify
    const workerLastRun = makeRun(codexSource, {
      steps: [
        { ...supervisor, name: 'Supervisor', role: 'supervisor', task: 'Review', status: 'completed', text: answerText },
        { ...worker, name: 'Worker', role: 'worker', task: 'Follow-up', status: 'completed', text: 'Worker tail' },
      ],
    });
    expect(finalSupervisorAnswer(workerLastRun)).toBeUndefined();
    expect(render({ run: workerLastRun, onComplete })).not.toContain(MESSAGES.en.observeTeam.codexCompleteAction);
  });

  it('invalidates a reviewed completion on scope, source, answer, revision or recipient changes', () => {
    const run = makeRun(codexSource);
    const snapshot = makeSnapshot(run);
    const status = makeStatus(codexSource, 'active');
    const review = {
      workspaceId: snapshot.workspaceId,
      routeKey: snapshot.routeKey,
      revision: snapshot.revision,
      runId: run.id,
      goal: run.goal,
      answer: answerText,
      source: codexSource,
      sourceId: 'codex' as const,
      sourceRevision,
      goalCreatedAt: codexSource.codexCreatedAt,
      recipients,
    };

    expect(matchesGoalCompletionReview(review, snapshot, run, 'codex', status)).toBe(true);
    expect(matchesGoalCompletionReview(review, { ...snapshot, workspaceId: 'ws-2' }, run, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, { ...snapshot, routeKey: 'route-2' }, run, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, { ...snapshot, revision: 5 }, run, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, { ...run, id: 'team-run-2' }, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, { ...run, status: 'paused' }, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, {
      ...run,
      steps: [
        ...run.steps.slice(0, -1),
        { ...supervisor, name: 'Supervisor', role: 'supervisor', task: 'Review', status: 'completed', text: 'Changed answer' },
      ],
    }, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, {
      ...run,
      source: { ...codexSource, threadId: 'other-thread' },
    }, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, run, 'claude-code', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, run, 'codex', {
      ...status,
      revision: 'c'.repeat(64),
    })).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, run, 'codex', {
      ...status,
      goal: { ...status.goal!, codexCreatedAt: 101 },
    })).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, {
      ...run,
      recipients: { ...recipients, workers: [] },
    }, 'codex', status)).toBe(false);
    expect(matchesGoalCompletionReview(review, snapshot, {
      ...run,
      recipients: { ...recipients, supervisor: { ...supervisor, model: 'other-model' } },
    }, 'codex', status)).toBe(false);
  });
});
