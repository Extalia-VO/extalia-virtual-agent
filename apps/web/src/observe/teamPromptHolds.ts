import {
  linkedPromptMissing, MAX_TEAM_QUEUED_GOALS, sameTeamRecipients, teamPolicyRetainsGoal, validHoldablePrompt,
  type AgentHostApi, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest, type ObserveTeamSnapshot,
  type TeamPromptHold, type TeamQueuedGoal, type TeamSourceInspection, type TeamSourceLink,
} from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';

type HoldRequest = Extract<ObserveTeamRequest, { action: 'holdMissingPrompt' | 'restoreHeldPrompt' | 'dismissHeldPrompt' }>;

export function nextPromptHold(snapshot: ObserveTeamSnapshot, workspaceId: string, sourceId?: TeamSourceLink['sourceId'],
  status?: ObservedCodexNativeQueueStatus, inspections?: ReadonlyMap<string, TeamSourceInspection>,
  openSource?: (source: TeamSourceLink) => (() => void) | undefined): Extract<HoldRequest, { action: 'holdMissingPrompt' }> | undefined {
  if (!workspaceId || workspaceId !== snapshot.workspaceId || !snapshot.queuePromptSync || !snapshot.sourceLinks
    || snapshot.queueHandoff || status?.state === 'private' || (snapshot.heldPrompts?.length ?? 0) >= MAX_TEAM_QUEUED_GOALS
    || snapshot.runs.some(run => run.status === 'running' || run.status === 'paused')) return;
  for (const item of snapshot.queue ?? []) {
    const { source, id: itemId } = item;
    if (!source || !validHoldablePrompt(item) || !teamPolicyRetainsGoal(snapshot, item)) continue;
    const row = inspections?.get(itemId);
    const missing = source.sessionId === status?.sessionId
      ? sourceId === source.sourceId && linkedPromptMissing(item, status)
      : snapshot.queueSourceInspection && row?.itemId === itemId && row.state === 'missing' && openSource?.(source);
    if (missing) return { action: 'holdMissingPrompt', itemId, workspaceId, revision: snapshot.revision };
  }
}

function sameEntry(a: TeamQueuedGoal, b?: TeamQueuedGoal) {
  return !!b && a.id === b.id && a.goal === b.goal && sameTeamSourceLink(a.source, b.source)
    && sameTeamRecipients(a, b) && a.workers.length === b.workers.length;
}

function sameHold(a: TeamPromptHold, b?: TeamPromptHold) {
  return !!b && a.position === b.position && a.observedAt === b.observedAt && sameEntry(a.item, b.item);
}

/** Confirm both lists. A disappearing entry alone never proves that it was saved or restored. */
export function confirmsPromptHold(before: ObserveTeamSnapshot, after: ObserveTeamSnapshot, request: HoldRequest) {
  if (!before.queue || !after.queue || !before.queuePromptSync || !after.queuePromptSync
    || before.workspaceId !== request.workspaceId || after.workspaceId !== request.workspaceId
    || before.revision !== request.revision || after.revision !== request.revision + 1
    || !after.queuePaused || after.queueHandoff || before.routeKey !== after.routeKey || !sameTeamRecipients(before, after)
    || after.runs.some(run => run.id === request.itemId || run.status === 'running' || run.status === 'paused')) return false;
  const queue = [...before.queue], held = [...(before.heldPrompts ?? [])], result = after.heldPrompts ?? [];
  if (request.action === 'holdMissingPrompt') {
    const index = queue.findIndex(item => item.id === request.itemId);
    const record = result[0];
    if (index < 0 || !record || !Number.isSafeInteger(record.observedAt) || record.observedAt <= 0) return false;
    held.unshift({ item: queue.splice(index, 1)[0]!, position: index + 1, observedAt: record.observedAt });
  } else {
    const index = held.findIndex(row => row.item.id === request.itemId);
    if (index < 0 || !before.queuePaused) return false;
    const record = held.splice(index, 1)[0]!;
    if (request.action === 'restoreHeldPrompt') queue.splice(record.position - 1, 0, record.item);
  }
  return queue.length === after.queue.length && queue.every((item, index) => sameEntry(item, after.queue?.[index]))
    && held.length === result.length && held.every((row, index) => sameHold(row, result[index]));
}

export async function changePromptHold(rpc: NonNullable<AgentHostApi['observeTeam']>, before: ObserveTeamSnapshot, request: HoldRequest) {
  try {
    const reply = await rpc(request);
    if (confirmsPromptHold(before, reply, request)) return reply;
  } catch { /* Reconcile a lost response without replaying a write. */ }
  const latest = await rpc({ action: 'read', workspaceId: request.workspaceId });
  if (confirmsPromptHold(before, latest, request)) return latest;
}
