import {
  MAX_TEAM_QUEUED_GOALS, sameTeamRecipients, teamTargetPaused,
  type ObserveTeamRequest, type ObserveTeamSnapshot, type TeamPolicy, type TeamTarget,
} from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';

export type QueueRecipientsRequest = Extract<ObserveTeamRequest, { action: 'applyQueueRecipients' }>;
const samePolicy = (a: TeamPolicy, b: TeamPolicy) =>
  sameTeamRecipients(a, b) && (a.defaultForObserve === true) === (b.defaultForObserve === true);

function idle(snapshot: ObserveTeamSnapshot) {
  return snapshot.queueRecipientReview && snapshot.queuePaused && !snapshot.queueHandoff
    && !snapshot.runs.some(run => run.status === 'running' || run.status === 'paused');
}

/** An extra worker may be available in the new policy. Only explicitly selected
 * entries receive the additional grant, even if the old team could still run. */
export function teamRecipientReview(snapshot: ObserveTeamSnapshot, draft: TeamPolicy) {
  const { queue, routeKey, workspaceId, revision, runtimes } = snapshot;
  const supervisor = draft.supervisor;
  if (!idle(snapshot) || !supervisor || !workspaceId?.trim() || !routeKey?.trim() || !Number.isSafeInteger(revision)
    || revision < 0 || !queue?.length || queue.length > MAX_TEAM_QUEUED_GOALS
    || queue.some(row => !row.id) || new Set(queue.map(row => row.id)).size !== queue.length) return;
  const available = (target: TeamTarget) => runtimes.some(runtime =>
    runtime.id === target.id && !runtime.issue && runtime.models.includes(target.model));
  if (!available(supervisor) || teamTargetPaused(runtimes, supervisor)
    || draft.workers.some(worker => !available(worker) && !(teamTargetPaused(runtimes, worker)
      && snapshot.workers.some(old => old.id === worker.id && old.model === worker.model)))) return;
  const candidates = queue.filter(row => !sameTeamRecipients(row, draft));
  if (!candidates.length) return;
  const saving = !samePolicy(snapshot, draft);
  const evidence = JSON.stringify([workspaceId, routeKey, revision, snapshot.supervisor, snapshot.workers,
    snapshot.defaultForObserve === true, queue, supervisor, draft.workers, draft.defaultForObserve === true]);
  return { evidence, candidates, saving };
}

export function teamRecipientRequest(snapshot: ObserveTeamSnapshot, draft: TeamPolicy, evidence: string,
  itemIds: readonly string[]): QueueRecipientsRequest | undefined {
  const review = teamRecipientReview(snapshot, draft);
  if (!review || evidence !== review.evidence || !itemIds.length || itemIds.length > review.candidates.length
    || new Set(itemIds).size !== itemIds.length || !itemIds.every(id => review.candidates.some(row => row.id === id))) return;
  const { supervisor, workers, defaultForObserve } = draft;
  const policy = { supervisor, workers, ...(defaultForObserve !== undefined && { defaultForObserve }) };
  return { action: 'applyQueueRecipients', workspaceId: snapshot.workspaceId!, revision: snapshot.revision,
    routeKey: snapshot.routeKey!, itemIds: [...itemIds], ...(review.saving && { policy }) };
}

export function confirmsQueueRecipients(before: ObserveTeamSnapshot, after: ObserveTeamSnapshot, request: QueueRecipientsRequest): boolean {
  const destination = request.policy ?? before;
  const review = teamRecipientReview(before, destination);
  if (!review || review.saving !== !!request.policy || !teamRecipientRequest(before, destination, review.evidence, request.itemIds)
    || request.workspaceId !== before.workspaceId || request.revision !== before.revision || request.routeKey !== before.routeKey
    || !idle(after) || after.workspaceId !== request.workspaceId || after.revision !== request.revision + 1
    || !after.routeKey?.trim() || (after.routeKey !== before.routeKey) !== review.saving || !samePolicy(after, destination)
    || !after.queue || after.queue.length !== before.queue?.length) return false;
  const selected = new Set(request.itemIds);
  return before.queue.every((row, index) => {
    const updated = after.queue![index];
    return updated?.id === row.id && updated.goal === row.goal && sameTeamSourceLink(row.source, updated.source)
      && sameTeamRecipients(updated, selected.has(row.id) ? destination : row);
  });
}
