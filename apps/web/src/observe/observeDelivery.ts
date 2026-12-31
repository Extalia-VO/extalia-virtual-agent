import { validTeamFeedSource, type AgentHostApi, type PromptQueueStatus, type SessionSummary, type TeamFeedSource, type TeamPolicy } from '@extalia/platform';
import { hasQueuedFileTag } from '../chat/promptQueueModel';
import { canSubmitTeamGoal, hasRunningRun, policiesEqual } from './ObserveTeam';
import type { CodexNativeQueueControl } from './observedCodexNativeQueueModel';
import { sameTeamConversation, submitWithReceipt } from './teamAdmission';
import { validTeamGoal } from './observeTeamGoals';

export type NativeDestination = {
  control: CodexNativeQueueControl;
  sessionId: string;
  threadId: string;
  revision: string;
} & ({ sourceId?: 'codex' } | { sourceId: 'antigravity'; model: string });

export interface SupervisorDestination {
  workspaceId: string;
  policy: TeamPolicy;
  routeKey?: string;
  conversation?: TeamFeedSource;
  onInspect: () => void;
  onThread?: () => void;
}

export interface ObserveDestinations {
  scope: string;
  native?: NativeDestination;
  team?: SupervisorDestination;
}

export type DirectOutcome = 'accepted' | 'paused' | 'failed' | 'unknown';

export function supervisorIdentity(team: SupervisorDestination): string {
  return JSON.stringify([team.workspaceId, team.policy.supervisor, team.policy.workers, team.routeKey]);
}

export function boundSupervisorDestination(session: SessionSummary, destination?: SupervisorDestination): SupervisorDestination | undefined {
  if (!destination || !session.workspaceId || destination.workspaceId !== session.workspaceId) return undefined;
  if (destination.conversation === undefined && destination.onThread === undefined) return destination;
  const conversation = destination.conversation;
  const matchesSession = validTeamFeedSource(conversation)
    && session.control === 'observed'
    && session.observation?.sourceId === conversation.sourceId
    && session.id === conversation.sessionId
    && session.observation.nativeSessionId === conversation.threadId
    && session.observation.watching && session.observation.status === 'watching'
    && !session.pendingApprovalId;
  if (matchesSession && destination.routeKey) return destination;
  const { conversation: _conversation, onThread: _onThread, ...unbound } = destination;
  return unbound;
}

export function revealSupervisorDelivery(target: Pick<SupervisorDestination, 'onInspect' | 'onThread'>, outcome: DirectOutcome): void {
  if (target.onThread && (outcome === 'accepted' || outcome === 'paused')) target.onThread();
  else target.onInspect();
}

export function defaultToSupervisor(target: SupervisorDestination | undefined, draft: string, attachments: number): boolean {
  return !!target?.policy.supervisor && target.policy.defaultForObserve === true && !!target.routeKey && !draft && !attachments;
}

export function plainNativeText(text: string): boolean {
  return !!text.trim() && !text.includes('\0') && text.length <= 16_000 && !hasQueuedFileTag(text);
}

export function nativeDraftScope(scope: string, destination?: NativeDestination): string {
  return destination?.sourceId === 'antigravity'
    ? JSON.stringify([scope, destination.sessionId, destination.threadId, destination.revision, destination.model])
    : scope;
}

export function nativeSubmissionReady(session: SessionSummary, queue?: PromptQueueStatus, destination?: NativeDestination): boolean {
  if (!destination || session.control !== 'observed' || session.observation?.sourceId !== (destination.sourceId ?? 'codex')
    || !session.observation.watching || session.observation.status !== 'watching' || session.pendingApprovalId
    || session.id !== destination.sessionId || session.observation.nativeSessionId !== destination.threadId
    || !queue?.supported || queue.sessionId !== session.id || (queue.paused && queue.items.length > 0) || queue.problem
    || queue.items.some(item => item.state !== 'sent')) return false;
  const view = destination.control.getSnapshot();
  const source = view.status;
  if (view.phase !== 'ready' || view.writing || source?.sessionId !== session.id || source.threadId !== destination.threadId) return false;
  return destination.sourceId === 'antigravity'
    ? destination.control.canEnqueueAntigravity && source.antigravityEnqueue?.revision === destination.revision
      && source.antigravityEnqueue.model === destination.model
    : !!source.writeEnabled && !!source.addEnabled && source.revision === destination.revision;
}

