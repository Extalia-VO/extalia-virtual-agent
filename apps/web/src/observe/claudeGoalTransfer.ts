import type { AgentHostApi, ObservedCodexNativeQueueStatus, SessionSummary } from '@extalia/platform';
import { validTeamGoal } from './observeTeamGoals';

export interface ClaudeGoalRequest { operationId: string; objective: string; clear?: boolean }
export interface ClaudeGoalReview {
  command: string;
  pairing: string;
  capability: string;
  binding: string;
  source: string;
  queueRevision: string;
  dispatch: NonNullable<AgentHostApi['dispatchObservedControl']>;
}

export function claudeGoalCommand(request: ClaudeGoalRequest): string | undefined {
  const objective = request.objective.trim();
  // Claude reserves "clear" for removing the current goal. Never reinterpret a team draft as that action.
  if (!validTeamGoal(request.objective) || (!request.clear && /^clear$/i.test(objective))) return;
  const command = request.clear ? '/goal clear' : '/goal ' + objective;
  if (new TextEncoder().encode(command).byteLength <= 16 * 1024) return command;
}

export function matchesClaudeGoal(request: ClaudeGoalRequest, status?: ObservedCodexNativeQueueStatus): boolean {
  if (status?.state !== 'ready') return false;
  return request.clear ? status.goal === null : !!status.goal && !status.goal.truncated && status.goal.objective === request.objective.trim();
}

/** Only a reviewed exclusive CLI pairing can start a slash command. A cooperative inbox receives ordinary text. */
export async function reviewClaudeGoal(api: AgentHostApi, session: SessionSummary, request: ClaudeGoalRequest): Promise<ClaudeGoalReview | undefined> {
  const id = session.id, source = session.observation;
  const command = claudeGoalCommand(request);
  if (!command || session.control !== 'observed' || session.running || session.pendingApprovalId || !session.workspaceId
    || source?.sourceId !== 'claude-code' || !source.watching || source.status !== 'watching' || !source.nativeSessionId
    || !api.observedCliResumeStatus || !api.observedControlStatus || !api.dispatchObservedControl
    || !api.observedNativeQueueStatus || !api.promptQueueStatus) return;
  const dispatch = api.dispatchObservedControl;
  const cli = await api.observedCliResumeStatus(id);
  if (cli.state !== 'ready' || cli.family !== 'claude' || cli.sessionId !== id || cli.nativeSessionId !== source.nativeSessionId || !cli.pairingId) return;
  const controls = await api.observedControlStatus(id);
  if (controls.state !== 'ready' || controls.sessionId !== id || controls.nativeSessionId !== source.nativeSessionId
    || controls.sourceId !== source.sourceId || !controls.bindingId) return;
  const route = controls.routes.find(item => item.route === 'official-cli-resume' && item.state === 'ready'
    && item.evidence === 'official-cli' && item.limit === 'reviewed-cli-owner');
  const capability = route?.capabilities.find(item => item.action === 'start' && item.available)?.capabilityId;
  if (!capability) return;
  const [status, queue] = await Promise.all([api.observedNativeQueueStatus(id), api.promptQueueStatus(id)]);
  if (queue.sessionId !== id || !queue.supported || (queue.paused && queue.items.length > 0) || queue.problem || !queue.revision
    || queue.items.some(item => item.state !== 'sent') || status.sessionId !== id || status.state !== 'ready'
    || status.threadId !== source.nativeSessionId || status.queueUnavailable || status.truncated || status.items.length || status.goal?.truncated
    || (request.clear ? status.goal?.status !== 'active' || status.goal.objective !== request.objective
      : status.goal?.status === 'active' || matchesClaudeGoal(request, status))) return;
  return { command, pairing: cli.pairingId, binding: controls.bindingId, capability, dispatch, queueRevision: queue.revision,
    source: JSON.stringify([id, session.workspaceId, source.nativeSessionId, status.goal]) };
}

export async function submitClaudeGoal(api: AgentHostApi, session: SessionSummary, request: ClaudeGoalRequest,
  review: ClaudeGoalReview, current: () => boolean): Promise<'queued' | 'unknown' | 'rejected'> {
  let dispatched = false;
  try {
    if (!current()) return 'rejected';
    const now = await reviewClaudeGoal(api, session, request);
    if (!now || !current() || now.command !== review.command || now.source !== review.source || now.pairing !== review.pairing
      || now.binding !== review.binding || now.capability !== review.capability || now.queueRevision !== review.queueRevision
      || now.dispatch !== review.dispatch || api.dispatchObservedControl !== review.dispatch) return 'rejected';
    dispatched = true;
    const reply = await now.dispatch.call(api, session.id, { operationId: request.operationId, capabilityId: now.capability, text: now.command });
    if (reply.sessionId !== session.id || reply.operationId !== request.operationId) return 'unknown';
    if (reply.state === 'rejected') return 'rejected';
    return reply.route === 'official-cli-resume' && reply.action === 'start' && reply.state === 'queued' ? 'queued' : 'unknown';
  } catch { return dispatched ? 'unknown' : 'rejected'; }
}
