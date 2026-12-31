import {
  teamPromptSyncPlan, type ObservedCodexNativeQueueStatus, type ObserveTeamSnapshot, type TeamQueuedGoal,
} from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { ObserveTeamView, type ObserveTeamViewProps } from '../src/observe/ObserveTeam';
import { ObserveTeamGoalQueue } from '../src/observe/ObserveTeamGoalQueue';
import {
  promptSyncAwaitingSourceRead, recoveredTeamPromptLink, reviewableTeamPromptSync, TeamPromptSync, TeamPromptSyncPreview, verifiedPromptSyncReceipt,
} from '../src/observe/TeamPromptSync';

const workspaceId = 'workspace-one';
const supervisor = { id: 'lead', model: 'lead-model' };
const workers = [{ id: 'reviewer', model: 'review-model' }];
const append: TeamQueuedGoal = { id: 'waiting-one', goal: 'Review the rollout checklist', supervisor, workers };
const existing: TeamQueuedGoal = { ...append, id: 'waiting-two', goal: 'Check deployment readiness' };
const unselected: TeamQueuedGoal = { ...append, id: 'waiting-three', goal: 'Review support handover' };
const snapshot: ObserveTeamSnapshot = {
  workspaceId, routeKey: 'route-one', revision: 7, queuePaused: true, queuePromptLink: true, queuePromptAppend: true,
  supervisor, workers, runs: [], queue: [append, existing, unselected], runtimes: [],
};
const source = { sourceId: 'codex' as const, sessionId: 'conversation-one', threadId: 'thread-one' };
const status: ObservedCodexNativeQueueStatus = {
  state: 'ready', sessionId: source.sessionId, threadId: source.threadId, writeEnabled: true, addEnabled: true,
  revision: 'a'.repeat(64), goal: null, items: [{ id: 'existing-item', text: existing.goal, nonTextItems: 0 }],
};
const plan = teamPromptSyncPlan(snapshot, 'codex', status, [existing.id, append.id])!;
const claudeSource = { ...source, sourceId: 'claude-code' as const };
const claudeStatus: ObservedCodexNativeQueueStatus = {
  state: 'ready', sessionId: claudeSource.sessionId, threadId: claudeSource.threadId, goal: null,
  items: status.items, claudeHandoff: { revision: 'c'.repeat(64) },
};
const claudeTeam: ObserveTeamSnapshot = { ...snapshot, queuePromptAppend: undefined, queueClaudeMoveSync: true };
const claudePlan = teamPromptSyncPlan(claudeTeam, 'claude-code', claudeStatus, [unselected.id, existing.id, append.id])!;
const claudeLinked = { ...existing, source: { ...claudeSource, itemId: 'existing-item' } };

it('renders a localized collapsed disclosure with unchecked, distinctly labeled choices and no confirm action', () => {
  const onSync = vi.fn();
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    const html = renderToStaticMarkup(createElement(TeamPromptSync, { t, snapshot, status,
      model: reviewableTeamPromptSync(snapshot, 'codex', status)!, disabled: false, onSync, reviewing: false, onReview: vi.fn() }));
    expect(html).toMatch(/<details class="observe-team-import team-prompt-sync"><summary>/);
    expect(html).toContain(t.observeTeam.queuePromptSyncHeading);
    expect(html).toContain(t.observeTeam.queuePromptSyncAppend);
    expect(html).toContain(t.observeTeam.queuePromptSyncLink);
    expect(html.match(/type="checkbox"/g)).toHaveLength(3);
    expect(html).not.toMatch(/<input\b[^>]*\bchecked\b/);
    expect(html).toContain(`disabled="">${t.observeTeam.queuePromptSyncReview}</button>`);
    expect(html).not.toContain(t.observeTeam.queuePromptSyncConfirm);
  }
  expect(onSync).not.toHaveBeenCalled();
});

