import { createHash } from 'node:crypto';
import { MAX_TEAM_FEED_KEYS, MAX_TEAM_SOURCE_FEEDS, projectTeamFeedMirror, sameTeamRecipients, teamFeedKey, teamFeedSnapshot,
  teamGoalFeedSnapshot, teamPolicyRetainsGoal, teamQueueGoalLink, teamSourceText, validTeamFeedSource, validTeamHandoffText,
  type ObservedCodexNativeGoal, type ObservedCodexNativeQueueStatus, type TeamFeedSource, type TeamPolicy, type TeamQueuedGoal, type TeamSourceLink } from '@extalia/platform';

export interface SavedSourceFeed {
  source: TeamFeedSource;
  routeKey: string;
  seen: string[];
  mirror?: true;
  goalsOnly?: true;
  matchWaiting?: true;
}

export function feedSourceKey({ sourceId, sessionId, threadId }: TeamFeedSource): string {
  return JSON.stringify([sourceId, sessionId, threadId]);
}

export function feedGoalLink({ sourceId, sessionId, threadId }: TeamFeedSource, goal?: ObservedCodexNativeGoal | null): TeamSourceLink {
  const { instanceId, codexCreatedAt } = goal ?? {};
  return { sourceId, sessionId, threadId, ...(instanceId !== undefined ? { goalId: instanceId } : {}),
    ...(codexCreatedAt !== undefined ? { codexCreatedAt } : {}) };
}

export function waitingFeedGoalKey(source: TeamFeedSource, goal?: ObservedCodexNativeGoal | null): string | undefined {
  if (goal && (goal.status === 'paused' || goal.status === 'usageLimited' || goal.status === 'budgetLimited'))
    return teamFeedKey(feedGoalLink(source, goal));
}

export function feedKeyDigest(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function validSavedSourceFeeds(feeds: unknown, routeKey: string): feeds is SavedSourceFeed[] {
  if (!Array.isArray(feeds) || !feeds.length || feeds.length > MAX_TEAM_SOURCE_FEEDS) return false;
  const sources = new Set<string>();
  for (const feed of feeds) {
    if (!feed || typeof feed !== 'object' || Array.isArray(feed)
      || Object.keys(feed).some(key => !['source', 'routeKey', 'seen', 'mirror', 'goalsOnly', 'matchWaiting'].includes(key))
      || ('goalsOnly' in feed && 'mirror' in feed)
      || ('matchWaiting' in feed && feed.matchWaiting !== true)
      || ('goalsOnly' in feed && feed.goalsOnly !== true)
      || ('mirror' in feed && feed.mirror !== true)
      || feed.routeKey !== routeKey || !validTeamFeedSource(feed.source) || !Array.isArray(feed.seen) || feed.seen.length > MAX_TEAM_FEED_KEYS
      || feed.seen.some((key: unknown) => typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
      || new Set(feed.seen).size !== feed.seen.length) return false;
    const source = feedSourceKey(feed.source);
    if (sources.has(source)) return false;
    sources.add(source);
  }
  return true;
}

export function rememberFeedLinks(feeds: SavedSourceFeed[], links: readonly (TeamSourceLink | undefined)[]): SavedSourceFeed[] {
  const additions = new Map<string, string[]>();
  const goalsOnly = new Set(feeds.filter(feed => feed.goalsOnly).map(feed => feedSourceKey(feed.source)));
  for (const link of links) {
    const key = link && teamFeedKey(link);
    if (!key) continue;
    const source = feedSourceKey(link);
    if (link.itemId !== undefined && goalsOnly.has(source)) continue;
    const keys = additions.get(source) ?? [];
    keys.push(feedKeyDigest(key));
    additions.set(source, keys);
  }
  return feeds.map(feed => {
    const keys = additions.get(feedSourceKey(feed.source));
    if (!keys?.length || feed.seen.length === MAX_TEAM_FEED_KEYS) return feed;
    const seen = [...new Set([...feed.seen, ...keys])].slice(0, MAX_TEAM_FEED_KEYS);
    return seen.length === feed.seen.length ? feed : { ...feed, seen };
  });
}

export function feedSnapshot(feed: Pick<SavedSourceFeed, 'source' | 'goalsOnly'>, status?: ObservedCodexNativeQueueStatus) {
  return feed.goalsOnly ? teamGoalFeedSnapshot(feed.source, status) : teamFeedSnapshot(feed.source, status);
}

/** A goals-only subscription may update exactly the waiting slot whose verified
 * native identity still matches. Never project, move or require a prompt row. */
export function projectFeedRows(queue: TeamQueuedGoal[], policy: TeamPolicy, feed: SavedSourceFeed,
  status?: ObservedCodexNativeQueueStatus) {
  if (feed.mirror) return projectTeamFeedMirror(queue, policy, feed.source, status);
  if (!feed.goalsOnly) return;
  const goal = teamGoalFeedSnapshot(feed.source, status)?.candidates[0];
  if (!goal) return;
  const rows = queue.filter(row => row.source && teamFeedKey(row.source) === goal.key);
  const item = rows[0];
  if (rows.length !== 1 || !item || !teamPolicyRetainsGoal(policy, item)) return;
  return item.goal === goal.goal ? queue : queue.map(row => row === item ? { ...row, goal: goal.goal } : row);
}

type FeedSnapshot = NonNullable<ReturnType<typeof teamFeedSnapshot>>;

/** The caller admits candidates from a complete feed snapshot, then repeats
 * this decision on a fresh read. Normalized text alone cannot establish a link. */
export function matchingFeedRow(queue: readonly TeamQueuedGoal[],
  policy: TeamPolicy & { conversationKeys?: Record<string, string> }, feed: SavedSourceFeed,
  { key, source, goal }: FeedSnapshot['candidates'][number], status?: ObservedCodexNativeQueueStatus): TeamQueuedGoal | undefined {
  if (!feed.matchWaiting || !status || !validTeamHandoffText(goal) || feedSourceKey(source) !== feedSourceKey(feed.source)
    || teamFeedKey(source) !== key || teamSourceText(source, status) !== goal) return;
  const rows = queue.filter(row => row.goal === goal);
  const row = rows[0];
  if (!row || rows.length !== 1 || row.source !== undefined || !sameTeamRecipients(policy, row)) return;

  // Identical text in another conversation is not a grant to link its prompt.
  const origin = policy.conversationKeys?.[row.id];
  if (origin && origin !== feedKeyDigest(feedSourceKey(source))) return;

  // Include ineligible lookalikes (e.g. attachments) when checking ambiguity.
  // A goals-only subscription has no authority over the prompt queue.
  if (!feed.goalsOnly) {
    const prompts = status.items.filter(item => item.text.trim() === goal);
    if (source.itemId !== undefined) {
      if (status.goal?.objective.trim() === goal || prompts.length !== 1 || prompts[0]?.id !== source.itemId
        || prompts[0].text !== goal) return;
      return row;
    }
    if (prompts.length) return;
  }
  if (source.itemId !== undefined) return;
  const target = teamQueueGoalLink(row, source.sourceId, status);
  if (target?.kind === 'link' && target.status === 'active' && teamFeedKey(target.source) === key) return row;
}

export function sameFeedSnapshot(before: FeedSnapshot, after: FeedSnapshot | undefined): boolean {
  return !!after && before.keys.length === after.keys.length && before.candidates.length === after.candidates.length
    && before.keys.every((key, index) => key === after.keys[index])
    && before.candidates.every(({ key, goal }, index) => key === after.candidates[index]?.key && goal === after.candidates[index]?.goal);
}
