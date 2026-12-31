import type { ObservedCodexNativeQueueStatus, TeamQueuedGoal, TeamSourceInspection, TeamSourceLink } from '@extalia/platform';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import {
  canShowCodexEditDraft, inspectedTeamSource, matchesQueuedCodexEdit, matchesQueuedSourceReview, ObserveTeamGoalQueue, queuedTeamSource,
} from '../src/observe/ObserveTeamGoalQueue';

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

function render(overrides: Partial<ComponentProps<typeof ObserveTeamGoalQueue>> = {}) {
  return renderToStaticMarkup(createElement(ObserveTeamGoalQueue, {
    t: MESSAGES.en, items: [item], paused: true, policy: { supervisor, workers }, runtimes: [], revision: 7,
    disabled: false, queueSourceReview: true, sourceSnapshot: native, onChange: vi.fn(), ...overrides,
  }));
}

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
  expect(html).toContain(`aria-label="${copy.queueRemove}" title="${copy.queueRemove}"><`);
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