it('renders a single Team queue disclosure for the open conversation even without append support', () => {
  const { observeTeam: copy } = MESSAGES.en;
  const onSyncPrompts = vi.fn(), noop = () => {};
  const view: ObserveTeamViewProps = {
    t: MESSAGES.en, snapshot: { ...snapshot, queuePromptAppend: undefined },
    draft: { supervisor, workers }, sourceSnapshot: { ...status, writeEnabled: undefined, addEnabled: undefined },
    inboxSourceId: 'claude-code', goal: '', expandedIds: new Set(), loading: false, refreshing: false,
    saving: false, starting: false, stopping: false, changingGoal: false,
    error: null, notice: null, supported: true, hasWorkspace: true, onRefresh: noop,
    onSupervisorChange: noop, onDefaultForObserveChange: noop, onToggleWorkerModel: noop, onSwapRoles: noop,
    onToggleExpand: noop, onRemoveStale: noop, onSavePolicy: noop, onGoalChange: noop, onStart: noop,
    onStop: noop, onChangeGoal: vi.fn(), onQueueChange: vi.fn(), onSyncPrompts,
  };
  const html = renderToStaticMarkup(createElement(ObserveTeamView, view));
  expect(html.match(new RegExp(copy.queuePromptSyncHeading, 'g'))).toHaveLength(1);
  expect(html).toContain(copy.queuePromptSyncLink);
  expect(html).not.toContain(copy.queuePromptSyncAppend);
  for (const patch of [
    { inboxSourceId: undefined },
    { snapshot: { ...snapshot, queuePaused: false } },
    { draft: { supervisor, workers: [] } },
    { discoveryFailed: true },
    { sourceSnapshot: { ...status, state: 'private' as const } },
  ]) {
    expect(renderToStaticMarkup(createElement(ObserveTeamView, { ...view, ...patch }))).not.toContain(copy.queuePromptSyncHeading);
  }
  const linkedTeam = { ...snapshot, queue: [{ ...append, source: { ...source, itemId: 'appended-item' } }] };
  const waitingForSource = renderToStaticMarkup(createElement(ObserveTeamView, { ...view, snapshot: linkedTeam,
    inboxSourceId: 'codex', sourceSnapshot: status, checkingPromptSync: true }));
  expect(waitingForSource).toContain(copy.queueSourceChecking);
  expect(waitingForSource).not.toMatch(/data-team-source-state="changed"/);
  expect(onSyncPrompts).not.toHaveBeenCalled();
});

it('locks Resume queue during prompt sync review and unlocks it when the review closes', () => {
  const t = MESSAGES.en, onChange = vi.fn();
  const options = {
    t, items: snapshot.queue!, paused: true, policy: snapshot, runtimes: snapshot.runtimes, revision: snapshot.revision,
    disabled: false, onChange, sourceSnapshot: status,
  };
  function resumeButton(reviewing: boolean) {
    const html = renderToStaticMarkup(createElement(ObserveTeamGoalQueue, { ...options, promptSync: {
      snapshot, model: reviewableTeamPromptSync(snapshot, 'codex', status)!, onSync: vi.fn(), reviewing, onReview: vi.fn(),
    } }));
    return html.match(/<button[^>]*class="observe-team-btn observe-team-queue-control"[^>]*>/)?.[0];
  }
  expect(resumeButton(true)).toContain(' disabled=""');
  expect(resumeButton(false)).not.toContain(' disabled=""');
  expect(onChange).not.toHaveBeenCalled();
});

it('waits for a fresh native snapshot before settling newly linked rows', () => {
  const submitted = { status, revision: 11 };
  const progress = { workspaceId, sourceId: 'codex' as const, revision: 10, entries: [] };
  expect(promptSyncAwaitingSourceRead(submitted, status, workspaceId)).toBe(true);
  expect(promptSyncAwaitingSourceRead(submitted, undefined, workspaceId)).toBe(true);
  expect(promptSyncAwaitingSourceRead(submitted, { ...status, teamProgress: progress }, workspaceId)).toBe(true);
  expect(promptSyncAwaitingSourceRead(submitted, { ...status, teamProgress: { ...progress, revision: 11 } }, workspaceId)).toBe(false);
  expect(promptSyncAwaitingSourceRead(submitted, { ...status }, workspaceId)).toBe(false);
  expect(promptSyncAwaitingSourceRead(submitted, { ...status, sessionId: 'different', teamProgress: progress }, workspaceId)).toBe(false);
});

