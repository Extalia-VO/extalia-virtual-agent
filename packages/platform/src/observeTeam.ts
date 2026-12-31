import type { PromptQueueItem, PromptSupervisorRoute } from './promptQueue.js';
import { utf8Bytes } from './utf8Bytes.js';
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
/** Compare the exact recipient grants. The default route and display order do not grant access. */
export function sameTeamRecipients(a: TeamPolicy, b: TeamPolicy): boolean {
  const matches = (left: TeamTarget | null, right: TeamTarget | null) => left?.id === right?.id && left?.model === right?.model;
  return matches(a.supervisor, b.supervisor) && a.workers.length === b.workers.length
    && a.workers.every(worker => b.workers.some(other => matches(worker, other)))
    && b.workers.every(worker => a.workers.some(other => matches(worker, other)));
}

export const MAX_TEAM_QUEUED_GOALS = 20;
export const MAX_TEAM_SOURCE_FEEDS = 8;
export const MAX_TEAM_FEED_KEYS = 512;

export interface TeamFeedSource {
  sourceId: TeamSourceLink['sourceId'];
  sessionId: string;
  threadId: string;
}

export interface TeamSourceFeed {
  source: TeamFeedSource;
  /** Separate opt-in. Existing feeds only copy new items. */
  mirror?: true;
  /** Follow identified goals independently, without importing or editing prompts. */
  goalsOnly?: true;
  /** Link a newly observed item only to a unique, exact waiting Team row. */
  matchWaiting?: true;
  full?: true;
}

/** An explicit reference to a source goal or to one still-pending prompt. */
export interface TeamSourceLink {
  sourceId: 'codex' | 'claude-code' | 'antigravity';
  sessionId: string;
  threadId: string;
  itemId?: string;
  goalId?: string;
  /** When the source provides it, pin a Codex goal before it enters the queue. */
  codexCreatedAt?: number;
}

