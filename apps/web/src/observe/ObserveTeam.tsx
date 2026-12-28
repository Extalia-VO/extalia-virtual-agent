import { teamTargetPaused } from '@extalia/platform';
import type {
  AgentHostApi,
  ObserveTeamRequest,
  ObserveTeamSnapshot,
  TeamPolicy,
  TeamRun,
  TeamRuntime,
  TeamStep,
  TeamTarget,
} from '@extalia/platform';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import './observeTeam.css';

export type ObserveTeamHost = AgentHostApi & {
  observeTeam?: (request: ObserveTeamRequest) => Promise<ObserveTeamSnapshot>;
};

export interface ObserveTeamProps {
  t: Messages;
  agents: ObserveTeamHost;
  workspaceId: string;
}

const POLL_INTERVAL_MS = 2500;
export const MAX_EDIT_PATHS = 6;

export type EditPathsError = 'empty' | 'tooMany' | 'invalid' | 'duplicate';

function isValidRelativeFilePath(value: string): boolean {
  if (!value || value.length > 260 || /[\p{Cc}:\\]/u.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (value.endsWith('/') || value.endsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  const segments = value.split(/[\\/]/);
  for (const segment of segments) {
    if (!segment || segment.startsWith('.') || /[ .]$/.test(segment)) return false;
  }
  return true;
}

export function parseEditPaths(raw: string): { paths: string[]; error: EditPathsError | null } {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (lines.length === 0) return { paths: [], error: 'empty' };
  if (lines.length > MAX_EDIT_PATHS) return { paths: lines, error: 'tooMany' };
  const seen = new Set<string>();
  for (const line of lines) {
    if (!isValidRelativeFilePath(line)) return { paths: lines, error: 'invalid' };
    if (seen.has(line)) return { paths: lines, error: 'duplicate' };
    seen.add(line);
  }
  return { paths: lines, error: null };
}

export function buildStartRequest(input: {
  workspaceId: string;
  revision: number;
  goal: string;
  editMode: boolean;
  editPaths: string[];
}): ObserveTeamRequest {
  if (input.editMode) {
    return {
      action: 'start',
      workspaceId: input.workspaceId,
      revision: input.revision,
      goal: input.goal,
      editPaths: input.editPaths,
    };
  }
  return {
    action: 'start',
    workspaceId: input.workspaceId,
    revision: input.revision,
    goal: input.goal,
  };
}

export function buildUndoRequest(input: {
  workspaceId: string;
  runId: string;
  revision: number;
}): ObserveTeamRequest {
  return {
    action: 'undo',
    workspaceId: input.workspaceId,
    runId: input.runId,
    revision: input.revision,
  };
}

export function canUndoTeamRun(input: {
  run: TeamRun;
  busy: boolean;
  running: boolean;
}): boolean {
  if (input.busy || input.running) return false;
  if (input.run.status !== 'completed') return false;
  if (!input.run.changes || input.run.changes.length === 0) return false;
  if (input.run.undone) return false;
  return true;
}

export function targetKey(target: TeamTarget): string {
  return `${target.id}\u0000${target.model}`;
}

export function readyRuntimes(runtimes: readonly TeamRuntime[]): TeamRuntime[] {
  return runtimes.filter(runtime => !runtime.issue && runtime.models.length > 0);
}

export function issueRuntimes(runtimes: readonly TeamRuntime[]): TeamRuntime[] {
  return runtimes.filter(runtime => Boolean(runtime.issue));
}

export function isTargetAvailable(target: TeamTarget | null, runtimes: readonly TeamRuntime[]): boolean {
  if (!target) return false;
  const runtime = readyRuntimes(runtimes).find(item => item.id === target.id);
  return Boolean(runtime && runtime.models.includes(target.model));
}

export interface StaleTeamTarget {
  role: 'supervisor' | 'worker';
  target: TeamTarget;
}

export function staleTargets(policy: TeamPolicy, runtimes: readonly TeamRuntime[]): StaleTeamTarget[] {
  const result: StaleTeamTarget[] = [];
  if (policy.supervisor && !isTargetAvailable(policy.supervisor, runtimes)) {
    result.push({ role: 'supervisor', target: policy.supervisor });
  }
  for (const worker of policy.workers) {
    if (!isTargetAvailable(worker, runtimes)) {
      result.push({ role: 'worker', target: worker });
    }
  }
  return result;
}

export function runtimeSelectionState(runtime: TeamRuntime, workers: readonly TeamTarget[]): 'none' | 'partial' | 'all' {
  if (!runtime.models.length) return 'none';
  const selected = new Set(workers.filter(worker => worker.id === runtime.id).map(worker => worker.model));
  let count = 0;
  for (const model of runtime.models) {
    if (selected.has(model)) count += 1;
  }
  if (count === 0) return 'none';
  if (count === runtime.models.length) return 'all';
  return 'partial';
}

export function toggleRuntimeModels(workers: readonly TeamTarget[], runtime: TeamRuntime): TeamTarget[] {
  const state = runtimeSelectionState(runtime, workers);
  const kept = workers.filter(worker => worker.id !== runtime.id || !runtime.models.includes(worker.model));
  if (state === 'all') return kept;
  const existing = new Set(kept.map(targetKey));
  const added: TeamTarget[] = [];
  for (const model of runtime.models) {
    const next = { id: runtime.id, model };
    if (!existing.has(targetKey(next))) {
      added.push(next);
      existing.add(targetKey(next));
    }
  }
  return [...kept, ...added];
}

export function toggleWorkerModel(workers: readonly TeamTarget[], target: TeamTarget): TeamTarget[] {
  const key = targetKey(target);
  const exists = workers.some(item => targetKey(item) === key);
  if (exists) return workers.filter(item => targetKey(item) !== key);
  return [...workers, target];
}

export function removeInvalidTarget(policy: TeamPolicy, entry: StaleTeamTarget): TeamPolicy {
  if (entry.role === 'supervisor') return { ...policy, supervisor: null };
  const key = targetKey(entry.target);
  return { ...policy, workers: policy.workers.filter(worker => targetKey(worker) !== key) };
}

export function hasRunningRun(snapshot: Pick<ObserveTeamSnapshot, 'runs'> | null): boolean {
  return Boolean(snapshot?.runs.some(run => run.status === 'running'));
}

export function normalizeTargetList(targets: readonly TeamTarget[]): string[] {
  return [...new Set(targets.map(targetKey))].sort();
}

export function targetsEqual(a: TeamTarget | null, b: TeamTarget | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.model === b.model;
}

export function policiesEqual(a: TeamPolicy, b: TeamPolicy): boolean {
  if (!targetsEqual(a.supervisor, b.supervisor)) return false;
  const left = normalizeTargetList(a.workers);
  const right = normalizeTargetList(b.workers);
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

export function applySupervisorChange(policy: TeamPolicy, supervisor: TeamTarget | null): TeamPolicy {
  if (!supervisor) return { supervisor: null, workers: [] };
  return {
    supervisor,
    workers: policy.workers.filter(worker => worker.id !== supervisor.id),
  };
}

export function canSaveTeamPolicy(input: {
  snapshot: ObserveTeamSnapshot | null;
  draft: TeamPolicy;
  running: boolean;
  busy: boolean;
}): boolean {
  if (!input.snapshot || input.busy) return false;
  if (policiesEqual(input.snapshot, input.draft) || (!input.draft.supervisor && input.draft.workers.length)) return false;
  const { runtimes, workers } = input.snapshot;
  if (staleTargets(input.draft, runtimes).some(item => item.role === 'supervisor' ||
    !teamTargetPaused(runtimes, item.target) || !workers.some(worker => targetsEqual(worker, item.target)))) return false;
  if (input.running && !targetsEqual(input.snapshot.supervisor, input.draft.supervisor)) return false;
  return true;
}

export function canStartTeamRun(input: {
  snapshot: ObserveTeamSnapshot | null;
  draft: TeamPolicy;
  goal: string;
  running: boolean;
  busy: boolean;
  editMode?: boolean;
  editPaths?: string[];
  editPathsError?: EditPathsError | null;
}): boolean {
  if (!input.snapshot || input.busy || input.running) return false;
  if (!policiesEqual(input.snapshot, input.draft)) return false;
  if (!input.goal.trim()) return false;
  if (!isTargetAvailable(input.snapshot.supervisor, input.snapshot.runtimes)) return false;
  const { runtimes } = input.snapshot;
  if (staleTargets(input.snapshot, runtimes).some(item => !teamTargetPaused(runtimes, item.target))) return false;
  if (input.editMode) {
    if (!input.snapshot.workers.some(worker => isTargetAvailable(worker, runtimes))) return false;
    if (input.editPathsError) return false;
    if (!input.editPaths || input.editPaths.length < 1 || input.editPaths.length > MAX_EDIT_PATHS) return false;
  }
  return true;
}

function formatRunError(t: Messages, error: TeamRun['error']): string | null {
  if (!error) return null;
  return t.observeTeam.errors[error] ?? t.observeTeam.errors.generic;
}

function IndeterminateCheckbox({
  checked,
  indeterminate,
  disabled,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

function StepNode({ t, step, openByDefault = false }: { t: Messages; step: TeamStep; openByDefault?: boolean }) {
  const roleLabel = step.role === 'supervisor' ? t.observeTeam.roleSupervisor : t.observeTeam.roleWorker;
  return (
    <div className={`observe-team-step ${step.role}`}>
      <div className="observe-team-step-head">
        <span className="observe-team-step-name">{step.name}</span>
        <span className={`observe-team-status ${step.status}`}>
          {step.quotaExhausted ? t.observeTeam.quotaExhausted : t.observeTeam.statuses[step.status]}
        </span>
      </div>
      <div className="observe-team-step-meta">
        {roleLabel} · {step.model}
      </div>
      {step.task && <p className="observe-team-step-task">{step.task}</p>}
      {step.text && (
        <details className="observe-team-step-details" open={openByDefault || undefined}>
          <summary>{t.observeTeam.showText}</summary>
          <p className="observe-team-step-text">{step.text}</p>
        </details>
      )}
    </div>
  );
}

interface ChronologicalGroup {
  supervisor?: TeamStep;
  supervisorIndex?: number;
  workers: { step: TeamStep; index: number }[];
}

export function groupStepsChronologically(steps: readonly TeamStep[]): ChronologicalGroup[] {
  const groups: ChronologicalGroup[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.role === 'supervisor') {
      groups.push({ supervisor: step, supervisorIndex: index, workers: [] });
    } else {
      const current = groups[groups.length - 1];
      if (current) {
        current.workers.push({ step, index });
      } else {
        groups.push({ workers: [{ step, index }] });
      }
    }
  }
  return groups;
}

function finalAnswerStepIndex(steps: readonly TeamStep[]): number {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index]?.role === 'supervisor' && steps[index]?.text) return index;
  }
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index]?.text) return index;
  }
  return -1;
}