it('shows selected prompts in Team order with their exact text, destination and execution warning', () => {
  const t = MESSAGES.id, copy = t.observeTeam, onConfirm = vi.fn(), onBack = vi.fn(), onCancel = vi.fn();
  const html = renderToStaticMarkup(createElement(TeamPromptSyncPreview, {
    t, title: 'Release review', plan, disabled: false, onBack, onCancel, onConfirm,
  }));
  expect(html).toContain(copy.queueHandoffDestination('Codex'));
  expect(html).toContain(copy.queueHandoffSession('Release review'));
  expect(html).toContain(copy.queuePromptSyncConsequence);
  expect(html).toContain(copy.queuePromptSyncConfirm);
  expect(html).toContain(copy.queuePromptSyncAppend);
  expect(html).toContain(copy.queuePromptSyncLink);
  expect(html.indexOf(append.goal)).toBeLessThan(html.indexOf(existing.goal));
  expect(html).not.toContain(unselected.goal);
  const linkPlan = teamPromptSyncPlan(snapshot, 'codex', status, [existing.id])!;
  expect(renderToStaticMarkup(createElement(TeamPromptSyncPreview, { t, plan: linkPlan, disabled: true, onBack, onCancel, onConfirm })))
    .toContain(`disabled="">${copy.queuePromptSyncConfirmLinks}</button>`);
  expect(onConfirm).not.toHaveBeenCalled();
});

it('distinguishes Claude moves from pending links and reviews each selected effect in both locales', () => {
  const onConfirm = vi.fn(), onBack = vi.fn(), onCancel = vi.fn();
  expect(claudePlan.entries).toEqual([
    { itemId: append.id, goal: append.goal, move: true },
    { itemId: existing.id, goal: existing.goal, nativeId: 'existing-item' },
    { itemId: unselected.id, goal: unselected.goal, move: true },
  ]);
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    const copy = t.observeTeam;
    const html = renderToStaticMarkup(createElement(TeamPromptSyncPreview, {
      t, title: 'Release review', plan: claudePlan, disabled: false, onBack, onCancel, onConfirm,
    }));
    expect(html).toContain(copy.queueHandoffDestination('Claude Code'));
    expect(html).toContain(copy.queueHandoffSession('Release review'));
    expect(html).toContain(claudeSource.threadId);
    expect(html).toContain(copy.queueHandoffModel(copy.queueHandoffSessionModel));
    expect(html).toContain(copy.queuePromptSyncMove);
    expect(html).toContain(copy.queuePromptSyncLink);
    expect(html).toContain(copy.queuePromptSyncMoveCounts(1, 2));
    expect(html).toContain(copy.queuePromptSyncClaudeConsequence);
    expect(html).toContain(copy.queuePromptSyncCancel);
    expect(html).toContain(copy.queuePromptSyncConfirmLinksAndMoves);
    expect(html.indexOf(append.goal)).toBeLessThan(html.indexOf(existing.goal));
    expect(html.indexOf(existing.goal)).toBeLessThan(html.indexOf(unselected.goal));
    const moveOnly = teamPromptSyncPlan(claudeTeam, 'claude-code', claudeStatus, [append.id])!;
    expect(renderToStaticMarkup(createElement(TeamPromptSyncPreview, {
      t, plan: moveOnly, disabled: true, onBack, onCancel, onConfirm,
    }))).toContain(`disabled="">${copy.queuePromptSyncConfirmMoves}</button>`);
  }
  expect(onConfirm).not.toHaveBeenCalled();
});

it('invalidates Claude move selections when the pairing grant disappears or changes', () => {
  const evidence = reviewableTeamPromptSync(claudeTeam, 'claude-code', claudeStatus)!.evidence;
  const unpaired = reviewableTeamPromptSync(claudeTeam, 'claude-code', { ...claudeStatus, claudeHandoff: undefined })!;
  expect(unpaired.plan.entries).toEqual([{ itemId: existing.id, goal: existing.goal, nativeId: 'existing-item' }]);
  expect(unpaired.evidence).not.toBe(evidence);
  expect(reviewableTeamPromptSync(claudeTeam, 'claude-code', { ...claudeStatus, claudeHandoff: { revision: 'd'.repeat(64) } })?.evidence)
    .not.toBe(evidence);
});

