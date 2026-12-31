import type { ObservedCodexNativeQueueStatus, ObserveTeamSnapshot, TeamQueuedGoal, TeamSourceInspection, TeamSourceLink } from '@extalia/platform';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import {
  canShowCodexEditDraft, inspectedTeamSource, matchesQueuedCodexEdit, matchesQueuedSourceReview, matchesQueuedSourceWithdrawal,
  ObserveTeamGoalQueue, queuedTeamSource,
} from '../src/observe/ObserveTeamGoalQueue';
import { buildTeamQueueHandoff, TeamQueueHandoff, TeamQueueHandoffHold, teamQueueHandoffChange } from '../src/observe/TeamQueueHandoff';
import { buildTeamQueueOrderReview, TeamQueueOrderReview, teamQueueOrderChange } from '../src/observe/TeamQueueOrderReview';

const previousText = 'Review the deployment plan';
const currentText = 'Review the deployment and rollback plan';
const supervisor = { id: 'runtime-one', model: 'model-one' };
const workers = [{ id: 'runtime-two', model: 'model-two' }];
const source: TeamSourceLink = { sourceId: 'codex', sessionId: 'watched-one', threadId: 'thread-one', itemId: 'pending-one' };
const item: TeamQueuedGoal = { id: 'queued-one', goal: previousText, source, supervisor, workers };
const nativeItem = { id: 'pending-one', text: currentText, nonTextItems: 0 };
const native: ObservedCodexNativeQueueStatus = { sessionId: source.sessionId, threadId: source.threadId, state: 'ready', items: [nativeItem] };
const editableItem = { ...nativeItem, text: previousText, editable: true };
const codexOwnerSnapshot = { ...native, writeEnabled: true, revision: 'a'.repeat(64), items: [editableItem] };
const goalSource = { ...source, itemId: undefined };
const goalItem = { ...item, source: goalSource };
const codexGoalSnapshot = { ...codexOwnerSnapshot, goal: { objective: previousText, status: 'paused' as const }, items: [] };
const otherSnapshot = { ...codexOwnerSnapshot, sessionId: 'watched-two', threadId: 'thread-two' };
const updatedInspection = { itemId: item.id, state: 'updated', text: currentText } as const satisfies TeamSourceInspection;
const antigravityItem = { ...item, source: { ...source, sourceId: 'antigravity' as const } };
const removalRevision = 'b'.repeat(64);
const antigravityRow = { ...nativeItem, text: previousText, antigravityRemoval: { revision: removalRevision } };
const antigravityRemovalSnapshot = { ...native, items: [antigravityRow] };
const secondPrompt = { ...item, id: 'queued-two', goal: 'Verify the rollback procedure', source: { ...source, itemId: 'pending-two' } };
const localPrompt = { ...item, id: 'queued-local', source: undefined, goal: 'Independent Team goal' };
const unorderedTeam = [secondPrompt, localPrompt, item];
const unrelatedNative = { id: 'independent', text: 'Independent native prompt', nonTextItems: 0, editable: true };
const secondNative = { id: secondPrompt.source.itemId, text: secondPrompt.goal, nonTextItems: 0, editable: true };
const reorderableCodex = { ...codexOwnerSnapshot, reorderEnabled: true, items: [editableItem, unrelatedNative, secondNative] };
const codexHandoff = { ...codexOwnerSnapshot, addEnabled: true };
const antigravityHandoff = { ...native, antigravityEnqueue: { revision: 'c'.repeat(64), model: 'destination-model' } };
const claudeHandoff = { ...native, claudeHandoff: { revision: 'd'.repeat(64) } };
const savedPolicy = { supervisor, workers };

it('compares the approved text only to the same complete native queue item', () => {
  expect(queuedTeamSource(item, native)).toEqual({ state: 'updated', text: currentText });
  expect(queuedTeamSource({ ...item, goal: currentText }, native)).toEqual({ state: 'matches' });
  expect(queuedTeamSource({ ...item, source: undefined }, native)).toBeUndefined();
  const attachments = [{ kind: 'file' as const }];
  for (const snapshot of [
    undefined, { ...native, sessionId: 'watched-two' }, { ...native, threadId: 'thread-two' },
    { ...native, state: 'private' as const }, { ...native, queueUnavailable: true }, { ...native, truncated: true },
    { ...native, items: [{ ...nativeItem, id: 'pending-two' }] }, { ...native, items: [nativeItem, nativeItem] },
    { ...native, items: [{ ...nativeItem, truncated: true }] }, { ...native, items: [{ ...nativeItem, nonTextItems: 1 }] },
    { ...native, items: [{ ...nativeItem, attachments }] },
  ]) expect(queuedTeamSource(item, snapshot)).not.toHaveProperty('text');
});

it('invalidates a review when the revision, recipients, exact source text, or original source changes', () => {
  const review = { item, revision: 7, text: currentText };
  expect(matchesQueuedSourceReview(review, { ...item }, 7, native)).toBe(true);
  expect(matchesQueuedSourceReview(review, item, 8, native)).toBe(false);
  expect(matchesQueuedSourceReview(review, { ...item, goal: 'Another approved objective' }, 7, native)).toBe(false);
  expect(matchesQueuedSourceReview(review, { ...item, workers: [{ ...workers[0]!, model: 'changed-model' }] }, 7, native)).toBe(false);
  const otherItem = { ...nativeItem, id: 'pending-two' };
  expect(matchesQueuedSourceReview(review, { ...item, source: { ...source, itemId: otherItem.id } }, 7,
    { ...native, items: [otherItem] })).toBe(false);
  expect(matchesQueuedSourceReview(review, item, 7, undefined)).toBe(false);
  expect(matchesQueuedSourceReview(review, item, 7, { ...native, state: 'private' })).toBe(false);
  expect(matchesQueuedSourceReview(review, item, 7, { ...native, items: [{ ...nativeItem, text: `${currentText}\nNew detail` }] })).toBe(false);
});

