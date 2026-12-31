import type { ObservedCodexNativeQueueStatus, ObserveTeamSnapshot, TeamRuntime, TeamSourceLink } from '@extalia/platform';
import { Children, createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import {
  applySupervisorChange,
  buildStartRequest,
  buildTeamGoalRequest,
  buildUndoRequest,
  canRecoverTeamGoal,
  canSaveTeamPolicy,
  canStartTeamRun,
  canSubmitTeamGoal,
  canUndoTeamRun,
  confirmsTeamGoalRecovery,
  confirmsTeamOrder,
  confirmsTeamWithdrawal, confirmsTeamHandoff,
  confirmsTeamCodexControl,
  confirmsQueuedSourceReview,
  goalDuration,
  groupStepsChronologically,
  hasRunningRun,
  issueRuntimes,
  ObserveTeam,
  ObserveTeamView,
  type ObserveTeamHost,
  type ObserveTeamViewProps,
  parseEditPaths,
  policiesEqual,
  readyRuntimes,
  quotaRows,
  removeInvalidTarget,
  savedTeamPolicy,
  staleTargets,
  swapTeamRoles,
  toggleTeamPolicyWorker,
  toggleWorkerModel,
} from '../src/observe/ObserveTeam';
import { TeamGoalSourceActions } from '../src/observe/ObserveTeamGoalQueue';
import { emptyTeamGoalDraft, importTeamGoal, moveQueuedGoal, resolveImportedGoal } from '../src/observe/observeTeamGoals';

const t = MESSAGES.en;

const RUNTIMES: TeamRuntime[] = [
  { id: 'rt-alpha', name: 'Alpha', models: ['alpha-1', 'alpha-2'] },
  { id: 'rt-beta', name: 'Beta', models: ['beta-1', 'beta-2'] },
  { id: 'rt-login', name: 'Gamma Login', models: [], issue: 'login' },
  { id: 'rt-quota', name: 'Delta Quota', models: ['delta-1'], issue: 'quota' },
];

const BASE_SNAPSHOT: ObserveTeamSnapshot = {
  revision: 3,
  supervisor: { id: 'rt-alpha', model: 'alpha-1' },
  workers: [{ id: 'rt-beta', model: 'beta-1' }],
  runtimes: RUNTIMES,
  runs: [
    {
      id: 'run-2',
      goal: 'Review caching strategy',
      status: 'completed',
      steps: [
        {
          id: 'rt-alpha',
          model: 'alpha-1',
          name: 'Alpha',
          role: 'supervisor',
          task: 'Coordinate review',
          status: 'completed',
          text: 'Summary from supervisor.',
        },
        {
          id: 'rt-beta',
          model: 'beta-1',
          name: 'Beta',
          role: 'worker',
          task: 'Check edge cases',
          status: 'question',
          text: 'Should cache keys include locale?',
        },
      ],
    },
    {
      id: 'run-1',
      goal: 'Earlier design check',
      status: 'failed',
      error: 'limit',
      steps: [],
    },
  ],
};

function renderView(overrides: Partial<ObserveTeamViewProps> = {}) {
  const props: ObserveTeamViewProps = {
    t,
    snapshot: BASE_SNAPSHOT,
    draft: { supervisor: BASE_SNAPSHOT.supervisor, workers: BASE_SNAPSHOT.workers },
    goal: '',
    expandedIds: new Set<string>(),
    loading: false,
    refreshing: false,
    saving: false,
    starting: false,
    stopping: false,
    changingGoal: false,
    error: null,
    notice: null,
    supported: true,
    hasWorkspace: true,
    onRefresh: vi.fn(),
    onSupervisorChange: vi.fn(),
    onDefaultForObserveChange: vi.fn(),
    onToggleWorkerModel: vi.fn(),
    onSwapRoles: vi.fn(),
    onToggleExpand: vi.fn(),
    onRemoveStale: vi.fn(),
    onSavePolicy: vi.fn(),
    onGoalChange: vi.fn(),
    onStart: vi.fn(),
    onChangeGoal: vi.fn(),
    onStop: vi.fn(),
    ...overrides,
  };
  return renderToStaticMarkup(createElement(ObserveTeamView, props));
}

describe('ObserveTeam helpers', () => {
  it.each(['en', 'id'] as const)('offers explicit supervisor activation on first save and keeps existing routing opt-in (%s)', language => {
    const t = MESSAGES[language];
    const snapshot = { ...BASE_SNAPSHOT, supervisor: null, workers: [], queue: [], runs: [] };
    const html = renderView({ t, snapshot, draft: savedTeamPolicy(BASE_SNAPSHOT) });
    expect(html).toContain(t.observeTeam.defaultForObserveHint);
    expect(html).toContain(t.observeTeam.saveAndActivate);
    expect(html).toContain(t.observeTeam.recipientSaveOnly);
    expect(renderView({ t })).not.toContain(t.observeTeam.saveAndActivate);
    expect(renderView({ t, snapshot, draft: savedTeamPolicy(snapshot) })).not.toContain(t.observeTeam.saveAndActivate);
  });

  it.each(['en', 'id'] as const)('distinguishes changing recipients from changing the default destination (%s)', language => {
    const t = MESSAGES[language];
    const source = { sessionId: 'observed', threadId: 'conversation', sourceId: 'codex' as const };
    const snapshot = { ...BASE_SNAPSHOT, queueFeedReview: true as const, queueRecipientReview: true as const,
      workspaceId: 'workspace', routeKey: 'route', queuePaused: false, queue: [], sourceFeeds: [{ source }] };
    const changed = swapTeamRoles(snapshot, snapshot.workers[0]!);
    const options = { t, snapshot, onApplyRecipients: vi.fn(), draft: changed };
    const review = renderView(options);
    expect(review).toContain(t.observeTeam.recipientReviewFeeds(1));
    expect(review).toContain(t.observeTeam.feedPolicyReview);
    expect(review).not.toContain(t.observeTeam.recipientReview(0));
    const same = renderView({ ...options, draft: { ...savedTeamPolicy(snapshot), defaultForObserve: true } });
    expect(same).toContain(t.observeTeam.feedRoutingKept);
    expect(same).not.toContain(t.observeTeam.feedPolicyChange);
    expect(same).not.toContain(t.observeTeam.recipientReviewFeeds(1));
    const old = renderView({ ...options, snapshot: { ...snapshot, queueFeedReview: undefined } });
    expect(old).toContain(t.observeTeam.feedPolicyChange);
    expect(old).not.toContain(t.observeTeam.recipientReviewFeeds(1));
  });
  it('keeps a normal save separate from reviewing queued recipients and offers the saved team after a change', () => {
    const row = { id: 'queued-item', goal: 'Review the status page', supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
    const snapshot: ObserveTeamSnapshot = { ...BASE_SNAPSHOT, workspaceId: 'workspace', routeKey: 'route', queuePaused: true,
      queueRecipientReview: true, queue: [row] };
    const draft = swapTeamRoles(snapshot, row.workers[0]!);
    const options = { snapshot, draft, onApplyRecipients: vi.fn() };
    const changing = renderView(options);
    expect(changing).toContain(t.observeTeam.recipientSaveOnly);
    expect(changing).toContain(t.observeTeam.recipientReview(1));
    expect(changing).not.toContain(t.observeTeam.recipientSave + '</button>');
    const saved = renderView({ ...options, snapshot: { ...snapshot, ...draft } });
    expect(saved).toContain(t.observeTeam.recipientReview(1));
    expect(saved).not.toContain(t.observeTeam.recipientSaveOnly);
    for (const patch of [{ queuePaused: false }, { queueRecipientReview: undefined }, { queue: [] }]) {
      expect(renderView({ ...options, snapshot: { ...snapshot, ...patch } })).not.toContain(t.observeTeam.recipientReview(1));
    }
    expect(renderView({ ...options, onAcknowledgeDelivery: vi.fn() })).not.toContain(t.observeTeam.recipientReview(1));
    expect(options.onApplyRecipients).not.toHaveBeenCalled();
  });
  it('separates ready runtimes from runtimes with setup issues', () => {
    expect(readyRuntimes(RUNTIMES).map(r => r.id)).toEqual(['rt-alpha', 'rt-beta']);
    expect(issueRuntimes(RUNTIMES).map(r => r.id)).toEqual(['rt-login', 'rt-quota']);
  });

  it('only changes the explicitly chosen worker, including the supervisor model', () => {
    const own = BASE_SNAPSHOT.supervisor!;
    const selected = toggleWorkerModel(BASE_SNAPSHOT.workers, own);
    expect(selected).toEqual([...BASE_SNAPSHOT.workers, own]);
    expect(toggleWorkerModel(selected, own)).toEqual(BASE_SNAPSHOT.workers);
    const draft = applySupervisorChange({ ...BASE_SNAPSHOT, workers: selected }, own);
    expect(draft.workers).toEqual(selected);
    expect(canSaveTeamPolicy({ snapshot: BASE_SNAPSHOT, draft, running: false, busy: false })).toBe(true);
  });

  it('detects and removes stale selections safely', () => {
    const policy = {
      supervisor: { id: 'rt-alpha', model: 'removed-model' },
      workers: [{ id: 'rt-quota', model: 'delta-1' }, { id: 'rt-beta', model: 'beta-1' }],
    };
    const stale = staleTargets(policy, RUNTIMES);
    expect(stale).toEqual([
      { role: 'supervisor', target: { id: 'rt-alpha', model: 'removed-model' } },
      { role: 'worker', target: { id: 'rt-quota', model: 'delta-1' } },
    ]);
    const clearedSupervisor = removeInvalidTarget(policy, stale[0]!);
    expect(clearedSupervisor.supervisor).toBeNull();
    const clearedWorker = removeInvalidTarget(clearedSupervisor, stale[1]!);
    expect(clearedWorker.workers).toEqual([{ id: 'rt-beta', model: 'beta-1' }]);
  });

  it('enforces save-before-send, supervisor lock during run, and worker revocation', () => {
    const runningSnapshot: ObserveTeamSnapshot = {
      ...BASE_SNAPSHOT,
      runs: [{ id: 'run-live', goal: 'Active', status: 'running', steps: [] }],
    };
    expect(hasRunningRun(runningSnapshot)).toBe(true);
    expect(hasRunningRun(BASE_SNAPSHOT)).toBe(false);
    expect(policiesEqual(BASE_SNAPSHOT, {
      supervisor: BASE_SNAPSHOT.supervisor,
      workers: BASE_SNAPSHOT.workers,
    })).toBe(true);

    const revokedWorkers = { supervisor: BASE_SNAPSHOT.supervisor, workers: [] };
    expect(canSaveTeamPolicy({ snapshot: runningSnapshot, draft: revokedWorkers, running: true, busy: false })).toBe(true);

    const changedSupervisor = { supervisor: { id: 'rt-beta', model: 'beta-1' }, workers: BASE_SNAPSHOT.workers };
    expect(canSaveTeamPolicy({ snapshot: runningSnapshot, draft: changedSupervisor, running: true, busy: false })).toBe(false);

    expect(canStartTeamRun({ snapshot: BASE_SNAPSHOT, draft: revokedWorkers, goal: 'Check', running: false, busy: false })).toBe(false);
    expect(canStartTeamRun({ snapshot: BASE_SNAPSHOT, draft: BASE_SNAPSHOT, goal: 'Check', running: false, busy: false })).toBe(true);
    expect(canStartTeamRun({ snapshot: BASE_SNAPSHOT, draft: BASE_SNAPSHOT, goal: '   ', running: false, busy: false })).toBe(false);
    expect(canStartTeamRun({ snapshot: runningSnapshot, draft: runningSnapshot, goal: 'Check', running: true, busy: false })).toBe(false);

    const switched = applySupervisorChange(
      { supervisor: { id: 'rt-alpha', model: 'alpha-1' }, workers: [{ id: 'rt-beta', model: 'beta-1' }] },
      { id: 'rt-beta', model: 'beta-2' },
    );
    expect(switched).toEqual({ supervisor: { id: 'rt-beta', model: 'beta-2' }, workers: BASE_SNAPSHOT.workers });
    expect(applySupervisorChange(switched, null)).toEqual({ supervisor: null, workers: [] });

    const staleDraft = { supervisor: { id: 'rt-alpha', model: 'missing' }, workers: [] };
    expect(canSaveTeamPolicy({ snapshot: BASE_SNAPSHOT, draft: staleDraft, running: false, busy: false })).toBe(false);
  });

  it('treats the default as a saved setting without changing recipient comparisons or manual goal admission', () => {
    const snapshot = BASE_SNAPSHOT;
    const draft = { ...savedTeamPolicy(snapshot), defaultForObserve: true };
    const options = { snapshot, draft, running: false, busy: false };
    expect(policiesEqual(snapshot, draft)).toBe(true);
    expect(canSaveTeamPolicy(options)).toBe(true);
    expect(canStartTeamRun({ ...options, goal: 'Current saved team' })).toBe(true);
    expect(savedTeamPolicy(snapshot)).not.toHaveProperty('defaultForObserve');
    expect(savedTeamPolicy({ ...snapshot, ...draft })).toEqual(draft);
    expect(canSaveTeamPolicy({ ...options, draft: { ...draft, defaultForObserve: false } })).toBe(false);
    expect(canSaveTeamPolicy({ ...options, snapshot: { ...snapshot, ...draft }, draft: { ...draft, defaultForObserve: false } })).toBe(true);
    expect(canSaveTeamPolicy({ ...options, draft: { supervisor: null, workers: [], defaultForObserve: true } })).toBe(false);
  });

  it('requires new default consent after changing, removing or swapping any recipient', () => {
    const saved = { ...savedTeamPolicy(BASE_SNAPSHOT), defaultForObserve: true };
    const supervisor = saved.supervisor!, worker = saved.workers[0]!;
    expect(applySupervisorChange(saved, supervisor).defaultForObserve).toBe(true);
    const changed = [
      applySupervisorChange(saved, { ...supervisor, model: 'alpha-2' }),
      applySupervisorChange(saved, null),
      toggleTeamPolicyWorker(saved, worker),
      toggleTeamPolicyWorker(saved, { ...worker, model: 'beta-2' }),
      removeInvalidTarget(saved, { role: 'worker', target: worker }),
      removeInvalidTarget(saved, { role: 'supervisor', target: supervisor }),
      swapTeamRoles(saved, worker),
    ];
    for (const next of changed) expect(next.defaultForObserve).toBeUndefined();
    expect(toggleTeamPolicyWorker(changed[2]!, worker).defaultForObserve).toBeUndefined();
  });

  it.each(['en', 'id'] as const)('shows separately reviewed, unchecked Observe default consent for a selected supervisor (%s)', language => {
    const t = MESSAGES[language];
    const markup = (overrides: Partial<ObserveTeamViewProps> = {}) => renderView({ t, ...overrides })
      .match(/<div class="observe-team-default">[\s\S]*?<\/div>/)?.[0];
    const unchecked = markup();
    expect(unchecked).toContain(t.observeTeam.defaultForObserve);
    expect(unchecked).toContain(t.observeTeam.defaultForObserveHint);
    expect(unchecked).not.toContain('checked=""');
    expect(markup({ draft: { ...savedTeamPolicy(BASE_SNAPSHOT), defaultForObserve: true } })).toContain('checked=""');
    expect(markup({ draft: { supervisor: null, workers: [] } })).toBeUndefined();
  });

  it('groups task tree steps chronologically with workers under each supervisor', () => {
    const groups = groupStepsChronologically([
      { id: 'rt-alpha', model: 'alpha-1', name: 'Alpha', role: 'supervisor', task: 'Plan', status: 'completed' },
      { id: 'rt-beta', model: 'beta-1', name: 'Beta', role: 'worker', task: 'Investigate', status: 'completed' },
      { id: 'rt-alpha', model: 'alpha-1', name: 'Alpha', role: 'supervisor', task: 'Synthesize', status: 'completed', text: 'Final' },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.supervisor?.task).toBe('Plan');
    expect(groups[0]?.workers.map(w => w.step.task)).toEqual(['Investigate']);
    expect(groups[1]?.supervisor?.task).toBe('Synthesize');
    expect(groups[1]?.workers).toEqual([]);
  });
});

describe('ObserveTeamView rendering', () => {
  it('renders required i18n keys in EN and ID and empty workspace state', () => {
    expect(t.observeTeam.title).toBeTruthy();
    expect(t.observeTeam.workspace).toBeTruthy();
    expect(t.observeTeam.detail).toBeTruthy();
    expect(t.observeTeam.noWorkspace).toBeTruthy();
    expect(MESSAGES.id.observeTeam.title).toBe('Tim');
    expect(MESSAGES.id.observeTeam.workspace).toBe('Workspace');
    expect(MESSAGES.id.observeTeam.detail).toBe('Detail');
    expect(MESSAGES.id.observeTeam.noWorkspace).toBeTruthy();

    const emptyHtml = renderView({ hasWorkspace: false });
    expect(emptyHtml).toContain(t.observeTeam.noWorkspace);

    const legacy = {} as ObserveTeamHost;
    expect(renderToStaticMarkup(createElement(ObserveTeam, { t, agents: legacy, workspaceId: 'w1' }))).toContain(t.observeTeam.unavailable);
  });

  it('renders supervisor, auto effort, individual model choices, setup issues, notices, task tree, and history', () => {
    const html = renderView({ expandedIds: new Set(['rt-beta']) });
    expect(html).toContain(t.observeTeam.effortAuto);
    expect(html).toContain('role="combobox"');
    expect(html).toContain(t.observeTeam.expandRuntime('Alpha'));
    expect(html).not.toContain('aria-checked="mixed"');
    expect(html.match(/type="checkbox"/g)).toHaveLength(4);
    expect(html).toContain('observe-team-runtime selected');
    expect(html).toContain('beta-1');
    expect(html).toContain('beta-2');
    expect(html).toContain(t.observeTeam.setupIssues);
    expect(html).toContain(t.observeTeam.issues.login);
    expect(html).toContain(t.observeTeam.issues.quota);
    expect(html).toContain(t.observeTeam.noticeNoTools(7));
    expect(html).toContain(t.observeTeam.noticePaidSharing);
    expect(html).toContain('Review caching strategy');
    expect(html).toContain('Summary from supervisor.');
    expect(html).toContain(t.observeTeam.statuses.question);
    expect(html).toContain(t.observeTeam.history);
    expect(html).toContain(t.observeTeam.errors.limit);
    expect(html).toContain('maxLength="8000"');
    expect(html).toContain('<details class="observe-team-step-details" open=""');
    expect(html).toContain('Save team');
  });

  it('disables worker checkboxes when no supervisor is selected', () => {
    const html = renderView({ draft: { supervisor: null, workers: [] }, expandedIds: new Set(['rt-alpha']) });
    expect(html).toContain('disabled=""');
  });

  it('warns on stale selections and locks supervisor during active run', () => {
    const runningSnapshot: ObserveTeamSnapshot = {
      ...BASE_SNAPSHOT,
      runs: [{ id: 'run-live', goal: 'Live consultation', status: 'running', steps: [] }],
    };
    const html = renderView({
      snapshot: runningSnapshot,
      draft: {
        supervisor: { id: 'rt-alpha', model: 'missing-model' },
        workers: [{ id: 'rt-login', model: 'ghost' }],
      },
    });
    expect(html).toContain(t.observeTeam.staleWarning);
    expect(html).toContain(t.observeTeam.supervisorLocked);
    expect(html).toContain(t.observeTeam.stop);
    expect(html).toContain('missing-model');
    expect(html).toContain('ghost');
  });

  it('validates edit paths and builds start/undo RPC requests safely', () => {
    expect(parseEditPaths('')).toEqual({ paths: [], error: 'empty' });
    expect(parseEditPaths('  \n\n ')).toEqual({ paths: [], error: 'empty' });
    expect(parseEditPaths('src/a.ts\n\nsrc/new.ts\n')).toEqual({
      paths: ['src/a.ts', 'src/new.ts'],
      error: null,
    });
    expect(parseEditPaths(['a', 'b', 'c', 'd', 'e', 'f'].join('\n')).error).toBeNull();
    expect(parseEditPaths(['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n')).error).toBe('tooMany');
    expect(parseEditPaths('/etc/passwd').error).toBe('invalid');
    expect(parseEditPaths('..\\secret.ts').error).toBe('invalid');
    expect(parseEditPaths('src/../a.ts').error).toBe('invalid');
    expect(parseEditPaths('src/').error).toBe('invalid');
    expect(parseEditPaths('C:\\file.ts').error).toBe('invalid');
    expect(parseEditPaths('./a.ts').error).toBe('invalid');
    expect(parseEditPaths('src/a.ts\nsrc/a.ts').error).toBe('duplicate');

    const consultReq = buildStartRequest({
      workspaceId: 'w1',
      revision: 3,
      goal: 'Discuss',
      editMode: false,
      editPaths: ['src/a.ts'],
    });
    expect(consultReq).toEqual({ action: 'start', workspaceId: 'w1', revision: 3, goal: 'Discuss' });
    expect('editPaths' in consultReq).toBe(false);

    const editReq = buildStartRequest({
      workspaceId: 'w1',
      revision: 3,
      goal: 'Update',
      editMode: true,
      editPaths: ['src/a.ts', 'src/new.ts'],
    });
    expect(editReq).toEqual({
      action: 'start',
      workspaceId: 'w1',
      revision: 3,
      goal: 'Update',
      editPaths: ['src/a.ts', 'src/new.ts'],
    });

    expect(buildUndoRequest({ workspaceId: 'w1', runId: 'run-9', revision: 4 })).toEqual({
      action: 'undo',
      workspaceId: 'w1',
      runId: 'run-9',
      revision: 4,
    });
  });

  it('enforces direct edit prerequisites and undo eligibility', () => {
    const noWorkerSnap: ObserveTeamSnapshot = { ...BASE_SNAPSHOT, workers: [] };
    expect(canStartTeamRun({
      snapshot: noWorkerSnap,
      draft: noWorkerSnap,
      goal: 'Consult',
      running: false,
      busy: false,
    })).toBe(true);
    expect(canStartTeamRun({
      snapshot: noWorkerSnap,
      draft: noWorkerSnap,
      goal: 'Edit',
      running: false,
      busy: false,
      editMode: true,
      editPaths: ['src/a.ts'],
      editPathsError: null,
    })).toBe(false);
    expect(canStartTeamRun({
      snapshot: BASE_SNAPSHOT,
      draft: BASE_SNAPSHOT,
      goal: 'Edit',
      running: false,
      busy: false,
      editMode: true,
      editPaths: [],
      editPathsError: 'empty',
    })).toBe(false);
    expect(canStartTeamRun({
      snapshot: BASE_SNAPSHOT,
      draft: BASE_SNAPSHOT,
      goal: 'Edit',
      running: false,
      busy: false,
      editMode: true,
      editPaths: ['src/a.ts'],
      editPathsError: null,
    })).toBe(true);

    const changedRun = {
      id: 'run-edit',
      goal: 'Apply change',
      status: 'completed' as const,
      editPaths: ['src/a.ts'],
      changes: [{ path: 'src/a.ts', created: false, beforeHash: 'a', afterHash: 'b' }],
      steps: [],
    };
    expect(canUndoTeamRun({ run: changedRun, busy: false, running: false })).toBe(true);
    expect(canUndoTeamRun({ run: changedRun, busy: true, running: false })).toBe(false);
    expect(canUndoTeamRun({ run: changedRun, busy: false, running: true })).toBe(false);
    expect(canUndoTeamRun({ run: { ...changedRun, undone: true }, busy: false, running: false })).toBe(false);
    expect(canUndoTeamRun({ run: { ...changedRun, status: 'failed' }, busy: false, running: false })).toBe(false);
  });

  it('renders edit mode controls, notices, validation errors, receipts, and undo state in EN and ID', () => {
    expect(MESSAGES.id.observeTeam.editModeToggle).toBeTruthy();
    expect(MESSAGES.id.observeTeam.editSend).toBeTruthy();
    expect(MESSAGES.id.observeTeam.undo).toBeTruthy();
    expect(MESSAGES.id.observeTeam.undoneBadge).toBeTruthy();
    expect(MESSAGES.id.observeTeam.errors.editStart).toBeTruthy();
    expect(MESSAGES.id.observeTeam.errors.undo).toBeTruthy();

    const editHtml = renderView({
      editMode: true,
      editPathsText: 'src/a.ts\n../bad.ts',
      goal: 'Refactor helper',
    });
    expect(editHtml).toContain(t.observeTeam.editModeToggle);
    expect(editHtml).toContain(t.observeTeam.editPathsLabel);
    expect(editHtml).toContain(t.observeTeam.editModeHint);
    expect(editHtml).toContain(t.observeTeam.editNoticeSharing);
    expect(editHtml).toContain(t.observeTeam.editGoalLabel);
    expect(editHtml).toContain(t.observeTeam.editSend);
    expect(editHtml).toContain(t.observeTeam.editPathErrors.invalid);
    expect(editHtml).toContain('aria-invalid="true"');

    const receiptSnapshot: ObserveTeamSnapshot = {
      ...BASE_SNAPSHOT,
      runs: [
        {
          id: 'run-edit-done',
          goal: 'Update docs',
          status: 'completed',
          editPaths: ['src/new.ts', 'src/old.ts'],
          changes: [
            { path: 'src/new.ts', created: true, beforeHash: null, afterHash: 'h1' },
            { path: 'src/old.ts', created: false, beforeHash: 'h2', afterHash: 'h3' },
          ],
          steps: [],
        },
        {
          id: 'run-edit-undone',
          goal: 'Reverted edit',
          status: 'completed',
          editPaths: ['src/prev.ts'],
          changes: [{ path: 'src/prev.ts', created: false, beforeHash: 'h4', afterHash: 'h5' }],
          undone: true,
          steps: [],
        },
      ],
    };
    const receiptHtml = renderView({ snapshot: receiptSnapshot });
    expect(receiptHtml).toContain(t.observeTeam.editModeBadge);
    expect(receiptHtml).toContain('src/new.ts');
    expect(receiptHtml).toContain(t.observeTeam.changeCreated);
    expect(receiptHtml).toContain('src/old.ts');
    expect(receiptHtml).toContain(t.observeTeam.changeEdited);
    expect(receiptHtml).toContain(t.observeTeam.undo);
    expect(receiptHtml).toContain(t.observeTeam.undoneBadge);

    const noWorkerEditHtml = renderView({
      snapshot: { ...BASE_SNAPSHOT, workers: [] },
      draft: { supervisor: BASE_SNAPSHOT.supervisor, workers: [] },
      editMode: true,
      editPathsText: 'src/a.ts',
    });
    expect(noWorkerEditHtml).toContain(t.observeTeam.editRequiresWorker);
  });
});

it('shows separate quota windows, keeps a paused worker optional and blocks edits without an active worker', () => {
  const paused = { id: 'rt-quota', model: 'delta-1' };
  const runtimes: TeamRuntime[] = [...RUNTIMES.slice(0, 3), {
    ...RUNTIMES[3]!, models: [], quota: [
      { scope: 'account', window: '5h', remainingPercent: 0.4 },
      { scope: 'account', window: 'weekly', remainingPercent: 0, resetAt: '2027-01-02T15:00:00Z' },
    ],
  }];
  const snapshot = { ...BASE_SNAPSHOT, runtimes, workers: [paused] };
  const options = { snapshot, draft: snapshot, goal: 'review', running: false, busy: false };
  expect(canStartTeamRun(options)).toBe(true);
  expect(canStartTeamRun({ ...options, editMode: true, editPaths: ['a.js'] })).toBe(false);
  const both = { ...snapshot, workers: [paused, ...BASE_SNAPSHOT.workers] };
  expect(canStartTeamRun({ ...options, snapshot: both, draft: both, editMode: true, editPaths: ['a.js'] })).toBe(true);
  const html = renderView({ snapshot, draft: snapshot, t: MESSAGES.id });
  expect(html).toContain('Mingguan');
  expect(html).toContain('5 jam');
  expect(html).toContain('&lt;1');
  expect(html).toContain(MESSAGES.id.observeTeam.quotaPaused);
  expect(html).not.toContain(MESSAGES.id.observeTeam.staleWarning);
});

describe('Observe Team discovery and quota feedback', () => {
  const codex: TeamRuntime = { id: 'one', name: 'Codex', models: ['model-1', 'model-2'], quota: [
    { scope: 'account', window: 'weekly', remainingPercent: 90 },
    { scope: 'account', window: '5h', remainingPercent: 0 },
  ] };
  const snapshot = { ...BASE_SNAPSHOT, runtimes: [codex], supervisor: { id: 'one', model: 'model-1' }, workers: [] };

  it('shows a skeleton instead of zero agents on the first check, and retains the cards during a retry', () => {
    const loading = renderView({ snapshot: null, loading: true });
    expect(loading).toContain(t.observeTeam.loading);
    expect(loading).toContain('observe-team-skeleton');
    expect(loading).not.toContain(t.observeTeam.available(0));
    const draft = { ...snapshot, workers: [snapshot.supervisor] };
    for (const state of [{ refreshing: true }, { discoveryFailed: true }]) {
      const html = renderView({ snapshot, draft, ...state });
      expect(html).toContain('openai-dark.png');
      expect(html).toContain('aria-valuenow="90"');
      expect(html).toContain('aria-valuenow="0"');
      expect(html).toContain('data-tone="critical"');
      expect(html).toContain('data-tone="high"');
      expect(html).toMatch(/disabled="">Save team/);
      expect(html).toContain(state.discoveryFailed ? t.observeTeam.lastKnown : t.observeTeam.loading);
    }
  });

  it('keeps last readings display-only and discards them on account changes or confirmed removal', () => {
    const previous = quotaRows(snapshot);
    const missing = quotaRows({ ...snapshot, discoveryPartial: true, runtimes: [] }, previous);
    expect(missing[0]?.previous).toBe(true);
    expect(missing[0]).not.toHaveProperty('models');
    const partial = quotaRows({ ...snapshot, runtimes: [{ ...codex, quota: codex.quota!.slice(1) }] }, previous);
    expect(partial[0]?.quota).toEqual([codex.quota![1], { ...codex.quota![0], previous: true }]);
    expect(quotaRows(snapshot, partial)).toEqual(previous);
    expect(quotaRows({ ...snapshot, runtimes: [] }, previous)).toEqual([]);
    const changed = { id: 'two', name: 'Codex', models: ['model-1'] };
    expect(quotaRows({ ...snapshot, discoveryPartial: true, runtimes: [changed] }, previous))
      .toEqual([{ id: 'two', name: 'Codex', quota: [] }]);
  });

  it('keeps missing readings distinct from a spent quota and never selects a whole provider', () => {
    const html = renderView({ snapshot: { ...snapshot, runtimes: [{ ...codex, quota: [] }] },
      draft: snapshot, expandedIds: new Set(['one']) });
    expect(html).toContain(t.observeTeam.quotaUnknown);
    expect(html).not.toContain('role="meter"');
    expect(html).not.toContain('checked=""');
    expect(html).toContain('0/2');
    expect(html).toContain('model-2');
  });
});

describe('Observe Team delegation direction', () => {
  const codex = { id: 'c', model: 'model-c' };
  const gemini = { id: 'a', model: 'model-a' };
  const other = { id: 'x', model: 'model-x' };
  const policy = { supervisor: codex, workers: [other, gemini] };

  it('swaps the explicit pair both ways without granting extra workers or losing other selections', () => {
    const reversed = swapTeamRoles(policy, gemini);
    expect(reversed).toEqual({ supervisor: gemini, workers: [other, codex] });
    expect(swapTeamRoles(reversed, codex)).toEqual(policy);
    expect(swapTeamRoles(policy, { ...gemini, model: 'unselected' })).toBe(policy);
    expect(swapTeamRoles({ supervisor: codex, workers: [codex, gemini] }, gemini).workers).toEqual([codex]);
    expect(swapTeamRoles({ supervisor: null, workers: [] }, codex).supervisor).toBeNull();
  });

  it.each(['en', 'id'] as const)('puts configuration before quota and locks swaps during a run (%s)', language => {
    const t = MESSAGES[language];
    const expandedIds = new Set(['rt-beta']);
    const html = renderView({ t, expandedIds });
    expect(html.indexOf(t.observeTeam.workers + '</h4>')).toBeGreaterThan(html.indexOf(t.observeTeam.supervisor + '</h4>'));
    expect(html.indexOf(t.observeTeam.quotaLeft + '</h4>')).toBeGreaterThan(html.indexOf(t.observeTeam.savePolicy + '</button>'));
    expect(html.match(/class="observe-team-swap"/g)).toHaveLength(1);
    expect(html).toContain(t.observeTeam.swapHint('Beta', 'beta-1', 'alpha-1'));
    const running = { ...BASE_SNAPSHOT, runs: [{ id: 'test', goal: 'test', status: 'running' as const, steps: [] }] };
    for (const state of [{ snapshot: running }, { refreshing: true }, { discoveryFailed: true }]) {
      expect(renderView({ t, expandedIds, ...state })).toContain('class="observe-team-swap" disabled=""');
    }
  });
});

it('shows the expanded text budget only for four active worker selections', () => {
  const workers = RUNTIMES.slice(0, 2).flatMap(r => r.models.map(model => ({ id: r.id, model })));
  const snapshot = { ...BASE_SNAPSHOT, workers };
  expect(renderView({ snapshot, draft: snapshot })).toContain(t.observeTeam.noticeNoTools(9));
  expect(renderView({ snapshot: { ...snapshot, workers: workers.slice(0, 3) }, draft: snapshot })).toContain(t.observeTeam.noticeNoTools(7));
});

describe('saved supervisor goal queue', () => {
  const waiting = { id: 'waiting', goal: 'Waiting report', supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
  const running = { ...BASE_SNAPSHOT.runs[0]!, goal: 'Current analysis', status: 'running' as const };
  const snapshot = { ...BASE_SNAPSHOT, runs: [running], queue: [waiting], queuePaused: true };
  const options = { snapshot, draft: snapshot, goal: 'One more goal', running: true, busy: false };

  it('permits text goals during a run with a saved queue and retains the exact saved supervisor until policy is saved', () => {
    expect(canSubmitTeamGoal(options)).toBe(true);
    expect(canSubmitTeamGoal({ ...options, snapshot: BASE_SNAPSHOT })).toBe(false);
    expect(canSubmitTeamGoal({ ...options, draft: { ...snapshot, supervisor: { id: 'rt-alpha', model: 'alpha-2' } } })).toBe(false);
    expect(canSubmitTeamGoal({ ...options, goal: 'x'.repeat(8001) })).toBe(false);
    expect(canSubmitTeamGoal({ ...options, snapshot: { ...snapshot, queue: Array.from({ length: 20 }, (_, index) => ({ ...waiting, id: `queue-${index}` })) } })).toBe(false);
  });

  it('routes text to enqueue, falls back on older hosts and never queues approved file edits', () => {
    const input = { workspaceId: 'w1', revision: 8, goal: 'Review', editPaths: ['src/main.ts'], editMode: false, queueAvailable: true };
    expect(buildTeamGoalRequest(input)).toEqual({ action: 'enqueue', workspaceId: 'w1', revision: 8, goal: 'Review' });
    expect(buildTeamGoalRequest({ ...input, queueAvailable: false })).toEqual({ action: 'start', workspaceId: 'w1', revision: 8, goal: 'Review' });
    expect(buildTeamGoalRequest({ ...input, editMode: true })).toEqual({ action: 'start', workspaceId: 'w1', revision: 8, goal: 'Review', editPaths: ['src/main.ts'] });
    expect(canSubmitTeamGoal({ ...options, running: false, editMode: true, editPaths: input.editPaths })).toBe(false);
  });

  it('offers source review or copy for each waiting and historical goal only when authorized', () => {
    const second = { ...waiting, id: 'second', goal: 'Next review' };
    const historic = BASE_SNAPSHOT.runs[1]!;
    const overrides = { snapshot: { ...snapshot, runs: [running, historic], queue: [waiting, second] }, draft: snapshot, goal: options.goal, onQueueChange: vi.fn() };
    expect(renderView(overrides)).not.toContain(t.observeTeam.reviewInSource);
    expect(renderView(overrides)).not.toContain(t.observeTeam.copyGoal);
    for (const copy of [MESSAGES.en, MESSAGES.id]) {
      const review = vi.fn();
      const html = renderView({ ...overrides, t: copy, onSendGoalToSource: review });
      expect(html).toContain(copy.observeTeam.queueGoal);
      expect(html).toContain(copy.observeTeam.resumeQueue);
      expect(html).toContain(copy.observeTeam.queueReorder);
      expect(html).toContain('Current analysis');
      expect(html).toContain('Waiting report');
      expect(html).toContain('Alpha · alpha-1');
      expect(html).toContain('Beta · beta-1');
      expect(html.split(copy.observeTeam.reviewInSource)).toHaveLength(6);
      expect(html).toContain(`data-run-id="${historic.id}"`);
      expect(html).toContain(`data-team-queue-id="${waiting.id}"`);
      expect(html).toContain(`data-team-queue-id="${second.id}"`);
      expect(renderView({ ...overrides, t: copy, copySourceGoal: true }).split(copy.observeTeam.copyGoal)).toHaveLength(6);
      expect(review).not.toHaveBeenCalled();
      expect(html.indexOf(copy.observeTeam.supervisorGoal)).toBeLessThan(html.indexOf(copy.observeTeam.savePolicy));
    }
  });

  it('passes only the selected literal goal to its source reviewer and blocks the action while editing', () => {
    const first = vi.fn(), second = vi.fn(), history = BASE_SNAPSHOT.runs[1]!;
    const action = (text: string, onSendGoalToSource: (text: string) => void, disabled = false) => {
      const element = TeamGoalSourceActions({ t, text, disabled, onSendGoalToSource });
      expect(element?.props.disabled).toBe(disabled);
      const button = Children.toArray(element?.props.children).find(child => isValidElement(child) && child.type === 'button');
      if (!isValidElement<{ onClick: () => void }>(button)) throw new Error('Missing source review button');
      return button.props.onClick;
    };
    const literal = `${waiting.goal}
Preserve the line break.`;
    action(literal, first)();
    action(history.goal, second, true)();
    expect(first).toHaveBeenCalledExactlyOnceWith(literal);
    expect(second).not.toHaveBeenCalled();
    action(history.goal, second)();
    expect(second).toHaveBeenCalledExactlyOnceWith(history.goal);

    const copy = TeamGoalSourceActions({ t, text: literal, copySourceGoal: true });
    const group = Children.toArray(copy?.props.children)[0];
    if (!isValidElement<{ children: ReactNode }>(group)) throw new Error('Missing source copy group');
    const button = Children.toArray(group.props.children)[1];
    expect(isValidElement<{ text: string }>(button) && button.props.text).toBe(`/goal ${literal}`);
  });

  it('offers recipient review only for obsolete grants in a paused queue with a saved supervisor', () => {
    const current = { ...snapshot, supervisor: { id: 'rt-alpha', model: 'alpha-2' }, workers: [] };
    const matching = { ...waiting, id: 'matching', supervisor: current.supervisor, workers: [] };
    const withQueue = { ...current, queue: [waiting, matching] };
    for (const copy of [MESSAGES.en, MESSAGES.id]) {
      const props = { t: copy, snapshot: withQueue, draft: withQueue, onQueueChange: vi.fn() };
      const html = renderView(props);
      expect(html.split(copy.observeTeam.queueRebind)).toHaveLength(2);
      expect(html).not.toContain(copy.observeTeam.queueRebindHeading);
      expect(renderView({ ...props, snapshot: { ...withQueue, queuePaused: false } })).not.toContain(copy.observeTeam.queueRebind);
      expect(renderView({ ...props, snapshot: { ...withQueue, supervisor: null } })).not.toContain(copy.observeTeam.queueRebind);
    }
  });

  it('reorders by stable IDs and ignores absent or unchanged positions', () => {
    const ids = ['first', 'second', 'third'];
    expect(moveQueuedGoal(ids, 'first', 'third')).toEqual(['second', 'third', 'first']);
    expect(moveQueuedGoal(ids, 'third', 'first')).toEqual(['third', 'first', 'second']);
    expect(moveQueuedGoal(ids, 'missing', 'first')).toBeUndefined();
    expect(moveQueuedGoal(ids, 'first', 'first')).toBeUndefined();
    expect(ids).toEqual(['first', 'second', 'third']);
  });

  it('loads a forwarded goal once and preserves an existing draft until a separate explicit decision', () => {
    const first = { key: 'one', text: 'Original Codex goal' };
    const second = { key: 'two', text: 'Next Codex goal' };
    const blank = emptyTeamGoalDraft();
    const filled = importTeamGoal(blank, first, true);
    expect(filled.text).toBe(first.text);
    expect(importTeamGoal(filled, first, true)).toBe(filled);
    const pending = importTeamGoal(filled, second, true);
    expect(pending.text).toBe(first.text);
    expect(pending.incoming).toEqual([second]);
    expect(resolveImportedGoal(pending, second.key, true).text).toBe(`${first.text}\n\n${second.text}`);
    expect(resolveImportedGoal(pending, second.key, false).text).toBe(first.text);
    expect(importTeamGoal(blank, first, false)).toMatchObject({ text: '', incoming: [first] });
  });
});

describe('supervisor goal recovery', () => {
  const recipients = { supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
  const failed = { ...BASE_SNAPSHOT.runs[1]!, status: 'failed' as const, recipients };
  const interrupted = { ...failed, id: 'run-interrupted', goal: 'Continue review', status: 'interrupted' as const };
  const first = { id: 'new-head', goal: failed.goal, ...recipients };
  const waiting = { id: 'waiting', goal: 'Later goal', ...recipients };
  const current = { ...BASE_SNAPSHOT, workspaceId: 'w1', supervisor: { id: 'rt-alpha', model: 'alpha-2' },
    runs: [interrupted, failed], queue: [waiting] };

  it('offers review on latest and historical text goals while retaining their original recipients for recovery', () => {
    expect(canRecoverTeamGoal(current, failed, current)).toBe(true);
    const send = vi.fn();
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const html = renderView({ t, snapshot: current, draft: current, onQueueChange: send });
      expect(html.split(t.observeTeam.recoverGoalReview)).toHaveLength(3);
      expect(html).not.toContain(t.observeTeam.recoverGoalConfirm);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps legacy source review and omits recovery for edited, applied, busy or already recovered goals', () => {
    const ineligibleRuns = [
      { ...failed, recipients: undefined },
      { ...failed, editPaths: ['src/main.ts'] },
      { ...failed, applying: true },
      { ...failed, requeuedAs: first.id },
      { ...failed, status: 'stopped' as const },
    ];
    for (const run of ineligibleRuns) {
      const html = renderView({ snapshot: { ...current, runs: [run] }, draft: current,
        onSendGoalToSource: vi.fn(), onQueueChange: vi.fn() });
      expect(html).not.toContain(t.observeTeam.recoverGoalReview);
      expect(html).toContain(t.observeTeam.reviewInSource);
    }
    expect(canRecoverTeamGoal({ ...current, runs: [{ ...failed, status: 'paused' }] }, failed, current)).toBe(false);
    expect(canRecoverTeamGoal({ ...current, queue: Array(20).fill(waiting) }, failed, current)).toBe(false);
    expect(canRecoverTeamGoal(current, failed, { ...current, defaultForObserve: true })).toBe(false);
  });

  it('requires the exact recovered goal at the front of the paused queue with its original run marker', () => {
    const next = { ...current, revision: current.revision + 1, queue: [first, waiting], queuePaused: true,
      runs: [interrupted, { ...failed, requeuedAs: first.id }] };
    expect(confirmsTeamGoalRecovery(current, next, failed, 'w1')).toBe(true);
    for (const bad of [
      { workspaceId: 'w2' },
      { revision: current.revision },
      { queuePaused: false },
      { queue: [waiting, first] },
      { queue: [{ ...first, goal: 'Changed' }, waiting] },
      { queue: [{ ...first, supervisor: current.supervisor }, waiting] },
      { runs: current.runs },
    ]) expect(confirmsTeamGoalRecovery(current, { ...next, ...bad }, failed, 'w1')).toBe(false);
  });

  it('keeps the original source in both records when recovering a linked goal', () => {
    const source: TeamSourceLink = { sourceId: 'claude-code', sessionId: 'observed-one', threadId: 'source-thread' };
    const run = { ...failed, source, status: 'interrupted' as const, sourceChanged: true };
    const previous = { ...current, sourceLinks: true as const, runs: [run] };
    const recovered = { ...run, requeuedAs: first.id };
    const linkedHead = { ...first, source };
    const next = { ...previous, revision: previous.revision + 1, queue: [linkedHead, waiting], queuePaused: true, runs: [recovered] };
    expect(canRecoverTeamGoal(previous, run, previous)).toBe(true);
    expect(canRecoverTeamGoal(current, run, current)).toBe(false);
    expect(confirmsTeamGoalRecovery(previous, next, run, 'w1')).toBe(true);
    expect(confirmsTeamGoalRecovery(previous, { ...next, queue: [first, waiting] }, run, 'w1')).toBe(false);
    expect(confirmsTeamGoalRecovery(previous, { ...next, runs: [{ ...recovered, source: undefined }] }, run, 'w1')).toBe(false);
  });
});

describe('source-linked Team display', () => {
  const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'observed-one', threadId: 'thread-one' };
  const goal = 'Inspect the new layout';
  const native: ObservedCodexNativeQueueStatus = {
    sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [], goal: { status: 'active', objective: goal },
  };
  const snapshot = { ...BASE_SNAPSHOT, sourceLinks: true as const, routeKey: 'route-one', queue: [] };

  it('allows a held run to continue only after checking its active goal and keeps Stop available', () => {
    const held = { ...BASE_SNAPSHOT.runs[0]!, source, goal, status: 'paused' as const, sourcePaused: true as const,
      steps: [{ ...BASE_SNAPSHOT.runs[0]!.steps[1]!, status: 'running' as const, text: undefined }] };
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const props = { t, snapshot: { ...snapshot, runs: [held] } };
      const waiting = renderView({ ...props, sourceSnapshot: { ...native, goal: { status: 'paused', objective: goal } } });
      expect(waiting).toContain(t.observeTeam.sourceHoldWaiting);
      expect(waiting).toContain(t.observeTeam.sourceStepHeld);
      expect(waiting).toMatch(/data-team-goal-hold="paused"[^]*?class="observe-team-btn primary" disabled=""/);
      expect(waiting).toContain(t.observeTeam.stop);
      const active = renderView({ ...props, sourceSnapshot: native });
      expect(active).toContain(t.observeTeam.sourceHoldReady);
      expect(active).toMatch(/data-team-goal-hold="active"[^]*?class="observe-team-btn primary">/);
      const away = renderView({ ...props, sourceSnapshot: { ...native, sessionId: 'another' }, openSource: () => () => {} });
      expect(away).toContain(t.observeTeam.checkSourceResume);
      expect(away).toContain(t.observeTeam.queueOpenSource);
      for (const bad of [{ ...native, goal: { status: 'active' as const, objective: 'Different' } },
        { ...native, state: 'private' as const }, { ...native, goal: { status: 'complete' as const, objective: 'Different' } }]) {
        const changed = renderView({ ...props, sourceSnapshot: bad });
        expect(changed).toContain(t.observeTeam.sourceHoldChanged);
        expect(changed).toMatch(/data-team-goal-hold="changed"[^]*?class="observe-team-btn primary" disabled=""/);
      }
      expect(renderView({ ...props, snapshot: { ...snapshot, runs: [{ ...held, sourcePaused: undefined }] } }))
        .not.toContain('data-team-goal-hold');
    }
  });

  it('identifies exact native holds and terminal states while keeping Stop available in both languages', () => {
    const recipients = { supervisor: snapshot.supervisor!, workers: snapshot.workers };
    const codexSource = { ...source, codexCreatedAt: 11 };
    const held = { ...BASE_SNAPSHOT.runs[0]!, source: codexSource, goal, status: 'paused' as const, sourcePaused: true as const, recipients };
    const goalSnapshot = { ...native, writeEnabled: true, revision: 'a'.repeat(64),
      goal: { status: 'active' as const, objective: goal, codexCreatedAt: 11 } };
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const props = { t, snapshot: { ...snapshot, codexGoalControl: true as const, runs: [held] }, onControlCodexGoal: vi.fn() };
      for (const status of ['usageLimited', 'budgetLimited', 'blocked', 'complete'] as const) {
        const sourceSnapshot = { ...goalSnapshot, goal: { ...goalSnapshot.goal, status } };
        const html = renderView({ ...props, sourceSnapshot });
        expect(html).toContain(t.observeTeam.sourceHoldStates[status]);
        expect(html).toMatch(new RegExp(`data-team-goal-hold="${status}"[^]*?class="observe-team-btn primary" disabled=""`));
        expect(html).not.toContain(t.observeTeam.codexResumeBoth);
        expect(html).toContain(t.observeTeam.stop);
      }
      const different = renderView({ ...props, sourceSnapshot: { ...goalSnapshot,
        goal: { ...goalSnapshot.goal, status: 'usageLimited', codexCreatedAt: 12 } } });
      expect(different).toContain(t.observeTeam.sourceHoldChanged);
      expect(different).not.toContain(t.observeTeam.sourceHoldStates.usageLimited);

      const antigravitySource = { ...source, sourceId: 'antigravity' as const, goalId: 'a'.repeat(64) };
      const cancelled = renderView({ ...props, snapshot: { ...props.snapshot, runs: [{ ...held, source: antigravitySource }] },
        sourceSnapshot: { ...native, goal: { status: 'cancelled', objective: goal, instanceId: antigravitySource.goalId } } });
      expect(cancelled).toContain(t.observeTeam.sourceHoldStates.cancelled);
      expect(cancelled).toMatch(/data-team-goal-hold="cancelled"[^]*?class="observe-team-btn primary" disabled=""/);
    }
  });

  it('uses a recorded limit away from the source while allowing host verification, and prefers a current active goal', () => {
    const held = { ...BASE_SNAPSHOT.runs[0]!, source, goal, status: 'paused' as const, sourcePaused: true as const, sourceLimit: 'budgetLimited' as const };
    const props = { snapshot: { ...snapshot, runs: [held] } };
    const away = renderView({ ...props, sourceSnapshot: { ...native, sessionId: 'another' }, openSource: () => () => {} });
    expect(away).toContain(t.observeTeam.sourceHoldStates.budgetLimited);
    expect(away).toContain(t.observeTeam.queueOpenSource);
    expect(away).toContain(t.observeTeam.checkSourceResume);
    expect(away).toMatch(/data-team-goal-hold="budgetLimited"[^]*?class="observe-team-btn primary">/);
    const active = renderView({ ...props, sourceSnapshot: native });
    expect(active).toContain(t.observeTeam.sourceHoldReady);
    expect(active).not.toContain(t.observeTeam.sourceHoldStates.budgetLimited);
    expect(active).toMatch(/data-team-goal-hold="active"[^]*?class="observe-team-btn primary">/);
  });

  it('shows source outcomes as interrupted Team history and does not offer recovery', () => {
    const interrupted = { ...BASE_SNAPSHOT.runs[1]!, source, goal, status: 'interrupted' as const, sourceChanged: true,
      recipients: { supervisor: snapshot.supervisor!, workers: snapshot.workers } };
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      for (const sourceOutcome of ['blocked', 'complete', 'cancelled'] as const) {
        const original = sourceOutcome === 'cancelled'
          ? { ...source, sourceId: 'antigravity' as const, goalId: 'a'.repeat(64) } : source;
        const run = { ...interrupted, source: original, sourceOutcome };
        const current = { ...snapshot, runs: [BASE_SNAPSHOT.runs[0]!, run] };
        const html = renderView({ t, snapshot: current, draft: current, onQueueChange: vi.fn() });
        expect(html).toContain(t.observeTeam.statuses.interrupted);
        expect(html).toContain(t.observeTeam.linkedOutcomes[sourceOutcome]);
        expect(html).not.toContain(t.observeTeam.linkedInterrupted);
        expect(html).not.toContain(t.observeTeam.recoverGoalReview);
        expect(canRecoverTeamGoal(current, run, current)).toBe(false);
        expect(canRecoverTeamGoal(current, interrupted, current)).toBe(true);
      }
    }
  });

  it('shows the linked draft and status while locking file edits, local editing, and source-side delivery', () => {
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const props = { t, snapshot, goal, goalSource: source, copySourceGoal: true, onSendGoalToSource: vi.fn() };
      const ready = renderView({ ...props, snapshot: { ...snapshot, runs: [] }, sourceSnapshot: native });
      expect(ready).toContain(t.observeTeam.linkedSource('Codex'));
      expect(ready).toContain(t.observeTeam.linkedStates.ready);
      expect(ready).toMatch(/id="observe-team-goal"[^>]*readOnly=""/i);
      expect(ready).not.toContain(t.observeTeam.editModeToggle);
      expect(ready).not.toContain(t.observeTeam.reviewInSource);
      expect(ready).toContain(t.observeTeam.detachLinkedGoal);
      expect(ready).not.toMatch(/type="submit"[^>]*disabled=""/);
      const paused = renderView({ ...props, sourceSnapshot: { ...native, goal: { status: 'paused', objective: goal } } });
      expect(paused).toContain(goal);
      expect(paused).toContain(t.observeTeam.linkedStates.paused);
      expect(paused).toMatch(/type="submit"[^>]*disabled=""/);
    }
  });

  it('masks unsubmitted drafts and incoming text when source access is lost', () => {
    for (const sourceSnapshot of [undefined, { ...native, state: 'private' as const }, { ...native, threadId: 'other-thread' }]) {
      const html = renderView({ t: MESSAGES.en, snapshot: { ...snapshot, runs: [] }, goal, goalSource: source, sourceSnapshot,
        incomingGoals: [{ key: 'another', text: 'Hidden incoming draft', source }] });
      expect(html).not.toContain(goal);
      expect(html).not.toContain('Hidden incoming draft');
      expect(html).toContain('disabled="">' + MESSAGES.en.observeTeam.detachLinkedGoal);
      expect(html).toMatch(/type="submit"[^>]*disabled=""/);
    }
  });

  it('shows a linked draft hold or outcome only when the approved source text still matches', () => {
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const props = { t, snapshot: { ...snapshot, runs: [] }, goal, goalSource: source,
        incomingGoals: [{ key: 'incoming-one', text: goal, source }] };
      const usageLimited = { ...native, goal: { status: 'usageLimited' as const, objective: goal } };
      const exact = renderView({ ...props, sourceSnapshot: usageLimited });
      expect(exact.split(t.observeTeam.linkedStates.usageLimited)).toHaveLength(3);
      expect(exact).not.toContain(goal);
      expect(exact).toMatch(/type="submit"[^>]*disabled=""/);
      const mismatch = renderView({ ...props, sourceSnapshot: { ...usageLimited, goal: { ...usageLimited.goal, objective: 'A different goal' } } });
      expect(mismatch).toContain(t.observeTeam.linkedStates.changed);
      expect(mismatch).not.toContain(t.observeTeam.linkedStates.usageLimited);
    }
  });

  it('shows the source for a paused run, queued goal, and interrupted history with their linked editing controls absent', () => {
    const running = { ...BASE_SNAPSHOT.runs[0]!, source, status: 'paused' as const };
    const history = { ...BASE_SNAPSHOT.runs[1]!, source, status: 'interrupted' as const, sourceChanged: true };
    const queued = { id: 'queued-one', goal, source, supervisor: snapshot.supervisor!, workers: [] };
    const linked = { ...snapshot, runs: [running, history], queue: [queued] };
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const html = renderView({ t, snapshot: linked, copySourceGoal: 'text', draft: linked, onQueueChange: vi.fn(), onSendGoalToSource: vi.fn() });
      expect(html.split(t.observeTeam.linkedSource('Codex'))).toHaveLength(4);
      expect(html).toContain(t.observeTeam.linkedInterrupted);
      expect(html).not.toContain(`aria-label="${t.observeTeam.queueEdit}"`);
      expect(html).not.toContain(`>${t.observeTeam.editGoal}</button>`);
      expect(html).not.toContain(t.observeTeam.reviewInSource);
      expect(html).toContain(t.observeTeam.resume);
    }
  });
});