it('invalidates selections when Team revision, order, recipients, source identity or source contents change', () => {
  const evidence = reviewableTeamPromptSync(snapshot, 'codex', status)!.evidence;
  for (const changed of [
    { ...snapshot, workspaceId: 'workspace-two' },
    { ...snapshot, routeKey: 'route-two' },
    { ...snapshot, revision: 8 },
    { ...snapshot, queue: [existing, append, unselected] },
    { ...snapshot, workers: [] },
  ]) expect(reviewableTeamPromptSync(changed, 'codex', status)?.evidence).not.toBe(evidence);
  for (const changed of [
    { ...status, sessionId: 'conversation-two' },
    { ...status, threadId: 'thread-two' },
    { ...status, revision: 'b'.repeat(64) },
    { ...status, items: [{ id: 'another-item', text: existing.goal, nonTextItems: 0 }] },
    { ...status, items: [...status.items, { id: 'independent-item', text: 'Unrelated new prompt', nonTextItems: 0 }] },
    { ...status, goal: undefined },
  ]) expect(reviewableTeamPromptSync(snapshot, 'codex', changed)?.evidence).not.toBe(evidence);
  expect(reviewableTeamPromptSync(snapshot, 'codex', { ...status, observedAt: 'later' })?.evidence).toBe(evidence);
  expect(reviewableTeamPromptSync(snapshot, 'codex', undefined)).toBeUndefined();
});

it('verifies confirmed and partial sync receipts against ordered paused Team rows', () => {
  const linkedAppend = { ...append, source: { ...source, itemId: 'new-item' } };
  const linkedExisting = { ...existing, source: { ...source, itemId: 'existing-item' } };
  const receipt = { outcome: 'confirmed' as const, linkedIds: [append.id, existing.id] };
  const next = { ...snapshot, revision: 11, queue: [linkedAppend, linkedExisting, unselected],
    queueReviewIds: [append.id, existing.id], promptSyncReceipt: receipt };
  expect(verifiedPromptSyncReceipt(snapshot, next, plan, workspaceId)).toEqual(receipt);
  const partial = { outcome: 'changed' as const, linkedIds: [append.id] };
  expect(verifiedPromptSyncReceipt(snapshot, { ...next, queue: [linkedAppend, existing, unselected],
    queueReviewIds: [append.id], promptSyncReceipt: partial }, plan, workspaceId)).toEqual(partial);
  const changedBeforeWrite = { outcome: 'changed' as const, linkedIds: [] };
  expect(verifiedPromptSyncReceipt(snapshot, { ...snapshot, promptSyncReceipt: changedBeforeWrite }, plan, workspaceId))
    .toEqual(changedBeforeWrite);
  for (const changed of [
    { ...next, workspaceId: 'workspace-two' },
    { ...next, revision: snapshot.revision },
    { ...next, queuePaused: false },
    { ...next, queue: [linkedExisting, linkedAppend, unselected] },
    { ...next, queue: [linkedAppend, { ...linkedExisting, workers: [] }, unselected] },
    { ...next, queue: [linkedAppend, { ...linkedExisting, source: { ...source, itemId: 'wrong-item' } }, unselected] },
    { ...next, queue: [linkedAppend, linkedExisting, { ...unselected, source: linkedAppend.source }] },
    { ...next, promptSyncReceipt: { ...receipt, linkedIds: [existing.id, append.id] } },
    { ...next, promptSyncReceipt: partial },
  ]) expect(verifiedPromptSyncReceipt(snapshot, changed, plan, workspaceId)).toBeUndefined();
});