it('does not mistake a replacement Antigravity goal for an update of the linked goal', () => {
  const goalId = 'a'.repeat(64);
  const linked: TeamQueuedGoal = { ...item, source: { ...source, sourceId: 'antigravity', itemId: undefined, goalId } };
  const goal = { instanceId: goalId, objective: currentText, status: 'active' as const };
  const snapshot = { ...native, items: [], queueUnavailable: true, goal };
  const review = { item: linked, revision: 7, text: currentText };
  expect(queuedTeamSource(linked, snapshot)).toEqual({ state: 'updated', text: currentText });
  expect(matchesQueuedSourceReview(review, linked, 7, snapshot)).toBe(true);
  for (const changes of [{ instanceId: 'b'.repeat(64) }, { instanceId: undefined }, { status: 'complete' as const }, { truncated: true }]) {
    const replacement = { ...snapshot, goal: { ...goal, ...changes } };
    expect(queuedTeamSource(linked, replacement)).not.toHaveProperty('text');
    expect(matchesQueuedSourceReview(review, linked, 7, replacement)).toBe(false);
  }
});

it('explains why a mirrored queue cannot resume until incompatible recipients are resolved', () => {
  const changed = { ...item, supervisor: { ...supervisor, model: 'other' } };
  const linked = { sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId };
  const mirrored = { source: linked, mirror: true as const };
  const warning = MESSAGES.en.observeTeam.feedMirrorRecipients;
  const html = render({ items: [changed], sourceFeeds: [mirrored] });
  expect(html).toContain(warning);
  expect(html).toContain('observe-team-queue-control" disabled=""');
  expect(html).not.toContain(MESSAGES.en.observeTeam.feedMirrorQueue);
  for (const options of [
    { items: [item], sourceFeeds: [mirrored] },
    { items: [changed], sourceFeeds: [{ source: linked }] },
    { items: [changed], sourceFeeds: [{ ...mirrored, source: { ...linked, threadId: 'elsewhere' } }] },
    { items: [changed], sourceFeeds: [mirrored], paused: false },
  ]) expect(render(options)).not.toContain(warning);
});

function render(overrides: Partial<ComponentProps<typeof ObserveTeamGoalQueue>> = {}) {
  return renderToStaticMarkup(createElement(ObserveTeamGoalQueue, {
    t: MESSAGES.en, items: [item], paused: true, policy: { supervisor, workers }, runtimes: [], revision: 7,
    disabled: false, queueSourceReview: true, sourceSnapshot: native, onChange: vi.fn(), ...overrides,
  }));
}

it('marks only auto-follow items for review and explains when the queue will stop', () => {
  const copy = MESSAGES.en.observeTeam;
  const html = render({ items: [item, localPrompt], queueReviewIds: [item.id] });
  expect(html).toContain(`>${copy.queuePaused}</span>`);
  expect(html).toContain(copy.queueReviewPausedHint(1));
  expect(html).toContain(`aria-label="${copy.queueNeedsReview}"`);
  expect(html).toContain(`data-team-queue-id="${item.id}" data-team-review="true"`);
  expect(html).toContain(`data-team-queue-id="${localPrompt.id}"`);
  expect(html).not.toContain(`data-team-queue-id="${localPrompt.id}" data-team-review`);

  const pending = render({ items: [item, localPrompt], paused: false, queueReviewIds: [item.id] });
  expect(pending).toContain(copy.queueReviewPendingHint(1));
  expect(pending).not.toContain(`>${copy.queuePaused}</span>`);

  const linked = { source: { sourceId: source.sourceId, sessionId: source.sessionId, threadId: source.threadId }, mirror: true as const };
  const withReviewAndMirror = render({ sourceFeeds: [linked], queueReviewIds: [item.id] });
  expect(withReviewAndMirror).toContain(copy.queueReviewPausedHint(1));
  expect(withReviewAndMirror).not.toContain(copy.feedMirrorQueue);
});

it('shows the localized review state for all marked entries and clears it after approval', () => {
  const copy = MESSAGES.id.observeTeam;
  const options = { t: MESSAGES.id, items: [item, localPrompt], queueReviewIds: [item.id, localPrompt.id] };
  expect(render({ ...options, paused: false })).toContain(copy.queueReviewPendingHint(2));
  expect(render(options)).toContain(copy.queueReviewPausedHint(2));
  expect(render({ ...options, queueReviewIds: [] })).not.toContain(copy.queueReviewPausedHint(2));
});

it('offers review only on a paused, review-capable queue without replacing the approved text', () => {
  const copy = MESSAGES.en.observeTeam;
  const html = render();
  expect(html).toContain('Linked to Codex');
  expect(html).toContain(previousText);
  expect(html).toContain(copy.queueSourceStates.updated);
  expect(html).toContain(copy.queueReviewSource);
  expect(html).not.toContain(copy.queueAcceptSource);
  expect(html).not.toContain(currentText);
  expect(render({ paused: false })).toContain(copy.queueSourcePauseHint);
  expect(render({ paused: false })).not.toContain(copy.queueReviewSource);
  expect(render({ queueSourceReview: false })).not.toContain(copy.queueReviewSource);
  expect(render({ sourceSnapshot: { ...native, state: 'private' } })).toContain(copy.queueSourceStates.private);
  expect(render({ t: MESSAGES.id })).toContain(MESSAGES.id.observeTeam.queueReviewSource);
});

