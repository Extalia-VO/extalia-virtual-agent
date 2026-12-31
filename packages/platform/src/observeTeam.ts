import type { ObservedCodexNativeQueueStatus } from './observedCodexNativeQueue.js';

export interface TeamQuotaWindow {
  scope: 'account' | 'gemini' | '3p';
  window: '5h' | 'weekly';
  remainingPercent: number;
  resetAt?: string;
}

export interface TeamRuntime {
  quota?: TeamQuotaWindow[];
  pausedModels?: string[];
  id: string;
  name: string;
  models: string[];
  issue?: 'login' | 'unsupported' | 'unavailable' | 'quota';
}
export interface TeamTarget { id: string; model: string }
export function teamTargetPaused(runtimes: readonly TeamRuntime[], target: TeamTarget): boolean {
  const runtime = runtimes.find(item => item.id === target.id);
  return runtime?.issue === 'quota' || Boolean(runtime?.pausedModels?.includes(target.model));
}

/** Text consultation only. Leave one final supervisor review after the last worker turn. */
export function teamConsultationTurns(activeWorkers: number): number {
  return activeWorkers >= 4 ? 4 : 3;
}

export interface TeamPolicy { defaultForObserve?: boolean; supervisor: TeamTarget | null; workers: TeamTarget[] }
export const MAX_TEAM_QUEUED_GOALS = 20;
/** An explicit reference to a source goal or to one still-pending prompt. */
export interface TeamSourceLink {
  sourceId: 'codex' | 'claude-code' | 'antigravity';
  sessionId: string;
  threadId: string;
  itemId?: string;
  goalId?: string;
}

export function validTeamSourceLink(input: unknown): input is TeamSourceLink {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const link = input as TeamSourceLink;
  const id = (value: unknown) => typeof value === 'string' && !!value.trim() && value.length <= 256 && !value.includes('\0');
  const antigravityGoal = link.sourceId === 'antigravity' && link.itemId === undefined;
  return (link.sourceId === 'codex' || link.sourceId === 'claude-code' || link.sourceId === 'antigravity')
    && id(link.sessionId) && id(link.threadId)
    && (link.itemId === undefined || id(link.itemId))
    && (antigravityGoal ? typeof link.goalId === 'string' && link.goalId.length === 64 && /^[a-f0-9]{64}$/.test(link.goalId) : link.goalId === undefined)
    // A position in a provider snapshot can point to another message after a reorder.
    && !(link.sourceId === 'antigravity' && /^(?:queuedMessages|queuedUserInputs|step)-\d+$/.test(link.itemId ?? ''))
    && Object.keys(link).every(key => ['sourceId', 'sessionId', 'threadId', 'itemId', 'goalId'].includes(key));
}