function RunCard({
  t,
  run,
  busy,
  running,
  undoing,
  onStop,
  onUndo,
}: {
  t: Messages;
  run: TeamRun;
  busy: boolean;
  running: boolean;
  undoing: boolean;
  onStop: (runId: string) => void;
  onUndo?: (runId: string) => void;
}) {
  const errorText = formatRunError(t, run.error);
  const groups = groupStepsChronologically(run.steps);
  const openIndex = finalAnswerStepIndex(run.steps);
  const hasChanges = Boolean(run.changes && run.changes.length > 0);
  const isEditRun = Boolean(run.editPaths && run.editPaths.length > 0);
  const undoAllowed = canUndoTeamRun({ run, busy, running });

  return (
    <div className="observe-team-run" data-run-id={run.id}>
      <div className="observe-team-run-head">
        <div className="observe-team-run-title">
          <p className="observe-team-run-goal">{run.goal}</p>
          {isEditRun && (
            <span className="observe-team-pill">{t.observeTeam.editModeBadge}</span>
          )}
        </div>
        <span className={`observe-team-status ${run.status}`}>
          {t.observeTeam.statuses[run.status]}
        </span>
      </div>
      {errorText && (
        <div className="observe-team-alert error" role="alert">
          {errorText}
        </div>
      )}
      {hasChanges && run.changes && (
        <div className="observe-team-changes-box">
          <div className="observe-team-changes-head">
            <span>{t.observeTeam.changesTitle}</span>
            {run.undone && (
              <span className="observe-team-status undone">{t.observeTeam.undoneBadge}</span>
            )}
          </div>
          <ul className="observe-team-changes" aria-label={t.observeTeam.changesTitle}>
            {run.changes.map(change => (
              <li key={`${run.id}-${change.path}`} className="observe-team-change-item">
                <code className="observe-team-change-path">{change.path}</code>
                <span className={`observe-team-change-badge ${change.created ? 'created' : 'edited'}`}>
                  {change.created ? t.observeTeam.changeCreated : t.observeTeam.changeEdited}
                </span>
              </li>
            ))}
          </ul>
          {run.status === 'completed' && !run.undone && (
            <div className="observe-team-actions">
              <button
                type="button"
                className="observe-team-btn"
                disabled={!undoAllowed}
                onClick={() => onUndo?.(run.id)}
              >
                <Icon name="refresh" />
                <span>{undoing ? t.observeTeam.undoing : t.observeTeam.undo}</span>
              </button>
            </div>
          )}
        </div>
      )}
      {run.status === 'running' && (
        <div className="observe-team-actions">
          <button
            type="button"
            className="observe-team-btn danger"
            disabled={busy}
            onClick={() => onStop(run.id)}
          >
            <Icon name="stop" />
            <span>{busy ? t.observeTeam.stopping : t.observeTeam.stop}</span>
          </button>
        </div>
      )}
      {groups.length > 0 && (
        <ul className="observe-team-tree" aria-label={t.observeTeam.taskTree}>
          {groups.map((group, groupIndex) => (
            <li key={`group-${groupIndex}`}>
              {group.supervisor && (
                <StepNode
                  t={t}
                  step={group.supervisor}
                  openByDefault={group.supervisorIndex === openIndex}
                />
              )}
              {group.workers.length > 0 && (
                <ul>
                  {group.workers.map(({ step, index }) => (
                    <li key={`${step.id}-${step.model}-w-${index}`}>
                      <StepNode
                        t={t}
                        step={step}
                        openByDefault={index === openIndex}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface ObserveTeamViewProps {
  t: Messages;
  snapshot: ObserveTeamSnapshot | null;
  draft: TeamPolicy;
  goal: string;
  editMode?: boolean;
  editPathsText?: string;
  undoingRunId?: string | null;
  expandedIds: ReadonlySet<string>;
  loading: boolean;
  refreshing: boolean;
  saving: boolean;
  starting: boolean;
  stopping: boolean;
  error: string | null;
  notice: string | null;
  supported: boolean;
  hasWorkspace: boolean;
  onRefresh: () => void;
  onSupervisorChange: (target: TeamTarget | null) => void;
  onToggleRuntime: (runtime: TeamRuntime) => void;
  onToggleWorkerModel: (target: TeamTarget) => void;
  onToggleExpand: (runtimeId: string) => void;
  onRemoveStale: (entry: StaleTeamTarget) => void;
  onSavePolicy: () => void;
  onGoalChange: (value: string) => void;
  onEditModeChange?: (enabled: boolean) => void;
  onEditPathsChange?: (value: string) => void;
  onStart: () => void;
  onStop: (runId: string) => void;
  onUndo?: (runId: string) => void;
}

export function ObserveTeamView(props: ObserveTeamViewProps) {
  const { t, snapshot, draft, goal, expandedIds } = props;
  const copy = t.observeTeam;
  const latest = useRef<HTMLDivElement>(null);
  const submitted = useRef(false);
  useEffect(() => {
    if (submitted.current && !props.starting) {
      submitted.current = false;
      if (!props.error) latest.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [props.starting, props.error]);

  if (!props.hasWorkspace) {
    return (
      <section className="observe-team" aria-label={copy.title}>
        <p className="observe-team-muted">{copy.noWorkspace}</p>
      </section>
    );
  }

  if (!props.supported) {
    return (
      <section className="observe-team" aria-label={copy.title}>
        <p className="observe-team-muted">{copy.unavailable}</p>
      </section>
    );
  }

  const runtimes = snapshot?.runtimes ?? [];
  const ready = readyRuntimes(runtimes);
  const issues = issueRuntimes(runtimes);
  const running = hasRunningRun(snapshot);
  const editMode = Boolean(props.editMode);
  const editPathsText = props.editPathsText ?? '';
  const parsedEditPaths = parseEditPaths(editPathsText);
  const busy = props.saving || props.starting || props.stopping || Boolean(props.undoingRunId);
  const dirty = snapshot ? !policiesEqual(snapshot, draft) : false;
  const unavailable = staleTargets(draft, runtimes);
  const paused = unavailable.filter(item => teamTargetPaused(runtimes, item.target));
  const stale = unavailable.filter(item => !teamTargetPaused(runtimes, item.target));
  const usage = runtimes.filter(item => item.quota?.length || (!item.issue && item.models.length));
  const otherRuntimes = draft.supervisor
    ? ready.filter(runtime => runtime.id !== draft.supervisor?.id)
    : ready;
  const selectedSupervisorRuntime = draft.supervisor
    ? ready.find(runtime => runtime.id === draft.supervisor?.id)
    : undefined;
  const saveAllowed = canSaveTeamPolicy({ snapshot, draft, running, busy });
  const startAllowed = canStartTeamRun({
    snapshot,
    draft,
    goal,
    running,
    busy,
    editMode,
    editPaths: parsedEditPaths.paths,
    editPathsError: parsedEditPaths.error,
  });
  const latestRun = snapshot?.runs[0];
  const historyRuns = snapshot?.runs.slice(1) ?? [];

  const hasSupervisor = Boolean(draft.supervisor);
  const missingSavedWorker = editMode && (!snapshot || !snapshot.workers.some(w => isTargetAvailable(w, runtimes)) ||
    !draft.workers.some(w => isTargetAvailable(w, runtimes)));
  const showPathError = editMode && parsedEditPaths.error && editPathsText.trim().length > 0;

  return (
    <section className="observe-team" aria-label={copy.title}>
      <header className="observe-team-header">
        <div className="observe-team-header-status">
          <span className="observe-team-muted">{copy.available(ready.length)}</span>
          {running && <span className="observe-team-pill live">{copy.polling}</span>}
        </div>
        <div className="observe-team-header-actions">
          <button
            type="button"
            className="observe-team-icon-btn"
            aria-label={props.refreshing ? copy.refreshing : copy.refresh}
            title={copy.refresh}
            disabled={props.refreshing || props.loading}
            onClick={props.onRefresh}
          >
            <Icon name="refresh" />
          </button>
        </div>
      </header>

      {props.error && (
        <div className="observe-team-alert error" role="alert">
          {props.error}
        </div>
      )}
      {props.notice && (
        <div className="observe-team-alert ok" role="status">
          {props.notice}
        </div>
      )}

      {props.loading && !snapshot ? (
        <p className="observe-team-muted">{copy.loading}</p>
      ) : (
        <>
          {usage.length > 0 && (
            <div className="observe-team-section">
              <div className="observe-team-section-head"><h4>{copy.quotaLeft}</h4></div>
              {usage.map(item => (
                <div key={item.id} className="observe-team-quota">
                  <strong>{item.name}</strong>
                  {!item.quota?.length && <span className="observe-team-muted">{copy.quotaUnknown}</span>}
                  {item.quota?.map((q, index) => (
                    <span key={index} className={q.remainingPercent <= 20 ? 'low' : undefined}>
                      {copy.quotaScope[q.scope]} {copy.quotaWindow[q.window]} · {q.remainingPercent > 0 && q.remainingPercent < 1 ? '<1' : Math.floor(q.remainingPercent)}%
                      {q.resetAt && <small>{copy.quotaReset} {new Date(q.resetAt).toLocaleString(copy.quotaLocale, {
                        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
                      })}</small>}
                    </span>
                  ))}
                </div>
              ))}
            </div>
          )}
          {paused.length > 0 && (
            <div className="observe-team-alert warn" role="status">
              <strong>{copy.quotaPaused}</strong>
              {paused.map(item => (
                <div key={targetKey(item.target)} className="observe-team-stale-item">
                  <span>{item.role === 'supervisor' ? copy.roleSupervisor : copy.roleWorker} · {item.target.model}</span>
                  <button type="button" className="observe-team-stale-remove" disabled={busy || (running && item.role === 'supervisor')}
                    aria-label={copy.removeInvalid(item.target.model)} onClick={() => props.onRemoveStale(item)}>×</button>
                </div>
              ))}
            </div>
          )}
          {stale.length > 0 && (
            <div className="observe-team-alert warn" role="alert">
              <span>{copy.staleWarning}</span>
              <ul className="observe-team-stale-list">
                {stale.map(entry => {
                  const label = entry.target.model;
                  return (
                    <li key={`${entry.role}-${targetKey(entry.target)}`} className="observe-team-stale-item">
                      <span>
                        {entry.role === 'supervisor' ? copy.roleSupervisor : copy.roleWorker}: {label} ({copy.staleBadge})
                      </span>
                      <button
                        type="button"
                        className="observe-team-stale-remove"
                        disabled={busy || (running && entry.role === 'supervisor')}
                        aria-label={copy.removeInvalid(label)}
                        onClick={() => props.onRemoveStale(entry)}
                      >
                        ×
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <div className="observe-team-section">
            <div className="observe-team-section-head">
              <h4>{copy.supervisor}</h4>
              <span className="observe-team-pill">{copy.effortAuto}</span>
            </div>
            {ready.length === 0 ? (
              <p className="observe-team-muted">{copy.noReadyRuntimes}</p>
            ) : (
              <>
                <div className="observe-team-field">
                  <select
                    id="observe-team-supervisor"
                    aria-label={copy.supervisor}
                    value={draft.supervisor?.id ?? ''}
                    disabled={running || busy}
                    onChange={event => {
                      const nextId = event.target.value;
                      if (!nextId) {
                        props.onSupervisorChange(null);
                        return;
                      }
                      const nextRuntime = ready.find(item => item.id === nextId);
                      const firstModel = nextRuntime?.models[0];
                      props.onSupervisorChange(firstModel ? { id: nextId, model: firstModel } : null);
                    }}
                  >
                    <option value="">{copy.supervisorNone}</option>
                    {draft.supervisor && !selectedSupervisorRuntime && (
                      <option value={draft.supervisor.id}>
                        {draft.supervisor.id} ({copy.staleBadge})
                      </option>
                    )}
                    {ready.map(runtime => (
                      <option key={runtime.id} value={runtime.id}>
                        {runtime.name}
                      </option>
                    ))}
                  </select>
                </div>

                {draft.supervisor && (
                  <div className="observe-team-field">
                    <label htmlFor="observe-team-supervisor-model">{copy.model}</label>
                    <select
                      id="observe-team-supervisor-model"
                      value={draft.supervisor.model}
                      disabled={running || busy}
                      onChange={event => {
                        if (!draft.supervisor) return;
                        props.onSupervisorChange({ id: draft.supervisor.id, model: event.target.value });
                      }}
                    >
                      {!selectedSupervisorRuntime?.models.includes(draft.supervisor.model) && (
                        <option value={draft.supervisor.model}>
                          {draft.supervisor.model} ({copy.staleBadge})
                        </option>
                      )}
                      {selectedSupervisorRuntime?.models.map(model => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </>
            )}
            {running && <p className="observe-team-muted">{copy.supervisorLocked}</p>}
          </div>

          <div className="observe-team-section">
            <div className="observe-team-section-head">
              <h4>{copy.workers}</h4>
            </div>
            <p className="observe-team-muted">{copy.workersHint}</p>
            {otherRuntimes.length === 0 ? (
              <p className="observe-team-muted">{copy.noWorkers}</p>
            ) : (
              <ul className="observe-team-runtime-list">
                {otherRuntimes.map(runtime => {
                  const state = runtimeSelectionState(runtime, draft.workers);
                  const selectedModels = new Set(
                    draft.workers.filter(worker => worker.id === runtime.id).map(worker => worker.model),
                  );
                  const selectedCount = runtime.models.filter(model => selectedModels.has(model)).length;
                  const expanded = expandedIds.has(runtime.id);
                  return (
                    <li
                      key={runtime.id}
                      className={`observe-team-runtime${state !== 'none' ? ' selected' : ''}`}
                    >
                      <div className="observe-team-runtime-row">
                        <label className="observe-team-runtime-check">
                          <IndeterminateCheckbox
                            checked={state === 'all'}
                            indeterminate={state === 'partial'}
                            disabled={busy || !hasSupervisor}
                            ariaLabel={copy.selectAllModels(runtime.name)}
                            onChange={() => props.onToggleRuntime(runtime)}
                          />
                          <span className="observe-team-runtime-name">{runtime.name}</span>
                        </label>
                        <span className="observe-team-runtime-count">
                          {copy.selectedCount(selectedCount, runtime.models.length)}
                        </span>
                        <button
                          type="button"
                          className="observe-team-expand"
                          aria-expanded={expanded}
                          aria-label={copy.expandRuntime(runtime.name)}
                          onClick={() => props.onToggleExpand(runtime.id)}
                        >
                          <Icon name="chevron" />
                        </button>
                      </div>
                      {expanded && (
                        <ul className="observe-team-models">
                          {runtime.models.map(model => {
                            const checked = selectedModels.has(model);
                            return (
                              <li key={model} className="observe-team-model-item">
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={busy || !hasSupervisor}
                                    onChange={() => props.onToggleWorkerModel({ id: runtime.id, model })}
                                  />
                                  <span>{model}</span>
                                </label>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="observe-team-actions">
              <button
                type="button"
                className="observe-team-btn"
                disabled={!saveAllowed}
                onClick={props.onSavePolicy}
              >
                {props.saving ? copy.savingPolicy : copy.savePolicy}
              </button>
            </div>
            {dirty && <p className="observe-team-muted">{copy.policyUnsaved}</p>}
          </div>

          {issues.length > 0 && (
            <div className="observe-team-section">
              <div className="observe-team-section-head">
                <h4>{copy.setupIssues}</h4>
              </div>
              <ul className="observe-team-issues">
                {issues.map(runtime => (
                  <li key={runtime.id} className="observe-team-issue-item">
                    <strong>{runtime.name}</strong>
                    <span className="observe-team-issue-badge">
                      {runtime.issue ? copy.issues[runtime.issue] : copy.issues.unavailable}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="observe-team-section">
            <label className="observe-team-toggle">
              <input
                type="checkbox"
                checked={editMode}
                disabled={busy}
                onChange={event => props.onEditModeChange?.(event.target.checked)}
              />
              <span>{copy.editModeToggle}</span>
            </label>
            {editMode && (
              <div className="observe-team-field">
                <label htmlFor="observe-team-edit-paths">{copy.editPathsLabel}</label>
                <textarea
                  id="observe-team-edit-paths"
                  value={editPathsText}
                  placeholder={copy.editPathsPlaceholder}
                  disabled={busy}
                  aria-describedby="observe-team-edit-paths-hint"
                  aria-invalid={showPathError ? true : undefined}
                  onChange={event => props.onEditPathsChange?.(event.target.value)}
                />
                <p id="observe-team-edit-paths-hint" className="observe-team-muted">
                  {copy.editModeHint}
                </p>
                {showPathError && parsedEditPaths.error && (
                  <p className="observe-team-field-error" role="alert">
                    {copy.editPathErrors[parsedEditPaths.error]}
                  </p>
                )}
                {missingSavedWorker && (
                  <p className="observe-team-field-error" role="alert">
                    {copy.editRequiresWorker}
                  </p>
                )}
              </div>
            )}
            <div className="observe-team-field">
              <label htmlFor="observe-team-goal">{editMode ? copy.editGoalLabel : copy.goalLabel}</label>
              <textarea
                id="observe-team-goal"
                value={goal}
                maxLength={8000}
                placeholder={editMode ? copy.editGoalPlaceholder : copy.goalPlaceholder}
                disabled={busy}
                onChange={event => props.onGoalChange(event.target.value)}
              />
            </div>
            <div className="observe-team-notices">
              <p>{editMode ? copy.editNoticeSharing : copy.noticeNoTools}</p>
              <p>{copy.noticePaidSharing}</p>
            </div>
            <div className="observe-team-actions">
              <button
                type="button"
                className="observe-team-btn primary"
                disabled={!startAllowed}
                onClick={() => { submitted.current = true; props.onStart(); }}
              >
                <Icon name={editMode ? 'edit' : 'send'} />
                <span>
                  {editMode
                    ? (props.starting ? copy.editStarting : copy.editSend)
                    : (props.starting ? copy.starting : copy.send)}
                </span>
              </button>
            </div>
          </div>

          <div className="observe-team-section" ref={latest} aria-live="polite">
            <div className="observe-team-section-head">
              <h4>{copy.activeRun}</h4>
            </div>
            {latestRun ? (
              <RunCard
                t={t}
                run={latestRun}
                busy={busy}
                running={running}
                undoing={props.undoingRunId === latestRun.id}
                onStop={props.onStop}
                onUndo={props.onUndo}
              />
            ) : (
              <p className="observe-team-muted">{copy.noRuns}</p>
            )}
            {historyRuns.length > 0 && (
              <details className="observe-team-history">
                <summary>
                  {copy.history} ({historyRuns.length})
                </summary>
                <div className="observe-team-history-list">
                  {historyRuns.map(run => (
                    <RunCard
                      key={run.id}
                      t={t}
                      run={run}
                      busy={busy}
                      running={running}
                      undoing={props.undoingRunId === run.id}
                      onStop={props.onStop}
                      onUndo={props.onUndo}
                    />
                  ))}
                </div>
              </details>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export function ObserveTeam({ t, agents, workspaceId }: ObserveTeamProps) {
  const trimmedWorkspaceId = workspaceId.trim();
  const hasWorkspace = trimmedWorkspaceId.length > 0;
  const rpc = agents.observeTeam;
  const supported = typeof rpc === 'function';

  const [snapshot, setSnapshot] = useState<ObserveTeamSnapshot | null>(null);
  const [draft, setDraft] = useState<TeamPolicy>({ supervisor: null, workers: [] });
  const [goal, setGoal] = useState('');
  const [editMode, setEditMode] = useState(false);
  const [editPathsText, setEditPathsText] = useState('');
  const [undoingRunId, setUndoingRunId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(hasWorkspace && supported);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const dirtyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    dirtyRef.current = snapshot ? !policiesEqual(snapshot, draft) : false;
  }, [snapshot, draft]);

  const applySnapshot = useCallback((next: ObserveTeamSnapshot, preserveDraft: boolean) => {
    setSnapshot(next);
    if (!preserveDraft) {
      setDraft({ supervisor: next.supervisor, workers: next.workers });
    }
  }, []);

  useEffect(() => {
    if (!hasWorkspace || !rpc) return;
    let active = true;
    rpc({ action: 'read', workspaceId: trimmedWorkspaceId })
      .then(next => {
        if (!active || !mountedRef.current) return;
        applySnapshot(next, false);
        setError(null);
      })
      .catch(() => {
        if (!active || !mountedRef.current) return;
        setError(t.observeTeam.errors.generic);
      })
      .finally(() => {
        if (!active || !mountedRef.current) return;
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applySnapshot, hasWorkspace, rpc, t.observeTeam.errors.generic, trimmedWorkspaceId]);

  const running = useMemo(() => hasRunningRun(snapshot), [snapshot]);

  useEffect(() => {
    if (!hasWorkspace || !rpc || !running) return;
    let active = true;
    const timer = setInterval(() => {
      rpc({ action: 'read', workspaceId: trimmedWorkspaceId })
        .then(next => {
          if (!active || !mountedRef.current) return;
          applySnapshot(next, dirtyRef.current);
        })
        .catch(() => {
          if (!active || !mountedRef.current) return;
          setError(t.observeTeam.errors.generic);
        });
    }, POLL_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [applySnapshot, hasWorkspace, rpc, running, t.observeTeam.errors.generic, trimmedWorkspaceId]);

  const handleRefresh = useCallback(() => {
    if (!hasWorkspace || !rpc) return;
    setRefreshing(true);
    setError(null);
    setNotice(null);
    rpc({ action: 'refresh', workspaceId: trimmedWorkspaceId })
      .then(next => {
        if (!mountedRef.current) return;
        applySnapshot(next, dirtyRef.current);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setError(t.observeTeam.errors.generic);
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setRefreshing(false);
      });
  }, [applySnapshot, hasWorkspace, rpc, t.observeTeam.errors.generic, trimmedWorkspaceId]);

  useEffect(() => {
    if (!snapshot || running || refreshing || saving || starting || stopping || undoingRunId) return;
    const now = Date.now();
    const resets = snapshot.runtimes.flatMap(item => item.quota ?? [])
      .filter(q => q.remainingPercent === 0 && q.resetAt)
      .map(q => Date.parse(q.resetAt!) - now).filter(ms => ms > 0);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') handleRefresh();
    }, Math.min(300_000, ...resets.map(ms => Math.max(10_000, ms + 1500))));
    return () => clearInterval(timer);
  }, [snapshot, running, refreshing, saving, starting, stopping, undoingRunId, handleRefresh]);

  const handleSavePolicy = useCallback(() => {
    if (!hasWorkspace || !rpc || !snapshot) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    rpc({ action: 'save', workspaceId: trimmedWorkspaceId, revision: snapshot.revision, policy: draft })
      .then(next => {
        if (!mountedRef.current) return;
        applySnapshot(next, false);
        setNotice(t.observeTeam.policySaved);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setError(t.observeTeam.errors.generic);
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setSaving(false);
      });
  }, [applySnapshot, draft, hasWorkspace, rpc, snapshot, t.observeTeam.errors.generic, t.observeTeam.policySaved, trimmedWorkspaceId]);

  const handleStart = useCallback(() => {
    if (!hasWorkspace || !rpc || !snapshot) return;
    const trimmedGoal = goal.trim();
    if (!trimmedGoal) return;
    const parsed = parseEditPaths(editPathsText);
    if (editMode && (parsed.error || parsed.paths.length === 0 || snapshot.workers.length === 0)) {
      return;
    }
    const request = buildStartRequest({
      workspaceId: trimmedWorkspaceId,
      revision: snapshot.revision,
      goal: trimmedGoal,
      editMode,
      editPaths: parsed.paths,
    });
    setStarting(true);
    setError(null);
    setNotice(null);
    rpc(request)
      .then(next => {
        if (!mountedRef.current) return;
        applySnapshot(next, false);
        setGoal('');
        if (editMode) {
          setEditMode(false);
          setEditPathsText('');
        }
      })
      .catch(() => {
        if (!mountedRef.current) return;
        void rpc({ action: 'read', workspaceId: trimmedWorkspaceId }).then(next => {
          if (mountedRef.current) applySnapshot(next, true);
        }).catch(() => undefined);
        setError(editMode ? t.observeTeam.errors.editStart : t.observeTeam.errors.generic);
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setStarting(false);
      });
  }, [
    applySnapshot,
    editMode,
    editPathsText,
    goal,
    hasWorkspace,
    rpc,
    snapshot,
    t.observeTeam.errors.editStart,
    t.observeTeam.errors.generic,
    trimmedWorkspaceId,
  ]);

  const handleStop = useCallback((runId: string) => {
    if (!hasWorkspace || !rpc) return;
    setStopping(true);
    setError(null);
    rpc({ action: 'stop', workspaceId: trimmedWorkspaceId, runId })
      .then(next => {
        if (!mountedRef.current) return;
        applySnapshot(next, dirtyRef.current);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setError(t.observeTeam.errors.generic);
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setStopping(false);
      });
  }, [applySnapshot, hasWorkspace, rpc, t.observeTeam.errors.generic, trimmedWorkspaceId]);

  const handleUndo = useCallback((runId: string) => {
    if (!hasWorkspace || !rpc || !snapshot) return;
    setUndoingRunId(runId);
    setError(null);
    setNotice(null);
    rpc(buildUndoRequest({ workspaceId: trimmedWorkspaceId, runId, revision: snapshot.revision }))
      .then(next => {
        if (!mountedRef.current) return;
        applySnapshot(next, dirtyRef.current);
        setNotice(t.observeTeam.undoDone);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setError(t.observeTeam.errors.undo);
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setUndoingRunId(null);
      });
  }, [applySnapshot, hasWorkspace, rpc, snapshot, t.observeTeam.errors.undo, t.observeTeam.undoDone, trimmedWorkspaceId]);

  const handleToggleExpand = useCallback((runtimeId: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(runtimeId)) next.delete(runtimeId);
      else next.add(runtimeId);
      return next;
    });
  }, []);

  return (
    <ObserveTeamView
      t={t}
      snapshot={snapshot}
      draft={draft}
      goal={goal}
      editMode={editMode}
      editPathsText={editPathsText}
      undoingRunId={undoingRunId}
      expandedIds={expandedIds}
      loading={loading}
      refreshing={refreshing}
      saving={saving}
      starting={starting}
      stopping={stopping}
      error={error}
      notice={notice}
      supported={supported}
      hasWorkspace={hasWorkspace}
      onRefresh={handleRefresh}
      onSupervisorChange={supervisor => {
        setNotice(null);
        setDraft(prev => applySupervisorChange(prev, supervisor));
      }}
      onToggleRuntime={runtime => {
        setNotice(null);
        setDraft(prev => ({ ...prev, workers: toggleRuntimeModels(prev.workers, runtime) }));
      }}
      onToggleWorkerModel={target => {
        setNotice(null);
        setDraft(prev => ({ ...prev, workers: toggleWorkerModel(prev.workers, target) }));
      }}
      onToggleExpand={handleToggleExpand}
      onRemoveStale={entry => {
        setNotice(null);
        setDraft(prev => removeInvalidTarget(prev, entry));
      }}
      onSavePolicy={handleSavePolicy}
      onGoalChange={setGoal}
      onEditModeChange={enabled => {
        setNotice(null);
        setEditMode(enabled);
      }}
      onEditPathsChange={setEditPathsText}
      onStart={handleStart}
      onStop={handleStop}
      onUndo={handleUndo}
    />
  );
}