it('links to another accessible watched session without using its snapshot or locking queue controls', () => {
  const navigate = vi.fn();
  const openSource = vi.fn(() => navigate);
  const copy = MESSAGES.en.observeTeam;
  const html = render({ sourceSnapshot: { ...native, sessionId: 'watched-two' }, openSource });
  expect(openSource).toHaveBeenCalledExactlyOnceWith(source);
  expect(navigate).not.toHaveBeenCalled();
  expect(html).toContain(copy.queueOpenSource);
  expect(html).not.toContain(copy.queueSourceStates.updated);
  expect(html).not.toContain(copy.queueReviewSource);
  expect(html).toContain(`class="observe-team-btn observe-team-queue-control"><`);
  expect(html).toContain(copy.queueRemoveTeamOnly);
});

it('allows remote evidence only for the exact Team queue entry, original link and current navigation grant', () => {
  const project = (inspection: TeamSourceInspection | undefined, canOpen = true) => inspectedTeamSource(item, otherSnapshot, inspection, canOpen);
  expect(project(updatedInspection)).toEqual({ state: 'updated', text: currentText });
  expect(project(undefined)).toEqual({ state: 'unavailable' });
  expect(project(updatedInspection, false)).toEqual({ state: 'unavailable' });
  expect(project({ ...updatedInspection, itemId: source.itemId! })).toEqual({ state: 'unavailable' });
  expect(inspectedTeamSource({ ...item, source: { ...source, threadId: '' } }, otherSnapshot, updatedInspection, true))
    .toEqual({ state: 'unavailable' });
  for (const state of ['matches', 'changed', 'paused', 'unavailable'] as const) {
    expect(project({ itemId: item.id, state })).toEqual({ state });
  }
  for (const text of [previousText, '', ' Untrimmed', '[Attached file: hidden]', 'x'.repeat(8001)]) {
    expect(project({ ...updatedInspection, text })).toEqual({ state: 'unavailable' });
  }
});

it('always defers to the selected source snapshot, including hidden or unavailable evidence', () => {
  expect(inspectedTeamSource(item, codexOwnerSnapshot, updatedInspection, true)).toEqual({ state: 'matches' });
  expect(inspectedTeamSource(item, { ...native, threadId: 'switched-thread' }, updatedInspection, true)).toEqual({ state: 'changed' });
  for (const state of ['private', 'unavailable', 'unsupported'] as const) {
    expect(inspectedTeamSource(item, { sessionId: native.sessionId, state, items: [] }, updatedInspection, true)).toEqual({ state });
  }
});

it('shows exact local lifecycle states without offering a text review or shared edit', () => {
  const codexSource = { ...goalSource, codexCreatedAt: 12 };
  const codexItem = { ...goalItem, source: codexSource };
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    for (const status of ['usageLimited', 'budgetLimited', 'blocked', 'complete'] as const) {
      const sourceSnapshot = { ...codexGoalSnapshot, goal: { ...codexGoalSnapshot.goal, status, codexCreatedAt: 12 } };
      expect(queuedTeamSource(codexItem, sourceSnapshot)).toEqual({ state: status });
      const html = render({ t, items: [codexItem], sourceSnapshot, codexSourceEdit: true });
      expect(html).toContain(t.observeTeam.queueSourceStates[status]);
      expect(html).not.toContain(t.observeTeam.queueReviewSource);
      expect(html).not.toContain(t.observeTeam.codexSourceEdit);

      for (const patch of [{ codexCreatedAt: 13 }, { objective: currentText }, { truncated: true }]) {
        expect(queuedTeamSource(codexItem, { ...sourceSnapshot, goal: { ...sourceSnapshot.goal, ...patch } })).toEqual({ state: 'changed' });
      }
    }
  }
  const antigravity = { ...goalSource, sourceId: 'antigravity' as const, goalId: 'b'.repeat(64) };
  const linked = { ...goalItem, source: antigravity };
  const cancelled = { ...native, goal: { status: 'cancelled' as const, objective: goalItem.goal, instanceId: antigravity.goalId } };
  expect(queuedTeamSource(linked, cancelled)).toEqual({ state: 'cancelled' });
  expect(queuedTeamSource(linked, { ...cancelled, goal: { ...cancelled.goal, instanceId: 'c'.repeat(64) } })).toEqual({ state: 'changed' });
});

it('renders lifecycle inspections for accessible linked goals without revealing text or unlocking review', () => {
  const copy = MESSAGES.en.observeTeam;
  for (const state of ['usageLimited', 'budgetLimited', 'blocked', 'complete', 'cancelled'] as const) {
    const linked = state === 'cancelled'
      ? { ...goalItem, source: { ...goalSource, sourceId: 'antigravity' as const, goalId: 'b'.repeat(64) } } : goalItem;
    const result = { itemId: linked.id, state };
    expect(inspectedTeamSource(linked, otherSnapshot, result, true)).toEqual({ state });
    expect(inspectedTeamSource(linked, otherSnapshot, result, false)).toEqual({ state: 'unavailable' });
    expect(inspectedTeamSource(item, otherSnapshot, result, true)).toEqual({ state: 'unavailable' });
    const html = render({ items: [linked], sourceSnapshot: otherSnapshot, openSource: () => vi.fn(), inspections: new Map([[linked.id, result]]) });
    expect(html).toContain(copy.queueSourceStates[state]);
    expect(html).toContain(copy.queueOpenSource);
    expect(html).not.toContain(copy.queueReviewSource);
  }
});

it('closes an inspected review when its evidence or grant expires, changes, or moves to the selected reader', () => {
  const review = { item, revision: 7, text: currentText, inspected: true };
  expect(matchesQueuedSourceReview(review, item, 7, otherSnapshot, updatedInspection, true)).toBe(true);
  expect(matchesQueuedSourceReview(review, item, 8, otherSnapshot, updatedInspection, true)).toBe(false);
  expect(matchesQueuedSourceReview(review, item, 7, otherSnapshot, undefined, true)).toBe(false);
  expect(matchesQueuedSourceReview(review, item, 7, otherSnapshot, updatedInspection, false)).toBe(false);
  expect(matchesQueuedSourceReview(review, item, 7, otherSnapshot, { ...updatedInspection, text: 'Changed again' }, true)).toBe(false);
  expect(matchesQueuedSourceReview(review, item, 7, native, updatedInspection, true)).toBe(false);
  expect(matchesQueuedSourceReview(review, { ...item, source: { ...source, threadId: 'replacement' } }, 7,
    otherSnapshot, updatedInspection, true)).toBe(false);
});

