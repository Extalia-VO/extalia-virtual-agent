import { sourceLabel } from '@extalia/core';
import { TeamRecipientReview, type RecipientSelection } from './TeamRecipientReview';
import { saveQueueRecipients, teamRecipientRequest, teamRecipientReview } from './teamQueueRecipients';
import { teamQueueFollowPlan } from './teamQueueFollow';
import { buildTeamQueueHandoff } from './TeamQueueHandoff';
import { buildTeamQueueGoalLink, confirmsTeamQueueGoalLink } from './TeamQueueGoalLink';
import { recoveredTeamPromptLink, reviewableTeamPromptSync, usePromptSyncSource, verifiedPromptSyncReceipt, type SubmitTeamPromptSync } from './TeamPromptSync';
import { editableTeamCodexSource, linkedTeamGoalState, linkedTeamQueueOrder, linkedTeamReorder, MAX_TEAM_QUEUED_GOALS, overlapsTeamSource, teamCodexGoalControl, teamGoalResult, teamConsultationTurns, teamPromptSyncPlan, teamSourceText, teamTargetPaused, validTeamSourceLink, withdrawableTeamSource } from '@extalia/platform';
import type {
  AgentHostApi,
  ObservedCodexNativeQueueStatus,
  ObserveTeamRequest,
  ObserveTeamSnapshot,
  TeamActivity,
  TeamPolicy,
  TeamQuotaWindow,
  TeamRun,
  TeamRuntime,
  TeamSourceLink,
  TeamSourceImport,
  TeamSourceInspection,
  TeamPromptSyncPlan,
  TeamStep,
  TeamTarget,
} from '@extalia/platform';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { Icon } from '../ui/Icon';
import { AgentAppLogo } from '../ui/OriginMark';
import { Select } from '../ui/Select';
import { TeamSourceInbox } from './TeamSourceInbox';
import { TeamAutoFollow, type TeamAutoFollowProps } from './TeamAutoFollow';
import { feedRequest, saveFeedChange, type FeedChange } from './teamFeedSync';
import { TeamHeldPromptList } from './TeamHeldPromptList';
import { changePromptHold, nextPromptHold } from './teamPromptHolds';
import { TeamSourceClosures } from './TeamSourceClosures';
import { nextGoalSettlement, settleTeamGoal } from './teamGoalSettlement';
import { importTeamSources, matchesSourceSelection } from './teamSourceImport';
import { TeamGoalResult } from './TeamGoalResult';
import { TeamCodexGoalControl } from './TeamCodexGoalControl';
import { useTeamSourceInspections } from './useTeamSourceInspections';
import { inspectedTeamSource, ObserveTeamGoalQueue, TeamGoalSourceActions, TeamGoalSourceLabel, teamTargetLabel, type TeamGoalQueueChange } from './ObserveTeamGoalQueue';
import {
  clearTeamGoalDraft, detachTeamGoalDraft, editTeamGoalDraft, emptyTeamGoalDraft, importTeamGoal, MAX_TEAM_GOAL_LENGTH,
  refreshTeamGoalDraft, resolveImportedGoal, sameTeamSourceLink, teamSourceState, validTeamGoal, type ImportedTeamGoal,
} from './observeTeamGoals';
import { submitWithReceipt } from './teamAdmission';
import './observeTeam.css';

export type ObserveTeamHost = AgentHostApi & {
  observeTeam?: (request: ObserveTeamRequest) => Promise<ObserveTeamSnapshot>;
};

export interface ObserveTeamProps {
  refreshKey?: number;
  teamRevision?: number;
  onSourceEdit?: () => void;
  active?: boolean;
  t: Messages;
  agents: ObserveTeamHost;
  workspaceId: string;
  goalDraft?: ImportedTeamGoal;
  feedTitle?: TeamAutoFollowProps['titleFor'];
  inboxSourceId?: TeamSourceLink['sourceId'];
  sourceSnapshot?: ObservedCodexNativeQueueStatus;
  openSource?: (source: TeamSourceLink) => (() => void) | undefined;
  onPolicyReady?: (policy: TeamPolicy, routeKey?: string, activity?: TeamActivity, sourceLinks?: boolean, revision?: number, sourceInbox?: boolean) => void;
  onSendGoalToSource?: (text: string) => void;
  copySourceGoal?: boolean | 'text';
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
  if (input.run.undone || input.run.source) return false;
  return true;
}

export function canRecoverTeamGoal(snapshot: ObserveTeamSnapshot, run: TeamRun, draft: TeamPolicy): boolean {
  return !!snapshot.queue && snapshot.queue.length < MAX_TEAM_QUEUED_GOALS
    && !hasRunningRun(snapshot) && !teamSettingsChanged(snapshot, draft)
    && !!run.recipients && validTeamGoal(run.goal)
    && (run.status === 'failed' || run.status === 'interrupted')
    && !run.editPaths && !run.changes && !run.applying && !run.requeuedAs && !run.sourceOutcome
    && (run.source === undefined || (snapshot.sourceLinks === true && validTeamSourceLink(run.source)));
}

export function confirmsTeamGoalRecovery(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot, run: TeamRun, workspaceId: string): boolean {
  const first = next.queue?.[0];
  if (next.workspaceId !== workspaceId || next.revision <= previous.revision || next.queuePaused !== true || !first?.id
    || first.id === run.id || first.goal !== run.goal || previous.queue?.some(item => item.id === first.id)
    || !sameTeamSourceLink(first.source, run.source)
    || !run.recipients || !policiesEqual(first, run.recipients)) return false;
  return next.runs.some(item => item.id === run.id && item.requeuedAs === first.id
    && item.goal === run.goal && sameTeamSourceLink(item.source, run.source));
}

type OrderChange = Extract<TeamGoalQueueChange, { action: 'syncQueuedOrder' | 'reorderLinkedCodex' }>;
const orderDirection = (input: OrderChange) => input.action === 'reorderLinkedCodex' ? 'toCodex' : input.direction;

function reviewedTeamOrder(snapshot: ObserveTeamSnapshot, status: ObservedCodexNativeQueueStatus | undefined, input: OrderChange) {
  if (!snapshot.queue || !snapshot.queuePaused || !snapshot.queueOrderSync || !snapshot.sourceLinks) return;
  if (input.action === 'reorderLinkedCodex') {
    if (!snapshot.queueLinkedReorder || !snapshot.codexOrderSync || !snapshot.queueOrderFollow || snapshot.queueHandoff) return;
    const paired = linkedTeamReorder(snapshot.queue, status, input.itemId, input.toItemId);
    if (paired?.sourceRevision && paired.sourceRevision === input.sourceRevision) return paired.teamItemIds;
    return;
  }
  const plan = linkedTeamQueueOrder(snapshot.queue, status);
  if (!plan || input.itemId !== plan.itemId || input.sourceItemIds.length !== plan.sourceItemIds.length
    || !plan.sourceItemIds.every((id, i) => input.sourceItemIds[i] === id)) return;
  if (input.direction === 'toTeam' && input.sourceRevision === undefined) return plan.teamItemIds;
  if (input.direction === 'toCodex' && snapshot.codexOrderSync && plan.codexItemIds && plan.sourceRevision
    && input.sourceRevision === plan.sourceRevision) return snapshot.queue.map(row => row.id);
}

export function confirmsTeamOrder(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot, status: ObservedCodexNativeQueueStatus | undefined,
  input: OrderChange, workspaceId: string): boolean {
  const order = reviewedTeamOrder(previous, status, input);
  if (!order || !next.queue || next.queue.length !== order.length || !next.queueOrderSync || !next.queuePaused || !next.sourceLinks
    || (input.action === 'reorderLinkedCodex' && (!next.queueLinkedReorder || !next.queueOrderFollow || next.queueHandoff))
    || (orderDirection(input) === 'toCodex' && !next.codexOrderSync) || previous.workspaceId !== workspaceId || next.workspaceId !== workspaceId
    || next.revision !== previous.revision + 1 || next.routeKey !== previous.routeKey || teamSettingsChanged(previous, next)
    || next.sourceOrder?.outcome !== 'confirmed' || next.sourceOrder.itemId !== input.itemId || next.sourceOrder.direction !== orderDirection(input)) return false;
  const original = new Map(previous.queue!.map(item => [item.id, item]));
  return order.every((id, i) => {
    const row = next.queue![i], before = original.get(id);
    return row?.id === id && !!before && row.goal === before.goal && sameTeamSourceLink(row.source, before.source)
      && targetsEqual(row.supervisor, before.supervisor) && row.workers.length === before.workers.length
      && before.workers.every((target, j) => targetsEqual(target, row.workers[j]!));
  });
}

export function confirmsTeamWithdrawal(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot,
  itemId: string, workspaceId: string): boolean {
  const before = previous.queue, after = next.queue;
  const source = before?.find(item => item.id === itemId)?.source;
  if (!before || !after || !validTeamSourceLink(source) || !source.itemId || source.sourceId === 'claude-code'
    || !previous.queueSourceWithdrawal || !next.queueSourceWithdrawal || !previous.sourceLinks || !next.sourceLinks
    || !previous.queuePaused || !next.queuePaused || previous.workspaceId !== workspaceId || next.workspaceId !== workspaceId
    || next.revision !== previous.revision + 1 || next.routeKey !== previous.routeKey || teamSettingsChanged(previous, next)
    || next.sourceWithdrawal?.itemId !== itemId || next.sourceWithdrawal.outcome !== 'confirmed'
    || before.length !== after.length + 1 || before.filter(item => item.id === itemId).length !== 1) return false;
  return sameQueueRows(before.filter(item => item.id !== itemId), after);
}

export function confirmsTeamHandoff(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot, itemId: string,
  workspaceId: string, outcome: 'confirmed' | 'changed' | 'kept'): boolean {
  const before = previous.queue;
  const item = before?.find(row => row.id === itemId);
  if (!before || !item || item.source || !next.queue || next.queueHandoff || !previous.queuePaused || !next.queuePaused
    || previous.workspaceId !== workspaceId || next.workspaceId !== workspaceId || next.routeKey !== previous.routeKey
    || teamSettingsChanged(previous, next) || before.filter(row => row.id === itemId).length !== 1) return false;
  if (outcome === 'kept') return previous.queueHandoff?.itemId === itemId && next.revision === previous.revision + 1
    && !next.handoffReceipt && sameQueueRows(before, next.queue);
  return !previous.queueHandoff && !!previous.queueHandoffEnabled && !!next.queueHandoffEnabled
    && next.revision === previous.revision + 2 && next.handoffReceipt?.itemId === itemId && next.handoffReceipt.outcome === outcome
    && sameQueueRows(outcome === 'confirmed' ? before.filter(row => row.id !== itemId) : before, next.queue);
}

function sameQueueRows(before: NonNullable<ObserveTeamSnapshot['queue']>, after: NonNullable<ObserveTeamSnapshot['queue']>) {
  return before.length === after.length && before.every((item, index) => {
    const current = after[index];
    return current?.id === item.id && current.goal === item.goal && sameTeamSourceLink(current.source, item.source)
      && targetsEqual(current.supervisor, item.supervisor) && current.workers.length === item.workers.length
      && item.workers.every((worker, position) => targetsEqual(worker, current.workers[position]!));
  });
}