it('accepts an uncertain append hold and verifies recovery only if it links the original row in place', () => {
  const queueHandoff = { itemId: append.id, target: plan.append!.target, link: true } as const;
  const promptSyncReceipt = { outcome: 'unknown' as const, linkedIds: [] };
  const held = { ...snapshot, revision: 8, queueHandoff, promptSyncReceipt };
  expect(verifiedPromptSyncReceipt(snapshot, held, plan, workspaceId)).toEqual(promptSyncReceipt);
  expect(verifiedPromptSyncReceipt(snapshot, { ...held, queueHandoff: { ...queueHandoff, link: undefined } },
    plan, workspaceId)).toBeUndefined();
  expect(verifiedPromptSyncReceipt(snapshot, { ...held, queueHandoff: { ...queueHandoff, itemId: existing.id } },
    plan, workspaceId)).toBeUndefined();

  const next = { ...snapshot, revision: 9, queue: [{ ...append, source: { ...source, itemId: 'new-item' } }, existing, unselected],
    handoffReceipt: { itemId: append.id, outcome: 'confirmed', recoveredFrom: 'codex' } } satisfies ObserveTeamSnapshot;
  expect(recoveredTeamPromptLink(held, next, workspaceId)).toBe(true);
  expect(recoveredTeamPromptLink(held, { ...next, queue: [existing, unselected] }, workspaceId)).toBe(false);
  expect(recoveredTeamPromptLink(held, { ...next, queue: [append, existing, unselected] }, workspaceId)).toBe(false);
  expect(recoveredTeamPromptLink({ ...held, queueHandoff: { ...queueHandoff, link: undefined } }, next, workspaceId)).toBe(false);
});

it('verifies both receipt arrays as a single ordered prefix and removes only confirmed Claude moves', () => {
  const receipt = { outcome: 'confirmed' as const, linkedIds: [existing.id], movedIds: [append.id, unselected.id] };
  const next = { ...claudeTeam, revision: 12, queue: [claudeLinked], queueReviewIds: [existing.id], promptSyncReceipt: receipt };
  expect(verifiedPromptSyncReceipt(claudeTeam, next, claudePlan, workspaceId)).toEqual(receipt);
  const movedPrefix = { outcome: 'changed' as const, linkedIds: [], movedIds: [append.id] };
  expect(verifiedPromptSyncReceipt(claudeTeam, { ...next, revision: 9, queue: [existing, unselected], queueReviewIds: undefined,
    promptSyncReceipt: movedPrefix }, claudePlan, workspaceId)).toEqual(movedPrefix);
  for (const changed of [
    { ...next, queueReviewIds: undefined },
    { ...next, queueReviewIds: [existing.id, append.id] },
    { ...next, queue: [existing] },
    { ...next, queue: [claudeLinked, unselected] },
    { ...next, queue: [{ ...claudeLinked, goal: 'Changed prompt' }] },
    { ...next, queue: [{ ...claudeLinked, source: { ...claudeLinked.source, itemId: 'wrong-item' } }] },
    { ...next, promptSyncReceipt: { ...receipt, linkedIds: [append.id], movedIds: [existing.id, unselected.id] } },
    { ...next, promptSyncReceipt: { ...receipt, movedIds: [unselected.id, append.id] } },
    { ...next, promptSyncReceipt: { ...receipt, movedIds: [append.id, append.id] } },
    { ...next, revision: 11 },
    { ...next, queue: [claudeLinked, append], promptSyncReceipt: { ...movedPrefix, linkedIds: [existing.id], movedIds: [unselected.id] } },
  ]) expect(verifiedPromptSyncReceipt(claudeTeam, changed, claudePlan, workspaceId)).toBeUndefined();
});

it('requires an uncertain Claude move to remain in a move hold with the exact reviewed destination', () => {
  const queueHandoff = { itemId: unselected.id, target: claudePlan.append!.target };
  const promptSyncReceipt = { outcome: 'unknown' as const, linkedIds: [existing.id], movedIds: [append.id] };
  const next = { ...claudeTeam, revision: 11, queue: [claudeLinked, unselected], queueReviewIds: [existing.id], queueHandoff, promptSyncReceipt };
  expect(verifiedPromptSyncReceipt(claudeTeam, next, claudePlan, workspaceId)).toEqual(promptSyncReceipt);
  for (const changed of [
    { ...next, queueHandoff: undefined },
    { ...next, queueHandoff: { ...queueHandoff, link: true as const } },
    { ...next, queueHandoff: { ...queueHandoff, itemId: append.id } },
    { ...next, queueHandoff: { ...queueHandoff, target: { ...queueHandoff.target, threadId: 'wrong-thread' } } },
    { ...next, queue: [unselected, claudeLinked] },
    { ...next, queue: [claudeLinked] },
  ]) expect(verifiedPromptSyncReceipt(claudeTeam, changed, claudePlan, workspaceId)).toBeUndefined();
});