it('shows remote checking and review beside navigation, with no Codex dual edit for inspected sources', () => {
  const copy = MESSAGES.en.observeTeam;
  const props = { sourceSnapshot: otherSnapshot, openSource: () => vi.fn(), codexSourceEdit: true };
  const pending = render({ ...props, inspections: new Map() });
  expect(pending).toContain(copy.queueSourceChecking);
  expect(pending).toContain(copy.queueOpenSource);
  const inspections = new Map([[item.id, updatedInspection]]);
  const inspected = render({ ...props, inspections });
  expect(inspected).toContain(copy.queueOpenSource);
  expect(inspected).toContain(copy.queueSourceStates.updated);
  expect(inspected).toContain(copy.queueReviewSource);
  expect(inspected).not.toContain(copy.codexSourceEdit);
  expect(inspected).not.toContain(currentText);
  expect(render({ ...props, inspections, openSource: () => undefined })).not.toContain(copy.queueReviewSource);
  expect(render({ ...props, inspections, sourceSnapshot: { ...native, state: 'private' } })).not.toContain(copy.queueReviewSource);
});

it('offers a shared edit only for a paused Team queue and an editable, matching Codex source', () => {
  const copy = MESSAGES.en.observeTeam;
  const props = { codexSourceEdit: true, sourceSnapshot: codexOwnerSnapshot };
  const html = render(props);
  expect(html).toContain(copy.codexSourceEdit);
  expect(html).not.toContain(copy.codexSourceSave);
  expect(html).not.toContain('<textarea');
  for (const changes of [
    { paused: false }, { codexSourceEdit: false }, { sourceSnapshot: undefined },
    { sourceSnapshot: { ...codexOwnerSnapshot, writeEnabled: false } },
    { sourceSnapshot: { ...codexOwnerSnapshot, revision: undefined } },
    { sourceSnapshot: { ...codexOwnerSnapshot, state: 'private' as const } },
    { sourceSnapshot: { ...codexOwnerSnapshot, items: [{ ...editableItem, editable: false }] } },
    { sourceSnapshot: { ...codexOwnerSnapshot, items: [{ ...editableItem, text: currentText }] } },
    { items: [{ ...item, source: { ...source, sourceId: 'antigravity' as const } }] },
  ]) expect(render({ ...props, ...changes })).not.toContain(copy.codexSourceEdit);
  expect(render({ ...props, disabled: true })).toContain(`disabled="">${copy.codexSourceEdit}`);
  expect(render({ ...props, t: MESSAGES.id })).toContain(MESSAGES.id.observeTeam.codexSourceEdit);
});

it('offers a goal edit only when the same Codex objective is paused', () => {
  const copy = MESSAGES.en.observeTeam;
  const props = { codexSourceEdit: true, items: [goalItem], sourceSnapshot: codexGoalSnapshot };
  expect(render(props)).toContain(copy.codexSourceEdit);
  for (const patch of [{ status: 'active' as const }, { objective: currentText }, { truncated: true }]) {
    expect(render({ ...props, sourceSnapshot: { ...codexGoalSnapshot, goal: { ...codexGoalSnapshot.goal, ...patch } } }))
      .not.toContain(copy.codexSourceEdit);
  }
});

it('requires the same recipients, queue version and Codex write grant at confirmation', () => {
  const edit = { item, revision: 7, text: currentText, phase: 'editing' as const,
    owner: { revision: codexOwnerSnapshot.revision, kind: 'prompt' as const, maxLength: 8000 } };
  expect(matchesQueuedCodexEdit(edit, item, 7, codexOwnerSnapshot)).toBe(true);
  expect(matchesQueuedCodexEdit(edit, item, 8, codexOwnerSnapshot)).toBe(false);
  expect(matchesQueuedCodexEdit(edit, { ...item, workers: [] }, 7, codexOwnerSnapshot)).toBe(false);
  expect(matchesQueuedCodexEdit(edit, goalItem, 7, codexGoalSnapshot)).toBe(false);
  expect(matchesQueuedCodexEdit(edit, item, 7, { ...codexOwnerSnapshot, revision: 'b'.repeat(64) })).toBe(false);
  expect(matchesQueuedCodexEdit(edit, item, 7, { ...codexOwnerSnapshot, writeEnabled: false })).toBe(false);
  expect(matchesQueuedCodexEdit(edit, item, 7, { ...codexOwnerSnapshot, items: [{ ...editableItem, text: currentText }] })).toBe(false);
});

it('exposes a preserved draft only with complete visible evidence of the original Codex task', () => {
  expect(canShowCodexEditDraft(source, { ...native, writeEnabled: false })).toBe(true);
  expect(canShowCodexEditDraft(goalSource, codexGoalSnapshot)).toBe(true);
  expect(canShowCodexEditDraft(goalSource, { ...codexGoalSnapshot, goal: { ...codexGoalSnapshot.goal, status: 'complete' } })).toBe(false);
  for (const snapshot of [undefined, { ...native, state: 'private' as const }, { ...native, queueUnavailable: true },
    { ...native, sessionId: 'watched-two' }, { ...native, threadId: 'thread-two' }, { ...native, items: [] }]) {
    expect(canShowCodexEditDraft(source, snapshot)).toBe(false);
  }
});