/** An acknowledgement must describe the same paused queue, with only the reviewed text revised. */
export function confirmsQueuedSourceReview(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot,
  input: Extract<TeamGoalQueueChange, { action: 'refreshQueuedSource' | 'editQueuedCodexSource' }>, workspaceId: string): boolean {
  const before = previous.queue, after = next.queue;
  if (input.action === 'editQueuedCodexSource' && (!previous.codexSourceEdit || !next.codexSourceEdit
    || next.sourceEdit?.outcome !== 'confirmed' || next.sourceEdit.itemId !== input.itemId
    || before?.find(item => item.id === input.itemId)?.source?.sourceId !== 'codex')) return false;
  if (!before || !after || !previous.queuePaused || !next.queuePaused || !next.queueSourceReview || !next.sourceLinks
    || next.workspaceId !== workspaceId || next.revision !== previous.revision + 1 || after.length !== before.length
    || next.routeKey !== previous.routeKey || teamSettingsChanged(previous, next)
    || before.filter(item => item.id === input.itemId).length !== 1) return false;
  return before.every((item, index) => {
    const current = after[index];
    const reviewed = item.id === input.itemId;
    return !!current && item.id === current.id && sameTeamSourceLink(item.source, current.source)
      && (!reviewed || (validTeamSourceLink(item.source) && item.goal !== input.goal))
      && current.goal === (reviewed ? input.goal : item.goal)
      && targetsEqual(item.supervisor, current.supervisor) && item.workers.length === current.workers.length
      && item.workers.every((worker, position) => targetsEqual(worker, current.workers[position] ?? null));
  });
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

export function toggleWorkerModel(workers: readonly TeamTarget[], target: TeamTarget): TeamTarget[] {
  const key = targetKey(target);
  const exists = workers.some(item => targetKey(item) === key);
  if (exists) return workers.filter(item => targetKey(item) !== key);
  return [...workers, target];
}

export function toggleTeamPolicyWorker(policy: TeamPolicy, target: TeamTarget): TeamPolicy {
  return { supervisor: policy.supervisor, workers: toggleWorkerModel(policy.workers, target) };
}

export function removeInvalidTarget(policy: TeamPolicy, entry: StaleTeamTarget): TeamPolicy {
  if (entry.role === 'supervisor') return { supervisor: null, workers: policy.workers };
  const key = targetKey(entry.target);
  const workers = policy.workers.filter(worker => targetKey(worker) !== key);
  return workers.length === policy.workers.length ? policy : { supervisor: policy.supervisor, workers };
}

export function hasRunningRun(snapshot: Pick<ObserveTeamSnapshot, 'runs'> | null): boolean {
  return Boolean(snapshot?.runs.some(run => run.status === 'running' || run.status === 'paused'));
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

export function savedTeamPolicy({ supervisor, workers, defaultForObserve }: TeamPolicy): TeamPolicy {
  return { supervisor, workers, ...(supervisor && typeof defaultForObserve === 'boolean' ? { defaultForObserve } : {}) };
}

function teamSettingsChanged(saved: TeamPolicy, draft: TeamPolicy): boolean {
  return !policiesEqual(saved, draft) || (saved.defaultForObserve === true) !== (draft.defaultForObserve === true);
}

export function applySupervisorChange(policy: TeamPolicy, supervisor: TeamTarget | null): TeamPolicy {
  return targetsEqual(policy.supervisor, supervisor) && supervisor
    ? savedTeamPolicy(policy)
    : { supervisor, workers: supervisor ? policy.workers : [] };
}

/** Swap only the two selected roles. Preserve other grants and worker priority. */
export function swapTeamRoles(policy: TeamPolicy, worker: TeamTarget): TeamPolicy {
  const { supervisor, workers } = policy;
  if (!supervisor || targetsEqual(supervisor, worker) || !workers.some(item => targetsEqual(item, worker))) return policy;
  const alreadySelected = workers.some(item => targetsEqual(item, supervisor));
  return {
    supervisor: worker,
    workers: alreadySelected
      ? workers.filter(item => !targetsEqual(item, worker))
      : workers.map(item => targetsEqual(item, worker) ? supervisor : item),
  };
}

export function canSaveTeamPolicy(input: {
  snapshot: ObserveTeamSnapshot | null;
  draft: TeamPolicy;
  running: boolean;
  busy: boolean;
}): boolean {
  if (!input.snapshot || input.busy || input.snapshot.runs.some(run => run.status === 'paused')) return false;
  if (!teamSettingsChanged(input.snapshot, input.draft) || (!input.draft.supervisor && (input.draft.workers.length || input.draft.defaultForObserve))) return false;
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
  if (!validTeamGoal(input.goal)) return false;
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

function alreadyFollowing(snapshot: ObserveTeamSnapshot, source: TeamSourceLink) {
  return snapshot.queue?.some(item => overlapsTeamSource(item.source, source))
    || snapshot.runs.some(run => (run.status === 'running' || run.status === 'paused') && overlapsTeamSource(run.source, source));
}

export function canSubmitTeamGoal(input: Parameters<typeof canStartTeamRun>[0] & {
  source?: TeamSourceLink;
  sourceSnapshot?: ObservedCodexNativeQueueStatus;
}): boolean {
  const queue = input.snapshot?.queue;
  if (input.source !== undefined && (input.editMode || input.snapshot?.sourceLinks !== true || !input.snapshot.routeKey
    || !queue || alreadyFollowing(input.snapshot, input.source) || teamSourceText(input.source, input.sourceSnapshot) !== input.goal.trim())) return false;
  if ((input.editMode && queue?.length) || (!input.editMode && queue && queue.length >= MAX_TEAM_QUEUED_GOALS)) return false;
  return canStartTeamRun({ ...input, running: input.running && (queue === undefined || !!input.editMode) });
}

export function buildTeamGoalRequest(input: Parameters<typeof buildStartRequest>[0] & { queueAvailable: boolean }): ObserveTeamRequest {
  if (input.queueAvailable && !input.editMode) return { action: 'enqueue', workspaceId: input.workspaceId, revision: input.revision, goal: input.goal };
  return buildStartRequest(input);
}

function formatRunError(t: Messages, error: TeamRun['error']): string | null {
  if (!error) return null;
  return t.observeTeam.errors[error] ?? t.observeTeam.errors.generic;
}

function TeamDiscoverySkeleton() {
  return <div className="observe-team-skeleton" aria-hidden="true">
    {[1, 3, 3].map((rows, index) => (
      <div key={index} className="observe-team-section">
        <span />
        {Array.from({ length: rows }, (_, row) => <span key={row} />)}
      </div>
    ))}
  </div>;
}

// Display history has no models and is never used to authorize a selection.
interface QuotaRow {
  id: string;
  name: string;
  quota: (TeamQuotaWindow & { previous?: boolean })[];
  previous?: boolean;
}

export function quotaRows(snapshot: ObserveTeamSnapshot, previous: QuotaRow[] = []): QuotaRow[] {
  const rows: QuotaRow[] = [];
  for (const runtime of snapshot.runtimes) {
    const { id, name } = runtime;
    const known = previous.find(row => row.id === id);
    const quota: QuotaRow['quota'] = [...(runtime.quota ?? [])];
    if (!runtime.issue || runtime.issue === 'unavailable') {
      for (const old of known?.quota ?? []) {
        if (!quota.some(q => q.scope === old.scope && q.window === old.window)) {
          quota.push({ ...old, previous: true });
        }
      }
    }
    if (quota.length || (!runtime.issue && runtime.models.length)) rows.push({ id, name, quota });
  }
  if (snapshot.discoveryPartial) {
    for (const row of previous) {
      if (!snapshot.runtimes.some(r => r.id === row.id || r.name === row.name)) {
        rows.push({ ...row, previous: true });
      }
    }
  }
  return rows;
}

function TeamQuota({ t, runtime }: { t: Messages; runtime: QuotaRow }) {
  const copy = t.observeTeam;
  const windows = runtime.quota?.filter(q => Number.isFinite(q.remainingPercent));
  return <div className="observe-team-quota">
    <strong className="observe-team-agent"><AgentAppLogo app={runtime.name} />{runtime.name}
      {runtime.previous && <small>{copy.previous}</small>}
    </strong>
    {!windows?.length && <span className="observe-team-muted">{copy.quotaUnknown}</span>}
    {windows?.map(q => {
      const remaining = Math.max(0, Math.min(100, q.remainingPercent));
      const tone = remaining <= 10 ? 'critical' : remaining <= 25 ? 'low' : remaining <= 50 ? 'medium' : 'high';
      const label = [copy.quotaScope[q.scope], copy.quotaWindow[q.window]].filter(Boolean).join(' ');
      const percent = (remaining > 0 && remaining < 1 ? '<1' : Math.floor(remaining)) + '%';
      return <div key={q.scope + q.window} className="observe-team-window" data-tone={tone}>
        <div><span>{label}</span><b>{percent}</b></div>
        <div className="observe-team-meter" role="meter" aria-label={[runtime.name, label, copy.quotaLeft].join(' · ')}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} aria-valuetext={percent}>
          <span style={{ width: remaining + '%' }} />
        </div>
        {q.previous && !runtime.previous && <small>{copy.previous}</small>}
        {q.resetAt && <small>{copy.quotaReset} {new Date(q.resetAt).toLocaleString(copy.quotaLocale, {
          day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
        })}</small>}
      </div>;
    })}
  </div>;
}

function StepNode({ t, step, openByDefault = false, held }: { t: Messages; step: TeamStep; openByDefault?: boolean; held?: boolean }) {
  const waiting = held && step.status === 'running';
  const roleLabel = step.role === 'supervisor' ? t.observeTeam.roleSupervisor : t.observeTeam.roleWorker;
  return (
    <div className={`observe-team-step ${step.role}`}>
      <div className="observe-team-step-head">
        <span className="observe-team-step-name">{step.name}</span>
        <span className={`observe-team-status ${waiting ? 'paused' : step.status}`}>
          {waiting ? t.observeTeam.sourceStepHeld : step.quotaExhausted ? t.observeTeam.quotaExhausted : t.observeTeam.statuses[step.status]}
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

export function goalDuration(run: TeamRun, now: number): string | null {
  if (run.elapsedMs == null && run.activeSince == null) return null;
  const active = run.status === 'running' && run.activeSince != null ? Math.max(0, now - run.activeSince) : 0;
  const seconds = Math.floor((Math.max(0, run.elapsedMs ?? 0) + active) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(unit => String(unit).padStart(2, '0')).join(':');
}

function GoalTimer({ run, label }: { run: TeamRun; label: string }) {
  const [now, setNow] = useState(Date.now);
  const since = run.status === 'running' ? run.activeSince : undefined;
  useEffect(() => {
    if (since == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  const duration = goalDuration(run, now);
  if (duration === null) return null;
  return (
    <div className="observe-team-timer">
      <Icon name="clock" />{label}
      <span role="timer" aria-live="off" aria-label={label}>{duration}</span>
    </div>
  );
}

type ControlCodexGoal = (runId: string, intent: 'pause' | 'resume', revision: number, sourceRevision: string) => Promise<boolean>;

export function confirmsTeamCodexControl(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot,
  runId: string, intent: 'pause' | 'resume', workspaceId: string): boolean {
  const before = previous.runs[0], after = next.runs[0], receipt = next.goalControl;
  return previous.codexGoalControl === true && next.codexGoalControl === true && previous.workspaceId === workspaceId
    && next.workspaceId === workspaceId && next.revision === previous.revision + 1
    && receipt?.outcome === 'confirmed' && receipt.runId === runId && receipt.intent === intent
    && before?.id === runId && after?.id === runId && after.goal === before.goal
    && before.source?.sourceId === 'codex' && before.source.itemId === undefined && sameTeamSourceLink(before.source, after.source)
    && !!before.recipients && !!after.recipients && policiesEqual(before.recipients, after.recipients) && !after.sourceChanged
    && (intent === 'pause' ? before.status === 'running' && after.status === 'paused' && after.sourcePaused === true
      : before.status === 'paused' && after.status === 'running' && !after.sourcePaused);
}

type ChangeGoal = (runId: string, action: 'pause' | 'resume' | 'editGoal', goal?: string) => Promise<boolean>;

function sourceHoldFor(run: TeamRun, snapshot?: ObservedCodexNativeQueueStatus) {
  const source = run.source;
  if (run.status !== 'paused' || !validTeamSourceLink(source) || source.itemId !== undefined) return;
  const state = snapshot?.sessionId === source.sessionId ? linkedTeamGoalState(source, run.goal, snapshot) : undefined;
  if (!run.sourcePaused && (!state || state === 'active' || state === 'paused' || state === 'changed')) return;
  return { source, state };
}

function GoalControls({ t, run, busy, paired, onChangeGoal, onStop, sourceActions, sourceSnapshot, openSource }: {
  t: Messages;
  run: TeamRun;
  busy: boolean;
  paired: boolean;
  onChangeGoal: ChangeGoal;
  onStop: (id: string) => void;
  sourceActions?: ReactNode;
  sourceSnapshot?: ObservedCodexNativeQueueStatus;
  openSource?: ObserveTeamProps['openSource'];
}) {
  const copy = t.observeTeam;
  const [draft, setDraft] = useState<string | null>(null);
  const paused = run.status === 'paused';
  const hold = sourceHoldFor(run, sourceSnapshot);
  const state = hold?.state;
  const navigate = hold && !state ? openSource?.(hold.source) : undefined;
  const displayedState = hold && (state ?? run.sourceLimit ?? 'other');
  const holdNotices = {
    active: copy.sourceHoldReady,
    paused: paired ? copy.sourceHoldPaired : copy.sourceHoldWaiting,
    changed: copy.sourceHoldChanged,
    other: copy.sourceHoldOther,
    ...copy.sourceHoldStates,
  };
  const holdNotice = displayedState && holdNotices[displayedState];
  const edit = async () => {
    if (run.source) return;
    if (paused || await onChangeGoal(run.id, 'pause')) setDraft(run.goal);
  };
  if (run.applying) return <p role="status" className="observe-team-muted">{copy.applying}</p>;
  if (paused && draft !== null && !run.source) {
    return (
      <div className="observe-team-field">
        <label htmlFor="observe-team-revise">{copy.editGoal}</label>
        <textarea id="observe-team-revise" value={draft} maxLength={MAX_TEAM_GOAL_LENGTH} disabled={busy}
          onChange={event => setDraft(event.target.value)} />
        {run.editPaths?.map(path => <code className="observe-team-change-path" key={path}>{path}</code>)}
        <p className="observe-team-muted">{copy.editHint}</p>
        <div className="observe-team-actions">
          <button type="button" className="observe-team-btn" disabled={busy}
            onClick={() => setDraft(null)}>{copy.cancelGoalEdit}</button>
          <button type="button" className="observe-team-btn primary"
            disabled={busy || !draft.trim() || draft.trim() === run.goal}
            onClick={async () => {
              if (await onChangeGoal(run.id, 'editGoal', draft.trim())) setDraft(null);
            }}>{copy.saveGoal}</button>
        </div>
      </div>
    );
  }
  return (
    <>
      {sourceActions}
      {holdNotice && <p className="observe-team-muted" role="status" data-team-goal-hold={displayedState}>{holdNotice}</p>}
      <div className="observe-team-actions">
        {navigate && <button type="button" className="observe-team-btn" disabled={busy} onClick={navigate}>{copy.queueOpenSource}</button>}
        <button type="button" className="observe-team-btn primary" disabled={busy || !!state && state !== 'active'}
          onClick={() => void onChangeGoal(run.id, paused ? 'resume' : 'pause')}>
          <Icon name={paused ? 'play' : 'pause'} />{hold && !state ? copy.checkSourceResume : paused ? copy.resume : copy.pause}
        </button>
        {!run.source && <button type="button" className="observe-team-btn" disabled={busy} onClick={edit}>
          <Icon name="edit" />{copy.editGoal}
        </button>}
        <button type="button" className="observe-team-btn danger" disabled={busy} onClick={() => onStop(run.id)}>
          <Icon name="stop" />{copy.stop}
        </button>
      </div>
      {paused && <p className="observe-team-muted">{run.source ? copy.linkedPauseHint : copy.pauseHint}</p>}
    </>
  );
}

type ChangeQueue = (input: TeamGoalQueueChange, reviewedRevision?: number) => Promise<boolean>;

interface GoalRecoveryOptions {
  revision: number;
  runtimes: readonly TeamRuntime[];
  disabled: boolean;
  onQueueChange: ChangeQueue;
}

function GoalRecovery({ t, run, options }: { t: Messages; run: TeamRun; options?: GoalRecoveryOptions }) {
  const copy = t.observeTeam;
  const headingId = useId();
  const [reviewed, setReviewed] = useState<{ revision: number; goal: string; source?: TeamSourceLink; recipients: NonNullable<TeamRun['recipients']> }>();
  if (!reviewed) {
    if (!options || !run.recipients) return null;
    return <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" disabled={options.disabled} onClick={() => {
        if (!options.disabled && run.recipients) {
          setReviewed({ revision: options.revision, goal: run.goal, source: run.source, recipients: run.recipients });
        }
      }}><Icon name="refresh" />{copy.recoverGoalReview}</button>
    </div>;
  }

  const { goal, recipients, revision, source } = reviewed;
  const stale = !options || options.revision !== revision || run.goal !== goal || !run.recipients
    || !policiesEqual(run.recipients, recipients) || !sameTeamSourceLink(run.source, source);
  const label = (target: TeamTarget) => options?.runtimes.some(runtime => runtime.id === target.id)
    ? teamTargetLabel(target, options.runtimes)
    : `${target.id} · ${target.model}`;
  return <section className="observe-team-import" aria-labelledby={headingId}>
    <strong id={headingId}>{copy.recoverGoalReview}</strong>
    <p className="observe-team-run-goal">{goal}</p>
    <div className="observe-team-queued-goal">
      <small>{copy.supervisor} · {label(recipients.supervisor)}</small>
      <small>{recipients.workers.length ? `${copy.workers} · ${recipients.workers.map(label).join(', ')}` : copy.queueNoWorkers}</small>
    </div>
    {stale
      ? <p role="alert" className="observe-team-field-error">{copy.recoverGoalStale}</p>
      : <p className="observe-team-muted">{copy.recoverGoalHint}</p>}
    {source && <p className="observe-team-muted">{copy.linkedRecoveryHint}</p>}
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={() => setReviewed(undefined)}>{copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={stale || options.disabled} onClick={async () => {
        if (!stale && !options.disabled && await options.onQueueChange({ action: 'recoverGoal', runId: run.id }, revision)) {
          setReviewed(undefined);
        }
      }}>{copy.recoverGoalConfirm}</button>
    </div>
  </section>;
}

function RunCard({
  t,
  run,
  busy,
  running,
  undoing,
  onStop,
  onChangeGoal,
  onUndo,
  onSendGoalToSource,
  copySourceGoal,
  recovery,
  jointControl,
  goalResult,
  sourceSnapshot,
  openSource,
}: {
  t: Messages;
  run: TeamRun;
  busy: boolean;
  running: boolean;
  undoing: boolean;
  onStop: (runId: string) => void;
  onChangeGoal: ChangeGoal;
  onUndo?: (runId: string) => void;
  onSendGoalToSource?: (text: string) => void;
  copySourceGoal?: boolean | 'text';
  recovery?: GoalRecoveryOptions;
  jointControl?: ReactNode;
  goalResult?: ReactNode;
  sourceSnapshot?: ObservedCodexNativeQueueStatus;
  openSource?: ObserveTeamProps['openSource'];
}) {
  const errorText = formatRunError(t, run.error);
  const groups = groupStepsChronologically(run.steps);
  const openIndex = finalAnswerStepIndex(run.steps);
  const hasChanges = Boolean(run.changes && run.changes.length > 0);
  const isEditRun = Boolean(run.editPaths && run.editPaths.length > 0);
  const undoAllowed = canUndoTeamRun({ run, busy, running });
  const sourceOutcome = run.status === 'interrupted' && run.sourceChanged && validTeamSourceLink(run.source)
    && run.source.itemId === undefined && run.sourceOutcome;
  const sourceActions = !run.source && <TeamGoalSourceActions t={t} text={run.goal} disabled={busy} copySourceGoal={copySourceGoal}
    onSendGoalToSource={onSendGoalToSource} />;

  return (
    <div className="observe-team-run" data-run-id={run.id}>
      <div className="observe-team-run-head">
        <div className="observe-team-run-title">
          <p className="observe-team-run-goal">{run.goal}</p>
          {run.source && <TeamGoalSourceLabel t={t} source={run.source} />}
          {isEditRun && (
            <span className="observe-team-pill">{t.observeTeam.editModeBadge}</span>
          )}
        </div>
        <span role="status" className={`observe-team-status ${run.status}`}>
          {t.observeTeam.statuses[run.status]}
        </span>
      </div>
      {run.sourceChanged && <p className="observe-team-muted" role="status">
        {sourceOutcome ? t.observeTeam.linkedOutcomes[sourceOutcome] : t.observeTeam.linkedInterrupted}
      </p>}
      {!run.sourceChanged && errorText && (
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
      <GoalTimer run={run} label={t.observeTeam.elapsed} />
      {jointControl}
      {run.status === 'running' || run.status === 'paused'
        ? <GoalControls key={run.goal} paired={!!jointControl} t={t} run={run} busy={busy} onChangeGoal={onChangeGoal} onStop={onStop} sourceActions={sourceActions}
          sourceSnapshot={sourceSnapshot} openSource={openSource} />
        : sourceActions}
      {goalResult}
      <GoalRecovery t={t} run={run} options={recovery} />
      {groups.length > 0 && (
        <ul className="observe-team-tree" aria-label={t.observeTeam.taskTree}>
          {groups.map((group, groupIndex) => (
            <li key={`group-${groupIndex}`}>
              {group.supervisor && (
                <StepNode
                  t={t}
                  step={group.supervisor}
                  held={run.status === 'paused' && run.sourcePaused}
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
                        held={run.status === 'paused' && run.sourcePaused}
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
  onControlCodexGoal?: ControlCodexGoal;
  onCompleteCodexGoal?: (runId: string, revision: number, sourceRevision: string) => Promise<boolean>;
  t: Messages;
  snapshot: ObserveTeamSnapshot | null;
  draft: TeamPolicy;
  goal: string;
  goalSource?: TeamSourceLink;
  inboxSourceId?: TeamSourceLink['sourceId'];
  onImportSources?: (entries: TeamSourceImport[], revision: number) => Promise<boolean>;
  feedTitle?: TeamAutoFollowProps['titleFor'];
  onFeedChange?: TeamAutoFollowProps['onChange'];
  sourceSnapshot?: ObservedCodexNativeQueueStatus;
  inspections?: ReadonlyMap<string, TeamSourceInspection>;
  openSource?: ObserveTeamProps['openSource'];
  onDetachGoal?: () => void;
  onDiscardLinkedGoal?: () => void;
  incomingGoals?: readonly ImportedTeamGoal[];
  onResolveImportedGoal?: (key: string, include: boolean) => void;
  editMode?: boolean;
  editPathsText?: string;
  undoingRunId?: string | null;
  expandedIds: ReadonlySet<string>;
  loading: boolean;
  refreshing: boolean;
  discoveryFailed?: boolean;
  quotaHistory?: QuotaRow[];
  saving: boolean;
  starting: boolean;
  onAcknowledgeDelivery?: () => void;
  stopping: boolean;
  changingGoal: boolean;
  changingQueue?: boolean;
  error: string | null;
  notice: string | null;
  supported: boolean;
  hasWorkspace: boolean;
  onRefresh: () => void;
  onCheckHandoff?: () => void;
  onSupervisorChange: (target: TeamTarget | null) => void;
  onDefaultForObserveChange: (value: boolean) => void;
  onToggleWorkerModel: (target: TeamTarget) => void;
  onSwapRoles: (worker: TeamTarget) => void;
  onToggleExpand: (runtimeId: string) => void;
  onRemoveStale: (entry: StaleTeamTarget) => void;
  onSavePolicy: (mode?: 'activate') => void;
  onApplyRecipients?: (selection: RecipientSelection) => void;
  onGoalChange: (value: string) => void;
  onEditModeChange?: (enabled: boolean) => void;
  onEditPathsChange?: (value: string) => void;
  onStart: () => void;
  onQueueChange?: ChangeQueue;
  onSyncPrompts?: SubmitTeamPromptSync;
  checkingPromptSync?: boolean;
  onSendGoalToSource?: (text: string) => void;
  copySourceGoal?: boolean | 'text';
  onStop: (runId: string) => void;
  onChangeGoal: ChangeGoal;
  onUndo?: (runId: string) => void;
}

export function ObserveTeamView(props: ObserveTeamViewProps) {
  const { t, snapshot, draft, goal, goalSource, sourceSnapshot, expandedIds } = props;
  const copy = t.observeTeam;
  const defaultHintId = useId();
  const latest = useRef<HTMLDivElement>(null);
  const submitted = useRef(false);
  const [promptSyncEvidence, setPromptSyncEvidence] = useState<string>();
  useEffect(() => {
    if (submitted.current && !props.starting) {
      submitted.current = false;
      if (!props.error) latest.current?.scrollIntoView({ block: 'start' });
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
  const busy = props.saving || props.starting || props.changingGoal || props.changingQueue || props.stopping || Boolean(props.undoingRunId);
  const dirty = snapshot ? !policiesEqual(snapshot, draft) : false;
  const unavailable = staleTargets(draft, runtimes);
  const paused = unavailable.filter(item => teamTargetPaused(runtimes, item.target));
  const stale = unavailable.filter(item => !teamTargetPaused(runtimes, item.target));
  const usage = props.quotaHistory ?? (snapshot ? quotaRows(snapshot) : []);
  const checking = props.loading || props.refreshing;
  const unverified = busy || checking || Boolean(props.discoveryFailed);
  const selectedSupervisorRuntime = draft.supervisor
    ? ready.find(runtime => runtime.id === draft.supervisor?.id)
    : undefined;
  const saveAllowed = canSaveTeamPolicy({ snapshot, draft, running, busy: unverified });
  const sourceState = (source: TeamSourceLink, text: string) => snapshot?.sourceLinks === true
    ? teamSourceState(source, sourceSnapshot, text) : 'hostUnsupported';
  const linkedState = goalSource && sourceState(goalSource, goal);
  const duplicate = linkedState === 'ready' && snapshot && goalSource && alreadyFollowing(snapshot, goalSource);
  const hideSource = !!goalSource && linkedState !== 'ready' && !(linkedState === 'paused'
    && !sourceSnapshot?.goal?.truncated && sourceSnapshot?.goal?.objective.trim() === goal);
  const startAllowed = !props.onAcknowledgeDelivery && canSubmitTeamGoal({
    snapshot,
    draft,
    goal,
    source: goalSource,
    sourceSnapshot,
    running,
    busy: unverified,
    editMode,
    editPaths: parsedEditPaths.paths,
    editPathsError: parsedEditPaths.error,
  });
  const latestRun = snapshot?.runs.find(run => run.status === 'running' || run.status === 'paused') ?? snapshot?.runs[0];
  const goalPaused = latestRun?.status === 'paused';
  const historyRuns = snapshot?.runs.filter(run => run !== latestRun) ?? [];
  const queued = snapshot?.queue;
  const onSyncPrompts = props.onSyncPrompts;
  const pendingSourceSession = props.checkingPromptSync ? sourceSnapshot?.sessionId : undefined;
  const promptSyncModel = snapshot && props.inboxSourceId && onSyncPrompts && !props.onAcknowledgeDelivery
    && !props.discoveryFailed && !editMode && !teamSettingsChanged(snapshot, draft)
    ? reviewableTeamPromptSync(snapshot, props.inboxSourceId, sourceSnapshot) : undefined;
  const reviewingPromptSync = promptSyncEvidence !== undefined && promptSyncEvidence === promptSyncModel?.evidence;
  if (promptSyncEvidence && !reviewingPromptSync) setPromptSyncEvidence(undefined);
  const review = snapshot && props.onApplyRecipients && !editMode && !props.onAcknowledgeDelivery && !props.discoveryFailed
    ? teamRecipientReview(snapshot, draft) : undefined;
  const firstSetup = snapshot && !snapshot.supervisor && !!draft.supervisor && !snapshot.sourceFeeds?.length && !snapshot.queue?.length;
  const saveTeamButton = <button type="button" className="observe-team-btn" disabled={!saveAllowed} onClick={() => props.onSavePolicy()}>
    {props.saving ? copy.savingPolicy : firstSetup || review?.saving ? copy.recipientSaveOnly : copy.savePolicy}
  </button>;
  const recipientControl = snapshot && review && props.onApplyRecipients
    ? <TeamRecipientReview t={t} snapshot={snapshot} draft={draft} review={review} titleFor={props.feedTitle}
        disabled={unverified || (review.saving && !saveAllowed)} onApply={props.onApplyRecipients}>
        {review.saving && saveTeamButton}
      </TeamRecipientReview> : null;
  const queueWillWait = queued !== undefined && (running || !!queued.length || snapshot!.queuePaused === true);
  const savedSupervisor = snapshot?.supervisor;
  const savedRuntime = runtimes.find(runtime => runtime.id === savedSupervisor?.id);
  const queueFull = !!queued && queued.length >= MAX_TEAM_QUEUED_GOALS;
  const resultFor = (run: TeamRun) => snapshot && run.status === 'completed' && run.source && (
    <TeamGoalResult t={t} snapshot={snapshot} run={run} sourceId={props.inboxSourceId} status={sourceSnapshot}
      busy={unverified || dirty || editMode || !!props.onAcknowledgeDelivery} openSource={props.openSource}
      onComplete={props.onCompleteCodexGoal} />
  );
  const recoveryFor = (run: TeamRun): GoalRecoveryOptions | undefined => {
    if (!snapshot || !props.onQueueChange || !canRecoverTeamGoal(snapshot, run, draft)) return undefined;
    return { revision: snapshot.revision, runtimes, disabled: unverified || !!props.onAcknowledgeDelivery,
      onQueueChange: props.onQueueChange };
  };

  const hasSupervisor = Boolean(draft.supervisor);
  const canSwap = !unverified && !running && isTargetAvailable(draft.supervisor, runtimes);
  const textCalls = teamConsultationTurns((snapshot?.workers ?? []).filter(w => isTargetAvailable(w, runtimes)).length) * 2 + 1;
  const missingSavedWorker = editMode && (!snapshot || !snapshot.workers.some(w => isTargetAvailable(w, runtimes)) ||
    !draft.workers.some(w => isTargetAvailable(w, runtimes)));
  const showPathError = editMode && parsedEditPaths.error && editPathsText.trim().length > 0;

  return (
    <section className="observe-team" aria-label={copy.title}>
      <header className="observe-team-header">
        <div className="observe-team-header-status">
          <span role="status" className="observe-team-muted">
            {checking ? copy.loading : props.discoveryFailed ? copy.scanFailed : copy.available(ready.length)}
          </span>
          {running && latestRun && (
            <button type="button" className="observe-team-pill live"
              onClick={() => latest.current?.scrollIntoView({ block: 'start' })}>
              {copy.statuses[latestRun.status]} <Icon name="chevron" />
            </button>
          )}
        </div>
        <div className="observe-team-header-actions">
          <button
            type="button"
            className="observe-team-icon-btn"
            aria-label={props.refreshing ? copy.refreshing : copy.refresh}
            title={copy.refresh}
            aria-busy={checking}
            disabled={checking || busy}
            onClick={props.onRefresh}
          >
            <Icon name="refresh" />
          </button>
        </div>
      </header>

      {snapshot?.discoveryPartial && !props.discoveryFailed && (
        <p className="observe-team-alert warn" role="status">{copy.partial}</p>
      )}
      {props.discoveryFailed && snapshot && (
        <p className="observe-team-alert warn" role="alert">{copy.lastKnown}</p>
      )}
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

      {!snapshot ? (
        checking && <TeamDiscoverySkeleton />
      ) : (
        <>
          {props.inboxSourceId && sourceSnapshot && props.onImportSources && snapshot.sourceInbox && snapshot.sourceLinks
            && snapshot.routeKey && savedSupervisor && snapshot.queue && !props.onAcknowledgeDelivery && (
              <TeamSourceInbox key={JSON.stringify([props.inboxSourceId, sourceSnapshot.sessionId, sourceSnapshot.threadId])}
                t={t} snapshot={snapshot} sourceId={props.inboxSourceId} status={sourceSnapshot}
                disabled={unverified || teamSettingsChanged(snapshot, draft) || !!editMode} onImport={props.onImportSources} />
            )}
          {props.onFeedChange && snapshot.sourceFeeds && <TeamAutoFollow t={t} snapshot={snapshot}
            sourceId={props.inboxSourceId} status={sourceSnapshot} titleFor={props.feedTitle} onChange={props.onFeedChange}
            disabled={unverified} editing={teamSettingsChanged(snapshot, draft) || editMode || !!props.onAcknowledgeDelivery} />}
          {((savedSupervisor && (!running || queued !== undefined)) || goalSource || props.incomingGoals?.some(item => item.source)) && (
            <form className="observe-team-section observe-team-composer" onSubmit={event => {
              event.preventDefault();
              if (!startAllowed) return;
              submitted.current = !queueWillWait || editMode;
              props.onStart();
            }}>
              <div className="observe-team-section-head"><h4>{copy.supervisorGoal}</h4></div>
              {savedSupervisor ? <div className="observe-team-recipient">
                {savedRuntime && <AgentAppLogo app={savedRuntime.name} />}
                <div><strong>{savedRuntime?.name ?? copy.supervisor}</strong><span>{savedSupervisor.model}</span></div>
              </div> : <p className="observe-team-muted">{copy.supervisorNone}</p>}
              {!!snapshot.workers.length && <div className="observe-team-saved-workers">
                <span>{copy.workers}</span>
                <ul>{snapshot.workers.map(worker => <li key={targetKey(worker)}>{teamTargetLabel(worker, runtimes)}</li>)}</ul>
              </div>}
              {dirty && <p className="observe-team-muted" role="status">{copy.policyUnsaved}</p>}
              {props.incomingGoals?.map(incoming => {
                const text = incoming.source ? teamSourceText(incoming.source, sourceSnapshot) : incoming.text;
                const state = incoming.source && sourceState(incoming.source, incoming.text);
                const draftConflict = !!goalSource || (!!incoming.source && !!goal.trim());
                return <div key={incoming.key} className="observe-team-import">
                  {text && <details><summary>{copy.importedGoal}</summary><p>{text}</p></details>}
                  {incoming.source && <TeamGoalSourceLabel t={t} source={incoming.source} />}
                  {state && state !== 'ready' && <p className="observe-team-muted" role="status">{copy.linkedStates[state]}</p>}
                  {draftConflict && <p className="observe-team-muted">{incoming.source ? copy.linkedDraftConflict : copy.linkedAppendConflict}</p>}
                  <div className="observe-team-actions">
                    <button type="button" className="observe-team-btn" disabled={!text || busy || editMode || draftConflict}
                      onClick={() => props.onResolveImportedGoal?.(incoming.key, true)}>{goal.trim() && !incoming.source ? copy.appendImportedGoal : copy.useImportedGoal}</button>
                    <button type="button" className="observe-team-btn" disabled={busy}
                      onClick={() => props.onResolveImportedGoal?.(incoming.key, false)}>{copy.cancelGoalEdit}</button>
                  </div>
                </div>;
              })}
              {!goalSource && <label className="observe-team-toggle">
                <input
                  type="checkbox"
                  checked={editMode}
                  disabled={busy || !editMode && (running || !!queued?.length)}
                  onChange={event => props.onEditModeChange?.(event.target.checked)}
                />
                <span>{copy.editModeToggle}</span>
              </label>}
              {!goalSource && !!queued?.length && !running && <p className="observe-team-muted">{copy.queueBeforeEdits}</p>}
              {!goalSource && editMode && (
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
                <label htmlFor="observe-team-goal">{editMode && !goalSource ? copy.editGoalLabel : copy.goalLabel}</label>
                {goalSource && <TeamGoalSourceLabel t={t} source={goalSource} />}
                <textarea
                  id="observe-team-goal"
                  value={hideSource ? '' : goal}
                  maxLength={MAX_TEAM_GOAL_LENGTH}
                  placeholder={editMode ? copy.editGoalPlaceholder : copy.goalPlaceholder}
                  disabled={busy}
                  readOnly={!!goalSource}
                  aria-describedby={goalSource ? 'observe-team-source-state' : undefined}
                  onChange={goalSource ? undefined : event => props.onGoalChange(event.target.value)}
                />
                {linkedState && <>
                  <p id="observe-team-source-state" role="status" className="observe-team-muted">{duplicate ? copy.alreadyFollowing : copy.linkedStates[linkedState]}</p>
                  <div className="observe-team-actions">
                    <button type="button" className="observe-team-btn" disabled={busy || hideSource} onClick={props.onDetachGoal}>{copy.detachLinkedGoal}</button>
                    <button type="button" className="observe-team-btn" disabled={busy} onClick={props.onDiscardLinkedGoal}>{copy.discardLinkedGoal}</button>
                  </div>
                </>}
                {goal.length > MAX_TEAM_GOAL_LENGTH && <p className="observe-team-field-error" role="alert">{copy.goalTooLong}</p>}
              </div>
              <div className="observe-team-notices">
                <p>{editMode ? copy.editNoticeSharing : copy.noticeNoTools(textCalls)}</p>
                <p>{copy.noticePaidSharing}</p>
              </div>
              {props.onAcknowledgeDelivery && <div className="observe-team-field-error" role="alert">
                {t.observedCodexNativeQueue.directUnknown}{' '}
                <button type="button" className="observe-team-btn" onClick={props.onAcknowledgeDelivery}>{t.observedCodexNativeQueue.retryDirect}</button>
              </div>}
              {queueFull && !editMode && <p className="observe-team-field-error" role="status">{copy.queueFull}</p>}
              <div className="observe-team-actions">
                <button
                  type="submit"
                  className="observe-team-btn primary"
                  disabled={!startAllowed}
                >
                  <Icon name={editMode ? 'edit' : 'send'} />
                  <span>
                    {editMode
                      ? (props.starting ? copy.editStarting : copy.editSend)
                      : (props.starting ? copy.starting : queueWillWait ? copy.queueGoal : copy.send)}
                  </span>
                </button>
                {!goalSource && <TeamGoalSourceActions t={t} text={goal} disabled={busy || editMode} copySourceGoal={props.copySourceGoal}
                  onSendGoalToSource={props.onSendGoalToSource} />}
              </div>
            </form>
          )}

          <div className="observe-team-section" ref={latest}>
            <div className="observe-team-section-head">
              <h4>{copy.activeRun}</h4>
            </div>
            {latestRun ? (
              <RunCard
                t={t}
                key={latestRun.id}
                run={latestRun}
                sourceSnapshot={sourceSnapshot} openSource={props.openSource}
                jointControl={snapshot?.codexGoalControl && !props.onAcknowledgeDelivery && props.onControlCodexGoal && teamCodexGoalControl(latestRun, sourceSnapshot) && (
                  <TeamCodexGoalControl t={t} run={latestRun} revision={snapshot.revision} busy={unverified}
                    sourceSnapshot={sourceSnapshot} onControl={props.onControlCodexGoal} />
                )}
                goalResult={resultFor(latestRun)}
                recovery={recoveryFor(latestRun)}
                busy={busy}
                running={running}
                undoing={props.undoingRunId === latestRun.id}
                onChangeGoal={props.onChangeGoal}
                onStop={props.onStop}
                onUndo={props.onUndo}
                onSendGoalToSource={props.onSendGoalToSource} copySourceGoal={props.copySourceGoal}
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
                      goalResult={resultFor(run)}
                      recovery={recoveryFor(run)}
                      busy={busy}
                      running={running}
                      undoing={props.undoingRunId === run.id}
                      onChangeGoal={props.onChangeGoal}
                      onStop={props.onStop}
                      onUndo={props.onUndo}
                      onSendGoalToSource={props.onSendGoalToSource} copySourceGoal={props.copySourceGoal}
                    />
                  ))}
                </div>
              </details>
            )}
          </div>

          <TeamSourceClosures t={t} snapshot={snapshot} />
          {props.onQueueChange && <TeamHeldPromptList t={t} snapshot={snapshot} onChange={props.onQueueChange}
            disabled={unverified || running || dirty || editMode || !!props.onAcknowledgeDelivery} />}
          {!review?.saving && recipientControl}
          {queued && props.onQueueChange && <ObserveTeamGoalQueue t={t} policy={snapshot} items={queued} paused={snapshot.queuePaused === true}
            queueReviewIds={snapshot.queueReviewIds}
            runtimes={runtimes} revision={snapshot.revision} disabled={unverified || !!pendingSourceSession} onChange={props.onQueueChange}
            sourceSnapshot={pendingSourceSession ? undefined : sourceSnapshot} sourceReadPendingSession={pendingSourceSession}
            openSource={props.openSource} inspections={props.inspections}
            codexSourceEdit={snapshot.sourceLinks && snapshot.codexSourceEdit && !props.onAcknowledgeDelivery}
            queueOrderSync={snapshot.sourceLinks && snapshot.queueOrderSync && !props.onAcknowledgeDelivery}
            codexOrderSync={snapshot.codexOrderSync} queueLinkedReorder={snapshot.queueLinkedReorder}
            workspaceId={snapshot.workspaceId} routeKey={snapshot.routeKey}
            followSourceId={snapshot.queueOrderFollow && !editMode && !teamSettingsChanged(snapshot, draft)
              ? props.inboxSourceId : undefined}
            queueHandoff={snapshot.queueHandoff} sourceFeeds={snapshot.sourceFeeds}
            onCheckHandoff={snapshot.queueHandoffRecovery ? props.onCheckHandoff : undefined}
            handoffSourceId={snapshot.sourceLinks && snapshot.queueHandoffEnabled && !running && !props.onAcknowledgeDelivery
              && !editMode && !teamSettingsChanged(snapshot, draft) ? props.inboxSourceId : undefined}
            goalLink={snapshot.queueGoalLink && props.inboxSourceId && !props.onAcknowledgeDelivery
              && !props.discoveryFailed && !editMode && !teamSettingsChanged(snapshot, draft)
              ? { snapshot, sourceId: props.inboxSourceId, titleFor: props.feedTitle } : undefined}
            promptSync={promptSyncModel && onSyncPrompts ? {
              snapshot, model: promptSyncModel, titleFor: props.feedTitle, onSync: onSyncPrompts,
              checking: props.checkingPromptSync, reviewing: reviewingPromptSync,
              onReview: open => setPromptSyncEvidence(open ? promptSyncModel.evidence : undefined),
            } : undefined}
            queueSourceWithdrawal={snapshot.sourceLinks && snapshot.queueSourceWithdrawal && !props.onAcknowledgeDelivery}
            queueSourceReview={snapshot.sourceLinks && snapshot.queueSourceReview && !props.onAcknowledgeDelivery}
            onSendGoalToSource={props.onSendGoalToSource} copySourceGoal={props.copySourceGoal} />}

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
                  <Select
                    id="observe-team-supervisor"
                    aria-label={copy.supervisor}
                    value={draft.supervisor?.id ?? ''}
                    disabled={running || busy}
                    options={[
                      { value: '', label: copy.supervisorNone },
                      ...(draft.supervisor && !selectedSupervisorRuntime
                        ? [{ value: draft.supervisor.id, label: copy.staleBadge, disabled: true }] : []),
                      ...ready.map(runtime => ({
                        value: runtime.id, label: runtime.name, leading: <AgentAppLogo app={runtime.name} />,
                      })),
                    ]}
                    onChange={id => {
                      const model = ready.find(item => item.id === id)?.models[0];
                      props.onSupervisorChange(model ? { id, model } : null);
                    }}
                  />
                </div>
                {draft.supervisor && (
                  <div className="observe-team-field">
                    <Select
                      label={copy.model}
                      id="observe-team-supervisor-model"
                      value={draft.supervisor.model}
                      disabled={running || busy || !selectedSupervisorRuntime}
                      options={[
                        ...(!selectedSupervisorRuntime?.models.includes(draft.supervisor.model)
                          ? [{ value: draft.supervisor.model, label: draft.supervisor.model + ' (' + copy.staleBadge + ')', disabled: true }] : []),
                        ...(selectedSupervisorRuntime?.models ?? []).map(model => ({ value: model, label: model })),
                      ]}
                      onChange={model => {
                        if (draft.supervisor) props.onSupervisorChange({ id: draft.supervisor.id, model });
                      }}
                    />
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
            {ready.length === 0 ? (
              <p className="observe-team-muted">{copy.noWorkers}</p>
            ) : (
              <ul className="observe-team-runtime-list">
                {ready.map(runtime => {
                  const selectedModels = new Set(
                    draft.workers.filter(worker => worker.id === runtime.id).map(worker => worker.model),
                  );
                  const selectedCount = runtime.models.filter(model => selectedModels.has(model)).length;
                  const expanded = expandedIds.has(runtime.id);
                  return (
                    <li
                      key={runtime.id}
                      className={`observe-team-runtime${selectedCount ? ' selected' : ''}`}
                    >
                      <button type="button" className="observe-team-runtime-row"
                        aria-expanded={expanded}
                        aria-label={copy.expandRuntime(runtime.name) + ', ' + copy.selectedCount(selectedCount, runtime.models.length)}
                        onClick={() => props.onToggleExpand(runtime.id)}>
                        <AgentAppLogo app={runtime.name} />
                        <span className="observe-team-runtime-name">
                          {runtime.name}
                          {!expanded && selectedCount > 0 && (
                            <small>{runtime.models.filter(model => selectedModels.has(model)).join(', ')}</small>
                          )}
                        </span>
                        <span className="observe-team-runtime-count">
                          {copy.selectedCount(selectedCount, runtime.models.length)}
                        </span>
                        <Icon name="chevron" />
                      </button>
                      {expanded && (
                        <ul className="observe-team-models">
                          {runtime.models.map(model => {
                            const checked = selectedModels.has(model);
                            const target = { id: runtime.id, model };
                            return (
                              <li key={model} className="observe-team-model-item">
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={goalPaused || busy || !hasSupervisor}
                                    onChange={() => props.onToggleWorkerModel(target)}
                                  />
                                  <span>{model}</span>
                                </label>
                                {checked && draft.supervisor && !targetsEqual(target, draft.supervisor) && (
                                  <button type="button" className="observe-team-swap"
                                    disabled={!canSwap || teamTargetPaused(runtimes, target)}
                                    aria-label={copy.swapHint(runtime.name, model, draft.supervisor.model)}
                                    title={copy.swapHint(runtime.name, model, draft.supervisor.model)}
                                    onClick={() => props.onSwapRoles(target)}>
                                    <Icon name="swap" />{copy.swap}
                                  </button>
                                )}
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

            {firstSetup ? <div className="observe-team-default">
              <p id={defaultHintId} className="observe-team-muted">{copy.defaultForObserveHint}</p>
              <button type="button" className="observe-team-btn primary" disabled={!saveAllowed} aria-describedby={defaultHintId}
                onClick={() => props.onSavePolicy('activate')}>{copy.saveAndActivate}</button>
            </div> : draft.supervisor && <div className="observe-team-default">
              <label className="observe-team-toggle">
                <input type="checkbox" checked={draft.defaultForObserve === true} aria-describedby={defaultHintId}
                  disabled={unverified || goalPaused}
                  onChange={event => props.onDefaultForObserveChange(event.currentTarget.checked)} />
                <span>{copy.defaultForObserve}</span>
              </label>
              <p id={defaultHintId} className="observe-team-muted">{copy.defaultForObserveHint}</p>
            </div>}

            {!!snapshot.sourceFeeds?.length && teamSettingsChanged(snapshot, draft) && <p role="status" className="observe-team-muted">{
              snapshot.queueFeedReview && !dirty ? copy.feedRoutingKept
                : review?.feeds.length ? copy.feedPolicyReview : copy.feedPolicyChange
            }</p>}
            {review?.saving ? recipientControl : <div className="observe-team-actions">{saveTeamButton}</div>}
            {dirty && !savedSupervisor && <p className="observe-team-muted">{copy.policyUnsaved}</p>}
          </div>

          {paused.length > 0 && (
            <div className="observe-team-alert warn" role="status">
              <strong>{copy.quotaPaused}</strong>
              {paused.map(item => (
                <div key={item.role + targetKey(item.target)} className="observe-team-stale-item">
                  <span>{item.role === 'supervisor' ? copy.roleSupervisor : copy.roleWorker} · {item.target.model}</span>
                  <button type="button" className="observe-team-stale-remove" disabled={goalPaused || busy || (running && item.role === 'supervisor')}
                    aria-label={copy.removeInvalid(item.target.model)} onClick={() => props.onRemoveStale(item)}>×</button>
                </div>
              ))}
            </div>
          )}
          {stale.length > 0 && (
            <div className="observe-team-alert warn" role="alert">
              <span>{snapshot.discoveryPartial ? copy.checkSelections : copy.staleWarning}</span>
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
                        disabled={goalPaused || busy || (running && entry.role === 'supervisor')}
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

          {usage.length > 0 && (
            <div className="observe-team-section" aria-busy={checking}>
              <div className="observe-team-section-head"><h4>{copy.quotaLeft}</h4></div>
              {usage.map(item => <TeamQuota key={item.id} t={t} runtime={item} />)}
            </div>
          )}

          {issues.length > 0 && (
            <div className="observe-team-section">
              <div className="observe-team-section-head">
                <h4>{copy.setupIssues}</h4>
              </div>
              <ul className="observe-team-issues">
                {issues.map(runtime => (
                  <li key={runtime.id} className="observe-team-issue-item">
                    <strong className="observe-team-agent"><AgentAppLogo app={runtime.name} />{runtime.name}</strong>
                    <span className="observe-team-issue-badge">
                      {runtime.issue ? copy.issues[runtime.issue] : copy.issues.unavailable}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function ObserveTeam(props: ObserveTeamProps) {
  return <ObserveTeamProject key={props.workspaceId.trim()} {...props} />;
}

function ObserveTeamProject({
  t, agents, workspaceId, active = true, refreshKey, teamRevision, onSourceEdit, goalDraft, feedTitle, sourceSnapshot, inboxSourceId, openSource, onPolicyReady, onSendGoalToSource, copySourceGoal,
}: ObserveTeamProps) {
  const trimmedWorkspaceId = workspaceId.trim();
  const hasWorkspace = trimmedWorkspaceId.length > 0;
  const rpc = agents.observeTeam;
  const supported = typeof rpc === 'function';

  const [snapshot, setSnapshot] = useState<ObserveTeamSnapshot | null>(null);
  const appliedSnapshot = useRef<ObserveTeamSnapshot | null>(null);
  const [draft, setDraft] = useState<TeamPolicy>({ supervisor: null, workers: [] });
  const [goalEditor, setGoalEditor] = useState(() => goalDraft
    ? refreshTeamGoalDraft(importTeamGoal(emptyTeamGoalDraft(), goalDraft, true), sourceSnapshot)
    : emptyTeamGoalDraft());
  // Preserve the latest rendered text if the source becomes unavailable.
  const currentGoalEditor = refreshTeamGoalDraft(goalEditor, sourceSnapshot);
  if (currentGoalEditor !== goalEditor) setGoalEditor(currentGoalEditor);
  const { text: goal, source: goalSource, incoming: incomingGoals, revision: goalRevision } = currentGoalEditor;
  const [editMode, setEditMode] = useState(false);
  const [editPathsText, setEditPathsText] = useState('');
  const [undoingRunId, setUndoingRunId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(hasWorkspace && supported);
  const [refreshing, setRefreshing] = useState(false);
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [quotaHistory, setQuotaHistory] = useState<QuotaRow[]>([]);
  const currentRead = useRef<symbol | null>(null);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [uncertainDelivery, setUncertainDelivery] = useState(false);
  const [changingGoal, setChangingGoal] = useState(false);
  const [changingQueue, setChangingQueue] = useState(false);
  const [awaitingPromptSource, refreshPromptSource] = usePromptSyncSource(sourceSnapshot, trimmedWorkspaceId, onSourceEdit);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const dirtyRef = useRef(false);
  const mutation = useRef(false);
  const reportedPolicy = useRef('');
  const draftId = useId();
  const policyDirty = snapshot !== null && teamSettingsChanged(snapshot, draft);
  useUnsavedDraft(draftId, policyDirty || !!(goal.trim() || editPathsText.trim() || incomingGoals.length));

  useEffect(() => {
    if (!goalDraft) return;
    const timer = setTimeout(() => {
      setGoalEditor(previous => importTeamGoal(previous, goalDraft, !editMode && !starting));
    }, 0);
    return () => clearTimeout(timer);
  }, [goalDraft, editMode, starting]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    dirtyRef.current = policyDirty;
  }, [policyDirty]);

  const applySnapshot = useCallback((next: ObserveTeamSnapshot, preserveDraft: boolean) => {
    if (next.workspaceId !== undefined && next.workspaceId !== trimmedWorkspaceId) throw new Error('Unexpected Observe team workspace');
    setDiscoveryFailed(false);
    setQuotaHistory(old => quotaRows(next, old));
    appliedSnapshot.current = next;
    setSnapshot(next);
    if (!preserveDraft) {
      setDraft(savedTeamPolicy(next));
    }
  }, [trimmedWorkspaceId]);

  useEffect(() => {
    if (!onPolicyReady || !snapshot) return;
    const policy = savedTeamPolicy(snapshot);
    const activity = { queued: snapshot.queue?.length ?? 0, paused: !!snapshot.queuePaused, latest: snapshot.runs[0]?.status,
      ...(snapshot.heldPrompts?.length ? { held: snapshot.heldPrompts.length } : {}) };
    const identity = JSON.stringify([policy, snapshot.routeKey, activity, snapshot.sourceLinks, snapshot.revision, snapshot.sourceInbox]);
    if (identity !== reportedPolicy.current) {
      reportedPolicy.current = identity;
      onPolicyReady(policy, snapshot.routeKey, activity, snapshot.sourceLinks === true, snapshot.revision, snapshot.sourceInbox === true);
    }
  }, [onPolicyReady, snapshot]);

  const running = hasRunningRun(snapshot);
  const mutating = saving || starting || changingGoal || changingQueue || stopping || Boolean(undoingRunId);
  const inspections = useTeamSourceInspections(rpc, trimmedWorkspaceId,
    active && !discoveryFailed && !uncertainDelivery && sourceSnapshot?.state !== 'private'
      && (teamRevision === undefined || teamRevision <= (snapshot?.revision ?? -1)),
    snapshot, sourceSnapshot?.sessionId, openSource);
  const claimMutation = useCallback(() => {
    if (mutation.current) return false;
    mutation.current = true;
    currentRead.current = null;
    setRefreshing(false);
    return true;
  }, []);

  // A delayed read must never replace a newer refresh, policy save or stop.
  const discover = useCallback(async (action: 'read' | 'refresh', background = false) => {
    if (!hasWorkspace || !rpc || mutation.current) return;
    const request = Symbol();
    currentRead.current = request;
    if (!background) setRefreshing(true);
    try {
      const next = await rpc({ action, workspaceId: trimmedWorkspaceId });
      if (currentRead.current === request) {
        const recoveredLink = recoveredTeamPromptLink(appliedSnapshot.current, next, trimmedWorkspaceId);
        if (recoveredLink) refreshPromptSource(next.revision);
        applySnapshot(next, dirtyRef.current);
        if (recoveredLink) {
          setError(null);
          setNotice(t.observeTeam.queuePromptSyncRecovered);
        } else if (next.workspaceId === trimmedWorkspaceId && next.handoffReceipt?.outcome === 'confirmed' && !next.queueHandoff && next.queuePaused
          && next.queue && !next.queue.some(row => row.id === next.handoffReceipt?.itemId)) {
          setError(null);
          setNotice(t.observeTeam.queueHandoffConfirmed(sourceLabel(next.handoffReceipt.recoveredFrom ?? 'claude-code')));
        }
      }
    } catch {
      if (currentRead.current === request) setDiscoveryFailed(true);
    } finally {
      if (currentRead.current === request) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [applySnapshot, hasWorkspace, refreshPromptSource, rpc, trimmedWorkspaceId, t]);

  useEffect(() => {
    if (!active) return;
    // Coalesce rapid tab changes and StrictMode's mount / unmount probe.
    const timer = setTimeout(() => { void discover('read'); }, 0);
    return () => {
      clearTimeout(timer);
      currentRead.current = null;
    };
  }, [active, discover, refreshKey]);

  // Another window may have reviewed or reordered the paused queue without
  // changing its length. Reuse the shortcut poll instead of probing models.
  const localRevision = snapshot?.revision;
  useEffect(() => {
    if (!active || refreshing || mutating || localRevision === undefined || teamRevision === undefined
      || teamRevision <= localRevision || document.hidden) return;
    const timer = setTimeout(() => { void discover('read', true); }, 0);
    return () => clearTimeout(timer);
  }, [active, refreshing, mutating, localRevision, teamRevision, discover]);

  // Use existing native and cross-session reads. A hidden inspector never initiates a transition.
  const lastSettlement = useRef<{ key: string; at: number } | undefined>(undefined);
  const settlement = active && !mutating && !loading && !refreshing && !discoveryFailed && !uncertainDelivery && !awaitingPromptSource
    && !policyDirty && !editMode && snapshot && (teamRevision === undefined || teamRevision <= snapshot.revision)
    ? nextGoalSettlement(snapshot, trimmedWorkspaceId, inboxSourceId, sourceSnapshot, inspections, openSource)
      ?? nextPromptHold(snapshot, trimmedWorkspaceId, inboxSourceId, sourceSnapshot, inspections, openSource) : undefined;
  const settleId = settlement?.itemId;
  const settleOutcome = settlement?.action === 'holdMissingPrompt' ? 'missing' : settlement?.outcome;
  useEffect(() => {
    if (!rpc || !snapshot || !settleId || !settleOutcome || document.hidden) return;
    const revision = snapshot.revision;
    const key = JSON.stringify([trimmedWorkspaceId, revision, settleId, settleOutcome]);
    const timer = setTimeout(() => {
      const previous = lastSettlement.current;
      if (document.hidden || !mountedRef.current || (previous?.key === key && Date.now() - previous.at < 15_000)
        || !claimMutation()) return;
      lastSettlement.current = { key, at: Date.now() };
      setChangingQueue(true);
      const scope = { workspaceId: trimmedWorkspaceId, revision, itemId: settleId };
      const pending = settleOutcome === 'missing'
        ? changePromptHold(rpc, snapshot, { ...scope, action: 'holdMissingPrompt' })
        : settleTeamGoal(rpc, snapshot, { ...scope, action: 'settleQueuedGoal', outcome: settleOutcome });
      void pending.then(next => {
        if (next && mountedRef.current) {
          applySnapshot(next, dirtyRef.current);
          setNotice(settleOutcome === 'missing' ? t.observeTeam.heldPromptSaved : t.observeTeam.queueSourceSettled);
        }
      }).catch(() => { /* A missing receipt never authorizes dispatch. Refresh on the next observation. */ })
        .finally(() => {
          mutation.current = false;
          if (mountedRef.current) setChangingQueue(false);
        });
    }, 0);
    return () => clearTimeout(timer);
  }, [rpc, snapshot, settleId, settleOutcome, sourceSnapshot?.observedAt, inspections, trimmedWorkspaceId, claimMutation, applySnapshot, t]);

  const handleRefresh = useCallback(() => {
    setError(null);
    setNotice(null);
    void discover('refresh');
  }, [discover]);

  useEffect(() => {
    if (!active || refreshing || mutating) return;
    if (!snapshot) {
      if (!discoveryFailed) return;
      const retry = setTimeout(() => { void discover('refresh'); }, 30_000);
      return () => clearTimeout(retry);
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const now = Date.now();
      const resets = snapshot.runtimes.flatMap(item => item.quota ?? [])
        .filter(q => q.remainingPercent === 0 && q.resetAt)
        .map(q => Date.parse(q.resetAt!) - now).filter(ms => ms > 0);
      const observingWork = running || Boolean(snapshot.queue?.length && !snapshot.queuePaused)
        || snapshot.queueHandoff?.target.sourceId === 'claude-code';
      const delay = snapshot.queueHandoffRecovery ? 15_000 : observingWork ? POLL_INTERVAL_MS : Math.min(snapshot.discoveryPartial || discoveryFailed ? 30_000 : 300_000, ...resets.map(ms => Math.max(10_000, ms + 1500)));
      timer = setTimeout(async () => {
        if (document.visibilityState === 'visible') await discover(observingWork || snapshot.queueHandoffRecovery ? 'read' : 'refresh', observingWork || !!snapshot.queueHandoffRecovery);
        if (!disposed) schedule();
      }, delay);
    };
    schedule();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [active, snapshot, running, refreshing, mutating, discover, discoveryFailed]);

  async function handleApplyRecipients(selection: RecipientSelection) {
    if (!active || !hasWorkspace || !rpc || !snapshot || document.hidden || uncertainDelivery || editMode
      || mutating || refreshing || loading || discoveryFailed || snapshot.workspaceId !== trimmedWorkspaceId
      || (teamRevision !== undefined && teamRevision > snapshot.revision)) return;
    const request = teamRecipientRequest(snapshot, draft, selection.evidence, selection.itemIds, selection.retainFeeds);
    if (!request || (request.policy && !canSaveTeamPolicy({ snapshot, draft, running, busy: false })) || !claimMutation()) return;
    setChangingQueue(true);
    setError(null);
    setNotice(null);
    let refresh = false;
    try {
      const next = await saveQueueRecipients(rpc, snapshot, request);
      if (!mountedRef.current) return;
      if (!next) throw new Error('Unverified recipient update');
      applySnapshot(next, false);
      setNotice(request.retainFeeds?.length
        ? t.observeTeam.recipientFeedsDone(request.retainFeeds.length, request.itemIds.length)
        : t.observeTeam.recipientDone(request.itemIds.length));
    } catch {
      if (!mountedRef.current) return;
      refresh = true;
      setError(t.observeTeam.recipientUnknown);
    } finally {
      mutation.current = false;
      if (mountedRef.current) {
        setChangingQueue(false);
        if (refresh) void discover('read');
      }
    }
  }

  const handleSavePolicy = useCallback((mode?: 'activate') => {
    if (mode === 'activate' && (!draft.supervisor || snapshot?.supervisor || snapshot?.sourceFeeds?.length || snapshot?.queue?.length)) return;
    const policy = savedTeamPolicy(mode === 'activate' ? { ...draft, defaultForObserve: true } : draft);
    if (!hasWorkspace || !rpc || !snapshot || !canSaveTeamPolicy({ snapshot, draft: policy, running,
      busy: mutating || loading || refreshing || discoveryFailed }) || !claimMutation()) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    rpc({ action: 'save', workspaceId: trimmedWorkspaceId, revision: snapshot.revision, policy })
      .then(next => {
        if (!mountedRef.current) return;
        if (next.revision !== snapshot.revision + 1 || teamSettingsChanged(next, policy)
          || (policy.defaultForObserve && (!next.routeKey || next.workspaceId !== trimmedWorkspaceId)))
          throw new Error('Team settings unconfirmed');
        applySnapshot(next, false);
        setNotice(policy.defaultForObserve ? t.observeTeam.policyActivated : t.observeTeam.policySaved);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setError(t.observeTeam.errors.generic);
      })
      .finally(() => {
        mutation.current = false;
        if (!mountedRef.current) return;
        setSaving(false);
      });
  }, [applySnapshot, claimMutation, discoveryFailed, draft, hasWorkspace, loading, mutating, refreshing, rpc, running,
    snapshot, t.observeTeam.errors.generic, t.observeTeam.policyActivated, t.observeTeam.policySaved, trimmedWorkspaceId]);

  const handleStart = useCallback(() => {
    if (!hasWorkspace || !rpc || !snapshot) return;
    const parsed = parseEditPaths(editPathsText);
    const allowed = canSubmitTeamGoal({ snapshot, draft, goal, source: goalSource, sourceSnapshot,
      running, busy: mutating || loading || refreshing || discoveryFailed,
      editMode, editPaths: parsed.paths, editPathsError: parsed.error });
    if (!allowed || uncertainDelivery || !claimMutation()) return;
    const request: ObserveTeamRequest = !editMode && snapshot.routeKey && snapshot.queue
      ? { action: 'submit', workspaceId: trimmedWorkspaceId, id: crypto.randomUUID(), routeKey: snapshot.routeKey,
        goal: goal.trim(), includeQueue: true, ...(goalSource && { source: goalSource }) }
      : buildTeamGoalRequest({
      workspaceId: trimmedWorkspaceId,
      revision: snapshot.revision,
      goal: goal.trim(),
      editMode,
      editPaths: parsed.paths,
      queueAvailable: snapshot.queue !== undefined,
    });
    setStarting(true);
    setError(null);
    setNotice(null);
    const sending = request.action === 'submit'
      ? submitWithReceipt(rpc, request, () => mountedRef.current)
      : rpc(request).then(snapshot => ({ snapshot, reconciled: false }));
    sending
      .then(({ snapshot: next, reconciled }) => {
        if (!mountedRef.current) return;
        if (request.action === 'submit') {
          if (next.workspaceId !== request.workspaceId || next.admission?.id !== request.id) throw new Error('Unverified goal receipt');
          if (next.admission.state === 'rejected') {
            setError(t.observeTeam.queueError);
            return;
          }
          if (next.admission.state !== 'accepted' || (!reconciled && (next.routeKey !== request.routeKey
            || !next.queue?.some(item => item.id === request.id && item.goal === request.goal && policiesEqual(item, snapshot)
              && sameTeamSourceLink(item.source, request.source)))))
            throw new Error('Unverified queued goal');
        }
        if (!reconciled) {
          if (next.revision <= snapshot.revision) throw new Error('Missing goal receipt');
          applySnapshot(next, dirtyRef.current);
        }
        setGoalEditor(previous => clearTeamGoalDraft(previous, goalRevision));
        if (editMode) {
          setEditMode(false);
          setEditPathsText('');
        }
      })
      .catch(() => {
        if (!mountedRef.current) return;
        if (request.action === 'submit') setUncertainDelivery(true);
        else setError(editMode ? t.observeTeam.errors.editStart : t.observeTeam.errors.generic);
      })
      .finally(() => {
        mutation.current = false;
        if (!mountedRef.current) return;
        setStarting(false);
        if (request.action === 'submit') void discover('read', true);
      });
  }, [
    applySnapshot,
    claimMutation,
    discoveryFailed,
    draft,
    editMode,
    editPathsText,
    goal,
    goalRevision,
    goalSource,
    hasWorkspace,
    loading,
    mutating,
    refreshing,
    rpc,
    running,
    snapshot,
    sourceSnapshot,
    discover,
    uncertainDelivery,
    t.observeTeam.queueError,
    t.observeTeam.errors.editStart,
    t.observeTeam.errors.generic,
    trimmedWorkspaceId,
  ]);

  async function handleFeedChange(change: FeedChange) {
    if (!active || !hasWorkspace || !rpc || !snapshot || document.hidden || mutating || loading || refreshing || discoveryFailed
      || snapshot.workspaceId !== trimmedWorkspaceId || snapshot.revision !== change.revision || change.workspaceId !== trimmedWorkspaceId
      || snapshot.routeKey !== change.routeKey || (teamRevision !== undefined && teamRevision > snapshot.revision)
      || ((change.action === 'startSourceFeed' || change.action === 'setSourceFeedMirror' && change.mirror
        || change.action === 'setSourceFeedMatching' && change.matchWaiting)
        && (policyDirty || editMode || uncertainDelivery || running))
      || !feedRequest(snapshot, change.action, change.source, inboxSourceId, sourceSnapshot,
        'mirror' in change ? change.mirror : undefined,
        'goalsOnly' in change ? change.goalsOnly : undefined,
        'matchWaiting' in change ? change.matchWaiting : undefined) || !claimMutation()) return false;
    setChangingQueue(true);
    setError(null);
    setNotice(null);
    let confirmed = false;
    try {
      const next = await saveFeedChange(rpc, snapshot, change);
      if (!mountedRef.current || !next) return false;
      applySnapshot(next, dirtyRef.current);
      setNotice(change.action === 'setSourceFeedMatching'
        ? change.matchWaiting ? t.observeTeam.feedMatchEnabled : t.observeTeam.feedMatchDisabled
        : change.action === 'setSourceFeedMirror'
          ? change.mirror ? t.observeTeam.feedMirrorEnabled : t.observeTeam.feedMirrorDisabled
          : change.action === 'startSourceFeed'
            ? change.goalsOnly ? t.observeTeam.feedGoalsStarted : t.observeTeam.feedStarted
            : t.observeTeam.feedStopped);
      confirmed = true;
      return true;
    } catch {
      return false;
    } finally {
      mutation.current = false;
      if (mountedRef.current) {
        setChangingQueue(false);
        if (!confirmed) {
          setError(t.observeTeam.feedError);
          void discover('read', true);
        }
      }
    }
  }

  async function handleImportSources(entries: TeamSourceImport[], revision: number) {
    if (!active || !hasWorkspace || !rpc || !snapshot || snapshot.workspaceId !== trimmedWorkspaceId || snapshot.revision !== revision
      || (teamRevision !== undefined && teamRevision > revision) || !sourceSnapshot || !inboxSourceId || document.hidden
      || mutating || loading || refreshing || discoveryFailed || policyDirty || uncertainDelivery || editMode
      || !matchesSourceSelection(snapshot, inboxSourceId, sourceSnapshot, entries) || !claimMutation()) return false;
    setChangingQueue(true);
    setError(null);
    setNotice(null);
    let confirmed = false;
    try {
      const next = await importTeamSources(rpc, snapshot, entries);
      if (!mountedRef.current || !next) return false;
      applySnapshot(next, dirtyRef.current);
      setNotice(t.observeTeam.sourceInboxAdded(entries.length));
      confirmed = true;
      return true;
    } catch {
      return false;
    } finally {
      mutation.current = false;
      if (mountedRef.current) {
        setChangingQueue(false);
        if (!confirmed) {
          setError(t.observeTeam.sourceInboxUnknown);
          onSourceEdit?.();
          void discover('read', true);
        }
      }
    }
  }

  async function handleSyncPrompts(plan: TeamPromptSyncPlan, evidence: string) {
    if (!hasWorkspace || !rpc || !snapshot || !sourceSnapshot || !inboxSourceId || !active || document.hidden
      || loading || refreshing || discoveryFailed || mutating || uncertainDelivery || running || policyDirty || editMode
      || awaitingPromptSource || snapshot.workspaceId !== trimmedWorkspaceId
      || (teamRevision !== undefined && teamRevision > snapshot.revision)) return;
    const current = reviewableTeamPromptSync(snapshot, inboxSourceId, sourceSnapshot);
    const reviewed = current?.evidence === evidence
      ? teamPromptSyncPlan(snapshot, inboxSourceId, sourceSnapshot, plan.entries.map(entry => entry.itemId)) : undefined;
    if (!reviewed || JSON.stringify(reviewed) !== JSON.stringify(plan) || !claimMutation()) return;

    setChangingQueue(true);
    setError(null);
    setNotice(null);
    let resultingRevision: number | undefined;
    try {
      const next = await rpc({ action: 'syncQueuedPrompts', workspaceId: trimmedWorkspaceId, revision: snapshot.revision, plan: reviewed });
      if (!mountedRef.current) return;
      const receipt = verifiedPromptSyncReceipt(snapshot, next, reviewed, trimmedWorkspaceId);
      if (!receipt) throw new Error('Missing prompt sync receipt');
      resultingRevision = next.revision;
      applySnapshot(next, dirtyRef.current);
      const copy = t.observeTeam, linked = receipt.linkedIds.length, moved = receipt.movedIds?.length ?? 0;
      const total = reviewed.entries.length;
      const includesMoves = reviewed.entries.some(entry => entry.move);
      if (receipt.outcome === 'confirmed') {
        setNotice(includesMoves ? copy.queuePromptSyncMovesDone(linked, moved) : copy.queuePromptSyncDone(linked));
      } else if (receipt.outcome === 'changed') {
        setError(includesMoves ? copy.queuePromptSyncMovesChanged(linked, moved, total) : copy.queuePromptSyncChanged(linked, total));
      } else {
        setError(includesMoves ? copy.queuePromptSyncMovesUnknown(linked, moved, total) : copy.queuePromptSyncUnknown(linked, total));
      }
    } catch {
      if (mountedRef.current) setError(t.observeTeam.queuePromptSyncUnverified);
    } finally {
      mutation.current = false;
      if (mountedRef.current) {
        // Fence the last status delivered while the write was in flight before either side can settle rows.
        refreshPromptSource(resultingRevision, sourceSnapshot);
        setChangingQueue(false);
        void discover('read');
      }
    }
  }

  async function handleQueueChange(input: TeamGoalQueueChange, reviewedRevision?: number): Promise<boolean> {
    if (!hasWorkspace || !rpc || !snapshot?.queue || mutating || loading || refreshing || discoveryFailed
      || (awaitingPromptSource && !!sourceSnapshot)) return false;
    if (input.action === 'linkQueuedGoal') {
      if (!active || document.hidden || !inboxSourceId || uncertainDelivery || policyDirty || editMode
        || snapshot.workspaceId !== trimmedWorkspaceId || reviewedRevision !== snapshot.revision
        || (teamRevision !== undefined && teamRevision > snapshot.revision)) return false;
      const row = snapshot.queue.find(item => item.id === input.itemId);
      const review = row && buildTeamQueueGoalLink(snapshot, row, inboxSourceId, sourceSnapshot);
      if (!review || JSON.stringify(review.change.target) !== JSON.stringify(input.target)) return false;
    }
    const heldChange = input.action === 'restoreHeldPrompt' || input.action === 'dismissHeldPrompt';
    if (heldChange && (!active || document.hidden || uncertainDelivery || policyDirty || editMode || running
      || !snapshot.queuePromptSync || snapshot.queueHandoff || !snapshot.queuePaused || reviewedRevision !== snapshot.revision
      || snapshot.workspaceId !== trimmedWorkspaceId || (teamRevision !== undefined && teamRevision > snapshot.revision)
      || !snapshot.heldPrompts?.some(row => row.item.id === input.itemId))) return false;
    const recovering = input.action === 'recoverGoal' ? snapshot.runs.find(run => run.id === input.runId) : undefined;
    if (input.action === 'recoverGoal' && (!recovering || reviewedRevision !== snapshot.revision
      || uncertainDelivery || !canRecoverTeamGoal(snapshot, recovering, draft))) return false;
    if (input.action === 'resumeQueue' && input.followOrderItemId !== undefined) {
      const plan = teamQueueFollowPlan(snapshot.queue, snapshot, inboxSourceId, sourceSnapshot, trimmedWorkspaceId, snapshot.routeKey);
      if (!active || document.hidden || !snapshot.queueOrderFollow || !snapshot.queueOrderSync || !snapshot.sourceLinks
        || !snapshot.queuePaused || snapshot.queueHandoff || snapshot.workspaceId !== trimmedWorkspaceId || uncertainDelivery
        || policyDirty || editMode || (teamRevision !== undefined && teamRevision > snapshot.revision)
        || reviewedRevision !== snapshot.revision || !plan || plan.change || plan.itemId !== input.followOrderItemId) return false;
    }
    if (input.action === 'reorderLinkedCodex' && (editMode || policyDirty || inboxSourceId !== 'codex'
      || !teamQueueFollowPlan(snapshot.queue, snapshot, inboxSourceId, sourceSnapshot, trimmedWorkspaceId, snapshot.routeKey))) return false;
    const orderChange = input.action === 'syncQueuedOrder' || input.action === 'reorderLinkedCodex';
    if (orderChange && (!active || document.hidden || snapshot.queueHandoff
      || (teamRevision !== undefined && teamRevision > snapshot.revision) || uncertainDelivery || snapshot.workspaceId !== trimmedWorkspaceId
      || reviewedRevision !== snapshot.revision || !reviewedTeamOrder(snapshot, sourceSnapshot, input))) return false;
    if (input.action === 'handoffQueued' || input.action === 'resolveQueuedHandoff') {
      if (!active || document.hidden || snapshot.workspaceId !== trimmedWorkspaceId || !snapshot.queuePaused
        || reviewedRevision !== snapshot.revision || (teamRevision !== undefined && teamRevision > snapshot.revision)) return false;
      if (input.action === 'resolveQueuedHandoff') {
        if (snapshot.queueHandoff?.itemId !== input.itemId) return false;
      } else {
        const row = snapshot.queue.find(item => item.id === input.itemId);
        const review = row && buildTeamQueueHandoff(row, snapshot, snapshot.revision, inboxSourceId, sourceSnapshot);
        if (!snapshot.sourceLinks || !snapshot.queueHandoffEnabled || snapshot.queueHandoff || uncertainDelivery || running
          || policyDirty || editMode || !review || review.goal !== input.goal || review.sourceRevision !== input.sourceRevision
          || JSON.stringify(review.target) !== JSON.stringify(input.target)) return false;
      }
    }
    if (input.action === 'withdrawQueuedSource') {
      const item = snapshot.queue.find(candidate => candidate.id === input.itemId);
      const grant = item && withdrawableTeamSource(item, sourceSnapshot);
      if (!snapshot.queuePaused || !snapshot.sourceLinks || !snapshot.queueSourceWithdrawal || uncertainDelivery
        || snapshot.workspaceId !== trimmedWorkspaceId || reviewedRevision !== snapshot.revision
        || !grant || grant.revision !== input.sourceRevision) return false;
    }
    if (input.action === 'editQueuedCodexSource') {
      const item = snapshot.queue.find(candidate => candidate.id === input.itemId);
      const grant = item && editableTeamCodexSource(item, sourceSnapshot);
      if (!snapshot.queuePaused || !snapshot.sourceLinks || !snapshot.codexSourceEdit || uncertainDelivery
        || reviewedRevision !== snapshot.revision || !grant || grant.revision !== input.sourceRevision
        || !validTeamGoal(input.goal) || input.goal.length > grant.maxLength || input.goal === item?.goal) return false;
    }
    if (input.action === 'refreshQueuedSource') {
      const item = snapshot.queue.find(candidate => candidate.id === input.itemId);
      if (!snapshot.queuePaused || !snapshot.sourceLinks || !snapshot.queueSourceReview || uncertainDelivery
        || reviewedRevision !== snapshot.revision || !item?.source || item.goal === input.goal
        || !validTeamSourceLink(item.source)) return false;
      const evidence = inspectedTeamSource(item, sourceSnapshot, inspections?.get(item.id), !!openSource?.(item.source));
      if (evidence?.state !== 'updated' || evidence.text !== input.goal) return false;
    }
    if (input.action === 'editQueued' && !snapshot.queue.some(item => item.id === input.itemId && !item.source)) return false;
    if (!claimMutation()) return false;
    setChangingQueue(true);
    setNotice(null);
    setError(null);
    let failed = false;
    try {
      const scope = { workspaceId: trimmedWorkspaceId, revision: snapshot.revision };
      const next = heldChange ? await changePromptHold(rpc, snapshot, { ...input, ...scope }) : await rpc({ ...input, ...scope });
      if (!mountedRef.current) return false;
      if (!next) throw new Error('Missing prompt receipt');
      if (input.action === 'linkQueuedGoal' && !confirmsTeamQueueGoalLink(snapshot, next, input, trimmedWorkspaceId)) {
        failed = true;
        setError(t.observeTeam.queueGoalLinkFailed);
        return false;
      }
      if (orderChange && !confirmsTeamOrder(snapshot, next, sourceSnapshot, input, trimmedWorkspaceId)) {
        failed = true;
        const changed = next.workspaceId === trimmedWorkspaceId && next.sourceOrder?.itemId === input.itemId
          && next.sourceOrder.direction === orderDirection(input) && next.sourceOrder.outcome === 'changed';
        setError(changed ? t.observeTeam.queueOrderChanged : t.observeTeam.queueOrderUnknown);
        return false;
      }
      if (input.action === 'handoffQueued' || input.action === 'resolveQueuedHandoff') {
        const expected = input.action === 'handoffQueued' ? 'confirmed' : 'kept';
        if (!confirmsTeamHandoff(snapshot, next, input.itemId, trimmedWorkspaceId, expected)) {
          failed = true;
          const changed = input.action === 'handoffQueued' && confirmsTeamHandoff(snapshot, next, input.itemId, trimmedWorkspaceId, 'changed');
          setError(changed ? t.observeTeam.queueHandoffChanged : t.observeTeam.queueHandoffUnknown);
          return false;
        }
      }
      if (input.action === 'withdrawQueuedSource' && !confirmsTeamWithdrawal(snapshot, next, input.itemId, trimmedWorkspaceId)) {
        failed = true;
        const changed = next.workspaceId === trimmedWorkspaceId && next.sourceWithdrawal?.itemId === input.itemId
          && next.sourceWithdrawal.outcome === 'changed';
        setError(changed ? t.observeTeam.queueWithdrawalChanged : t.observeTeam.queueWithdrawalUnknown);
        return false;
      }
      if (input.action === 'editQueuedCodexSource' && !confirmsQueuedSourceReview(snapshot, next, input, trimmedWorkspaceId)) {
        failed = true;
        const changed = next.workspaceId === trimmedWorkspaceId && next.sourceEdit?.itemId === input.itemId
          && next.sourceEdit.outcome === 'changed';
        setError(changed ? t.observeTeam.codexSourceChanged : t.observeTeam.codexSourceUnknown);
        return false;
      }
      if (next.revision <= snapshot.revision || !next.queue
        || (input.action === 'refreshQueuedSource' && !confirmsQueuedSourceReview(snapshot, next, input, trimmedWorkspaceId))
        || (recovering && !confirmsTeamGoalRecovery(snapshot, next, recovering, trimmedWorkspaceId))) throw new Error('Missing queue receipt');
      applySnapshot(next, dirtyRef.current);
      if (input.action === 'restoreHeldPrompt') setNotice(t.observeTeam.heldPromptRestored);
      if (recovering) setNotice(t.observeTeam.recoverGoalDone);
      if (input.action === 'reorderLinkedCodex') setNotice(t.observeTeam.queuePairDone);
      if (input.action === 'syncQueuedOrder') setNotice(input.direction === 'toCodex'
        ? t.observeTeam.queueOrderSyncedToCodex : t.observeTeam.queueOrderSyncedToTeam);
      if (input.action === 'linkQueuedGoal') setNotice(t.observeTeam.queueGoalLinkDone(sourceLabel(input.target.source.sourceId)));
      if (input.action === 'handoffQueued') setNotice(t.observeTeam.queueHandoffConfirmed(sourceLabel(input.target.sourceId)));
      if (input.action === 'resolveQueuedHandoff') setNotice(t.observeTeam.queueHandoffKept);
      if (input.action === 'withdrawQueuedSource') setNotice(t.observeTeam.queueWithdrawn);
      if (input.action === 'editQueuedCodexSource') setNotice(t.observeTeam.codexSourceSaved);
      if (input.action === 'refreshQueuedSource') setNotice(t.observeTeam.queueSourceUpdated);
      if (input.action === 'resumeQueue' && next.queuePaused) {
        const closed = next.sourceClosures?.[0];
        setNotice(closed && closed.itemId === snapshot.queue[0]?.id && !next.queue.some(item => item.id === closed.itemId)
          ? t.observeTeam.queueSourceSettled : t.observeTeam.queueSourceHeld);
      }
      return true;
    } catch {
      failed = true;
      if (mountedRef.current) setError(input.action === 'resumeQueue' && snapshot.sourceFeeds?.some(feed => feed.mirror)
        ? t.observeTeam.feedMirrorStale : input.action === 'resumeQueue' && input.followOrderItemId !== undefined
        ? t.observeTeam.queueFollowResumeUnknown : input.action === 'restoreHeldPrompt' ? t.observeTeam.heldPromptFailed
        : orderChange ? t.observeTeam.queueOrderUnknown
        : input.action === 'linkQueuedGoal' ? t.observeTeam.queueGoalLinkFailed
        : input.action === 'handoffQueued' || input.action === 'resolveQueuedHandoff' ? t.observeTeam.queueHandoffUnknown
        : input.action === 'withdrawQueuedSource' ? t.observeTeam.queueWithdrawalUnknown
        : input.action === 'editQueuedCodexSource' ? t.observeTeam.codexSourceUnknown : t.observeTeam.queueError);
      return false;
    } finally {
      mutation.current = false;
      if (mountedRef.current) {
        if ((input.action === 'resumeQueue' && input.followOrderItemId !== undefined)
          || input.action === 'editQueuedCodexSource' || input.action === 'withdrawQueuedSource' || orderChange
          || input.action === 'handoffQueued' || input.action === 'resolveQueuedHandoff' || input.action === 'linkQueuedGoal') onSourceEdit?.();
        setChangingQueue(false);
        // Block stale controls while checking a potentially persisted handoff.
        if (input.action === 'linkQueuedGoal') void discover('read');
        else if (failed) void discover('read', input.action !== 'handoffQueued' && input.action !== 'resolveQueuedHandoff');
      }
    }
  }

  const handleCompleteCodexGoal: NonNullable<ObserveTeamViewProps['onCompleteCodexGoal']> = async (runId, revision, sourceRevision) => {
    const run = snapshot?.runs.find(item => item.id === runId);
    if (!active || document.hidden || !rpc || !hasWorkspace || !snapshot || snapshot.workspaceId !== trimmedWorkspaceId
      || snapshot.revision !== revision || (teamRevision !== undefined && teamRevision > revision)
      || dirtyRef.current || editMode || uncertainDelivery || discoveryFailed || !run
      || teamGoalResult(snapshot, run, inboxSourceId, sourceSnapshot)?.sourceRevision !== sourceRevision
      || !claimMutation()) return false;
    setChangingGoal(true);
    setNotice(null);
    setError(null);
    let confirmed = false;
    try {
      const next = await rpc({ action: 'completeCodexGoal', workspaceId: trimmedWorkspaceId, runId, revision, sourceRevision });
      if (!mountedRef.current) return false;
      const receipt = next.goalCompletion;
      const scoped = next.workspaceId === trimmedWorkspaceId && next.routeKey === snapshot.routeKey
        && receipt?.runId === runId && receipt.sourceRevision === sourceRevision;
      if (!scoped || receipt.outcome !== 'confirmed' || next.revision !== revision + 1
        || !next.codexGoalCompletion || next.queuePaused !== snapshot.queuePaused
        || JSON.stringify(next.queue) !== JSON.stringify(snapshot.queue) || JSON.stringify(next.runs) !== JSON.stringify(snapshot.runs)) {
        setError(scoped && receipt.outcome === 'changed' ? t.observeTeam.codexCompletionChanged : t.observeTeam.codexCompletionUnknown);
        return false;
      }
      applySnapshot(next, dirtyRef.current);
      setNotice(t.observeTeam.codexCompletionSaved);
      confirmed = true;
      return true;
    } catch {
      if (mountedRef.current) setError(t.observeTeam.codexCompletionUnknown);
      return false;
    } finally {
      mutation.current = false;
      if (mountedRef.current) {
        setChangingGoal(false);
        if (!confirmed) void discover('read', true);
        onSourceEdit?.();
      }
    }
  };

  const handleControlCodexGoal: ControlCodexGoal = async (runId, intent, revision, sourceRevision) => {
    const run = snapshot?.runs[0];
    const grant = run && teamCodexGoalControl(run, sourceSnapshot);
    if (!rpc || !hasWorkspace || !snapshot?.codexGoalControl || snapshot.workspaceId !== trimmedWorkspaceId
      || uncertainDelivery || discoveryFailed || snapshot.revision !== revision || run?.id !== runId
      || grant?.intent !== intent || grant.sourceRevision !== sourceRevision || !claimMutation()) return false;
    setChangingGoal(true);
    setNotice(null);
    setError(null);
    let confirmed = false;
    try {
      const next = await rpc({ action: 'controlCodexGoal', workspaceId: trimmedWorkspaceId, runId, intent, revision, sourceRevision });
      if (!mountedRef.current) return false;
      if (!confirmsTeamCodexControl(snapshot, next, runId, intent, trimmedWorkspaceId)) {
        setError(next.goalControl?.outcome === 'changed' && next.goalControl.runId === runId && next.goalControl.intent === intent
          ? t.observeTeam.codexControlChanged : t.observeTeam.codexControlUnknown);
        return false;
      }
      applySnapshot(next, dirtyRef.current);
      setNotice(intent === 'pause' ? t.observeTeam.codexBothPaused : t.observeTeam.codexBothResumed);
      confirmed = true;
      return true;
    } catch {
      if (mountedRef.current) setError(t.observeTeam.codexControlUnknown);
      return false;
    } finally {
      mutation.current = false;
      if (mountedRef.current) {
        setChangingGoal(false);
        if (!confirmed) void discover('read', true);
        onSourceEdit?.();
      }
    }
  };

  const handleChangeGoal: ChangeGoal = async (runId, action, value) => {
    const run = snapshot?.runs.find(candidate => candidate.id === runId);
    if (!hasWorkspace || !rpc || !snapshot || !run || (action === 'editGoal' && run.source)) return false;
    const sourceState = action === 'resume' ? sourceHoldFor(run, sourceSnapshot)?.state : undefined;
    if ((sourceState && sourceState !== 'active') || !claimMutation()) return false;
    setChangingGoal(true);
    setNotice(null);
    setError(null);
    const context = { workspaceId: trimmedWorkspaceId, runId, revision: snapshot.revision };
    try {
      const next = await rpc(action === 'editGoal'
        ? { ...context, action, goal: value ?? '' } : { ...context, action });
      if (!mountedRef.current) return false;
      applySnapshot(next, dirtyRef.current);
      return true;
    } catch {
      if (mountedRef.current) {
        const source = run.source;
        setError(action === 'resume' && validTeamSourceLink(source) && source.itemId === undefined
          ? t.observeTeam.sourceResumeFailed : t.observeTeam.goalError);
      }
      return false;
    } finally {
      mutation.current = false;
      if (mountedRef.current) setChangingGoal(false);
    }
  };

  const handleStop = useCallback((runId: string) => {
    if (!hasWorkspace || !rpc || !claimMutation()) return;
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
        mutation.current = false;
        if (!mountedRef.current) return;
        setStopping(false);
      });
  }, [applySnapshot, claimMutation, hasWorkspace, rpc, t.observeTeam.errors.generic, trimmedWorkspaceId]);

  const handleUndo = useCallback((runId: string) => {
    if (!hasWorkspace || !rpc || !snapshot || snapshot.runs.some(run => run.id === runId && run.source) || !claimMutation()) return;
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
        mutation.current = false;
        if (!mountedRef.current) return;
        setUndoingRunId(null);
      });
  }, [applySnapshot, claimMutation, hasWorkspace, rpc, snapshot, t.observeTeam.errors.undo, t.observeTeam.undoDone, trimmedWorkspaceId]);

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
      goalSource={goalSource}
      inboxSourceId={active && (teamRevision === undefined || teamRevision <= (snapshot?.revision ?? -1)) ? inboxSourceId : undefined}
      onImportSources={handleImportSources}
      feedTitle={feedTitle}
      onFeedChange={handleFeedChange}
      sourceSnapshot={sourceSnapshot}
      openSource={openSource}
      inspections={inspections}
      onDetachGoal={() => setGoalEditor(previous => detachTeamGoalDraft(previous, sourceSnapshot))}
      onDiscardLinkedGoal={() => setGoalEditor(previous => clearTeamGoalDraft(previous, goalRevision))}
      incomingGoals={incomingGoals}
      onResolveImportedGoal={(key, include) => {
        if (include && (editMode || mutating)) return;
        setGoalEditor(previous => refreshTeamGoalDraft(resolveImportedGoal(previous, key, include), sourceSnapshot));
      }}
      editMode={editMode}
      editPathsText={editPathsText}
      undoingRunId={undoingRunId}
      expandedIds={expandedIds}
      loading={loading}
      refreshing={refreshing}
      discoveryFailed={discoveryFailed}
      quotaHistory={quotaHistory}
      saving={saving}
      starting={starting}
      onAcknowledgeDelivery={uncertainDelivery ? () => setUncertainDelivery(false) : undefined}
      changingGoal={changingGoal}
      changingQueue={changingQueue}
      stopping={stopping}
      error={error}
      notice={notice}
      supported={supported}
      hasWorkspace={hasWorkspace}
      onRefresh={handleRefresh}
      onCheckHandoff={() => void discover('read')}
      onSupervisorChange={supervisor => {
        setNotice(null);
        setDraft(prev => applySupervisorChange(prev, supervisor));
      }}
      onDefaultForObserveChange={defaultForObserve => {
        setNotice(null);
        setDraft(prev => prev.supervisor ? { ...prev, defaultForObserve } : prev);
      }}
      onToggleWorkerModel={target => {
        setNotice(null);
        setDraft(prev => toggleTeamPolicyWorker(prev, target));
      }}
      onSwapRoles={worker => {
        if (!draft.supervisor) return;
        const previous = draft.supervisor;
        setDraft(swapTeamRoles(draft, worker));
        setExpandedIds(ids => new Set([...ids, previous.id]));
        setNotice(null);
        document.getElementById('observe-team-supervisor')?.focus();
      }}
      onToggleExpand={handleToggleExpand}
      onRemoveStale={entry => {
        setNotice(null);
        setDraft(prev => removeInvalidTarget(prev, entry));
      }}
      onSavePolicy={handleSavePolicy}
      onApplyRecipients={active && (teamRevision === undefined || teamRevision <= (snapshot?.revision ?? -1))
        ? selection => void handleApplyRecipients(selection) : undefined}
      onGoalChange={text => setGoalEditor(previous => editTeamGoalDraft(previous, text))}
      onEditModeChange={enabled => {
        if (enabled && goalSource) return;
        setNotice(null);
        setEditMode(enabled);
      }}
      onEditPathsChange={setEditPathsText}
      onStart={handleStart}
      onQueueChange={handleQueueChange}
      onSyncPrompts={active ? handleSyncPrompts : undefined}
      checkingPromptSync={awaitingPromptSource}
      onSendGoalToSource={onSendGoalToSource} copySourceGoal={copySourceGoal}
      onCompleteCodexGoal={uncertainDelivery || discoveryFailed ? undefined : handleCompleteCodexGoal}
      onControlCodexGoal={uncertainDelivery || discoveryFailed ? undefined : handleControlCodexGoal}
      onChangeGoal={handleChangeGoal}
      onStop={handleStop}
      onUndo={handleUndo}
    />
  );
}
