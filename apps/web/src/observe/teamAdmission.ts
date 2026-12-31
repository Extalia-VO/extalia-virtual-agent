import type { ObserveTeamRequest, ObserveTeamSnapshot } from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';

type Submission = Extract<ObserveTeamRequest, { action: 'submit' }>;
type Request = (input: ObserveTeamRequest) => Promise<ObserveTeamSnapshot>;

function validReply(snapshot: ObserveTeamSnapshot, request: Submission) {
  if (snapshot?.workspaceId !== request.workspaceId || snapshot.admission?.id !== request.id) return false;
  if (snapshot.admission.state === 'rejected') return true;
  if (snapshot.admission.state !== 'accepted' || snapshot.routeKey !== request.routeKey
    || !sameTeamSourceLink(snapshot.admission.source, request.source)) return false;
  return request.includeQueue
    ? snapshot.queue?.some(item => item.id === request.id && item.goal === request.goal.trim()
      && sameTeamSourceLink(item.source, request.source))
    : typeof snapshot.activity?.paused === 'boolean';
}

/** Never send the task twice. A receipt lookup only checks the original host's durable admission. */
export async function submitWithReceipt(rpc: Request, request: Submission, current: () => boolean) {
  try {
    const snapshot = await rpc(request);
    if (current() && validReply(snapshot, request)) return { snapshot, reconciled: false };
  } catch { /* The host may already have committed the request. */ }
  if (!current()) throw new Error('Supervisor scope changed');
  const { workspaceId, id, routeKey, goal, source } = request;
  const snapshot = await rpc({ action: 'receipt', workspaceId, id, routeKey, goal, ...(source && { source }) });
  if (!current() || snapshot?.workspaceId !== workspaceId || snapshot.admission?.id !== id
    || snapshot.admission.state !== 'accepted' || snapshot.admission.verifiedRoute !== routeKey
    || !sameTeamSourceLink(snapshot.admission.source, source)
    || typeof snapshot.activity?.paused !== 'boolean') throw new Error('Supervisor receipt unavailable');
  return { snapshot, reconciled: true };
}