export function validClaudeGoalId(id: unknown): id is string {
  return typeof id === 'string' && id.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

export function validTeamSourceLink(input: unknown): input is TeamSourceLink {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const link = input as TeamSourceLink;
  const id = (value: unknown) => typeof value === 'string' && !!value.trim() && value.length <= 256 && !value.includes('\0');
  const antigravityGoal = link.sourceId === 'antigravity' && link.itemId === undefined;
  return (link.sourceId === 'codex' || link.sourceId === 'claude-code' || link.sourceId === 'antigravity')
    && id(link.sessionId) && id(link.threadId)
    && (link.itemId === undefined || id(link.itemId))
    && (link.codexCreatedAt === undefined || (link.sourceId === 'codex' && link.itemId === undefined
      && Number.isSafeInteger(link.codexCreatedAt) && link.codexCreatedAt > 0))
    && (antigravityGoal ? typeof link.goalId === 'string' && link.goalId.length === 64 && /^[a-f0-9]{64}$/.test(link.goalId)
      : link.goalId === undefined || (link.sourceId === 'claude-code' && link.itemId === undefined && validClaudeGoalId(link.goalId)))
    // A position in a provider snapshot can point to another message after a reorder.
    && !(link.sourceId === 'antigravity' && /^(?:queuedMessages|queuedUserInputs|step)-\d+$/.test(link.itemId ?? ''))
    && Object.keys(link).every(key => ['sourceId', 'sessionId', 'threadId', 'itemId', 'goalId', 'codexCreatedAt'].includes(key));
}

/**
 * Reject duplicate work when an older goal link cannot distinguish two
 * instances. Receipts and writes still require exact, symmetric identity.
 */
export function overlapsTeamSource(a: TeamSourceLink | undefined, b: TeamSourceLink): boolean {
  return validTeamSourceLink(a) && validTeamSourceLink(b)
    && a.sourceId === b.sourceId && a.sessionId === b.sessionId && a.threadId === b.threadId
    && a.itemId === b.itemId && (a.goalId === b.goalId
      || (a.sourceId === 'claude-code' && (a.goalId === undefined || b.goalId === undefined)))
    && (a.codexCreatedAt === undefined || b.codexCreatedAt === undefined || a.codexCreatedAt === b.codexCreatedAt);
}

/** Use the same eligibility rules while reviewing a draft and before each model turn. */
export function teamSourceText(link: TeamSourceLink, status?: ObservedCodexNativeQueueStatus): string | undefined {
  if (!validTeamSourceLink(link) || status?.state !== 'ready' || status.sessionId !== link.sessionId || status.threadId !== link.threadId) return;
  let text: string | undefined;
  if (link.itemId === undefined) {
    if (status.goal?.status !== 'active' || status.goal.truncated || link.goalId !== status.goal.instanceId
      || (link.codexCreatedAt !== undefined && status.goal.codexCreatedAt !== link.codexCreatedAt)) return;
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

export type TeamSourceLimit = 'usageLimited' | 'budgetLimited';
export type TeamSourceOutcome = 'complete' | 'blocked' | 'cancelled';

/** Project only a state attested for this provider, session and reviewed objective.
 * An inactive goal can explain a hold or interruption, never grant a dispatch. */
export function linkedTeamGoalState(source: TeamSourceLink, goal: string, status?: ObservedCodexNativeQueueStatus):
  'active' | 'paused' | 'changed' | TeamSourceLimit | TeamSourceOutcome {
  if (!validTeamSourceLink(source) || source.itemId !== undefined || status?.state !== 'ready'
    || status.sessionId !== source.sessionId || status.threadId !== source.threadId) return 'changed';
  const original = status.goal;
  if (!original || original.instanceId !== source.goalId || original.truncated
    || (source.codexCreatedAt !== undefined && original.codexCreatedAt !== source.codexCreatedAt)
    || typeof original.objective !== 'string' || !goal || original.objective.trim() !== goal
    || /\0|\[Attached file:/iu.test(goal) || original.objective.length > (source.sourceId === 'codex' ? 4000 : 8000)) return 'changed';
  const state = original.status;
  if (state === 'active' || state === 'complete') return state;
  if (source.sourceId === 'antigravity') return state === 'cancelled' ? state : 'changed';
  if (state === 'blocked') return state;
  if (source.sourceId === 'codex' && (state === 'paused' || state === 'usageLimited' || state === 'budgetLimited')) return state;
  return 'changed';
}

/** Only these two native states are eligible for the paired Codex controls. */
export function linkedCodexGoalState(source: TeamSourceLink, goal: string, status?: ObservedCodexNativeQueueStatus) {
  if (source?.sourceId !== 'codex') return 'changed';
  const state = linkedTeamGoalState(source, goal, status);
  return state === 'active' || state === 'paused' ? state : 'changed';
}

export interface TeamQueuedGoal {
  source?: TeamSourceLink;
  id: string;
  goal: string;
  supervisor: TeamTarget;
  workers: TeamTarget[];
}

export interface TeamPromptHold {
  item: TeamQueuedGoal;
  /** One-based position in the waiting queue when the hold was saved. */
  position: number;
  observedAt: number;
}

function validPromptId(id: unknown): id is string {
  return typeof id === 'string' && !!id && id.length <= 256 && id === id.trim() && !/\p{Cc}/u.test(id);
}

export function validTeamFeedSource(input: unknown): input is TeamFeedSource {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).sort().join(',') !== 'sessionId,sourceId,threadId') return false;
  const source = input as TeamFeedSource;
  return (source.sourceId === 'codex' || source.sourceId === 'claude-code' || source.sourceId === 'antigravity')
    && validPromptId(source.sessionId) && validPromptId(source.threadId);
}

/** Only source identity participates, so a text edit cannot create a new feed entry. */
export function teamFeedKey(source: TeamSourceLink): string | undefined {
  if (!validTeamSourceLink(source) || !validPromptId(source.sessionId) || !validPromptId(source.threadId)) return;
  const { sourceId, sessionId, threadId, itemId, goalId, codexCreatedAt } = source;
  if (itemId !== undefined) {
    // Claude's event IDs refer to the original journal record, not a position in the current queue.
    if (validPromptId(itemId) && !(sourceId === 'antigravity' && /^event-\d+$/u.test(itemId)))
      return JSON.stringify([sourceId, sessionId, threadId, 'prompt', itemId]);
  } else if (identifiedTeamGoal(source)) {
    return JSON.stringify([sourceId, sessionId, threadId, 'goal', codexCreatedAt ?? goalId]);
  }
}

/** A native goal has its own identity and completeness evidence. Never treat an
 * unavailable prompt queue as empty or use its rows when following only goals. */
export function teamGoalFeedSnapshot(source: TeamFeedSource, status?: ObservedCodexNativeQueueStatus) {
  if (!validTeamFeedSource(source) || status?.state !== 'ready' || status.threadId !== source.threadId
    || status.sessionId !== source.sessionId) return;
  const goal = status.goal;
  if (goal === null && source.sourceId === 'codex') return { keys: [], candidates: [] };
  if (!goal || goal.truncated !== undefined && goal.truncated !== false || typeof goal.objective !== 'string'
    || goal.objective.length > (source.sourceId === 'codex' ? 4000 : 8000)) return;
  const link: TeamSourceLink = { ...source, ...(goal.instanceId !== undefined && { goalId: goal.instanceId }),
    ...(goal.codexCreatedAt !== undefined && { codexCreatedAt: goal.codexCreatedAt }) };
  const key = teamFeedKey(link);
  const text = goal.objective.trim();
  if (!key || linkedTeamGoalState(link, text, status) === 'changed' || /^[/!]|\[\s*attached\s+file\s*:/iu.test(text)) return;
  return { keys: [key], candidates: goal.status === 'active' ? [{ key, source: link, goal: text }] : [] };
}

/** Record ineligible rows as seen too. Only a complete read can seed or advance a feed. */
export function teamFeedSnapshot(source: TeamFeedSource, status?: ObservedCodexNativeQueueStatus):
  { keys: string[]; candidates: { key: string; source: TeamSourceLink; goal: string }[] } | undefined {
  // Codex reports an empty goal as null. Omission means that its independent goal read failed.
  if (!validTeamFeedSource(source) || status?.state !== 'ready'
    || (source.sourceId === 'codex' && status.goal === undefined)
    || status.sessionId !== source.sessionId || status.threadId !== source.threadId
    || (status.truncated !== undefined && status.truncated !== false)
    || (status.queueUnavailable !== undefined && status.queueUnavailable !== false)
    || (source.sourceId === 'antigravity' && status.antigravityQueueComplete !== true)
    || !Array.isArray(status.items) || status.items.length > 50) return;

  const keys = new Set<string>();
  const candidates: { key: string; source: TeamSourceLink; goal: string }[] = [];
  const include = (link: TeamSourceLink, text?: string) => {
    const key = teamFeedKey(link);
    if (key === undefined || keys.has(key)) return false;
    keys.add(key);
    if (text && text.length <= 8000 && !/^[/!]|\[\s*attached\s+file\s*:/iu.test(text)) {
      candidates.push({ key, source: link, goal: text });
    }
    return true;
  };

  const goal = status.goal;
  if (goal != null) {
    const link = { ...source, ...(goal.instanceId === undefined ? {} : { goalId: goal.instanceId }),
      ...(goal.codexCreatedAt === undefined ? {} : { codexCreatedAt: goal.codexCreatedAt }) };
    const text = teamSourceText(link, status);
    // If the provider reports a goal, its identity must join the baseline even while inactive.
    if (!include(link, source.sourceId === 'codex' && goal.objective?.length > 4000 ? undefined : text)) return;
  }
  for (const row of status.items) {
    if (!row || typeof row !== 'object' || Array.isArray(row)
      || (row.truncated !== undefined && row.truncated !== false)
      || typeof row.text !== 'string' || row.text.length > 16_000 || row.text.includes('\0')
      || !Number.isSafeInteger(row.nonTextItems) || row.nonTextItems < 0
      || (row.attachments !== undefined && (!Array.isArray(row.attachments)
        || row.attachments.length > Math.min(row.nonTextItems, 8)))) return;
    const text = row.nonTextItems === 0 && !row.attachments?.length && row.text.length <= 8000 ? row.text.trim() : undefined;
    if (!validPromptId(row.id) || !include({ ...source, itemId: row.id }, text)) return;
  }
  return { keys: [...keys], candidates };
}

/** Project one conversation onto its own waiting slots. An unavailable or ambiguous
 * link invalidates the whole plan. An unchanged plan retains the queue reference. */
export function projectTeamFeedMirror(queue: TeamQueuedGoal[], policy: TeamPolicy, source: TeamFeedSource,
  status?: ObservedCodexNativeQueueStatus): TeamQueuedGoal[] | undefined {
  const feed = teamFeedSnapshot(source, status);
  if (!feed || !policy.supervisor || queue.length > MAX_TEAM_QUEUED_GOALS
    || new Set(queue.map(row => row.id)).size !== queue.length) return;
  const candidates = new Map(feed.candidates.map(candidate => [candidate.key, candidate]));
  const linked = new Map<string, TeamQueuedGoal>();
  const promptSlots: number[] = [];
  const next = queue.slice();
  for (const [index, item] of queue.entries()) {
    const link = item.source;
    if (!link || link.sessionId !== source.sessionId || link.sourceId !== source.sourceId || link.threadId !== source.threadId) continue;
    const key = teamFeedKey(link);
    if (!key || linked.has(key) || !teamPolicyRetainsGoal(policy, item)) return;
    const candidate = candidates.get(key);
    if (!candidate || teamSourceText(link, status) !== candidate.goal) return;
    const updated = item.goal === candidate.goal ? item : { ...item, goal: candidate.goal };
    linked.set(key, updated);
    if (link.itemId === undefined) next[index] = updated;
    else promptSlots.push(index);
  }
  let slot = 0;
  for (const { key, source: native } of feed.candidates) {
    const row = linked.get(key);
    if (row && native.itemId !== undefined) next[promptSlots[slot++]!] = row;
  }
  return next.some((item, index) => item !== queue[index]) ? next : queue;
}

/** A saved prompt with a stable source identity and the exact reviewed text. */
export function validHoldablePrompt(item: TeamQueuedGoal): item is TeamQueuedGoal & { source: TeamSourceLink & { itemId: string } } {
  return validPromptId(item?.id) && validTeamSourceLink(item.source) && validPromptId(item.source.itemId)
    && validPromptId(item.source.sessionId) && validPromptId(item.source.threadId)
    && typeof item.goal === 'string' && !!item.goal && item.goal === item.goal.trim() && item.goal.length <= 8000
    && !/\0|\[\s*attached\s+file\s*:/iu.test(item.goal);
}

/** A complete read can establish absence, but cannot tell why the prompt left the queue. */
export function linkedPromptMissing(item: TeamQueuedGoal, status?: ObservedCodexNativeQueueStatus): boolean {
  if (!validHoldablePrompt(item) || status?.state !== 'ready') return false;
  const { source, goal } = item;
  if (status.sessionId !== source.sessionId || status.threadId !== source.threadId
    || (status.truncated !== undefined && status.truncated !== false)
    || (status.queueUnavailable !== undefined && status.queueUnavailable !== false)
    || (source.sourceId === 'antigravity' && status.antigravityQueueComplete !== true)
    || !Array.isArray(status.items) || status.items.length > 50) return false;
  const ids = new Set<string>();
  for (const row of status.items) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !validPromptId(row.id)
      || ids.has(row.id) || row.id === source.itemId || !validTeamSourceLink({ ...source, itemId: row.id })
      || (row.truncated !== undefined && row.truncated !== false)
      || typeof row.text !== 'string' || row.text.length > 16_000 || row.text.includes('\0')
      || !Number.isSafeInteger(row.nonTextItems) || row.nonTextItems < 0
      || (!row.text.trim() && row.nonTextItems === 0) || row.text.trim() === goal) return false;
    if (row.attachments !== undefined) {
      if (!Array.isArray(row.attachments) || row.attachments.length > Math.min(row.nonTextItems, 8)) return false;
      for (const attachment of row.attachments) {
        if (!attachment || !['image', 'audio', 'skill', 'file'].includes(attachment.kind)
          || (attachment.name !== undefined && typeof attachment.name !== 'string')
          || (attachment.thumbnail !== undefined && typeof attachment.thumbnail !== 'string')) return false;
      }
    }
    ids.add(row.id);
  }
  return true;
}

/** A native terminal receipt for a waiting goal. No Team runtime was started for this row. */
export interface TeamSourceClosure {
  itemId: string;
  source: TeamSourceLink;
  goal: string;
  outcome: 'complete' | 'cancelled';
  observedAt: number;
}

export function identifiedTeamGoal(source: unknown): source is TeamSourceLink {
  return validTeamSourceLink(source) && source.itemId === undefined
    && (source.sourceId === 'codex' ? source.codexCreatedAt !== undefined : source.goalId !== undefined);
}

function exactQueuedGoalText(source: TeamSourceLink, goal: unknown): goal is string {
  return typeof goal === 'string' && !!goal && goal === goal.trim() && !/\0|\[\s*attached\s+file\s*:/iu.test(goal)
    && goal.length <= (source.sourceId === 'codex' ? 4000 : 8000);
}

export type TeamGoalLinkTarget =
  | { kind: 'create'; source: TeamFeedSource; sourceRevision: string }
  | { kind: 'link'; source: TeamSourceLink; status: 'active' | 'paused' };

/** A matching label alone never links work. The user reviews an identified goal
 * or an explicitly empty, writable Codex slot. An omitted goal is not empty. */
export function teamQueueGoalLink(item: Pick<TeamQueuedGoal, 'goal' | 'source'>, sourceId: TeamSourceLink['sourceId'],
  status?: ObservedCodexNativeQueueStatus): TeamGoalLinkTarget | undefined {
  if (item.source !== undefined || !validTeamHandoffText(item.goal) || status?.state !== 'ready' || !status.threadId
    || (sourceId === 'codex' && item.goal.length > 4000)) return;
  const source = { sourceId, sessionId: status.sessionId, threadId: status.threadId };
  if (!validTeamFeedSource(source)) return;
  const goal = status.goal;
  if (goal === null && sourceId === 'codex' && status.writeEnabled === true && typeof status.revision === 'string'
    && /^[a-f0-9]{64}$/.test(status.revision) && !status.queueUnavailable && !status.truncated && Array.isArray(status.items))
    return { kind: 'create', source, sourceRevision: status.revision };
  if (!goal || goal.objective !== item.goal || (goal.status !== 'active' && goal.status !== 'paused')
    || !teamGoalFeedSnapshot(source, status)) return;
  const link: TeamSourceLink = { ...source, ...(goal.instanceId !== undefined && { goalId: goal.instanceId }),
    ...(goal.codexCreatedAt !== undefined && { codexCreatedAt: goal.codexCreatedAt }) };
  if (identifiedTeamGoal(link) && linkedTeamGoalState(link, item.goal, status) === goal.status)
    return { kind: 'link', source: link, status: goal.status };
}

export function queuedGoalOutcome(item: TeamQueuedGoal, status?: ObservedCodexNativeQueueStatus): TeamSourceClosure['outcome'] | undefined {
  const source = item.source;
  if (!identifiedTeamGoal(source) || !exactQueuedGoalText(source, item.goal)
    || (source.sourceId !== 'codex' && status?.goal?.codexCreatedAt !== undefined)) return;
  const outcome = linkedTeamGoalState(source, item.goal, status);
  return outcome === 'complete' || outcome === 'cancelled' ? outcome : undefined;
}

export function validTeamSourceClosure(value: unknown): value is TeamSourceClosure {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'goal,itemId,observedAt,outcome,source') return false;
  const row = value as TeamSourceClosure;
  return typeof row.itemId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.itemId)
    && identifiedTeamGoal(row.source) && exactQueuedGoalText(row.source, row.goal)
    && (row.outcome === 'complete' || row.outcome === 'cancelled' && row.source.sourceId === 'antigravity')
    && Number.isSafeInteger(row.observedAt) && row.observedAt > 0 && row.observedAt <= 8_640_000_000_000_000;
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
    || (source.codexCreatedAt !== undefined && goal.codexCreatedAt !== source.codexCreatedAt)
    || item.goal.length > 4000) return;
  return { revision: snapshot.revision, kind: 'goal' as const, maxLength: 4000 };
}

/** Only a single exact pending text message can be withdrawn from both queues.
 * A generic enqueue grant or an inspected row from another session never suffices. */
export function withdrawableTeamSource(item: Pick<TeamQueuedGoal, 'source' | 'goal'>, status?: ObservedCodexNativeQueueStatus) {
  const { source, goal } = item;
  if (!validTeamSourceLink(source) || !source.itemId || source.sourceId === 'claude-code'
    || !status || !goal || teamSourceText(source, status) !== goal) return;
  const row = status.items.find(candidate => candidate?.id === source.itemId);
  if (!row || row.text !== goal || source.itemId.trim() !== source.itemId
    || /\[\s*attached\s+file\s*:/iu.test(goal)) return;
  const revision = source.sourceId === 'codex'
    ? status.writeEnabled === true && row.editable === true && status.revision
    : row.antigravityRemoval?.revision;
  if (typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)) return { sourceId: source.sourceId, revision };
}

/** A reviewed outbound destination. No owner grant or credential is stored here. */
export interface TeamHandoffTarget {
  sourceId: 'codex' | 'antigravity' | 'claude-code';
  sessionId: string;
  threadId: string;
  model?: string;
}

export function validTeamHandoffTarget(input: unknown): input is TeamHandoffTarget {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const target = input as TeamHandoffTarget;
  const validId = (value: unknown) => typeof value === 'string' && !!value && value.length <= 256
    && value === value.trim() && !/\p{Cc}/u.test(value);
  if (!validId(target.sessionId) || !validId(target.threadId)) return false;
  const keys = Object.keys(input).sort().join(',');
  return target.sourceId === 'codex' || target.sourceId === 'claude-code' ? keys === 'sessionId,sourceId,threadId'
    : target.sourceId === 'antigravity' && validId(target.model) && keys === 'model,sessionId,sourceId,threadId';
}

export function validPromptSupervisorRoute(value: unknown): value is PromptSupervisorRoute {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'routeKey,workspaceId') return false;
  const { workspaceId, routeKey } = value as PromptSupervisorRoute;
  return typeof workspaceId === 'string' && !!workspaceId && workspaceId.length <= 200
    && workspaceId === workspaceId.trim() && !workspaceId.includes('\0')
    && typeof routeKey === 'string' && /^[a-f0-9]{64}$/.test(routeKey);
}