it('distinguishes Team-only removal from the single-prompt withdrawal in both languages', () => {
  const onChange = vi.fn();
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    const copy = t.observeTeam;
    const props = { t, onChange, queueSourceWithdrawal: true };
    const codex = render({ ...props, sourceSnapshot: codexOwnerSnapshot });
    expect(codex).toContain(copy.queueRemoveTeamOnly);
    expect(codex).toContain(copy.queueWithdrawBoth('Codex'));
    expect(codex).not.toContain(copy.queueWithdrawalConfirm);
    expect(codex).not.toContain(copy.queueWithdrawBoth('Antigravity'));

    const antigravity = render({ ...props, items: [antigravityItem], sourceSnapshot: antigravityRemovalSnapshot });
    expect(antigravity).toContain(copy.queueRemoveTeamOnly);
    expect(antigravity).toContain(copy.queueWithdrawBoth('Antigravity'));
    expect(antigravity).not.toContain(copy.queueWithdrawalConfirm);

    const local = render({ ...props, items: [{ ...item, source: undefined }] });
    expect(local).toContain(`aria-label="${copy.queueRemove}"`);
    expect(local).not.toContain(copy.queueRemoveTeamOnly);
  }
  expect(onChange).not.toHaveBeenCalled();
});

it('shows withdrawal only for a paused Team queue and the exact original pending prompt with removal evidence', () => {
  const copy = MESSAGES.en.observeTeam;
  const props = { queueSourceWithdrawal: true, sourceSnapshot: codexOwnerSnapshot };
  const codexAction = copy.queueWithdrawBoth('Codex');
  for (const patch of [
    { paused: false }, { queueSourceWithdrawal: false }, { sourceSnapshot: undefined },
    { sourceSnapshot: otherSnapshot, openSource: () => vi.fn(), inspections: new Map([[item.id, { itemId: item.id, state: 'matches' as const }]]) },
    { sourceSnapshot: { ...codexOwnerSnapshot, state: 'private' as const } },
    { sourceSnapshot: { ...codexOwnerSnapshot, queueUnavailable: true } },
    { sourceSnapshot: { ...codexOwnerSnapshot, writeEnabled: false } },
    { sourceSnapshot: { ...codexOwnerSnapshot, items: [nativeItem] } },
    { sourceSnapshot: { ...codexOwnerSnapshot, items: [{ ...editableItem, nonTextItems: 1 }] } },
    { items: [goalItem], sourceSnapshot: codexGoalSnapshot },
    { items: [{ ...item, source: { ...source, sourceId: 'claude-code' as const } }] },
  ]) {
    const html = render({ ...props, ...patch });
    expect(html).toContain(copy.queueRemoveTeamOnly);
    expect(html).not.toContain(codexAction);
  }
  expect(render({ ...props, disabled: true })).toContain(`disabled="">${codexAction}`);
  const enqueueOnly = { ...native, items: [{ ...nativeItem, text: previousText }], antigravityEnqueue: { revision: removalRevision, model: 'model-one' } };
  expect(render({ ...props, items: [antigravityItem], sourceSnapshot: enqueueOnly })).not.toContain(copy.queueWithdrawBoth('Antigravity'));
});

it('ties a withdrawal review to one source, one Team item and the reviewed recipients and revisions', () => {
  const review = { item, revision: 7, owner: { sourceId: 'codex' as const, revision: codexOwnerSnapshot.revision } };
  expect(matchesQueuedSourceWithdrawal(review, item, 7, codexOwnerSnapshot)).toBe(true);
  expect(matchesQueuedSourceWithdrawal(review, item, 8, codexOwnerSnapshot)).toBe(false);
  expect(matchesQueuedSourceWithdrawal(review, { ...item, id: 'queued-two' }, 7, codexOwnerSnapshot)).toBe(false);
  expect(matchesQueuedSourceWithdrawal(review, { ...item, workers: [] }, 7, codexOwnerSnapshot)).toBe(false);
  expect(matchesQueuedSourceWithdrawal(review, { ...item, supervisor: { ...supervisor, model: 'model-new' } }, 7, codexOwnerSnapshot)).toBe(false);
  expect(matchesQueuedSourceWithdrawal(review, antigravityItem, 7, antigravityRemovalSnapshot)).toBe(false);
  expect(matchesQueuedSourceWithdrawal(review, item, 7, otherSnapshot)).toBe(false);
  expect(matchesQueuedSourceWithdrawal(review, item, 7, { ...codexOwnerSnapshot, revision: removalRevision })).toBe(false);
  expect(matchesQueuedSourceWithdrawal(review, item, 7, { ...codexOwnerSnapshot, items: [] })).toBe(false);

  const antigravity = { item: antigravityItem, revision: 7, owner: { sourceId: 'antigravity' as const, revision: removalRevision } };
  expect(matchesQueuedSourceWithdrawal(antigravity, antigravityItem, 7, antigravityRemovalSnapshot)).toBe(true);
  const newer = { ...antigravityRemovalSnapshot, items: [{ ...antigravityRow, antigravityRemoval: { revision: 'c'.repeat(64) } }] };
  expect(matchesQueuedSourceWithdrawal(antigravity, antigravityItem, 7, newer)).toBe(false);
});

