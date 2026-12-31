import { MAX_TEAM_QUEUED_GOALS, type ObservedCodexNativeQueueStatus, type ObserveTeamSnapshot, type TeamQueuedGoal } from '@extalia/platform';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { buildTeamSourceInbox, currentSourceInboxSelection, TeamSourceInbox, TeamSourceInboxReview } from '../src/observe/TeamSourceInbox';

const supervisor = { id: 'lead', model: 'lead-model' };
const worker = { id: 'worker', model: 'worker-model' };
const snapshot: ObserveTeamSnapshot = {
  workspaceId: 'workspace-one', routeKey: 'route-one', revision: 7, sourceLinks: true, sourceInbox: true,
  supervisor, workers: [worker], runs: [], queue: [], runtimes: [
    { id: supervisor.id, name: 'Lead Agent', models: [supervisor.model] },
    { id: worker.id, name: 'Review Agent', models: [worker.model] },
  ],
};
const first = { id: 'message-one', text: 'Check deployment readiness', nonTextItems: 0 };
const second = { id: 'message-two', text: 'Review the rollback steps', nonTextItems: 0 };
const goal = { status: 'active' as const, objective: 'Review the deployment plan', codexCreatedAt: 1 };
const status: ObservedCodexNativeQueueStatus = { sessionId: 'observed-one', threadId: 'thread-one', state: 'ready', goal, items: [first, second] };

function render(patch: Partial<ComponentProps<typeof TeamSourceInbox>> = {}) {
  return renderToStaticMarkup(createElement(TeamSourceInbox, { t: MESSAGES.en, snapshot, sourceId: 'codex', status,
    disabled: false, onImport: vi.fn(), ...patch }));
}

function queuedRows(count: number): TeamQueuedGoal[] {
  return Array.from({ length: count }, (_, index) => ({ id: `queued-${index}`, goal: 'Independent Team goal', supervisor, workers: [worker] }));
}

it('renders a collapsed inbox with the source count, distinct kinds and no selected or sent items', () => {
  const onImport = vi.fn();
  const copy = MESSAGES.en.observeTeam;
  const html = render({ onImport });
  expect(html).toContain('<details class="observe-team-section team-source-inbox"><summary');
  expect(html).toContain(copy.sourceInboxHeading('Codex'));
  expect(html).toContain(copy.sourceInboxAvailable(3));
  expect(html).toContain(copy.sourceInboxGoal);
  expect(html).toContain(copy.sourceInboxPrompt);
  expect(html).toContain(copy.sourceInboxSelection(0, MAX_TEAM_QUEUED_GOALS));
  expect(html).toMatch(/disabled="">Review selected items<\/button>/);
  expect(html.match(/type="checkbox"/g)).toHaveLength(3);
  expect(html).not.toMatch(/<input\b[^>]*\bchecked\b/);
  expect(html).not.toContain(copy.sourceInboxConfirm);
  expect(onImport).not.toHaveBeenCalled();
  expect(render({ t: MESSAGES.id })).toContain(MESSAGES.id.observeTeam.sourceInboxHeading('Codex'));
});

it('renders only currently eligible source items, without leaking text after privacy or access changes', () => {
  const inbox = buildTeamSourceInbox(snapshot, 'codex', status)!;
  const [goalEntry, firstEntry] = inbox.candidates;
  const linked: ObserveTeamSnapshot = { ...snapshot, queue: [{ ...queuedRows(1)[0]!, source: firstEntry!.source, goal: firstEntry!.goal }],
    runs: [{ id: 'active-run', source: goalEntry!.source, goal: goalEntry!.goal, status: 'paused', steps: [] }] };
  const html = render({ snapshot: linked });
  expect(html).toContain(second.text);
  expect(html).not.toContain(first.text);
  expect(html).not.toContain(goal.objective);
  for (const patch of [
    { status: { ...status, state: 'private' as const } },
    { status: { ...status, state: 'unavailable' as const } },
    { status: { ...status, goal: undefined, items: [] } },
    { snapshot: { ...snapshot, sourceLinks: undefined } },
  ]) expect(render(patch)).toBe('');
});