/** Never retry an ambiguous native handoff through a second queue. */
export async function submitNativeText(target: NativeDestination, text: string): Promise<DirectOutcome> {
  if (target.sourceId === 'antigravity') return target.control.enqueueAntigravity(target.revision, target.model, text);
  if (!plainNativeText(text)) return 'failed';
  try {
    const accepted = await target.control.mutate({ action: 'add', revision: target.revision, text });
    return accepted ? 'accepted' : target.control.getSnapshot().notice === 'changed' ? 'failed' : 'unknown';
  } catch { return 'unknown'; }
}

/** Read first, then bind the mutation to those exact grants and the host's revision. */
export async function submitSupervisorGoal(agents: AgentHostApi, target: SupervisorDestination, text: string,
  current: () => boolean): Promise<DirectOutcome> {
  const rpc = agents.observeTeam;
  const goal = text.trim();
  const conversation = target.conversation;
  if (!rpc || hasQueuedFileTag(text) || !validTeamGoal(text) || !target.policy.supervisor || !current()
    || (conversation !== undefined && (!validTeamFeedSource(conversation) || !target.routeKey))) return 'failed';
  let submitted = false;
  try {
    const workspaceId = target.workspaceId;
    if (target.routeKey) {
      // The workspace's policy key survives queue promotions. The host persists
      // the request before probing runtime availability and never echoes text.
      const id = crypto.randomUUID();
      if (!current() || agents.observeTeam !== rpc) return 'failed';
      submitted = true;
      const { snapshot: after, reconciled } = await submitWithReceipt(rpc.bind(agents),
        { action: 'submit', workspaceId, routeKey: target.routeKey, id, goal, ...(conversation && { conversation }) },
        () => current() && agents.observeTeam === rpc);
      if (reconciled) return after.activity?.paused ? 'paused' : 'accepted';
      if (after.workspaceId !== workspaceId || after.admission?.id !== id) return 'unknown';
      if (after.admission.state === 'rejected') return 'failed';
      if (after.admission.state !== 'accepted' || after.routeKey !== target.routeKey
        || !policiesEqual(after, target.policy) || typeof after.activity?.paused !== 'boolean'
        || !sameTeamConversation(after.admission.conversation, conversation)
        || after.admission.source !== undefined) return 'unknown';
      return after.activity.paused ? 'paused' : 'accepted';
    }
    const before = await rpc.call(agents, { action: 'read', workspaceId });
    if (!current() || agents.observeTeam !== rpc || before.workspaceId !== workspaceId || !before.queue
      || !Number.isSafeInteger(before.revision) || before.revision < 0
      || !canSubmitTeamGoal({ snapshot: before, draft: target.policy, goal, running: hasRunningRun(before), busy: false })) return 'failed';
    const known = new Set([...before.queue, ...before.runs].map(entry => entry.id));
    submitted = true;
    const after = await rpc.call(agents, { action: 'enqueue', workspaceId, revision: before.revision, goal });
    if (after.workspaceId !== workspaceId || !Number.isSafeInteger(after.revision) || after.revision <= before.revision || !after.queue
      || !policiesEqual(after, target.policy)) return 'unknown';
    const match = (item: { id: string; goal: string }) => !!item.id && !known.has(item.id) && item.goal === goal;
    const waiting = after.queue.find(match);
    if (waiting && policiesEqual(waiting, target.policy)) return after.queuePaused ? 'paused' : 'accepted';
    if (after.runs.some(match)) return 'accepted';
  } catch { return submitted ? 'unknown' : 'failed'; }
  return 'unknown';
}