/** An absent attachment list can represent a legacy file reference. */
export function eligibleSupervisorPrompt(item: PromptQueueItem): boolean {
  return item.state === 'pending' && item.supervisorTransfer === undefined
    && Array.isArray(item.attachments) && !item.attachments.length && validTeamHandoffText(item.text);
}

export function validTeamHandoffText(text: string): boolean {
  return typeof text === 'string' && !!text && text === text.trim() && text.length <= 8000
    && !/\0|^[/!]|\[\s*attached\s+file\s*:/iu.test(text) && utf8Bytes(text) <= 16 * 1024;
}

export function teamHandoffGrant(goal: string, sourceId: TeamSourceLink['sourceId'], status?: ObservedCodexNativeQueueStatus) {
  if (!validTeamHandoffText(goal) || (sourceId !== 'codex' && sourceId !== 'antigravity' && sourceId !== 'claude-code')
    || !status || status.state !== 'ready' || !status.threadId || status.truncated || status.queueUnavailable
    || !Array.isArray(status.items) || status.items.length >= 50
    || status.items.some(row => !row || row.truncated || typeof row.text !== 'string' || row.text.trim() === goal)) return;
  const { sessionId, threadId } = status;
  const target: TeamHandoffTarget = sourceId !== 'antigravity' ? { sourceId, sessionId, threadId }
    : { sourceId, sessionId, threadId, model: status.antigravityEnqueue?.model };
  const revision = sourceId === 'codex'
    ? status.writeEnabled === true && status.addEnabled === true && status.revision
    : sourceId === 'claude-code' ? status.claudeHandoff?.revision : status.antigravityEnqueue?.revision;
  if (validTeamHandoffTarget(target) && typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision))
    return { target, revision };
}

