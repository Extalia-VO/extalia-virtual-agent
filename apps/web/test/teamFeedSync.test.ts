import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ObservedCodexNativeQueueStatus, ObserveTeamSnapshot, TeamFeedSource } from '@extalia/platform';
import { MESSAGES } from '../src/i18n';
import { TeamAutoFollow } from '../src/observe/TeamAutoFollow';
import { confirmsFeedChange, feedRequest, saveFeedChange } from '../src/observe/teamFeedSync';

const source: TeamFeedSource = { sourceId: 'codex', sessionId: 'watched', threadId: 'native' };
const status: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', goal: null, items: [] };
const before: ObserveTeamSnapshot = {
  supervisor: { id: 'codex', model: 'supervisor' }, workers: [{ id: 'claude-code', model: 'worker' }],
  workspaceId: 'example-workspace', revision: 1, routeKey: 'test-route', sourceLinks: true, sourceInbox: true,
  queue: [], queuePaused: false, sourceFeeds: [], runs: [], runtimes: [],
};
const after = { ...before, revision: 2, sourceFeeds: [{ source }] };
const start = { action: 'startSourceFeed' as const, workspaceId: before.workspaceId!, revision: 1, routeKey: before.routeKey!, source };
const stop = { ...start, action: 'stopSourceFeed' as const, revision: 2 };
const goalOnlySource = {
  ...status, queueUnavailable: true, goal: { objective: 'Verify the report', status: 'active', codexCreatedAt: 123 },
} satisfies ObservedCodexNativeQueueStatus;
const goalMode = { ...before, sourceGoalFeed: true as const, sourceFeedMirror: true as const };
const followGoals = { ...start, goalsOnly: true as const };
const followingGoals = { ...goalMode, revision: 2, sourceFeeds: [{ source, goalsOnly: true as const }] };