describe('project goal controls', () => {
  const run = { id: 'current', goal: 'Check layout', status: 'running' as const, steps: [], elapsedMs: 61_000, activeSince: 2000 };
  it('accumulates active time across intervals and leaves old history untimed', () => {
    expect(goalDuration(run, 5000)).toBe('00:01:04');
    expect(goalDuration(run, 0)).toBe('00:01:01');
    expect(goalDuration({ ...run, elapsedMs: 91_200_000 }, 2000)).toBe('25:20:00');
    expect(goalDuration(BASE_SNAPSHOT.runs[0]!, 99999)).toBeNull();
    for (const status of ['paused', 'completed', 'failed', 'interrupted', 'stopped'] as const) {
      expect(goalDuration({ ...run, status }, 99_999)).toBe('00:01:01');
    }
  });
  it('locks new work and permits editing and resuming a paused goal in both languages', () => {
    const snapshot = { ...BASE_SNAPSHOT, runs: [{ ...run, status: 'paused' as const }] };
    expect(hasRunningRun(snapshot)).toBe(true);
    expect(canSaveTeamPolicy({ snapshot, draft: { ...snapshot, workers: [] }, running: true, busy: false })).toBe(false);
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const html = renderView({ snapshot, t });
      expect(html).toContain(t.observeTeam.resume);
      expect(html).toContain(t.observeTeam.editGoal);
      expect(html).toContain(t.observeTeam.stop);
      expect(html).toContain('00:01:01');
      expect(html).not.toContain('id="observe-team-goal"');
    }
  });
  it('removes controls during atomic writes and after completion', () => {
    for (const current of [{ ...run, applying: true }, { ...run, status: 'completed' as const }]) {
      const html = renderView({ snapshot: { ...BASE_SNAPSHOT, runs: [current] } });
      expect(html).toContain('role="timer"');
      expect(html).not.toContain(t.observeTeam.editGoal);
      expect(html).not.toContain(t.observeTeam.pause);
      expect(html).not.toContain(t.observeTeam.stop);
    }
  });
});