it('shows order review only for an eligible paused queue while keeping independent reorder available', () => {
  const copy = MESSAGES.en.observeTeam;
  const onChange = vi.fn();
  const props = { items: unorderedTeam, sourceSnapshot: reorderableCodex, queueOrderSync: true, codexOrderSync: true, onChange };
  const html = render(props);
  expect(html).toContain(copy.queueOrderReview);
  expect(html).toContain(`aria-label="${copy.queueReorder}"`);
  expect(html).toContain('draggable="true"');
  expect(html).not.toContain(copy.queueOrderToTeam('Codex'));
  expect(html).not.toContain(copy.queueOrderToCodex);
  expect(onChange).not.toHaveBeenCalled();
  expect(render({ ...props, t: MESSAGES.id })).toContain(MESSAGES.id.observeTeam.queueOrderReview);
  for (const patch of [
    { paused: false }, { queueOrderSync: false }, { sourceSnapshot: undefined },
    { sourceSnapshot: { ...reorderableCodex, state: 'private' as const } },
    { sourceSnapshot: { ...reorderableCodex, queueUnavailable: true } },
    { sourceSnapshot: { ...reorderableCodex, sessionId: 'watched-elsewhere' } },
    { sourceSnapshot: { ...reorderableCodex, items: [editableItem, unrelatedNative] } },
    { items: [item, localPrompt, secondPrompt] },
  ]) expect(render({ ...props, ...patch })).not.toContain(copy.queueOrderReview);
});

it('offers local order following only for a verified alignment and keeps it off by default', () => {
  const copy = MESSAGES.en.observeTeam;
  const props = { items: [item, localPrompt, secondPrompt], sourceSnapshot: reorderableCodex,
    queueOrderSync: true, followSourceId: 'codex' as const, workspaceId: 'sample-workspace', routeKey: 'route' };
  const html = render(props);
  expect(html).toContain(copy.queueFollowLabel('Codex', 2));
  expect(html).toContain(copy.queueFollowHint);
  expect(html).not.toContain('checked=""');
  expect(render({ ...props, t: MESSAGES.id })).toContain(MESSAGES.id.observeTeam.queueFollowLabel('Codex', 2));
  for (const patch of [
    { paused: false }, { queueOrderSync: false }, { followSourceId: undefined }, { items: unorderedTeam },
    { sourceSnapshot: { ...reorderableCodex, truncated: true } }, { policy: { supervisor, workers: [] } },
    { routeKey: undefined }, { workspaceId: undefined },
  ]) expect(render({ ...props, ...patch })).not.toContain(copy.queueFollowLabel('Codex', 2));
  const review = buildTeamQueueOrderReview(unorderedTeam, 7, reorderableCodex, true)!;
  const reviewed = renderToStaticMarkup(createElement(TeamQueueOrderReview, {
    t: MESSAGES.en, review, provider: 'Codex', onCancel: vi.fn(), onConfirm: vi.fn(), onFollow: vi.fn(), disabled: false,
  }));
  expect(reviewed).toContain(copy.queueFollowLabel('Codex', 2));
  expect(reviewed).toContain(copy.queueOrderToCodex);
});

it('reviews linked positions only and submits the full original native order in either direction', () => {
  const review = buildTeamQueueOrderReview(unorderedTeam, 7, reorderableCodex, true)!;
  expect(review.team.map(({ text, position }) => [text, position])).toEqual([[secondPrompt.goal, 1], [item.goal, 3]]);
  expect(review.native.map(({ text, position }) => [text, position])).toEqual([[item.goal, 1], [secondPrompt.goal, 3]]);
  const original = { action: 'syncQueuedOrder', itemId: secondPrompt.id, sourceItemIds: [editableItem.id, unrelatedNative.id, secondNative.id] };
  expect(teamQueueOrderChange(review, 'toTeam')).toStrictEqual({ ...original, direction: 'toTeam' });
  expect(teamQueueOrderChange(review, 'toCodex')).toStrictEqual({ ...original, direction: 'toCodex', sourceRevision: reorderableCodex.revision });
  const copy = MESSAGES.en.observeTeam;
  const html = renderToStaticMarkup(createElement(TeamQueueOrderReview, {
    t: MESSAGES.en, review, provider: 'Codex', disabled: false, onCancel: vi.fn(), onConfirm: vi.fn(),
  }));
  expect(html).toContain(copy.queueOrderTeam);
  expect(html).toContain(copy.queueOrderNative('Codex'));
  expect(html).toContain(copy.queueOrderScope);
  expect(html).toContain(copy.queueOrderToTeam('Codex'));
  expect(html).toContain(copy.queueOrderToCodex);
  expect(html).toContain('<li value="3">');
  expect(html).not.toContain(localPrompt.goal);
  expect(html).not.toContain(unrelatedNative.text);
});

it('permits read-only and non-Codex source orders to flow only to Team', () => {
  const copy = MESSAGES.id.observeTeam;
  for (const [sourceId, provider] of [['codex', 'Codex'], ['antigravity', 'Antigravity'], ['claude-code', 'Claude Code']] as const) {
    const prompts = unorderedTeam.map(row => row.source ? { ...row, source: { ...row.source, sourceId } } : row);
    const snapshot = { ...reorderableCodex, writeEnabled: sourceId !== 'codex' };
    const review = buildTeamQueueOrderReview(prompts, 7, snapshot, true)!;
    expect(review.source.sourceId).toBe(sourceId);
    expect(teamQueueOrderChange(review, 'toTeam')?.direction).toBe('toTeam');
    expect(teamQueueOrderChange(review, 'toCodex')).toBeUndefined();
    const html = renderToStaticMarkup(createElement(TeamQueueOrderReview, {
      t: MESSAGES.id, review, provider, disabled: false, onCancel: vi.fn(), onConfirm: vi.fn(),
    }));
    expect(html).toContain(copy.queueOrderNative(provider));
    expect(html).toContain(copy.queueOrderToTeam(provider));
    expect(html).not.toContain(copy.queueOrderToCodex);
  }
});

