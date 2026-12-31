import type { ObserveTeamSnapshot, TeamRuntime } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import {
  applySupervisorChange,
  buildStartRequest,
  buildTeamGoalRequest,
  buildUndoRequest,
  canSaveTeamPolicy,
  canStartTeamRun,
  canSubmitTeamGoal,
  canUndoTeamRun,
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
  staleTargets,
  swapTeamRoles,
  toggleWorkerModel,
} from '../src/observe/ObserveTeam';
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
    expect(html.match(/type="checkbox"/g)).toHaveLength(3);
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

  it('keeps a running goal and queue publicly distinct and shows both handoff buttons only when authorized', () => {
    const second = { ...waiting, id: 'second', goal: 'Next review' };
    const overrides = { snapshot: { ...snapshot, queue: [waiting, second] }, draft: snapshot, goal: options.goal, onQueueChange: vi.fn() };
    expect(renderView(overrides)).not.toContain(t.observeTeam.reviewInSource);
    for (const copy of [MESSAGES.en, MESSAGES.id]) {
      const html = renderView({ ...overrides, t: copy, onSendGoalToSource: vi.fn() });
      expect(html).toContain(copy.observeTeam.queueGoal);
      expect(html).toContain(copy.observeTeam.resumeQueue);
      expect(html).toContain(copy.observeTeam.queueReorder);
      expect(html).toContain('Current analysis');
      expect(html).toContain('Waiting report');
      expect(html).toContain('Alpha · alpha-1');
      expect(html).toContain('Beta · beta-1');
      expect(html.split(copy.observeTeam.reviewInSource)).toHaveLength(3);
      expect(html.indexOf(copy.observeTeam.supervisorGoal)).toBeLessThan(html.indexOf(copy.observeTeam.savePolicy));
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