export interface TeamPromptSyncPlan {
  source: TeamFeedSource;
  /** Existing IDs link in place. A paired Claude transfer must explicitly
   * acknowledge removal from Team because pending journal IDs are synthetic. */
  entries: { itemId: string; goal: string; nativeId?: string; move?: true }[];
  append?: { target: TeamHandoffTarget; revision: string };
}

/** Build options from one complete conversation. Only the selected rows, in
 * Team order, become the plan. Never turn an ambiguous text match into a send. */
export function teamPromptSyncPlan(snapshot: ObserveTeamSnapshot, sourceId: TeamSourceLink['sourceId'],
  status?: ObservedCodexNativeQueueStatus, selectedIds?: readonly string[]): TeamPromptSyncPlan | undefined {
  const { queue, runs } = snapshot;
  if (!snapshot.queuePromptLink || !snapshot.queuePaused || snapshot.queueHandoff || !queue?.length || !status?.threadId
    || runs.some(run => run.status === 'running' || run.status === 'paused')) return;
  const source = { sourceId, sessionId: status.sessionId, threadId: status.threadId };
  if (!teamFeedSnapshot(source, status)) return;
  const selected = selectedIds && new Set(selectedIds);
  if (selected && (!selected.size || selected.size !== selectedIds?.length)) return;
  const progress = validatedTeamProgress(status, sourceId);
  const plan: TeamPromptSyncPlan = { source, entries: [] };
  let additions = 0;
  for (const item of queue) {
    const { id: itemId, goal } = item;
    if (selected && !selected.has(itemId)) continue;
    if (item.source !== undefined || !teamPolicyRetainsGoal(snapshot, item) || !validTeamHandoffText(goal)
      || queue.some(other => other !== item && other.goal === goal)) continue;
    const matches = status.items.filter(row => row.text.trim() === goal);
    if (matches.length) {
      const row = matches[0]!;
      const link = { ...source, itemId: row.id };
      if (matches.length !== 1 || row.text !== goal || teamSourceText(link, status) !== goal
        || progress?.entries.some(entry => entry.itemId === row.id)
        || queue.some(other => overlapsTeamSource(other.source, link))
        || snapshot.heldPrompts?.some(held => overlapsTeamSource(held.item.source, link))
        || runs.some(run => run.status === 'completed' && run.goal === goal && overlapsTeamSource(run.source, link))) continue;
      plan.entries.push({ itemId, goal, nativeId: row.id });
    } else if (sourceId === 'claude-code' ? snapshot.queueClaudeMoveSync : snapshot.queuePromptAppend) {
      const grant = teamHandoffGrant(goal, sourceId, status);
      if (!grant) continue;
      plan.append = grant;
      if (sourceId === 'claude-code') plan.entries.push({ itemId, goal, move: true });
      else {
        plan.entries.push({ itemId, goal });
        additions++;
      }
    }
  }
  if (!plan.entries.length || (selected && (selected.size !== plan.entries.length || status.items.length + additions > 50))) return;
  return plan;
}

