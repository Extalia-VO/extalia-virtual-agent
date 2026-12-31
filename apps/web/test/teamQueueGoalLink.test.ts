import type { ObservedCodexNativeQueueStatus, ObserveTeamSnapshot, TeamQueuedGoal, TeamSourceLink } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { ObserveTeamView, type ObserveTeamViewProps } from '../src/observe/ObserveTeam';
import { ObserveTeamGoalQueue } from '../src/observe/ObserveTeamGoalQueue';
import { buildTeamQueueGoalLink, confirmsTeamQueueGoalLink, TeamQueueGoalLink } from '../src/observe/TeamQueueGoalLink';

const workspaceId = 'workspace-one';
const supervisor = { id: 'lead', model: 'lead-model' };
const workers = [{ id: 'reviewer', model: 'review-model' }];
const item: TeamQueuedGoal = { id: 'waiting-one', goal: 'Review the deployment plan', supervisor, workers };
const other = { ...item, id: 'waiting-two', goal: 'Review the rollout checklist' };
const team: ObserveTeamSnapshot = {
  workspaceId, routeKey: 'route-one', revision: 4, supervisor, workers, runs: [],
  runtimes: [
    { id: supervisor.id, name: 'Lead', models: [supervisor.model] },
    { id: workers[0]!.id, name: 'Reviewer', models: [workers[0]!.model] },
  ],
  queue: [item, other], queuePaused: true, queueGoalLink: true,
};
const native: ObservedCodexNativeQueueStatus = {
  state: 'ready', sessionId: 'conversation-one', threadId: 'thread-one', items: [],
  goal: { objective: item.goal, status: 'active', codexCreatedAt: 7 },
};
const empty: ObservedCodexNativeQueueStatus = { ...native, goal: null, writeEnabled: true, revision: 'a'.repeat(64) };
const codexLink: TeamSourceLink = {
  sourceId: 'codex', sessionId: native.sessionId, threadId: native.threadId!, codexCreatedAt: 7,
};
const teamWithCreate: ObserveTeamSnapshot = { ...team, queueGoalCreate: true };

it('offers exact matching active goals and distinguishes linking a paused Codex goal from creating one', () => {
  const claude = { ...native, goal: { objective: item.goal, status: 'active' as const, instanceId: '12345678-1234-1234-1234-123456789abc' } };
  const antigravity = { ...native, goal: { objective: item.goal, status: 'active' as const, instanceId: 'a'.repeat(64) } };
  expect(buildTeamQueueGoalLink(team, item, 'codex', native)?.change.target)
    .toEqual({ kind: 'link', source: codexLink, status: 'active' });
  expect(buildTeamQueueGoalLink(team, item, 'claude-code', claude)?.change.target)
    .toMatchObject({ kind: 'link', source: { sourceId: 'claude-code', goalId: claude.goal.instanceId }, status: 'active' });
  expect(buildTeamQueueGoalLink(team, item, 'antigravity', antigravity)?.change.target)
    .toMatchObject({ kind: 'link', source: { sourceId: 'antigravity', goalId: antigravity.goal.instanceId }, status: 'active' });
  expect(buildTeamQueueGoalLink(team, item, 'codex', { ...native, goal: { ...native.goal!, status: 'paused' } })?.change.target)
    .toEqual({ kind: 'link', source: codexLink, status: 'paused' });
  expect(buildTeamQueueGoalLink(teamWithCreate, item, 'codex', empty)?.change.target).toMatchObject({
    kind: 'create', source: { sourceId: 'codex' }, sourceRevision: empty.revision,
  });
  expect(buildTeamQueueGoalLink(team, item, 'codex', empty)).toBeUndefined();
  expect(buildTeamQueueGoalLink(teamWithCreate, item, 'codex', { ...empty, goal: undefined })).toBeUndefined();
  expect(buildTeamQueueGoalLink(teamWithCreate, other, 'codex', native)).toBeUndefined();
});

it('requires an idle eligible Team item and suppresses visible duplicate links', () => {
  const linked = { ...other, source: codexLink };
  const completed = { id: 'completed-one', goal: item.goal, source: codexLink, status: 'completed', steps: [] } as const;
  for (const snapshot of [
    { ...team, queuePaused: false },
    { ...team, queueGoalLink: undefined },
    { ...team, supervisor: { ...supervisor, model: 'other' } },
    { ...team, queue: [item, linked] },
    { ...team, runs: [{ ...completed, status: 'paused' as const, steps: [] }] },
    { ...team, runs: [{ ...completed, steps: [] }] },
  ]) expect(buildTeamQueueGoalLink(snapshot, item, 'codex', native)).toBeUndefined();
  expect(buildTeamQueueGoalLink(teamWithCreate, { ...item, source: codexLink }, 'codex', empty)).toBeUndefined();
});

it('invalidates approval when the workspace, selection, revisions, status, identity or recipients change', () => {
  const review = buildTeamQueueGoalLink(team, item, 'codex', native)!;
  const build = (snapshot = team, sourceSnapshot = native, row = item) => buildTeamQueueGoalLink(snapshot, row, 'codex', sourceSnapshot);
  for (const changed of [
    build({ ...team, workspaceId: 'workspace-two' }),
    build({ ...team, revision: 5 }),
    build(team, { ...native, sessionId: 'conversation-two' }),
    build(team, { ...native, threadId: 'thread-two' }),
    build(team, { ...native, revision: 'b'.repeat(64) }),
    build(team, { ...native, goal: { ...native.goal!, status: 'paused' } }),
    build(team, { ...native, goal: { ...native.goal!, codexCreatedAt: 8 } }),
    build(team, native, { ...item, workers: [] }),
  ]) expect(changed?.evidence).not.toBe(review.evidence);
  expect(build(team, { ...native, observedAt: 'later' })?.evidence).toBe(review.evidence);
  expect(buildTeamQueueGoalLink(team, item, 'codex', undefined)).toBeUndefined();
});