describe('following one native session from Team', () => {
  it('starts with a matching complete source and a supported host only, including an empty inbox', () => {
    expect(feedRequest(before, 'startSourceFeed', source, 'codex', status)).toEqual(start);
    for (const patch of [{ goal: undefined }, { truncated: true }, { queueUnavailable: true }, { threadId: 'other' }, { sessionId: 'other' }]) {
      expect(feedRequest(before, 'startSourceFeed', source, 'codex', { ...status, ...patch })).toBeUndefined();
    }
    for (const patch of [{ sourceFeeds: undefined }, { sourceInbox: undefined }, { supervisor: null }, { routeKey: undefined }]) {
      expect(feedRequest({ ...before, ...patch }, 'startSourceFeed', source, 'codex', status)).toBeUndefined();
    }
    expect(feedRequest(before, 'startSourceFeed', source, 'antigravity', status)).toBeUndefined();
    expect(feedRequest(after, 'startSourceFeed', source, 'codex', status)).toBeUndefined();
    expect(feedRequest(before, 'stopSourceFeed', source)).toBeUndefined();
    expect(feedRequest(after, 'stopSourceFeed', source)).toEqual(stop);
  });

  it('allows an independent goal follow when the prompt queue is unavailable', () => {
    expect(feedRequest(goalMode, 'startSourceFeed', source, 'codex', goalOnlySource)).toBeUndefined();
    expect(feedRequest(goalMode, 'startSourceFeed', source, 'codex', goalOnlySource, undefined, true)).toEqual(followGoals);
    expect(feedRequest(before, 'startSourceFeed', source, 'codex', goalOnlySource, undefined, true)).toBeUndefined();
    expect(feedRequest(goalMode, 'startSourceFeed', source, 'codex', goalOnlySource, true, true)).toBeUndefined();
    expect(feedRequest(goalMode, 'startSourceFeed', source, 'codex', { ...goalOnlySource, goal: undefined }, undefined, true))
      .toBeUndefined();
    expect(feedRequest(goalMode, 'startSourceFeed', source, 'codex', { ...goalOnlySource, state: 'private' }, undefined, true))
      .toBeUndefined();
    expect(feedRequest(followingGoals, 'startSourceFeed', source, 'codex', status, undefined, true)).toBeUndefined();
    expect(feedRequest(followingGoals, 'startSourceFeed', source, 'codex', status)).toBeUndefined();
    expect(feedRequest(followingGoals, 'setSourceFeedMirror', source, 'codex', status, true)).toBeUndefined();
    expect(feedRequest(followingGoals, 'stopSourceFeed', source)).toEqual(stop);
  });

  it('reconciles an interrupted goal-only opt-in only if the saved mode matches', async () => {
    for (const result of [followingGoals, { ...followingGoals, sourceFeeds: [{ source }] },
      { ...followingGoals, sourceGoalFeed: undefined }]) {
      const rpc = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(result);
      expect(await saveFeedChange(rpc, goalMode, followGoals)).toBe(result === followingGoals ? result : undefined);
      expect(rpc.mock.calls).toEqual([[followGoals], [{ action: 'read', workspaceId: before.workspaceId }]]);
    }
    expect(confirmsFeedChange(goalMode, followingGoals, start)).toBe(false);
    expect(confirmsFeedChange(followingGoals, { ...goalMode, revision: 3 }, stop)).toBe(true);
    const otherSource = { ...source, threadId: 'another-thread' };
    const from = { ...goalMode, sourceFeeds: [{ source: otherSource, goalsOnly: true as const }] };
    const to = { ...followingGoals, sourceFeeds: [...followingGoals.sourceFeeds, { source: otherSource }] };
    expect(confirmsFeedChange(from, to, followGoals)).toBe(false);
  });

  it('requires exact scope, recipients, follow delta and retained queue to acknowledge a change', () => {
    expect(confirmsFeedChange(before, after, start)).toBe(true);
    expect(confirmsFeedChange(after, { ...before, revision: 3 }, stop)).toBe(true);
    for (const patch of [{ revision: 3 }, { routeKey: 'other' }, { workspaceId: 'other' }, { queuePaused: true },
      { workers: [] }, { sourceFeeds: [{ source: { ...source, threadId: 'another' } }] }, { sourceFeeds: [{ source }, { source }] }]) {
      expect(confirmsFeedChange(before, { ...after, ...patch }, start)).toBe(false);
    }
  });

  it('requires opt-in and a capable host to follow changes to existing Team entries', () => {
    const capable = { ...before, sourceFeedMirror: true as const };
    expect(feedRequest(capable, 'startSourceFeed', source, 'codex', status)).toEqual(start);
    expect(feedRequest(capable, 'startSourceFeed', source, 'codex', status, true)).toEqual({ ...start, mirror: true });
    expect(feedRequest(before, 'startSourceFeed', source, 'codex', status, true)).toBeUndefined();
    expect(feedRequest(capable, 'startSourceFeed', source, 'codex', undefined, true)).toBeUndefined();
    const following = { ...after, sourceFeedMirror: true as const, sourceFeeds: [{ source, mirror: true as const }] };
    expect(feedRequest(following, 'stopSourceFeed', source)).toEqual(stop);
    expect(feedRequest(following, 'stopSourceFeed', source, undefined, undefined, true)).toBeUndefined();
  });

  it('allows an existing follow to enable mirroring with a complete selected source and disable it offline', () => {
    const followed = { ...after, sourceFeedMirror: true as const, sourceFeeds: [{ source, full: true as const }] };
    const mirrored = { ...followed, revision: 3, sourceFeeds: [{ source, full: true as const, mirror: true as const }] };
    const request = { ...stop, action: 'setSourceFeedMirror' as const, mirror: true };
    expect(feedRequest(followed, 'setSourceFeedMirror', source, 'codex', status, true)).toEqual(request);
    expect(feedRequest(followed, 'setSourceFeedMirror', source, 'claude-code', status, true)).toBeUndefined();
    expect(feedRequest(followed, 'setSourceFeedMirror', source, 'codex', { ...status, queueUnavailable: true }, true)).toBeUndefined();
    expect(feedRequest(followed, 'setSourceFeedMirror', source, 'codex', undefined, true)).toBeUndefined();
    expect(feedRequest(after, 'setSourceFeedMirror', source, 'codex', status, true)).toBeUndefined();
    expect(feedRequest(before, 'setSourceFeedMirror', source, 'codex', status, true)).toBeUndefined();
    expect(feedRequest(followed, 'setSourceFeedMirror', source, undefined, undefined, false)).toBeUndefined();
    expect(feedRequest(followed, 'setSourceFeedMirror', source, 'codex', status)).toBeUndefined();
    expect(feedRequest(mirrored, 'setSourceFeedMirror', source, 'codex', status, true)).toBeUndefined();
    expect(feedRequest(mirrored, 'setSourceFeedMirror', source, undefined, undefined, false))
      .toEqual({ ...request, revision: 3, mirror: false });
    expect(feedRequest({ ...before, sourceFeedMirror: true }, 'startSourceFeed', source, 'codex', status, false)).toBeUndefined();
  });

  it('only accepts a mode change receipt when the existing follow and its full history are preserved', async () => {
    const other = { ...source, threadId: 'other-thread', sessionId: 'other-session' };
    const second = { source: other, mirror: true as const };
    const followed = { ...after, sourceFeedMirror: true as const, sourceFeeds: [{ source, full: true as const }, second] };
    const enabled = { ...followed, revision: 3, sourceFeeds: [{ source, full: true as const, mirror: true as const }, second] };
    const disabled = { ...followed, revision: 4 };
    const enable = { ...stop, action: 'setSourceFeedMirror' as const, mirror: true };
    const disable = { ...enable, revision: 3, mirror: false };
    expect(confirmsFeedChange(followed, enabled, enable)).toBe(true);
    expect(confirmsFeedChange(enabled, disabled, disable)).toBe(true);
    expect(confirmsFeedChange(enabled, { ...disabled, sourceFeeds: [second] }, disable)).toBe(false);
    expect(confirmsFeedChange(enabled, { ...disabled, sourceFeeds: [{ source }, second] }, disable)).toBe(false);
    expect(confirmsFeedChange(enabled, { ...disabled, sourceFeeds: [followed.sourceFeeds[0]!, { source: other }] }, disable)).toBe(false);
    expect(confirmsFeedChange(enabled, { ...enabled, revision: 4 }, disable)).toBe(false);
    expect(confirmsFeedChange(followed, { ...followed, revision: 3 }, enable)).toBe(false);
    const rpc = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(disabled);
    expect(await saveFeedChange(rpc, enabled, disable)).toEqual(disabled);
    expect(rpc.mock.calls).toEqual([[disable], [{ action: 'read', workspaceId: before.workspaceId }]]);
  });

  it('acknowledges the selected mirror mode and preserves the consent of other followed conversations', async () => {
    const other = { ...source, threadId: 'other-thread', sessionId: 'other-session' };
    const idle = { ...before, sourceFeedMirror: true as const, sourceFeeds: [{ source: other, mirror: true as const }] };
    const request = { ...start, mirror: true as const };
    const following = { ...idle, revision: 2, sourceFeeds: [...idle.sourceFeeds, { source, mirror: true as const }] };
    expect(confirmsFeedChange(idle, following, request)).toBe(true);
    expect(confirmsFeedChange(idle, following, start)).toBe(false);
    expect(confirmsFeedChange(idle, { ...following, sourceFeedMirror: undefined }, request)).toBe(false);
    expect(confirmsFeedChange(idle, { ...following, sourceFeeds: [{ source: other }, ...following.sourceFeeds.slice(1)] }, request)).toBe(false);
    expect(confirmsFeedChange(following, { ...idle, revision: 3 }, stop)).toBe(true);
    const partial = { ...following, sourceFeeds: [...idle.sourceFeeds, { source }] };
    expect(confirmsFeedChange(idle, partial, request)).toBe(false);
    const rpc = vi.fn().mockResolvedValueOnce(partial).mockResolvedValueOnce(following);
    expect(await saveFeedChange(rpc, idle, request)).toEqual(following);
    expect(rpc.mock.calls).toEqual([[request], [{ action: 'read', workspaceId: before.workspaceId }]]);
  });

  it('requires activation to leave linked waiting text and retained recipients unchanged', () => {
    const slot = { id: 'waiting', goal: 'Review the plan', supervisor: before.supervisor!, workers: before.workers,
      source: { ...source, itemId: 'pending' } };
    const idle = { ...before, sourceFeedMirror: true as const, queue: [slot], queuePaused: true };
    const request = { ...start, mirror: true as const };
    const following = { ...idle, revision: 2, sourceFeeds: [{ source, mirror: true as const }] };
    expect(confirmsFeedChange(idle, following, request)).toBe(true);
    for (const edit of [{ goal: 'Different task' }, { workers: [] }, { source: { ...slot.source, itemId: 'different-item' } }]) {
      expect(confirmsFeedChange(idle, { ...following, queue: [{ ...slot, ...edit }] }, request)).toBe(false);
    }
  });

  it('reads once when start or stop loses its response without replaying either command', async () => {
    for (const [from, request, to] of [[before, start, after], [after, stop, { ...before, revision: 3 }]] as const) {
      const rpc = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(to);
      expect(await saveFeedChange(rpc, from, request)).toEqual(to);
      expect(rpc.mock.calls).toEqual([[request], [{ action: 'read', workspaceId: before.workspaceId }]]);
    }
  });

  it('shows a review first and keeps an offline stop available without exposing private thread IDs', () => {
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const render = (snapshot: ObserveTeamSnapshot, current?: ObservedCodexNativeQueueStatus) =>
        renderToStaticMarkup(createElement(TeamAutoFollow, { t, snapshot, status: current, sourceId: 'codex', disabled: false,
          editing: false, onChange: async () => true }));
      const initial = render(before, status);
      expect(initial).toContain(t.observeTeam.feedStart);
      expect(initial).not.toContain(t.observeTeam.feedConfirm);
      expect(render({ ...before, sourceFeeds: undefined }, status)).toBe('');
      const offline = render(after);
      expect(offline).toContain(t.observeTeam.feedStop);
      expect(offline).not.toContain(source.threadId);
      expect(offline).not.toContain(source.sessionId);
      expect(render({ ...after, sourceFeeds: [{ source, full: true }] })).toContain(t.observeTeam.feedFull);
      const mirror = render({ ...after, sourceFeedMirror: true, sourceFeeds: [{ source, mirror: true }] });
      expect(mirror).toContain(t.observeTeam.feedMirroring);
      expect(mirror).toContain(t.observeTeam.feedStop);
      expect(offline).not.toContain(t.observeTeam.feedMirroring);
      const followed = { ...after, sourceFeedMirror: true as const };
      expect(render(followed, status)).toContain(t.observeTeam.feedMirrorTurnOn);
      expect(render(followed, status)).not.toContain(t.observeTeam.feedMirrorConfirm);
      expect(render(followed)).not.toContain(t.observeTeam.feedMirrorTurnOn);
      expect(render(after, status)).not.toContain(t.observeTeam.feedMirrorTurnOn);
      expect(mirror).toContain(t.observeTeam.feedMirrorTurnOff);
    }
  });

  it.each(['en', 'id'] as const)('offers and identifies the goals-only mode in %s', language => {
    const t = MESSAGES[language];
    const render = (snapshot: ObserveTeamSnapshot, current?: ObservedCodexNativeQueueStatus) =>
      renderToStaticMarkup(createElement(TeamAutoFollow, { t, snapshot, status: current, sourceId: 'codex', disabled: false,
        editing: false, onChange: async () => true }));
    const ready = render(goalMode, status);
    expect(ready).toContain(t.observeTeam.feedStart);
    expect(ready).toContain(t.observeTeam.feedGoalsStart);
    expect(ready).not.toContain(t.observeTeam.feedGoalsConfirm);
    const partial = render(goalMode, goalOnlySource);
    expect(partial).toContain(t.observeTeam.feedGoalsQueueUnavailable);
    expect(partial).toContain(t.observeTeam.feedGoalsStart);
    expect(partial).not.toContain(t.observeTeam.feedStart);
    expect(render(before, goalOnlySource)).not.toContain(t.observeTeam.feedGoalsStart);
    const enrolled = render(followingGoals, status);
    expect(enrolled).toContain(t.observeTeam.feedGoalsFollowing);
    expect(enrolled).toContain(t.observeTeam.feedStop);
    expect(enrolled).not.toContain(t.observeTeam.feedMirrorTurnOn);
    expect(enrolled).not.toContain(t.observeTeam.feedMirrorTurnOff);
    expect(render(followingGoals)).toContain(t.observeTeam.feedStop);
  });

  it('requires opt-in and a capable host to link exact waiting matches across regular, mirrored and goals-only feeds', () => {
    const matchCapable = { ...goalMode, sourceFeedMatching: true as const };
    expect(feedRequest(before, 'startSourceFeed', source, 'codex', status, undefined, undefined, true)).toBeUndefined();
    expect(feedRequest(matchCapable, 'startSourceFeed', source, 'codex', status, undefined, undefined, false)).toBeUndefined();
    expect(feedRequest(matchCapable, 'startSourceFeed', source, 'codex', status, undefined, undefined, true))
      .toEqual({ ...start, matchWaiting: true });
    expect(feedRequest(matchCapable, 'startSourceFeed', source, 'codex', status, true, undefined, true))
      .toEqual({ ...start, mirror: true, matchWaiting: true });
    expect(feedRequest(matchCapable, 'startSourceFeed', source, 'codex', goalOnlySource, undefined, true, true))
      .toEqual({ ...followGoals, matchWaiting: true });

    const followedGoals = { ...matchCapable, revision: 2, sourceFeeds: [{ source, goalsOnly: true as const }] };
    const matchedGoals = { ...followedGoals, revision: 3, sourceFeeds: [{ source, goalsOnly: true as const, matchWaiting: true as const }] };
    const enableGoalsMatch = { ...stop, action: 'setSourceFeedMatching' as const, matchWaiting: true };
    const disableGoalsMatch = { ...enableGoalsMatch, revision: 3, matchWaiting: false };
    expect(feedRequest(followedGoals, 'setSourceFeedMatching', source, 'codex', goalOnlySource, undefined, undefined, true))
      .toEqual(enableGoalsMatch);
    expect(feedRequest(followedGoals, 'setSourceFeedMatching', source, 'codex', { ...goalOnlySource, goal: undefined },
      undefined, undefined, true)).toBeUndefined();
    expect(feedRequest(matchedGoals, 'setSourceFeedMatching', source, undefined, undefined, undefined, undefined, false))
      .toEqual(disableGoalsMatch);
    expect(feedRequest(matchedGoals, 'stopSourceFeed', source, undefined, undefined, undefined, undefined, true)).toBeUndefined();
    expect(feedRequest(matchedGoals, 'setSourceFeedMirror', source, 'codex', status, true)).toBeUndefined();
  });

  it('preserves mirror, full history, goals-only and other feeds when toggling exact-match linking', async () => {
    const other = { ...source, threadId: 'other-thread', sessionId: 'other-session' };
    const peer = { source: other, mirror: true as const, matchWaiting: true as const };
    const base = { ...before, sourceFeedMirror: true as const, sourceGoalFeed: true as const, sourceFeedMatching: true as const };
    const mirrored = { ...base, revision: 2, sourceFeeds: [{ source, full: true as const, mirror: true as const }, peer] };
    const enabled = { ...mirrored, revision: 3, sourceFeeds: [{ source, full: true as const, mirror: true as const, matchWaiting: true as const }, peer] };
    const mirrorOff = { ...enabled, revision: 4, sourceFeeds: [{ source, full: true as const, matchWaiting: true as const }, peer] };
    const enableMatch = { ...stop, action: 'setSourceFeedMatching' as const, matchWaiting: true };
    const disableMirror = { ...stop, action: 'setSourceFeedMirror' as const, revision: 3, mirror: false };

    expect(confirmsFeedChange(mirrored, enabled, enableMatch)).toBe(true);
    expect(confirmsFeedChange(mirrored, { ...enabled, sourceFeedMatching: undefined }, enableMatch)).toBe(false);
    expect(confirmsFeedChange(mirrored, { ...enabled, sourceFeeds: [{ source, full: true as const, matchWaiting: true as const }, peer] }, enableMatch)).toBe(false);
    expect(confirmsFeedChange(mirrored, { ...enabled, sourceFeeds: [enabled.sourceFeeds[0]!, { source: other, mirror: true as const }] }, enableMatch)).toBe(false);
    expect(confirmsFeedChange(enabled, mirrorOff, disableMirror)).toBe(true);
    expect(confirmsFeedChange(enabled, { ...mirrorOff, sourceFeeds: [{ source, full: true as const }, peer] }, disableMirror)).toBe(false);

    const startMatched = { ...start, mirror: true as const, matchWaiting: true as const };
    const started = { ...base, revision: 2, sourceFeeds: [{ source, mirror: true as const, matchWaiting: true as const }] };
    expect(confirmsFeedChange(base, started, startMatched)).toBe(true);
    expect(confirmsFeedChange(base, { ...started, sourceFeeds: [{ source, mirror: true as const }] }, startMatched)).toBe(false);
    expect(confirmsFeedChange(base, { ...started, sourceFeedMatching: undefined }, startMatched)).toBe(false);

    const rpc = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(enabled);
    expect(await saveFeedChange(rpc, mirrored, enableMatch)).toEqual(enabled);
    expect(rpc.mock.calls).toEqual([[enableMatch], [{ action: 'read', workspaceId: before.workspaceId }]]);
  });

  it.each(['en', 'id'] as const)('renders exact-match controls and status for existing and goals-only feeds in %s', language => {
    const t = MESSAGES[language];
    const render = (snapshot: ObserveTeamSnapshot, current?: ObservedCodexNativeQueueStatus) =>
      renderToStaticMarkup(createElement(TeamAutoFollow, { t, snapshot, status: current, sourceId: 'codex', disabled: false,
        editing: false, onChange: async () => true }));
    const matchMode = { ...goalMode, sourceFeedMatching: true as const };
    const enrolled = { ...matchMode, revision: 2, sourceFeeds: [{ source, goalsOnly: true as const }] };
    const matched = { ...enrolled, sourceFeeds: [{ source, goalsOnly: true as const, matchWaiting: true as const }] };
    expect(render(enrolled, goalOnlySource)).toContain(t.observeTeam.feedMatchTurnOn);
    expect(render(enrolled, goalOnlySource)).not.toContain(t.observeTeam.feedMatchConfirm);
    expect(render(matched)).toContain(t.observeTeam.feedMatching);
    expect(render(matched)).toContain(t.observeTeam.feedMatchTurnOff);
    expect(render(matched)).not.toContain(source.threadId);
    expect(render(matched)).not.toContain(source.sessionId);
    expect(render(followingGoals, goalOnlySource)).not.toContain(t.observeTeam.feedMatchTurnOn);
  });
});
