import {
  MAX_TEAM_SOURCE_FEEDS, sameTeamRecipients, teamFeedSnapshot, teamGoalFeedSnapshot, validTeamFeedSource,
  type AgentHostApi, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest,
  type ObserveTeamSnapshot, type TeamFeedSource, type TeamSourceFeed,
} from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';

export type FeedChange = Extract<ObserveTeamRequest, { action: 'startSourceFeed' | 'stopSourceFeed' | 'setSourceFeedMirror' }>;

export function sameFeed(a: TeamFeedSource, b?: TeamFeedSource) {
  return a.sourceId === b?.sourceId && a.sessionId === b.sessionId && a.threadId === b.threadId;
}

export function validTeamFeedRows(feeds?: TeamSourceFeed[]): feeds is TeamSourceFeed[] {
  return Array.isArray(feeds) && feeds.length <= MAX_TEAM_SOURCE_FEEDS && Object.keys(feeds).length === feeds.length
    && [...feeds].every((row, index) =>
      validTeamFeedSource(row?.source) && (row.full === undefined || row.full === true)
      && (row.mirror === undefined || row.mirror === true)
      && (row.goalsOnly === undefined || row.goalsOnly === true && row.mirror === undefined)
      && Object.keys(row).every(key => key === 'source' || key === 'full' || key === 'mirror' || key === 'goalsOnly')
      && !feeds.slice(0, index).some(previous => sameFeed(previous.source, row.source)));
}

export function sameTeamFeedSettings(a: TeamSourceFeed, b: TeamSourceFeed) {
  return sameFeed(a.source, b.source) && a.full === b.full && a.mirror === b.mirror && a.goalsOnly === b.goalsOnly;
}

export function feedRequest(snapshot: ObserveTeamSnapshot, action: FeedChange['action'], source: TeamFeedSource,
  sourceId?: TeamFeedSource['sourceId'], status?: ObservedCodexNativeQueueStatus, mirror?: boolean, goalsOnly?: true): FeedChange | undefined {
  const { sourceFeeds, routeKey, revision, workspaceId } = snapshot;
  if (!workspaceId || !routeKey || !validTeamFeedRows(sourceFeeds) || !validTeamFeedSource(source)) return;
  if (goalsOnly !== undefined && (goalsOnly !== true || action !== 'startSourceFeed' || mirror !== undefined
    || snapshot.sourceGoalFeed !== true)) return;
  const enrolled = sourceFeeds.find(row => sameFeed(row.source, source));
  const scope = { workspaceId, routeKey, revision, source };
  if (action === 'stopSourceFeed') {
    if (enrolled && mirror === undefined) return { action, ...scope };
    return;
  }
  if (action === 'setSourceFeedMirror') {
    if (!enrolled || enrolled.goalsOnly || snapshot.sourceFeedMirror !== true || typeof mirror !== 'boolean'
      || mirror === (enrolled.mirror === true)) return;
    if (!mirror) return { action, ...scope, mirror };
  } else if (enrolled || sourceFeeds.length >= MAX_TEAM_SOURCE_FEEDS
    || (mirror !== undefined && (mirror !== true || snapshot.sourceFeedMirror !== true))) return;

  if (!snapshot.supervisor || !snapshot.sourceInbox || !snapshot.sourceLinks || snapshot.queueHandoff
    || sourceId !== source.sourceId) return;
  if (goalsOnly) return teamGoalFeedSnapshot(source, status) ? { action: 'startSourceFeed', ...scope, goalsOnly: true } : undefined;
  if (!teamFeedSnapshot(source, status)) return;
  if (action === 'setSourceFeedMirror') return { action, ...scope, mirror: true };
  return mirror ? { action, ...scope, mirror: true } : { action, ...scope };
}

/** Configuration alone must not send or change waiting work. Reject a stale or partial receipt. */
export function confirmsFeedChange(before: ObserveTeamSnapshot, after: ObserveTeamSnapshot, change: FeedChange) {
  const previous = before.sourceFeeds, next = after.sourceFeeds;
  if (!validTeamFeedRows(previous) || !validTeamFeedRows(next) || !before.queue || !after.queue
    || before.workspaceId !== change.workspaceId || after.workspaceId !== change.workspaceId
    || before.routeKey !== change.routeKey || after.routeKey !== change.routeKey || !sameTeamRecipients(before, after)
    || before.sourceFeedMirror !== after.sourceFeedMirror || before.sourceGoalFeed !== after.sourceGoalFeed
    || before.revision !== change.revision || after.revision !== change.revision + 1
    || before.queuePaused !== after.queuePaused || before.queue.length !== after.queue.length
    || !before.queue.every((item, index) => {
      const current = after.queue?.[index];
      return current?.id === item.id && current.goal === item.goal && sameTeamSourceLink(item.source, current.source)
        && sameTeamRecipients(item, current);
    })) return false;
  const matches = (row: TeamSourceFeed) => sameFeed(row.source, change.source);
  const enrolled = previous.find(matches);
  const current = next.find(matches);
  const othersUnchanged = previous.filter(row => !matches(row)).every(row =>
    next.some(other => sameTeamFeedSettings(row, other)));
  if (!othersUnchanged) return false;
  if (change.action === 'setSourceFeedMirror') {
    return typeof change.mirror === 'boolean' && after.sourceFeedMirror === true
      && !!enrolled && !!current && !enrolled.goalsOnly && !current.goalsOnly && next.length === previous.length
      && enrolled.full === current.full && (enrolled.mirror === true) !== change.mirror
      && current.mirror === (change.mirror ? true : undefined);
  }
  if (change.action === 'startSourceFeed') {
    return !enrolled && !!current && next.length === previous.length + 1
      && current.mirror === change.mirror && current.goalsOnly === change.goalsOnly
      && (change.mirror === undefined || after.sourceFeedMirror === true)
      && (change.goalsOnly === undefined || after.sourceGoalFeed === true);
  }
  return !!enrolled && !current && next.length === previous.length - 1;
}

export async function saveFeedChange(rpc: NonNullable<AgentHostApi['observeTeam']>, before: ObserveTeamSnapshot, change: FeedChange) {
  try {
    const reply = await rpc(change);
    if (confirmsFeedChange(before, reply, change)) return reply;
  } catch { /* A dropped response may follow a successful local save. */ }
  const latest = await rpc({ action: 'read', workspaceId: change.workspaceId });
  if (confirmsFeedChange(before, latest, change)) return latest;
}