export interface TeamSourceImport {
  id: string;
  source: TeamSourceLink;
  goal: string;
}

/** Reject ambiguous progress as a unit. Only links still eligible in this exact snapshot can carry a badge. */
export function validatedTeamProgress(status: ObservedCodexNativeQueueStatus, sourceId?: string) {
  const progress = status.teamProgress;
  if (!progress || status.state !== 'ready' || !status.threadId || !Array.isArray(status.items)
    || !['codex', 'antigravity', 'claude-code'].includes(progress.sourceId) || progress.sourceId !== sourceId
    || typeof progress.workspaceId !== 'string' || !progress.workspaceId.trim() || progress.workspaceId.length > 256
    || progress.workspaceId.includes('\0') || !Number.isSafeInteger(progress.revision) || progress.revision < 0
    || !Array.isArray(progress.entries) || progress.entries.length > 51
    || (progress.checking !== undefined && progress.checking !== true)
    || Object.keys(progress).some(key => !['workspaceId', 'sourceId', 'revision', 'checking', 'entries'].includes(key))) return;
  const eligible = new Set(teamProgressCandidates(progress.sourceId, status).map(row => row.source.itemId));
  for (const entry of progress.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !eligible.delete(entry.itemId)
      || !['queued', 'running', 'paused', 'completed', 'forwarded', 'review', 'held'].includes(entry.state)
      || ((entry.state === 'review' || entry.state === 'held') && entry.itemId === undefined)
      || (entry.state === 'forwarded' && (entry.itemId === undefined || sourceId === 'claude-code'))
      || Object.keys(entry).some(key => key !== 'itemId' && key !== 'state')) return;
  }
  return progress;
}

/** A live, non-executing projection. Only a reviewed selection can enter the saved queue. */
export function teamSourceInbox(sourceId: TeamSourceLink['sourceId'], status: ObservedCodexNativeQueueStatus | undefined,
  queue: readonly TeamQueuedGoal[], runs: readonly TeamRun[], scope?: { workspaceId?: string; revision?: number }): Omit<TeamSourceImport, 'id'>[] {
  if (!status || status.state !== 'ready') return [];
  const progress = scope?.workspaceId && status.teamProgress?.workspaceId === scope.workspaceId
    ? validatedTeamProgress(status, sourceId) : undefined;
  if (progress && scope?.revision !== undefined && scope.revision !== progress.revision) return [];
  return sourceCandidates(sourceId, status).filter(({ source, goal }) =>
    !progress?.entries.some(row => row.itemId === source.itemId)
    && !queue.some(item => overlapsTeamSource(item.source, source))
    && !runs.some(run => (run.status === 'running' || run.status === 'paused'
      || (run.status === 'completed' && run.goal === goal)) && overlapsTeamSource(run.source, source)));
}

/** For display only. A provider hold can explain a paused Team goal, never authorize an import. */
export function teamProgressCandidates(sourceId: TeamSourceLink['sourceId'], status: ObservedCodexNativeQueueStatus) {
  const goal = status.goal;
  if (sourceId === 'codex' && goal && ['paused', 'usageLimited', 'budgetLimited'].includes(goal.status)) {
    return sourceCandidates(sourceId, { ...status, goal: { ...goal, status: 'active' } });
  }
  return sourceCandidates(sourceId, status);
}