it('invalidates reviewed order evidence when either queue, approval or write grant changes', () => {
  const projection = (items = unorderedTeam, revision = 7, snapshot = reorderableCodex, canWrite = true) =>
    buildTeamQueueOrderReview(items, revision, snapshot, canWrite)?.evidence;
  const reviewed = projection();
  expect(reviewed).toBeDefined();
  expect(projection([...unorderedTeam], 7, { ...reorderableCodex, observedAt: '2026-01-01T00:00:00Z' })).toBe(reviewed);
  expect(projection(unorderedTeam, 8)).not.toBe(reviewed);
  expect(projection([secondPrompt, item, localPrompt])).not.toBe(reviewed);
  expect(projection([{ ...secondPrompt, workers: [] }, localPrompt, item])).not.toBe(reviewed);
  expect(projection([{ ...secondPrompt, goal: 'Different approved text' }, localPrompt, item])).toBeUndefined();
  expect(projection(unorderedTeam, 7, { ...reorderableCodex, items: [unrelatedNative, editableItem, secondNative] })).not.toBe(reviewed);
  expect(projection(unorderedTeam, 7, { ...reorderableCodex, revision: 'c'.repeat(64) })).not.toBe(reviewed);
  expect(projection(unorderedTeam, 7, reorderableCodex, false)).not.toBe(reviewed);
});

it('offers a move only for a paused, independent prompt with retained recipients and a writable destination', () => {
  const copy = MESSAGES.en.observeTeam;
  const onChange = vi.fn();
  const props = { items: [localPrompt, item], sourceSnapshot: codexHandoff, handoffSourceId: 'codex' as const, onChange };
  const html = render(props);
  expect(html.split(copy.queueHandoffMove('Codex'))).toHaveLength(2);
  expect(html).not.toContain(copy.queueHandoffConfirm('Codex'));
  expect(onChange).not.toHaveBeenCalled();
  for (const patch of [
    { paused: false }, { handoffSourceId: undefined }, { handoffSourceId: 'claude-code' as const, sourceSnapshot: native },
    { policy: { ...savedPolicy, workers: [] } }, { sourceSnapshot: undefined },
    { sourceSnapshot: { ...codexHandoff, state: 'private' as const } }, { sourceSnapshot: { ...codexHandoff, addEnabled: false } },
    { sourceSnapshot: { ...codexHandoff, items: [{ ...editableItem, text: localPrompt.goal }] } },
    { items: [{ ...localPrompt, goal: '/goal Shell command' }] },
  ]) expect(render({ ...props, ...patch })).not.toContain(copy.queueHandoffMove('Codex'));
  expect(render({ ...props, t: MESSAGES.id, handoffSourceId: 'antigravity', sourceSnapshot: antigravityHandoff }))
    .toContain(MESSAGES.id.observeTeam.queueHandoffMove('Antigravity'));
});

it('offers a reviewed move to an opted-in Claude CLI and holds uncertain delivery for manual review', () => {
  const policy: ObserveTeamSnapshot = { ...savedPolicy, revision: 7, queue: [localPrompt], runs: [], runtimes: [] };
  const review = buildTeamQueueHandoff(localPrompt, policy, 7, 'claude-code', claudeHandoff)!;
  expect(teamQueueHandoffChange(review)).toStrictEqual({ action: 'handoffQueued', itemId: localPrompt.id, goal: localPrompt.goal,
    target: { sourceId: 'claude-code', sessionId: native.sessionId, threadId: native.threadId }, sourceRevision: 'd'.repeat(64) });
  expect(review.target).not.toHaveProperty('model');
  expect(buildTeamQueueHandoff(localPrompt, policy, 7, 'claude-code', native)).toBeUndefined();
  expect(buildTeamQueueHandoff(localPrompt, policy, 7, 'claude-code',
    { ...claudeHandoff, claudeHandoff: { revision: 'e'.repeat(64) } })?.evidence).not.toBe(review.evidence);
  expect(buildTeamQueueHandoff(localPrompt, policy, 8, 'claude-code', claudeHandoff)?.evidence).not.toBe(review.evidence);
  expect(render({ items: [localPrompt], sourceSnapshot: claudeHandoff, handoffSourceId: 'claude-code' }))
    .toContain(MESSAGES.en.observeTeam.queueHandoffMove('Claude Code'));

  const english = renderToStaticMarkup(createElement(TeamQueueHandoff, { t: MESSAGES.en, review,
    recipients: createElement('p', null, 'Original recipients'), disabled: false, onCancel: vi.fn(), onConfirm: vi.fn() }));
  expect(english).toContain(MESSAGES.en.observeTeam.queueHandoffClaudeConsequence);
  expect(english).toContain('quota');
  expect(english).toContain('few seconds');
  const indonesian = renderToStaticMarkup(createElement(TeamQueueHandoff, { t: MESSAGES.id, review,
    recipients: createElement('p', null, 'Penerima awal'), disabled: false, onCancel: vi.fn(), onConfirm: vi.fn() }));
  expect(indonesian).toContain(MESSAGES.id.observeTeam.queueHandoffClaudeConsequence);
  const hold = renderToStaticMarkup(createElement(TeamQueueHandoffHold, { t: MESSAGES.en, target: review.target,
    goal: localPrompt.goal, reviewing: false, disabled: false, onReview: vi.fn(), onCancel: vi.fn(), onConfirm: vi.fn() }));
  expect(hold).toContain(MESSAGES.en.observeTeam.queueHandoffClaudeCheckHint);
  expect(hold).toContain('conversation');
  expect(hold).not.toContain('d'.repeat(64));
});

