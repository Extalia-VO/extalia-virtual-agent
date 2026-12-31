import {
  MAX_TEAM_QUEUED_GOALS, MAX_TEAM_SOURCE_FEEDS, sameTeamRecipients, teamTargetPaused, validTeamFeedSource,
  type AgentHostApi, type ObserveTeamRequest, type ObserveTeamSnapshot, type TeamFeedSource, type TeamPolicy, type TeamTarget,
} from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';
import { sameFeed, sameTeamFeedSettings, validTeamFeedRows } from './teamFeedSync';

export type QueueRecipientsRequest = Extract<ObserveTeamRequest, { action: 'applyQueueRecipients' }>;
const samePolicy = (a: TeamPolicy, b: TeamPolicy) =>
  sameTeamRecipients(a, b) && (a.defaultForObserve === true) === (b.defaultForObserve === true);

function idle(snapshot: ObserveTeamSnapshot) {
  return snapshot.queueRecipientReview === true && !snapshot.queueHandoff
    && !snapshot.runs.some(run => run.status === 'running' || run.status === 'paused');
}

function validFeedSources(sources: readonly TeamFeedSource[]): boolean {
  return Array.isArray(sources) && sources.length <= MAX_TEAM_SOURCE_FEEDS && Object.keys(sources).length === sources.length
    && [...sources].every((source, index) => validTeamFeedSource(source)
      && !sources.slice(0, index).some(previous => sameFeed(previous, source)));
}

/** An extra worker may be available in the new policy. Only explicitly selected
 * entries receive the additional grant, even if the old team could still run. */
export function teamRecipientReview(snapshot: ObserveTeamSnapshot, draft: TeamPolicy) {
  const { queue, queuePaused, queueFeedReview, sourceFeeds, sourceFeedMirror, sourceGoalFeed, sourceFeedMatching,
    routeKey, workspaceId, revision, runtimes } = snapshot;
  const supervisor = draft.supervisor;
  if (!idle(snapshot) || !supervisor || !workspaceId?.trim() || !routeKey?.trim() || !Number.isSafeInteger(revision)
    || revision < 0 || revision >= Number.MAX_SAFE_INTEGER || !Array.isArray(queue) || queue.length > MAX_TEAM_QUEUED_GOALS
    || [...queue].some(row => typeof row?.id !== 'string' || !row.id) || new Set(queue.map(row => row.id)).size !== queue.length
    || (queuePaused !== true && !(queuePaused === false && queue.length === 0))
    || (queueFeedReview === true && !validTeamFeedRows(sourceFeeds))) return;
  const available = (target: TeamTarget) => runtimes.some(runtime =>
    runtime.id === target.id && !runtime.issue && runtime.models.includes(target.model));
  if (!available(supervisor) || teamTargetPaused(runtimes, supervisor)
    || draft.workers.some(worker => !available(worker) && !(teamTargetPaused(runtimes, worker)
      && snapshot.workers.some(old => old.id === worker.id && old.model === worker.model)))) return;
  const candidates = queue.filter(row => !sameTeamRecipients(row, draft));
  const feeds = queueFeedReview === true && !sameTeamRecipients(snapshot, draft) ? sourceFeeds! : [];
  if (!candidates.length && !feeds.length) return;
  const saving = !samePolicy(snapshot, draft);
  const evidence = JSON.stringify([workspaceId, routeKey, revision, snapshot.supervisor, snapshot.workers,
    snapshot.defaultForObserve === true, queue, queuePaused, supervisor, draft.workers, draft.defaultForObserve === true,
    queueFeedReview === true && [sourceFeeds, sourceFeedMirror === true, sourceGoalFeed === true, sourceFeedMatching === true]]);
  return { evidence, candidates, feeds, saving };
}

export function teamRecipientRequest(snapshot: ObserveTeamSnapshot, draft: TeamPolicy, evidence: string,
  itemIds: readonly string[], retainFeeds?: readonly TeamFeedSource[]): QueueRecipientsRequest | undefined {
  const review = teamRecipientReview(snapshot, draft);
  if (!review || evidence !== review.evidence || !Array.isArray(itemIds) || itemIds.length > review.candidates.length
    || Object.keys(itemIds).length !== itemIds.length || new Set(itemIds).size !== itemIds.length
    || ![...itemIds].every(id => review.candidates.some(row => row.id === id))
    || (retainFeeds !== undefined && (!validFeedSources(retainFeeds)
      || !retainFeeds.every(source => review.feeds.some(feed => sameFeed(feed.source, source)))))
    || (!itemIds.length && !retainFeeds?.length)) return;
  const { supervisor, workers, defaultForObserve } = draft;
  const policy = { supervisor, workers, ...(defaultForObserve !== undefined && { defaultForObserve }) };
  return { action: 'applyQueueRecipients', workspaceId: snapshot.workspaceId!, revision: snapshot.revision,
    routeKey: snapshot.routeKey!, itemIds: [...itemIds], ...(review.saving && { policy }),
    ...(retainFeeds?.length && { retainFeeds: [...retainFeeds] }) };
}

export async function saveQueueRecipients(rpc: NonNullable<AgentHostApi['observeTeam']>, before: ObserveTeamSnapshot,
  request: QueueRecipientsRequest) {
  try {
    const reply = await rpc(request);
    if (confirmsQueueRecipients(before, reply, request)) return reply;
  } catch { /* The host may have committed the new team before the response was lost. */ }
  // Never repeat the grant change. Verify the same recipients, source modes and queue in one fresh read.
  const latest = await rpc({ action: 'read', workspaceId: request.workspaceId });
  if (confirmsQueueRecipients(before, latest, request)) return latest;
}

export function confirmsQueueRecipients(before: ObserveTeamSnapshot, after: ObserveTeamSnapshot, request: QueueRecipientsRequest): boolean {
  const destination = request.policy ?? before;
  const review = teamRecipientReview(before, destination);
  if (!review || review.saving !== !!request.policy || ('retainFeeds' in request && !request.retainFeeds?.length)
    || !teamRecipientRequest(before, destination, review.evidence, request.itemIds, request.retainFeeds)
    || request.workspaceId !== before.workspaceId || request.revision !== before.revision || request.routeKey !== before.routeKey
    || !idle(after) || after.queuePaused !== true || after.workspaceId !== request.workspaceId || after.revision !== request.revision + 1
    || !after.routeKey?.trim() || (after.routeKey !== before.routeKey) !== review.saving || !samePolicy(after, destination)
    || !Array.isArray(after.queue) || after.queue.length !== before.queue?.length) return false;
  if (before.queueFeedReview === true) {
    const currentFeeds = after.sourceFeeds;
    const expectedFeeds = sameTeamRecipients(before, destination) ? before.sourceFeeds!
      : review.feeds.filter(feed => request.retainFeeds?.some(source => sameFeed(feed.source, source)));
    if (after.queueFeedReview !== true || after.sourceFeedMirror !== before.sourceFeedMirror
      || after.sourceGoalFeed !== before.sourceGoalFeed || after.sourceFeedMatching !== before.sourceFeedMatching
      || !validTeamFeedRows(currentFeeds) || currentFeeds.length !== expectedFeeds.length
      || !expectedFeeds.every(feed => currentFeeds.some(current => sameTeamFeedSettings(feed, current)))) return false;
  }
  const selected = new Set(request.itemIds);
  return before.queue.every((row, index) => {
    const updated = after.queue![index];
    return updated?.id === row.id && updated.goal === row.goal && sameTeamSourceLink(row.source, updated.source)
      && sameTeamRecipients(updated, selected.has(row.id) ? destination : row);
  });
}