function sourceCandidates(sourceId: TeamSourceLink['sourceId'], status: ObservedCodexNativeQueueStatus) {
  if (status.state !== 'ready' || !status.threadId || !Array.isArray(status.items)) return [];
  const { sessionId, threadId } = status;
  const candidates: Omit<TeamSourceImport, 'id'>[] = [];
  const include = (source: TeamSourceLink) => {
    const goal = teamSourceText(source, status);
    if (goal && !/\[\s*attached\s+file\s*:/iu.test(goal)) candidates.push({ source, goal });
  };
  const goal = status.goal;
  if (goal?.status === 'active' && (sourceId !== 'codex' || (typeof goal.objective === 'string' && goal.objective.length <= 4000))) {
    include({ sourceId, sessionId, threadId,
      ...(sourceId === 'antigravity' || (sourceId === 'claude-code' && goal.instanceId !== undefined) ? { goalId: goal.instanceId }
        : sourceId === 'codex' && goal.codexCreatedAt !== undefined ? { codexCreatedAt: goal.codexCreatedAt } : {}) });
  }
  // An unavailable or partial queue may still carry a separately verified active goal.
  if (status.truncated || status.queueUnavailable || status.items.length > 50) return candidates;
  for (const row of status.items) {
    if (typeof row?.id !== 'string' || row.id.trim() !== row.id) continue;
    include({ sourceId, sessionId, threadId, itemId: row.id });
  }
  return candidates;
}

export interface TeamQueueOrder {
  itemId: string;
  source: TeamSourceLink;
  teamItemIds: string[];
  sourceItemIds: string[];
  codexItemIds?: string[];
  sourceRevision?: string;
}

/** Project a single session's linked prompts onto their existing slots in each queue.
 * Never transfer independent rows, goals, text, attachments or recipients between queues. */
export function projectLinkedTeamQueueOrder(queue: readonly TeamQueuedGoal[], status?: ObservedCodexNativeQueueStatus): TeamQueueOrder | undefined {
  if (!status || status.state !== 'ready' || !status.threadId || status.truncated || status.queueUnavailable
    || !Array.isArray(status.items) || status.items.length < 2 || status.items.length > 50 || !Array.isArray(queue)
    || queue.length < 2 || queue.length > MAX_TEAM_QUEUED_GOALS) return;
  const sourceItemIds = Array.from(status.items, row => row?.id);
  const queuedIds = Array.from(queue, row => row?.id);
  const validId = (id: string) => typeof id === 'string' && !!id && id.length <= 256 && id.trim() === id && !id.includes('\0');
  if (sourceItemIds.some(id => !validId(id)) || new Set(sourceItemIds).size !== sourceItemIds.length
    || queuedIds.some(id => !validId(id)) || new Set(queuedIds).size !== queuedIds.length) return;

  const byNativeId = new Map<string, string>();
  const linkedSlots = new Set<string>();
  let anchor: TeamQueuedGoal | undefined;
  for (const item of queue) {
    const link = item.source;
    if (!link || link.sessionId !== status.sessionId || link.itemId === undefined) continue;
    if (!validTeamSourceLink(link) || !link.itemId || (anchor && link.sourceId !== anchor.source?.sourceId)
      || byNativeId.has(link.itemId) || !item.goal || teamSourceText(link, status) !== item.goal
      || status.items.find(row => row.id === link.itemId)?.text !== item.goal || /\[\s*attached\s+file\s*:/iu.test(item.goal)) return;
    anchor ??= item;
    byNativeId.set(link.itemId, item.id);
    linkedSlots.add(item.id);
  }
  const source = anchor?.source;
  if (!anchor || !source || byNativeId.size < 2
    || sourceItemIds.some(itemId => !validTeamSourceLink({ ...source, itemId }))) return;
  const inTeamOrder = [...byNativeId.keys()];
  const inSourceOrder = sourceItemIds.filter(id => byNativeId.has(id));
  let teamIndex = 0, nativeIndex = 0;
  const teamItemIds = queue.map(row => linkedSlots.has(row.id) ? byNativeId.get(inSourceOrder[teamIndex++]!)! : row.id);
  const plan: TeamQueueOrder = { itemId: anchor.id, source, teamItemIds, sourceItemIds };
  if (source.sourceId === 'codex' && status.writeEnabled === true && status.reorderEnabled === true
    && typeof status.revision === 'string' && /^[a-f0-9]{64}$/.test(status.revision)
    && status.items.every(row => row.editable === true && !row.truncated && row.nonTextItems === 0 && !row.attachments?.length)) {
    plan.sourceRevision = status.revision;
    plan.codexItemIds = sourceItemIds.map(id => byNativeId.has(id) ? inTeamOrder[nativeIndex++]! : id);
  }
  return plan;
}

/** Return a verified projection only when the linked prompt order differs. */
export function linkedTeamQueueOrder(queue: readonly TeamQueuedGoal[], status?: ObservedCodexNativeQueueStatus): TeamQueueOrder | undefined {
  const plan = projectLinkedTeamQueueOrder(queue, status);
  return plan?.teamItemIds.some((id, index) => id !== queue[index]?.id) ? plan : undefined;
}

/** Move a linked prompt to another linked slot in both already aligned queues. */
export function linkedTeamReorder(queue: readonly TeamQueuedGoal[], status: ObservedCodexNativeQueueStatus | undefined,
  itemId: string, toItemId: string): TeamQueueOrder | undefined {
  if (itemId === toItemId) return;
  const plan = projectLinkedTeamQueueOrder(queue, status);
  if (!plan?.codexItemIds || !plan.sourceRevision || plan.teamItemIds.some((id, index) => id !== queue[index]?.id)) return;

  // The projection has verified every pending link for this session as one group.
  const nativeIdByTeamId = new Map<string, string>();
  for (const { id, source } of queue) {
    if (source?.sessionId === plan.source.sessionId && source.itemId !== undefined) nativeIdByTeamId.set(id, source.itemId);
  }
  const linkedIds = [...nativeIdByTeamId.keys()];
  const from = linkedIds.indexOf(itemId), to = linkedIds.indexOf(toItemId);
  if (from < 0 || to < 0) return;

  linkedIds.splice(from, 1);
  linkedIds.splice(to, 0, itemId);
  const linkedNativeIds = new Set(nativeIdByTeamId.values());
  let teamIndex = 0, nativeIndex = 0;
  return { ...plan,
    teamItemIds: plan.teamItemIds.map(id => nativeIdByTeamId.has(id) ? linkedIds[teamIndex++]! : id),
    codexItemIds: plan.sourceItemIds.map(id => linkedNativeIds.has(id) ? nativeIdByTeamId.get(linkedIds[nativeIndex++]!)! : id),
  };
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
/** A scoped text consultation. No provider transcript or worker payload. */
export interface TeamThreadEntry {
  id: string;
  /** A native link in the watched conversation. Provider identifiers stay on the host. */
  linked?: 'goal' | 'prompt';
  /** Evidence at the time Team paused or interrupted this consultation. */
  sourceState?: 'paused' | TeamSourceLimit | 'changed' | TeamSourceOutcome;
  goal: string;
  supervisor: TeamTarget;
  status: TeamRun['status'] | 'queued';
  position?: number;
  review?: true;
  worker?: TeamTarget;
  answer?: string;
}
export interface TeamRun {
  source?: TeamSourceLink;
  sourceChanged?: boolean;
  /** An unchanged native goal was paused during this consultation. Manual Team resume is required. */
  sourcePaused?: true;
  /** Last verified reason for holding the pending reply, cleared when the hold ends. */
  sourceLimit?: TeamSourceLimit;
  /** Status at interruption in the source app, separate from the Team result. */
  sourceOutcome?: TeamSourceOutcome;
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
/** A final consultation is evidence to review. Only the source can report
 * its own outcome, and only the newest consultation for that goal can close it. */
export function teamGoalResult(snapshot: ObserveTeamSnapshot, run: TeamRun, sourceId: TeamSourceLink['sourceId'] | undefined,
  status?: ObservedCodexNativeQueueStatus): { state: Exclude<ReturnType<typeof linkedTeamGoalState>, 'changed'>; sourceRevision?: string } | undefined {
  const { source, goal } = run;
  if (run.status !== 'completed' || run.sourceChanged || run.sourceOutcome || run.sourceLimit || run.sourcePaused
    || run.error || run.editPaths || run.applying || run.undone || !identifiedTeamGoal(source) || source.sourceId !== sourceId
    || !exactQueuedGoalText(source, goal) || status?.goal?.objective !== goal) return;
  const state = linkedTeamGoalState(source, goal, status);
  if (state === 'changed') return;
  const last = run.steps.at(-1);
  const supervisor = run.recipients?.supervisor;
  if (sourceId !== 'codex' || !snapshot.codexGoalCompletion || state !== 'active' && state !== 'paused'
    || !supervisor || !last || last.role !== 'supervisor' || last.status !== 'completed' || !last.text?.trim()
    || last.id !== supervisor.id || last.model !== supervisor.model || snapshot.queueHandoff
    || snapshot.runs.some(item => item.status === 'running' || item.status === 'paused')
    || snapshot.runs.find(item => overlapsTeamSource(item.source, source))?.id !== run.id
    || snapshot.queue?.some(item => overlapsTeamSource(item.source, source))
    || status.writeEnabled !== true || typeof status.revision !== 'string' || !/^[a-f0-9]{64}$/.test(status.revision)
    || !teamFeedSnapshot({ sourceId, sessionId: source.sessionId, threadId: source.threadId }, status)) return { state };
  return { state, sourceRevision: status.revision };
}

export function teamCodexGoalControl(run: TeamRun, status?: ObservedCodexNativeQueueStatus) {
  if (!run.source || run.sourceChanged || run.sourceOutcome || run.sourceLimit || run.applying || run.editPaths || !run.recipients?.supervisor
    || status?.writeEnabled !== true || typeof status.revision !== 'string' || !/^[a-f0-9]{64}$/.test(status.revision)
    || !Number.isSafeInteger(status.goal?.codexCreatedAt) || (status.goal?.codexCreatedAt ?? 0) <= 0) return;
  const state = linkedCodexGoalState(run.source, run.goal, status);
  if (run.status === 'running' && state === 'active') return { intent: 'pause' as const, sourceRevision: status.revision };
  if (run.status === 'paused' && state === 'paused') return { intent: 'resume' as const, sourceRevision: status.revision };
}

export interface TeamActivity {
  queued: number;
  /** Copies retained for review, excluded from the waiting count. */
  held?: number;
  paused: boolean;
  latest?: TeamRun['status'];
}
/** Scoped to the linked queue item. No provider grants or unrelated messages. */
export type TeamSourceInspection = { itemId: string } & (
  | { state: 'updated'; text: string }
  | { state: 'matches' | 'changed' | 'missing' | 'paused' | 'unavailable' | TeamSourceLimit | TeamSourceOutcome }
);
export interface ObserveTeamSnapshot extends TeamPolicy {
  /** Allows an explicit selection of linked prompts and goals to enter a paused queue together. */
  sourceInbox?: true;
  /** Present when the host supports following new source entries, including with no current feeds. */
  sourceFeeds?: TeamSourceFeed[];
  sourceFeedMirror?: true;
  sourceGoalFeed?: true;
  sourceFeedMatching?: true;
  queueGoalLink?: true;
  queueGoalCreate?: true;
  queuePromptLink?: true;
  queuePromptAppend?: true;
  queueClaudeMoveSync?: true;
  /** Confirmed prefix in plan order, split by effect. Never replay a receipt. */
  promptSyncReceipt?: { linkedIds: string[]; movedIds?: string[]; outcome: 'confirmed' | 'changed' | 'unknown' };
  queueHandoffEnabled?: true;
  /** Exact native delivery evidence can clear this hold without another send. */
  queueHandoffRecovery?: true;
  /** Unresolved deliveries remain paused across restarts. */
  queueHandoff?: { itemId: string; target: TeamHandoffTarget; link?: true };
  handoffReceipt?: { itemId: string; outcome: 'confirmed' | 'changed' | 'unknown'; recoveredFrom?: 'codex' | 'antigravity' };
  queueGoalSettlement?: true;
  /** The last five native closures, separate from supervisor execution history. */
  sourceClosures?: TeamSourceClosure[];
  /** The host can hold a waiting prompt after verifying its absence at the source. */
  queuePromptSync?: true;
  heldPrompts?: TeamPromptHold[];
  queueSourceInspection?: true;
  /** Read-only projections from one watched session at the requested queue revision. */
  queuedSources?: TeamSourceInspection[];
  sourceLinks?: true;
  /** Host can verify revised source text in the original queue position. */
  queueSourceReview?: true;
  /** The host can edit an exact linked Codex prompt or a paused Codex goal. */
  codexSourceEdit?: true;
  codexGoalControl?: true;
  /** A separate, explicitly reviewed write from a finished supervisor consultation. */
  codexGoalCompletion?: true;
  goalCompletion?: { runId: string; sourceRevision: string; outcome: 'confirmed' | 'changed' | 'unknown' };
  queueSourceWithdrawal?: true;
  queueOrderSync?: true;
  codexOrderSync?: true;
  /** The host can reorder linked prompts in the Team queue and the verified Codex queue together. */
  queueLinkedReorder?: true;
  /** Review a new or saved team against selected waiting entries before redirecting work. */
  queueRecipientReview?: true;
  /** Can carry explicitly reviewed auto-follow subscriptions to new Team recipients. */
  queueFeedReview?: true;
  /** Native items received during a consultation. Stop before dispatch until explicitly resumed. */
  queueReviewIds?: string[];
  /** The host verifies and follows linked native prompt order before Team dispatch. */
  queueOrderFollow?: true;
  /** One response only. Both directions leave the Team queue paused. */
  sourceOrder?: { itemId: string; direction: 'toTeam' | 'toCodex'; outcome: 'confirmed' | 'changed' | 'unknown' };
  /** Only the response to a single user-confirmed withdrawal carries this receipt. */
  sourceWithdrawal?: { itemId: string; outcome: 'confirmed' | 'changed' | 'unknown' };
  /** One response only. Never grants authority to repeat a native write. */
  goalControl?: { runId: string; intent: 'pause' | 'resume'; outcome: 'confirmed' | 'changed' | 'unknown' };
  /** Ephemeral acknowledgement for one dual edit. */
  sourceEdit?: { itemId: string; outcome: 'confirmed' | 'changed' | 'unknown' };
  /** Stable across queue promotions. Changes with the saved policy and workspace scope. */
  routeKey?: string;
  activity?: TeamActivity;
  supervisorThreads?: true;
  supervisorThread?: { conversation: TeamFeedSource; entries: TeamThreadEntry[] };
  admission?: { conversation?: TeamFeedSource; id: string; state: 'accepted' | 'rejected'; verifiedRoute?: string; source?: TeamSourceLink };
  workspaceId?: string;
  discoveryPartial?: boolean;
  revision: number;
  runtimes: TeamRuntime[];
  runs: TeamRun[];
  queue?: TeamQueuedGoal[];
  queuePaused?: boolean;
}
export type ObserveTeamRequest = { workspaceId: string } & (
  | { action: 'read' | 'refresh' }
  | { action: 'policy'; threadFor?: TeamFeedSource }
  | { action: 'completeCodexGoal'; revision: number; runId: string; sourceRevision: string }
  | { action: 'controlCodexGoal'; intent: 'pause' | 'resume'; revision: number; runId: string; sourceRevision: string }
  | { action: 'save'; revision: number; policy: TeamPolicy }
  | { action: 'applyQueueRecipients'; revision: number; routeKey: string; itemIds: string[]; policy?: TeamPolicy; retainFeeds?: TeamFeedSource[] }
  | { action: 'start'; revision: number; goal: string; editPaths?: string[] }
  | { action: 'readSupervisorThread'; conversation: TeamFeedSource }
  | { action: 'submit'; conversation?: TeamFeedSource; source?: TeamSourceLink; routeKey: string; id: string; goal: string; includeQueue?: true }
  | { action: 'receipt'; conversation?: TeamFeedSource; source?: TeamSourceLink; routeKey: string; id: string; goal: string }
  | { action: 'recoverGoal'; revision: number; runId: string }
  | { action: 'enqueue'; revision: number; goal: string }
  | { action: 'syncQueuedPrompts'; revision: number; plan: TeamPromptSyncPlan }
  | { action: 'linkQueuedGoal'; revision: number; itemId: string; target: TeamGoalLinkTarget }
  | { action: 'handoffQueued'; revision: number; itemId: string; target: TeamHandoffTarget; sourceRevision: string; goal: string }
  | { action: 'resolveQueuedHandoff'; revision: number; itemId: string }
  | { action: 'importSourceQueue'; revision: number; routeKey: string; entries: TeamSourceImport[] }
  | { action: 'startSourceFeed'; revision: number; routeKey: string; source: TeamFeedSource; mirror?: true; goalsOnly?: true; matchWaiting?: true }
  | { action: 'setSourceFeedMatching'; revision: number; routeKey: string; source: TeamFeedSource; matchWaiting: boolean }
  | { action: 'setSourceFeedMirror'; revision: number; routeKey: string; source: TeamFeedSource; mirror: boolean }
  | { action: 'stopSourceFeed'; revision: number; routeKey: string; source: TeamFeedSource }
  | { action: 'settleQueuedGoal'; revision: number; itemId: string; outcome: TeamSourceClosure['outcome'] }
  | { action: 'holdMissingPrompt'; revision: number; itemId: string }
  | { action: 'restoreHeldPrompt'; revision: number; itemId: string }
  | { action: 'dismissHeldPrompt'; revision: number; itemId: string }
  | { action: 'removeQueued'; revision: number; itemId: string }
  | { action: 'syncQueuedOrder'; revision: number; itemId: string; direction: 'toTeam' | 'toCodex';
      sourceItemIds: string[]; sourceRevision?: string }
  | { action: 'reorderLinkedCodex'; revision: number; itemId: string; toItemId: string; sourceRevision: string }
  | { action: 'withdrawQueuedSource'; revision: number; itemId: string; sourceRevision: string }
  | { action: 'inspectQueuedSource'; revision: number; itemId: string }
  | { action: 'editQueuedCodexSource'; revision: number; itemId: string; sourceRevision: string; goal: string }
  | { action: 'refreshQueuedSource'; revision: number; itemId: string; goal: string }
  | { action: 'editQueued'; revision: number; itemId: string; goal: string }
  | { action: 'rebindQueued'; revision: number; itemId: string }
  | { action: 'reorderQueued'; revision: number; itemIds: string[] }
  | { action: 'pauseQueue'; revision: number }
  | { action: 'resumeQueue'; revision: number; followOrderItemId?: string }
  | { action: 'pause' | 'resume'; runId: string; revision: number }
  | { action: 'editGoal'; runId: string; revision: number; goal: string }
  | { action: 'undo'; runId: string; revision: number }
  | { action: 'stop'; runId: string }
);