it('uses the exact reviewed prompt and destination and closes stale evidence without comparing volatile Team data', () => {
  const policy: ObserveTeamSnapshot = { ...savedPolicy, revision: 7, queue: [localPrompt], runs: [], runtimes: [] };
  const review = buildTeamQueueHandoff(localPrompt, policy, 7, 'antigravity', antigravityHandoff)!;
  expect(teamQueueHandoffChange(review)).toStrictEqual({ action: 'handoffQueued', itemId: localPrompt.id, goal: localPrompt.goal,
    target: { sourceId: 'antigravity', sessionId: native.sessionId, threadId: native.threadId, model: 'destination-model' },
    sourceRevision: antigravityHandoff.antigravityEnqueue.revision });
  const updatedPolicy = { ...policy, activity: { paused: true, queued: 2 } };
  expect(buildTeamQueueHandoff(localPrompt, updatedPolicy, 7, 'antigravity', antigravityHandoff)?.evidence).toBe(review.evidence);
  expect(buildTeamQueueHandoff(localPrompt, policy, 8, 'antigravity', antigravityHandoff)?.evidence).not.toBe(review.evidence);
  expect(buildTeamQueueHandoff({ ...localPrompt, goal: 'Updated objective' }, policy, 7, 'antigravity', antigravityHandoff)?.evidence).not.toBe(review.evidence);
  expect(buildTeamQueueHandoff({ ...localPrompt, workers: [] }, policy, 7, 'antigravity', antigravityHandoff)?.evidence).not.toBe(review.evidence);
  expect(buildTeamQueueHandoff(localPrompt, policy, 7, 'antigravity', { ...antigravityHandoff, threadId: 'other-thread' })?.evidence).not.toBe(review.evidence);
  expect(buildTeamQueueHandoff(localPrompt, policy, 7, 'antigravity', { ...antigravityHandoff,
    antigravityEnqueue: { ...antigravityHandoff.antigravityEnqueue, model: 'other-model' } })?.evidence).not.toBe(review.evidence);
  expect(buildTeamQueueHandoff(localPrompt, policy, 7, 'antigravity', { ...antigravityHandoff,
    antigravityEnqueue: { ...antigravityHandoff.antigravityEnqueue, revision: 'd'.repeat(64) } })?.evidence).not.toBe(review.evidence);

  const onConfirm = vi.fn();
  const html = renderToStaticMarkup(createElement(TeamQueueHandoff, { t: MESSAGES.en, review,
    recipients: createElement('small', null, 'Original recipients'), disabled: false, onCancel: vi.fn(), onConfirm }));
  expect(html).toContain(localPrompt.goal);
  expect(html).toContain('destination-model');
  expect(html).toContain(native.threadId);
  expect(html).toContain('Original recipients');
  expect(html).toContain(MESSAGES.en.observeTeam.queueHandoffConsequence);
  expect(html).toContain(MESSAGES.en.observeTeam.queueHandoffConfirm('Antigravity'));
  expect(onConfirm).not.toHaveBeenCalled();
});

it('holds Team queue mutations when the destination must be checked and leaves explicit local removal and keep review', () => {
  const copy = MESSAGES.en.observeTeam;
  const queueHandoff = { itemId: localPrompt.id, target: { sourceId: 'antigravity' as const,
    sessionId: 'watched-before', threadId: 'thread-before', model: 'destination-model' } };
  const html = render({ items: [localPrompt, item], queueHandoff, handoffSourceId: 'codex', sourceSnapshot: codexHandoff,
    onSendGoalToSource: vi.fn(), policy: { ...savedPolicy, workers: [] } });
  expect(html).toContain(copy.queueHandoffCheck);
  expect(html).not.toContain(copy.queueHandoffCheckNow);
  const onCheckHandoff = vi.fn();
  const recoverable = render({ items: [localPrompt], queueHandoff, onCheckHandoff });
  expect(recoverable).toContain(copy.queueHandoffCheckNow);
  expect(recoverable).toContain(copy.queueHandoffNativeCheckHint);
  expect(recoverable).toContain(copy.queueHandoffModelHint);
  expect(recoverable).toContain(copy.queueHandoffReviewKeep);
  expect(onCheckHandoff).not.toHaveBeenCalled();
  const codex = renderToStaticMarkup(createElement(TeamQueueHandoffHold, { t: MESSAGES.id, target: {
    sourceId: 'codex', sessionId: 'watched', threadId: 'thread' }, onCheck: onCheckHandoff,
    reviewing: false, disabled: false, onReview: vi.fn(), onCancel: vi.fn(), onConfirm: vi.fn() }));
  expect(codex).toContain(MESSAGES.id.observeTeam.queueHandoffCheckNow);
  expect(codex).toContain(MESSAGES.id.observeTeam.queueHandoffNativeCheckHint);
  expect(codex).not.toContain(MESSAGES.id.observeTeam.queueHandoffModelHint);
  expect(html).toContain(queueHandoff.target.threadId);
  expect(html).toContain(copy.queueHandoffReviewKeep);
  expect(html).not.toContain(copy.queueHandoffKeepConfirm);
  expect(html).not.toContain(copy.queueHandoffMove('Codex'));
  expect(html).not.toContain(copy.queueRebind);
  expect(html).toContain('class="observe-team-btn observe-team-queue-control" disabled=""');
  expect(html).toContain(`aria-label="${copy.queueEdit}" title="${copy.queueEdit}" disabled=""`);
  expect(html).toContain(`aria-label="${copy.queueRemoveTeamOnly}" title="${copy.queueRemoveTeamOnly}"><`);
  expect(html).toMatch(/class="observe-team-actions observe-team-source-actions" disabled=""/);

  const onConfirm = vi.fn();
  const confirmation = renderToStaticMarkup(createElement(TeamQueueHandoffHold, { t: MESSAGES.en, target: queueHandoff.target,
    goal: localPrompt.goal, reviewing: true, disabled: false, onReview: vi.fn(), onCancel: vi.fn(), onConfirm }));
  expect(confirmation).toContain(copy.queueHandoffKeepHint);
  expect(confirmation).toContain(copy.queueHandoffKeepConfirm);
  expect(confirmation).not.toContain(copy.queueHandoffMove('Antigravity'));
  expect(onConfirm).not.toHaveBeenCalled();
});