/** Use the same eligibility rules while reviewing a draft and before each model turn. */
export function teamSourceText(link: TeamSourceLink, status?: ObservedCodexNativeQueueStatus): string | undefined {
  if (!validTeamSourceLink(link) || status?.state !== 'ready' || status.sessionId !== link.sessionId || status.threadId !== link.threadId) return;
  let text: string | undefined;
  if (link.itemId === undefined) {
    if (status.goal?.status !== 'active' || status.goal.truncated || link.goalId !== status.goal.instanceId) return;
    text = status.goal.objective;
  } else {
    if (status.queueUnavailable || status.truncated || !Array.isArray(status.items)) return;
    const matches = status.items.filter(item => item?.id === link.itemId);
    const item = matches[0];
    if (matches.length !== 1 || !item || item.truncated || item.nonTextItems !== 0 || item.attachments?.length) return;
    text = item.text;
  }
  if (typeof text !== 'string' || text.length > 8000 || /\0|\[Attached file:/iu.test(text)) return;
  return text.trim() || undefined;
}

/** A paused goal can hold an existing consultation, but it cannot admit a new one. */
export function linkedCodexGoalState(source: TeamSourceLink, goal: string, status?: ObservedCodexNativeQueueStatus): 'active' | 'paused' | 'changed' {
  if (!validTeamSourceLink(source) || source.sourceId !== 'codex' || source.itemId !== undefined
    || status?.state !== 'ready' || status.sessionId !== source.sessionId || status.threadId !== source.threadId
    || !status.goal || status.goal.instanceId !== undefined || status.goal.truncated
    || typeof status.goal.objective !== 'string' || !goal || status.goal.objective.trim() !== goal
    || /\0|\[Attached file:/iu.test(goal) || status.goal.objective.length > 4000) return 'changed';
  return status.goal.status === 'active' || status.goal.status === 'paused' ? status.goal.status : 'changed';
}

export interface TeamQueuedGoal {
  source?: TeamSourceLink;
  id: string;
  goal: string;
  supervisor: TeamTarget;
  workers: TeamTarget[];
}
/** Only a pending text prompt or an already paused goal can be edited in both places.
 * Reading a paused objective here never makes it eligible for dispatch. */
export function editableTeamCodexSource(item: Pick<TeamQueuedGoal, 'source' | 'goal'>, snapshot?: ObservedCodexNativeQueueStatus) {
  const source = item.source;
  if (!validTeamSourceLink(source) || source.sourceId !== 'codex' || snapshot?.state !== 'ready'
    || snapshot.sessionId !== source.sessionId || snapshot.threadId !== source.threadId
    || snapshot.writeEnabled !== true || typeof snapshot.revision !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.revision)
    || typeof item.goal !== 'string' || !item.goal.trim() || /\0|\[Attached file:/iu.test(item.goal)) return;
  if (source.itemId !== undefined) {
    if (teamSourceText(source, snapshot) !== item.goal) return;
    const row = snapshot.items.find(candidate => candidate.id === source.itemId);
    if (!row?.editable || row.text !== item.goal) return;
    return { revision: snapshot.revision, kind: 'prompt' as const, maxLength: 8000 };
  }
  const goal = snapshot.goal;
  if (!goal || goal.status !== 'paused' || goal.instanceId !== undefined || goal.truncated || goal.objective !== item.goal
    || item.goal.length > 4000) return;
  return { revision: snapshot.revision, kind: 'goal' as const, maxLength: 4000 };
}

export function teamPolicyRetainsGoal(policy: TeamPolicy, goal: TeamQueuedGoal): boolean {
  const matches = (a: TeamTarget | null, b: TeamTarget) => a?.id === b.id && a.model === b.model;
  return matches(policy.supervisor, goal.supervisor)
    && goal.workers.every(target => policy.workers.some(worker => matches(worker, target)));
}
export interface TeamStep extends TeamTarget {
  quotaExhausted?: boolean;
  name: string;
  role: 'supervisor' | 'worker';
  task: string;
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'question';
  text?: string;
}
export interface TeamEditReceipt {
  path: string;
  created: boolean;
  beforeHash: string | null;
  afterHash: string;
}
export interface TeamRun {
  source?: TeamSourceLink;
  sourceChanged?: boolean;
  /** An unchanged native goal was paused during this consultation. Manual Team resume is required. */
  sourcePaused?: true;
  /** Original text-only grant, never inferred from a later saved team. */
  recipients?: { supervisor: TeamTarget; workers: TeamTarget[] };
  requeuedAs?: string;
  editPaths?: string[];
  changes?: TeamEditReceipt[];
  undone?: boolean;
  id: string;
  goal: string;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  /** Accumulated active time before the current interval, in milliseconds. */
  elapsedMs?: number;
  /** Epoch milliseconds at the start of the current active interval. */
  activeSince?: number;
  /** The file transaction has started and can no longer be paused or stopped. */
  applying?: boolean;
  steps: TeamStep[];
  error?: 'permission' | 'runtime' | 'limit' | 'response';
}
export interface TeamActivity {
  queued: number;
  paused: boolean;
  latest?: TeamRun['status'];
}
/** Scoped to the linked queue item. No provider grants or unrelated messages. */
export type TeamSourceInspection = { itemId: string } & (
  | { state: 'updated'; text: string }
  | { state: 'matches' | 'changed' | 'paused' | 'unavailable' }
);
export interface ObserveTeamSnapshot extends TeamPolicy {
  queueSourceInspection?: true;
  /** Read-only projections from one watched session at the requested queue revision. */
  queuedSources?: TeamSourceInspection[];
  sourceLinks?: true;
  /** Host can verify revised source text in the original queue position. */
  queueSourceReview?: true;
  /** The host can edit an exact linked Codex prompt or a paused Codex goal. */
  codexSourceEdit?: true;
  /** Ephemeral acknowledgement for one dual edit. */
  sourceEdit?: { itemId: string; outcome: 'confirmed' | 'changed' | 'unknown' };
  /** Stable across queue promotions. Changes with the saved policy and workspace scope. */
  routeKey?: string;
  activity?: TeamActivity;
  admission?: { id: string; state: 'accepted' | 'rejected'; verifiedRoute?: string; source?: TeamSourceLink };
  workspaceId?: string;
  discoveryPartial?: boolean;
  revision: number;
  runtimes: TeamRuntime[];
  runs: TeamRun[];
  queue?: TeamQueuedGoal[];
  queuePaused?: boolean;
}
export type ObserveTeamRequest = { workspaceId: string } & (
  | { action: 'read' | 'refresh' | 'policy' }
  | { action: 'save'; revision: number; policy: TeamPolicy }
  | { action: 'start'; revision: number; goal: string; editPaths?: string[] }
  | { action: 'submit'; source?: TeamSourceLink; routeKey: string; id: string; goal: string; includeQueue?: true }
  | { action: 'receipt'; source?: TeamSourceLink; routeKey: string; id: string; goal: string }
  | { action: 'recoverGoal'; revision: number; runId: string }
  | { action: 'enqueue'; revision: number; goal: string }
  | { action: 'removeQueued'; revision: number; itemId: string }
  | { action: 'inspectQueuedSource'; revision: number; itemId: string }
  | { action: 'editQueuedCodexSource'; revision: number; itemId: string; sourceRevision: string; goal: string }
  | { action: 'refreshQueuedSource'; revision: number; itemId: string; goal: string }
  | { action: 'editQueued'; revision: number; itemId: string; goal: string }
  | { action: 'rebindQueued'; revision: number; itemId: string }
  | { action: 'reorderQueued'; revision: number; itemIds: string[] }
  | { action: 'pauseQueue' | 'resumeQueue'; revision: number }
  | { action: 'pause' | 'resume'; runId: string; revision: number }
  | { action: 'editGoal'; runId: string; revision: number; goal: string }
  | { action: 'undo'; runId: string; revision: number }
  | { action: 'stop'; runId: string }
);