it('retains an uncertain inspector draft and requires acknowledgement before another send', () => {
  const html = renderView({ goal: 'Inspect the latest result', onAcknowledgeDelivery: vi.fn() });
  expect(html).toContain('Inspect the latest result');
  expect(html).toContain(t.observedCodexNativeQueue.directUnknown);
  expect(html).toContain(t.observedCodexNativeQueue.retryDirect);
  expect(html).toMatch(/type="submit"[^>]*disabled=""/);
});

it('only accepts a source review receipt for the unchanged paused queue and recipients', () => {
  const source: TeamSourceLink = { sessionId: 'watched', threadId: 'native', sourceId: 'codex', itemId: 'pending' };
  const supervisor = BASE_SNAPSHOT.supervisor!, workers = BASE_SNAPSHOT.workers;
  const first = { id: 'one', goal: 'Unrelated', supervisor, workers };
  const item = { ...first, id: 'two', goal: 'Review source', source };
  const input = { action: 'refreshQueuedSource', itemId: item.id, goal: 'Inspect changes' } as const;
  const previous = { ...BASE_SNAPSHOT, workspaceId: 'workspace', queuePaused: true, sourceLinks: true as const,
    queueSourceReview: true as const, queue: [first, item], routeKey: 'saved-route' };
  const reviewed = { ...item, goal: input.goal };
  const next = { ...previous, revision: previous.revision + 1, queue: [first, reviewed] };
  expect(confirmsQueuedSourceReview(previous, next, input, 'workspace')).toBe(true);
  for (const bad of [
    { workspaceId: 'other' }, { routeKey: 'replaced' }, { queuePaused: false }, { revision: previous.revision },
    { queueSourceReview: undefined }, { queue: [first, item] }, { queue: [reviewed, first] }, { queue: [reviewed] },
    { queue: [{ ...first, goal: 'Unexpected edit' }, reviewed] }, { queue: [first, { ...reviewed, workers: [] }] },
    { queue: [first, { ...reviewed, id: 'other' }] }, { queue: [first, { ...reviewed, source: { ...source, itemId: 'other' } }] },
  ]) expect(confirmsQueuedSourceReview(previous, { ...next, ...bad }, input, 'workspace')).toBe(false);
});

