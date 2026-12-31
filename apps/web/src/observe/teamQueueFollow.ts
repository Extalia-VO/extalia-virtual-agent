import {
  projectLinkedTeamQueueOrder, teamPolicyRetainsGoal,
  type ObservedCodexNativeQueueStatus, type TeamPolicy, type TeamQueuedGoal, type TeamSourceLink,
} from '@extalia/platform';

/** Bind the opt-in to a set of reviewed prompts and their slots, independent of the
 * order inside those slots. A new source message never joins the set by itself. */
export function teamQueueFollowPlan(items: readonly TeamQueuedGoal[], policy: TeamPolicy,
  sourceId: TeamSourceLink['sourceId'] | undefined, status: ObservedCodexNativeQueueStatus | undefined,
  workspaceId: string | undefined, routeKey: string | undefined) {
  if (!workspaceId?.trim() || !routeKey?.trim() || !sourceId || !policy.supervisor) return;
  const plan = projectLinkedTeamQueueOrder(items, status);
  if (!plan || plan.source.sourceId !== sourceId) return;
  const linked = items.filter(row => row.source?.itemId !== undefined && row.source.sessionId === plan.source.sessionId);
  if (!linked.every(item => teamPolicyRetainsGoal(policy, item))) return;
  const linkedIds = linked.map(item => item.id);
  const slots = new Set(linkedIds);
  const scope = JSON.stringify([workspaceId, routeKey, policy.supervisor, policy.workers,
    items.map(row => slots.has(row.id) ? null : row),
    linked.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)]);
  const changed = plan.teamItemIds.some((id, index) => id !== items[index]?.id);
  const paired = !changed && plan.sourceRevision && plan.codexItemIds
    ? { linkedIds, sourceRevision: plan.sourceRevision } : undefined;
  return { scope, paired, itemId: plan.itemId, count: linked.length, change: changed ? {
    action: 'syncQueuedOrder' as const, direction: 'toTeam' as const,
    itemId: plan.itemId, sourceItemIds: plan.sourceItemIds,
  } : undefined };
}