it('limits selection to available capacity and disables the inbox during conflicting actions', () => {
  const full = { ...snapshot, queue: queuedRows(MAX_TEAM_QUEUED_GOALS) };
  const html = render({ snapshot: full });
  expect(html).toContain(MESSAGES.en.observeTeam.sourceInboxSelection(0, 0));
  expect(html.match(/<input\b[^>]*\bdisabled=""/g)).toHaveLength(3);
  expect(render({ disabled: true }).match(/<input\b[^>]*\bdisabled=""/g)).toHaveLength(3);
  const nearFull = buildTeamSourceInbox({ ...snapshot, queue: queuedRows(MAX_TEAM_QUEUED_GOALS - 1) }, 'codex', status)!;
  expect(nearFull.room).toBe(1);
  expect(currentSourceInboxSelection(nearFull, { scope: nearFull.scope, keys: nearFull.candidates.slice(0, 2).map(entry => entry.key) })).toBeUndefined();
});

it('invalidates selections across Team or source scopes and requires a new review when displayed order changes', () => {
  const inbox = buildTeamSourceInbox(snapshot, 'codex', status)!;
  const keys = inbox.candidates.map(entry => entry.key);
  const selection = { scope: inbox.scope, keys: [keys[2]!, keys[1]!], reviewedKeys: [keys[1]!, keys[2]!] };
  const original = currentSourceInboxSelection(inbox, selection);
  expect(original?.selected.map(entry => entry.goal)).toEqual([first.text, second.text]);
  expect(original?.reviewed).toBe(true);
  for (const changed of [
    { ...snapshot, workspaceId: 'workspace-two' }, { ...snapshot, routeKey: 'route-two' }, { ...snapshot, revision: 8 },
    { ...snapshot, workers: [] }, { ...snapshot, supervisor: { ...supervisor, model: 'next-model' } },
  ]) expect(currentSourceInboxSelection(buildTeamSourceInbox(changed, 'codex', status), selection)).toBeUndefined();
  for (const changed of [
    { ...status, sessionId: 'observed-two' }, { ...status, state: 'private' as const },
    { ...status, items: [{ ...first, text: 'A changed objective' }, second] },
  ]) expect(currentSourceInboxSelection(buildTeamSourceInbox(snapshot, 'codex', changed), selection)).toBeUndefined();
  const reordered = currentSourceInboxSelection(buildTeamSourceInbox(snapshot, 'codex', { ...status, items: [second, first] }), selection);
  expect(reordered?.selected.map(entry => entry.goal)).toEqual([second.text, first.text]);
  expect(reordered?.reviewed).toBe(false);
});

it('reviews exact entries in displayed order with the saved recipients and the explicit pause action', () => {
  const inbox = buildTeamSourceInbox(snapshot, 'codex', status)!;
  const [active, queued] = inbox.candidates;
  const copy = MESSAGES.id.observeTeam;
  const onConfirm = vi.fn();
  const html = renderToStaticMarkup(createElement(TeamSourceInboxReview, {
    t: MESSAGES.id, inbox, entries: [active!, queued!], disabled: false, onCancel: vi.fn(), onConfirm,
  }));
  expect(html).toContain(copy.sourceInboxReviewHeading(2));
  expect(html).toContain(copy.sourceInboxConsequence);
  expect(html).toContain(copy.sourceInboxConfirm);
  expect(html).toContain('Lead Agent');
  expect(html).toContain('Review Agent');
  expect(html.indexOf(goal.objective)).toBeLessThan(html.indexOf(first.text));
  expect(html).not.toContain(second.text);
  expect(onConfirm).not.toHaveBeenCalled();
});