it('requires a confirmed, item-specific Codex acknowledgement before dismissing a dual edit', () => {
  const source: TeamSourceLink = { sessionId: 'watched', threadId: 'native', sourceId: 'codex', itemId: 'pending' };
  const item = { id: 'one', goal: 'Original', source, supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
  const input = { action: 'editQueuedCodexSource', itemId: item.id, sourceRevision: 'a'.repeat(64), goal: 'Updated' } as const;
  const previous = { ...BASE_SNAPSHOT, workspaceId: 'workspace', queuePaused: true, sourceLinks: true as const,
    codexSourceEdit: true as const, queueSourceReview: true as const, queue: [item], routeKey: 'approved' };
  const next = { ...previous, revision: previous.revision + 1, queue: [{ ...item, goal: input.goal }],
    sourceEdit: { itemId: item.id, outcome: 'confirmed' as const } };
  expect(confirmsQueuedSourceReview(previous, next, input, 'workspace')).toBe(true);
  for (const sourceEdit of [undefined, { itemId: 'other', outcome: 'confirmed' as const },
    { itemId: item.id, outcome: 'changed' as const }, { itemId: item.id, outcome: 'unknown' as const }]) {
    expect(confirmsQueuedSourceReview(previous, { ...next, sourceEdit }, input, 'workspace')).toBe(false);
  }
});

it('requires a receipt for the exact linked goal, recipients and Team transition', () => {
  const source = { sourceId: 'codex', sessionId: 'session-a', threadId: 'thread-a' } as const;
  const run = { ...BASE_SNAPSHOT.runs[0]!, source, recipients: { supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers },
    status: 'running' as const };
  const previous: ObserveTeamSnapshot = { ...BASE_SNAPSHOT, runs: [run], workspaceId: 'workspace', codexGoalControl: true };
  const held = { ...run, status: 'paused' as const, sourcePaused: true as const };
  const next: ObserveTeamSnapshot = { ...previous, revision: previous.revision + 1, runs: [held],
    goalControl: { runId: run.id, intent: 'pause', outcome: 'confirmed' } };
  const confirms = (patch: Partial<ObserveTeamSnapshot>) =>
    confirmsTeamCodexControl(previous, { ...next, ...patch }, run.id, 'pause', 'workspace');
  expect(confirms({})).toBe(true);
  expect(confirms({ workspaceId: 'other' })).toBe(false);
  expect(confirms({ revision: previous.revision })).toBe(false);
  expect(confirms({ goalControl: undefined })).toBe(false);
  expect(confirms({ goalControl: { ...next.goalControl!, outcome: 'unknown' } })).toBe(false);
  expect(confirms({ goalControl: { ...next.goalControl!, intent: 'resume' } })).toBe(false);
  for (const changed of [{ ...held, goal: 'Replaced' }, { ...held, sourcePaused: undefined },
    { ...held, source: { ...source, sessionId: 'other' } }, { ...held, recipients: { ...run.recipients, workers: [] } }]) {
    expect(confirms({ runs: [changed] })).toBe(false);
  }
  expect(confirmsTeamCodexControl(next, { ...previous, revision: next.revision + 1,
    goalControl: { runId: run.id, intent: 'resume', outcome: 'confirmed' } }, run.id, 'resume', 'workspace')).toBe(true);
});

it('accepts a Team move only after both revisions, exact acknowledgement and unchanged neighbours', () => {
  const row = { id: 'a', goal: 'First', supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
  const moved = { ...row, id: 'b', goal: 'Move' };
  const previous: ObserveTeamSnapshot = { ...BASE_SNAPSHOT, workspaceId: 'workspace', queueHandoffEnabled: true,
    queuePaused: true, queue: [row, moved] };
  const receipt = { itemId: moved.id, outcome: 'confirmed' as const };
  const next = { ...previous, revision: previous.revision + 2, queue: [row], handoffReceipt: receipt };
  const confirm = (patch: Partial<ObserveTeamSnapshot>) => confirmsTeamHandoff(previous, { ...next, ...patch }, moved.id, 'workspace', 'confirmed');
  const held = { ...previous, revision: previous.revision + 1, queueHandoff: { itemId: moved.id,
    target: { sourceId: 'codex' as const, sessionId: 'watched', threadId: 'thread' } } };
  expect(confirm({})).toBe(true);
  for (const patch of [
    { revision: held.revision }, { workspaceId: 'other' }, { queuePaused: false }, { handoffReceipt: undefined },
    { handoffReceipt: { ...receipt, itemId: 'other' } }, { handoffReceipt: { ...receipt, outcome: 'unknown' as const } },
    { queue: [moved] }, { queue: [row, moved] }, { queue: [{ ...row, goal: 'Changed' }] }, { queueHandoff: held.queueHandoff },
  ]) expect(confirm(patch)).toBe(false);
  const kept = { ...previous, revision: next.revision };
  expect(confirmsTeamHandoff(held, kept, moved.id, 'workspace', 'kept')).toBe(true);
  expect(confirmsTeamHandoff(held, next, moved.id, 'workspace', 'kept')).toBe(false);
  expect(confirmsTeamHandoff(previous, { ...kept, handoffReceipt: { ...receipt, outcome: 'changed' } }, moved.id, 'workspace', 'changed')).toBe(true);
});

it('requires an exact receipt, unchanged recipients and the expected paused queue after withdrawal', () => {
  const row = { id: 'a', goal: 'First', supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
  const last = { ...row, id: 'b', goal: 'Last' };
  const source = { sourceId: 'codex' as const, sessionId: 'watched', threadId: 'thread', itemId: 'pending' };
  const linked = { ...row, id: 'linked', source, goal: 'Remove this' };
  const previous: ObserveTeamSnapshot = { ...BASE_SNAPSHOT, workspaceId: 'workspace', runs: [], sourceLinks: true,
    queueSourceWithdrawal: true, queuePaused: true, queue: [row, linked, last] };
  const receipt = { itemId: linked.id, outcome: 'confirmed' as const };
  const next = { ...previous, revision: previous.revision + 1, queue: [row, last], sourceWithdrawal: receipt };
  const confirm = (patch: Partial<ObserveTeamSnapshot>) => confirmsTeamWithdrawal(previous, { ...next, ...patch }, linked.id, 'workspace');
  expect(confirm({})).toBe(true);
  for (const patch of [
    { revision: previous.revision }, { workspaceId: 'other' }, { queuePaused: false }, { sourceWithdrawal: undefined },
    { sourceWithdrawal: { ...receipt, itemId: 'other' } }, { sourceWithdrawal: { ...receipt, outcome: 'unknown' as const } },
    { queue: [last, row] }, { queue: [row] }, { queue: [row, { ...last, goal: 'Changed' }] },
    { queue: [{ ...row, workers: [] }, last] }, { queue: [row, { ...last, source }] },
  ]) expect(confirm(patch)).toBe(false);
});

it.each(['toTeam', 'toCodex'] as const)('accepts only the exact reviewed order and no changed recipients for %s', direction => {
  const local = { id: 'local', goal: 'Unrelated', supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
  const linked = (id: string) => ({ ...local, id, goal: 'Review ' + id,
    source: { sourceId: 'codex' as const, sessionId: 'observed', threadId: 'thread', itemId: 'prompt-' + id } });
  const a = linked('a'), b = linked('b');
  const previous: ObserveTeamSnapshot = { ...BASE_SNAPSHOT, workspaceId: 'workspace', queuePaused: true,
    queue: [a, local, b], sourceLinks: true, queueOrderSync: true, codexOrderSync: true };
  const status: ObservedCodexNativeQueueStatus = { sessionId: 'observed', threadId: 'thread', state: 'ready',
    revision: 'b'.repeat(64), writeEnabled: true, reorderEnabled: true,
    items: [b, a].map(row => ({ id: row.source.itemId, text: row.goal, editable: true, nonTextItems: 0 })) };
  const input = { action: 'syncQueuedOrder' as const, itemId: a.id, direction, sourceItemIds: status.items.map(row => row.id),
    ...(direction === 'toCodex' ? { sourceRevision: status.revision } : {}) };
  const queue = direction === 'toTeam' ? [b, local, a] : [a, local, b];
  const sourceOrder = { itemId: a.id, direction, outcome: 'confirmed' as const };
  const next = { ...previous, revision: previous.revision + 1, queue, sourceOrder };
  const confirm = (patch: Partial<ObserveTeamSnapshot>) => confirmsTeamOrder(previous, { ...next, ...patch }, status, input, 'workspace');
  expect(confirm({})).toBe(true);
  for (const patch of [{ queue: [...queue].reverse() }, { queue: [queue[0]!, queue[2]!, local] }, { queuePaused: false },
    { queue: [queue[0]!, { ...local, workers: [] }, queue[2]!] }, { sourceOrder: undefined }, { workspaceId: 'other' },
    { revision: previous.revision }, { sourceOrder: { ...sourceOrder, itemId: b.id } },
    { sourceOrder: { ...sourceOrder, outcome: 'unknown' as const } }]) expect(confirm(patch)).toBe(false);
  expect(confirmsTeamOrder(previous, next, status, { ...input, sourceItemIds: ['wrong'] }, 'workspace')).toBe(false);
  expect(confirmsTeamOrder(previous, next, status, { ...input, sourceRevision: 'wrong' }, 'workspace')).toBe(false);
});

it('confirms an explicitly linked Codex reorder only with the complete writable prompt set and exact paused transition', () => {
  const local = { id: 'local', goal: 'Keep this slot', supervisor: BASE_SNAPSHOT.supervisor!, workers: BASE_SNAPSHOT.workers };
  const linked = (id: string, promptId: string) => ({ ...local, id, goal: 'Review ' + id,
    source: { sourceId: 'codex' as const, sessionId: 'observed', threadId: 'thread', itemId: promptId } });
  const dragged = linked('dragged', 'prompt-a');
  const target = linked('target', 'prompt-b');
  const third = linked('third', 'prompt-c');
  const tail = { ...local, id: 'tail', goal: 'Keep tail slot' };
  const previous: ObserveTeamSnapshot = { ...BASE_SNAPSHOT, workspaceId: 'workspace', routeKey: 'route', queue: [dragged, local, target, third, tail],
    queuePaused: true, sourceLinks: true, queueOrderFollow: true, queueOrderSync: true, codexOrderSync: true, queueLinkedReorder: true };
  const status: ObservedCodexNativeQueueStatus = { sessionId: 'observed', threadId: 'thread', state: 'ready',
    revision: 'c'.repeat(64), writeEnabled: true, reorderEnabled: true,
    items: [dragged, target, third].map(row => ({ id: row.source.itemId, text: row.goal, editable: true, nonTextItems: 0 })) };
  const input = { action: 'reorderLinkedCodex' as const, itemId: dragged.id, toItemId: target.id, sourceRevision: status.revision! };
  const reordered = { ...previous, revision: previous.revision + 1, queue: [target, local, dragged, third, tail], queuePaused: true,
    sourceOrder: { itemId: dragged.id, direction: 'toCodex' as const, outcome: 'confirmed' as const } };
  const confirm = (patch: Partial<ObserveTeamSnapshot> = {}, reviewed = status) =>
    confirmsTeamOrder(previous, { ...reordered, ...patch }, reviewed, input, 'workspace');

  expect(confirm()).toBe(true);
  for (const patch of [
    { queue: [target, dragged, local, third, tail] },
    { queue: [target, local, dragged, tail, third] },
    { queue: [target, local, dragged, { ...third, workers: [] }, tail] },
    { revision: previous.revision }, { routeKey: 'other' }, { workspaceId: 'other' }, { queuePaused: false },
    { sourceLinks: undefined }, { queueOrderFollow: undefined }, { queueOrderSync: undefined }, { codexOrderSync: undefined },
    { queueLinkedReorder: undefined }, { sourceOrder: undefined },
    { sourceOrder: { itemId: target.id, direction: 'toCodex' as const, outcome: 'confirmed' as const } },
    { sourceOrder: { itemId: dragged.id, direction: 'toTeam' as const, outcome: 'confirmed' as const } },
    { sourceOrder: { itemId: dragged.id, direction: 'toCodex' as const, outcome: 'unknown' as const } },
  ]) expect(confirm(patch)).toBe(false);
  expect(confirm({}, { ...status, items: status.items.slice(0, 2) })).toBe(false);
  expect(confirm({}, { ...status, items: status.items.map((item, i) => i ? item : { ...item, editable: false }) })).toBe(false);
  expect(confirm({}, { ...status, items: status.items.map((item, i) => i ? item : { ...item, nonTextItems: 1 }) })).toBe(false);
  expect(confirm({}, { ...status, revision: 'wrong' })).toBe(false);
  expect(confirmsTeamOrder(previous, reordered, status, { ...input, toItemId: 'missing' }, 'workspace')).toBe(false);
});
