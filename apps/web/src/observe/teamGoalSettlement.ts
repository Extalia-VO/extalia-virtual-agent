import {
  identifiedTeamGoal, queuedGoalOutcome, teamPolicyRetainsGoal, validTeamSourceClosure,
  type AgentHostApi, type ObserveTeamRequest, type ObserveTeamSnapshot, type ObservedCodexNativeQueueStatus,
  type TeamSourceInspection, type TeamSourceLink,
} from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';

type Settlement = Extract<ObserveTeamRequest, { action: 'settleQueuedGoal' }>;

/** A visible inspection can request a fresh host check. It is never evidence for deleting a row. */
export function nextGoalSettlement(snapshot: ObserveTeamSnapshot, workspaceId: string,
  sourceId?: TeamSourceLink['sourceId'], status?: ObservedCodexNativeQueueStatus,
  inspections?: ReadonlyMap<string, TeamSourceInspection>, openSource?: (source: TeamSourceLink) => (() => void) | undefined): Settlement | undefined {
  if (!workspaceId || snapshot.workspaceId !== workspaceId || !snapshot.queueGoalSettlement || !snapshot.sourceLinks
    || snapshot.queueHandoff || !snapshot.queue || status?.state === 'private') return;
  for (const item of snapshot.queue) {
    const { source, id: itemId } = item;
    if (!identifiedTeamGoal(source) || !teamPolicyRetainsGoal(snapshot, item)) continue;
    let outcome: TeamSourceInspection['state'] | undefined;
    if (source.sessionId === status?.sessionId) {
      if (source.sourceId === sourceId) outcome = queuedGoalOutcome(item, status);
    } else {
      const row = inspections?.get(itemId);
      if (snapshot.queueSourceInspection && row?.itemId === itemId && openSource?.(source)) outcome = row.state;
    }
    if (outcome === 'complete' || outcome === 'cancelled' && source.sourceId === 'antigravity')
      return { action: 'settleQueuedGoal', workspaceId, revision: snapshot.revision, itemId, outcome };
  }
}

export function confirmsGoalSettlement(before: ObserveTeamSnapshot, after: ObserveTeamSnapshot, request: Settlement) {
  const original = before.queue?.find(item => item.id === request.itemId);
  const closed = after.sourceClosures?.[0];
  if (!original?.source || !before.queue || !after.queue || !validTeamSourceClosure(closed)
    || before.workspaceId !== request.workspaceId || after.workspaceId !== request.workspaceId
    || before.revision !== request.revision || after.revision !== before.revision + 1
    || after.routeKey !== before.routeKey || !after.queuePaused || after.queueHandoff
    || closed.itemId !== original.id || closed.outcome !== request.outcome || closed.goal !== original.goal
    || !sameTeamSourceLink(closed.source, original.source) || after.runs.some(run => run.id === original.id)
    || after.queue.length !== before.queue.length - 1) return false;
  return before.queue.filter(item => item.id !== request.itemId).every((item, index) => {
    const kept = after.queue?.[index];
    return kept?.id === item.id && kept.goal === item.goal && sameTeamSourceLink(kept.source, item.source)
      && kept.supervisor.id === item.supervisor.id && kept.supervisor.model === item.supervisor.model
      && kept.workers.length === item.workers.length && kept.workers.every((worker, i) =>
        worker.id === item.workers[i]?.id && worker.model === item.workers[i]?.model);
  });
}

/** If a response is lost, reconcile once without repeating the transition. */
export async function settleTeamGoal(rpc: NonNullable<AgentHostApi['observeTeam']>, before: ObserveTeamSnapshot, request: Settlement) {
  try {
    const result = await rpc(request);
    if (confirmsGoalSettlement(before, result, request)) return result;
  } catch { /* The source or queue might have changed during verification. */ }
  const latest = await rpc({ action: 'read', workspaceId: request.workspaceId });
  if (confirmsGoalSettlement(before, latest, request)) return latest;
}
