import { describe, expect, it } from 'vitest';
import { teamFeedKey, type ObservedCodexNativeQueueStatus, type TeamQueuedGoal } from '@extalia/platform';
import { feedKeyDigest, feedSourceKey, matchingFeedRow, validSavedSourceFeeds, type SavedSourceFeed } from '../src/observeTeamFeeds.js';

const source = { sourceId: 'codex', sessionId: 'session', threadId: 'thread' } as const;
const routeKey = 'a'.repeat(64);
const feed: SavedSourceFeed = { source, routeKey, seen: [], matchWaiting: true };
const text = 'Compare the two drafts';
const row: TeamQueuedGoal = { id: 'waiting', goal: text, supervisor: { id: 'codex', model: 'primary' },
  workers: [{ id: 'claude-code', model: 'worker' }] };
const prompt = { id: 'pending', nonTextItems: 0, text };
const status: ObservedCodexNativeQueueStatus = { state: 'ready', sessionId: source.sessionId, threadId: source.threadId,
  goal: null, items: [prompt] };
const link = { ...source, itemId: prompt.id };
const candidate = { source: link, key: teamFeedKey(link)!, goal: text };

describe('automatic links to waiting tasks', () => {
  it('requires a unique independent row, the same grants and an explicit opt-in', () => {
    expect(matchingFeedRow([row], row, feed, candidate, status)).toBe(row);
    const bound = { ...row, conversationKeys: { [row.id]: feedKeyDigest(feedSourceKey(source)) } };
    expect(matchingFeedRow([row], bound, feed, candidate, status)).toBe(row);
    bound.conversationKeys[row.id] = feedKeyDigest(feedSourceKey({ ...source, threadId: 'another' }));
    expect(matchingFeedRow([row], bound, feed, candidate, status)).toBeUndefined();
    expect(matchingFeedRow([row], row, { ...feed, matchWaiting: undefined }, candidate, status)).toBeUndefined();
    expect(matchingFeedRow([row], row, { ...feed, goalsOnly: true }, candidate, status)).toBeUndefined();
    expect(matchingFeedRow([row], { ...row, workers: [...row.workers, row.supervisor] }, feed, candidate, status)).toBeUndefined();
    expect(matchingFeedRow([row], { ...row, workers: [] }, feed, candidate, status)).toBeUndefined();
    const linked = { ...row, id: 'other', source: { ...link, itemId: 'other' } };
    expect(matchingFeedRow([linked], row, feed, candidate, status)).toBeUndefined();
    expect(matchingFeedRow([row, linked], row, feed, candidate, status)).toBeUndefined();
    expect(matchingFeedRow([row], row, feed, { ...candidate, key: 'wrong' }, status)).toBeUndefined();
  });

  it('counts rich and whitespace lookalikes even though they cannot be linked', () => {
    for (const other of [{ ...prompt, id: 'other' }, { ...prompt, id: 'other', nonTextItems: 1, text: ' ' + text }]) {
      expect(matchingFeedRow([row], row, feed, candidate, { ...status, items: [prompt, other] })).toBeUndefined();
      expect(matchingFeedRow([row], row, feed, candidate, { ...status, items: [{ ...other, id: prompt.id, nonTextItems: 1 }] })).toBeUndefined();
    }
  });

  it('does not choose between a goal and a prompt unless following goals alone', () => {
    const goal = { objective: text, status: 'active' as const, codexCreatedAt: 1_700_000_910 };
    const target = { ...source, codexCreatedAt: goal.codexCreatedAt };
    const active = { source: target, key: teamFeedKey(target)!, goal: text };
    const both = { ...status, goal };
    for (const item of [active, candidate]) expect(matchingFeedRow([row], row, feed, item, both)).toBeUndefined();
    const only = { ...feed, goalsOnly: true as const };
    expect(matchingFeedRow([row], row, only, active, both)).toBe(row);
    expect(matchingFeedRow([row], row, only, active, { ...both, goal: { ...goal, status: 'paused' } })).toBeUndefined();
    expect(matchingFeedRow([row], row, only, active, { ...both, goal: { ...goal, objective: text + ' ' } })).toBeUndefined();
  });

  it('accepts either feed mode and rejects malformed stored options', () => {
    for (const mode of [{}, { goalsOnly: true }, { mirror: true }])
      expect(validSavedSourceFeeds([{ ...feed, ...mode }], routeKey)).toBe(true);
    for (const invalid of [{ matchWaiting: false }, { matchWaiting: 1 }, { extra: true }, { goalsOnly: true, mirror: true }])
      expect(validSavedSourceFeeds([{ ...feed, ...invalid }], routeKey)).toBe(false);
  });
});