it('confirms only the reviewed queue and exact linked goal in the response', () => {
  const existing = buildTeamQueueGoalLink(team, item, 'codex', native)!.change;
  const creating = buildTeamQueueGoalLink(teamWithCreate, item, 'codex', empty)!.change;
  const linked = { ...item, source: codexLink };
  const next = { ...team, revision: team.revision + 1, queue: [linked, other] };
  expect(confirmsTeamQueueGoalLink(team, next, existing, workspaceId)).toBe(true);
  expect(confirmsTeamQueueGoalLink(teamWithCreate, next, creating, workspaceId)).toBe(true);
  for (const reply of [
    { ...next, workspaceId: 'workspace-two' },
    { ...next, revision: team.revision },
    { ...next, queuePaused: false },
    { ...next, queue: [other, linked] },
    { ...next, queue: [item, other] },
    { ...next, queue: [{ ...linked, goal: 'A different goal' }, other] },
    { ...next, queue: [{ ...linked, workers: [] }, other] },
    { ...next, queue: [{ ...linked, source: { ...codexLink, codexCreatedAt: undefined } }, other] },
    { ...next, queue: [{ ...linked, source: { ...codexLink, threadId: 'thread-two' } }, other] },
  ]) {
    expect(confirmsTeamQueueGoalLink(team, reply, existing, workspaceId)).toBe(false);
    expect(confirmsTeamQueueGoalLink(teamWithCreate, reply, creating, workspaceId)).toBe(false);
  }
  expect(confirmsTeamQueueGoalLink(team, { ...next, queue: [{ ...linked, source: { ...codexLink, codexCreatedAt: 8 } }, other] },
    existing, workspaceId)).toBe(false);
});

it('shows the action for the selected source even when the host cannot move prompts', () => {
  const action = MESSAGES.en.observeTeam.queueGoalLinkAction('Codex');
  const onChange = vi.fn(), noop = () => {};
  const props: ObserveTeamViewProps = {
    t: MESSAGES.en, snapshot: team, draft: { supervisor, workers }, goal: '', inboxSourceId: 'codex',
    sourceSnapshot: native, expandedIds: new Set(), loading: false, refreshing: false,
    saving: false, starting: false, stopping: false, changingGoal: false,
    error: null, notice: null, supported: true, hasWorkspace: true, onRefresh: noop,
    onSupervisorChange: noop, onDefaultForObserveChange: noop, onToggleWorkerModel: noop,
    onSwapRoles: noop, onToggleExpand: noop, onRemoveStale: noop, onSavePolicy: noop,
    onGoalChange: noop, onStart: noop, onStop: noop, onChangeGoal: vi.fn(), onQueueChange: onChange,
    copySourceGoal: 'text', onSendGoalToSource: noop,
  };
  const render = (overrides: Partial<ObserveTeamViewProps> = {}) => renderToStaticMarkup(createElement(ObserveTeamView, { ...props, ...overrides }));
  expect(render()).toContain(action);
  expect(render()).toContain(MESSAGES.en.observeTeam.copyGoalText);
  expect(render()).toContain(MESSAGES.en.observeTeam.reviewInSource);
  expect(render()).not.toContain(MESSAGES.en.observeTeam.queueGoalLinkConfirm);
  expect(render({ inboxSourceId: undefined })).not.toContain(action);
  expect(onChange).not.toHaveBeenCalled();
});

it('renders the exact goal, recipients and localized pause instructions before confirmation', () => {
  const review = buildTeamQueueGoalLink(teamWithCreate, item, 'codex', empty)!;
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    const html = renderToStaticMarkup(createElement(TeamQueueGoalLink, {
      t, review, disabled: false, recipients: 'Lead · lead-model / Reviewer · review-model',
      titleFor: () => 'Release planning', onCancel: vi.fn(), onConfirm: vi.fn(),
    }));
    expect(html).toContain(item.goal);
    expect(html).toContain('Release planning');
    expect(html).toContain('Lead · lead-model / Reviewer · review-model');
    expect(html).toContain(t.observeTeam.queueGoalLinkCreateHint);
    expect(html).toContain(t.observeTeam.queueGoalLinkSave);
  }
});

it('holds Team resume only when the first linked Codex goal is verified paused', () => {
  const linked = { ...item, source: codexLink };
  const paused = { ...native, goal: { ...native.goal!, status: 'paused' as const } };
  const action = 'observe-team-queue-control" disabled=""';
  const render = (items: TeamQueuedGoal[], sourceSnapshot?: ObservedCodexNativeQueueStatus) => renderToStaticMarkup(
    createElement(ObserveTeamGoalQueue, {
      t: MESSAGES.en, items, paused: true, policy: team, runtimes: team.runtimes, revision: team.revision,
      disabled: false, onChange: vi.fn(), sourceSnapshot,
    }),
  );
  const hint = MESSAGES.en.observeTeam.queueGoalLinkResumeCodexFirst;
  expect(render([linked, other], paused)).toContain(action);
  expect(render([linked, other], paused)).toContain(hint);
  for (const html of [
    render([linked], native),
    render([linked], undefined),
    render([linked], { ...paused, goal: { ...paused.goal, codexCreatedAt: 8 } }),
    render([other, linked], paused),
  ]) {
    expect(html).not.toContain(action);
    expect(html).not.toContain(hint);
  }
});
