import { validTeamFeedSource, type ObserveTeamRequest, type ObserveTeamSnapshot, type TeamFeedSource } from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';

type Submission = Extract<ObserveTeamRequest, { action: 'submit' }>;
type Request = (input: ObserveTeamRequest) => Promise<ObserveTeamSnapshot>;

export function sameTeamConversation(a?: TeamFeedSource, b?: TeamFeedSource): boolean {
  if (a === undefined && b === undefined) return true;
  return validTeamFeedSource(a) && validTeamFeedSource(b)
    && a.sourceId === b.sourceId && a.sessionId === b.sessionId && a.threadId === b.threadId;
}

function validReply(snapshot: ObserveTeamSnapshot, request: Submission) {
  if (snapshot?.workspaceId !== request.workspaceId || snapshot.admission?.id !== request.id) return false;
  if (snapshot.admission.state === 'rejected') return true;
  if (snapshot.admission.state !== 'accepted' || snapshot.routeKey !== request.routeKey
    || !sameTeamSourceLink(snapshot.admission.source, request.source)
    || !sameTeamConversation(snapshot.admission.conversation, request.conversation)) return false;
  return request.includeQueue
    ? snapshot.queue?.some(item => item.id === request.id && item.goal === request.goal.trim()
      && sameTeamSourceLink(item.source, request.source))
    : typeof snapshot.activity?.paused === 'boolean';
}

/** Never send the task twice. A receipt lookup only checks the original host's durable admission. */
export async function submitWithReceipt(rpc: Request, request: Submission, current: () => boolean) {
  const { workspaceId, id, routeKey, goal, source, conversation, includeQueue } = request;
  if (conversation !== undefined && (source !== undefined || !validTeamFeedSource(conversation))) {
    throw new Error('Invalid supervisor submission');
  }
  const outbound: Submission = {
    action: 'submit', workspaceId, id, routeKey, goal,
    ...(includeQueue && { includeQueue }),
    ...(source && { source }),
    ...(conversation && { conversation }),
  };
  try {
    const snapshot = await rpc(outbound);
    if (current() && validReply(snapshot, outbound)) return { snapshot, reconciled: false };
  } catch { /* The host may already have committed the request. */ }
  if (!current()) throw new Error('Supervisor scope changed');
  const snapshot = await rpc({
    action: 'receipt', workspaceId, id, routeKey, goal,
    ...(source && { source }),
    ...(conversation && { conversation }),
  });
  if (!current() || snapshot?.workspaceId !== workspaceId || snapshot.admission?.id !== id
    || snapshot.admission.state !== 'accepted' || snapshot.admission.verifiedRoute !== routeKey
    || !sameTeamSourceLink(snapshot.admission.source, source)
    || !sameTeamConversation(snapshot.admission.conversation, conversation)
    || typeof snapshot.activity?.paused !== 'boolean') throw new Error('Supervisor receipt unavailable');
  return { snapshot, reconciled: true };
}
