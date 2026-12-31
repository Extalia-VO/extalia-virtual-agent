import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentHostApi, AntigravityQueueReceipt, AntigravityQueueRemoval, ObservedCodexNativeGoal, ObservedCodexNativeQueueStatus, SessionSummary } from '@extalia/platform';
import { afterEach, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { ObservedCodexNativeQueue, ObservedCodexNativeQueueContent } from '../src/observe/ObservedCodexNativeQueue';
import { NativeQueueEditor } from '../src/observe/NativeQueueEditor';
import { CODEX_NATIVE_QUEUE_LIMITS, createCodexNativeQueueControl, validateCodexNativeQueue } from '../src/observe/observedCodexNativeQueueModel';

const id = 'observed', threadId = '11111111-1111-4111-8111-111111111111';
const status = (patch: Partial<ObservedCodexNativeQueueStatus> = {}): ObservedCodexNativeQueueStatus => ({ sessionId: id, threadId,
  state: 'ready', items: [{ id: 'entry', text: 'Original prompt', nonTextItems: 0 }], ...patch });
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const stops: Array<() => void> = [];
it('preserves Claude move revisions only for complete matching Claude sessions, without Codex write access', () => {
  const revision = 'a'.repeat(64);
  const original = status({ claudeHandoff: { revision }, revision, writeEnabled: true, addEnabled: true });
  const validate = (patch: Partial<ObservedCodexNativeQueueStatus> = {}, provider = 'claude-code') =>
    validateCodexNativeQueue({ ...original, ...patch }, id, threadId, provider);
  expect(validate().claudeHandoff).toEqual({ revision });
  expect(validate().writeEnabled).toBeUndefined();
  for (const patch of [{ queueUnavailable: true }, { truncated: true }, { claudeHandoff: { revision: 'unknown' } },
    { state: 'private' as const }]) expect(validate(patch).claudeHandoff).toBeUndefined();
  expect(validate({}, 'codex').claudeHandoff).toBeUndefined();
  expect(validate({}, 'antigravity').claudeHandoff).toBeUndefined();
});

function setup(initial = status()) {
  const api = { observedCodexNativeQueueStatus: vi.fn(async () => initial), queueObservedCodexMessage: vi.fn(), changePromptQueue: vi.fn(), sendPrompt: vi.fn() };
  const control = createCodexNativeQueueControl(api as unknown as AgentHostApi, id, threadId);
  stops.push(control.start()); return { api, control };
}
afterEach(() => { stops.splice(0).forEach(stop => stop()); vi.useRealTimers(); });

it('polls only the original persisted queue every five seconds, with no mutation APIs', async () => {
  vi.useFakeTimers(); const { api, control } = setup(); await settle();
  expect(control.getSnapshot()).toMatchObject({ phase: 'ready', refreshing: false, status: status() });
  await vi.advanceTimersByTimeAsync(4999); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledExactlyOnceWith(id);
  await vi.advanceTimersByTimeAsync(1); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(2);
  await control.refresh(); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(3);
  expect(api.queueObservedCodexMessage).not.toHaveBeenCalled(); expect(api.changePromptQueue).not.toHaveBeenCalled(); expect(api.sendPrompt).not.toHaveBeenCalled();
});

it('backs off after unsupported and rediscovers owners even without manual retry', async () => {
  vi.useFakeTimers(); const { api, control } = setup(status({ state: 'unsupported', items: [] })); await settle();
  expect(control.hasCapability).toBe(true);
  await vi.advanceTimersByTimeAsync(20000); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(1);
  await control.refresh(); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10000); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(2);
  api.observedCodexNativeQueueStatus.mockResolvedValue(status()); await vi.advanceTimersByTimeAsync(50_000);
  expect(control.getSnapshot().phase).toBe('ready');
  await vi.advanceTimersByTimeAsync(5000); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(4);
});

it('offers manual retry for a backend unsupported response, but no button without the capability', () => {
  const { control } = setup(status({ state: 'unsupported', items: [] }));
  const present = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t: MESSAGES.en, control, view: { phase: 'unsupported', refreshing: false } }));
  expect(present).toContain(MESSAGES.en.observedCodexNativeQueue.refresh); expect(present).toContain('<button');
  const missing = createCodexNativeQueueControl({} as AgentHostApi, id, threadId);
  expect(missing.hasCapability).toBe(false);
  const absent = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t: MESSAGES.en, control: missing, view: missing.getSnapshot() }));
  expect(absent).not.toContain('<button');
});

it('stops while hidden or paused, clears contents immediately, and fetches again on resume', async () => {
  vi.useFakeTimers(); const { api, control } = setup(); await settle();
  control.setVisible(false); expect(control.getSnapshot().status).toBeUndefined();
  await vi.advanceTimersByTimeAsync(15000); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(1);
  control.setVisible(true); await settle(); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(2);
  control.setDisabled(true); expect(control.getSnapshot()).toEqual({ phase: 'paused', refreshing: false });
  await vi.advanceTimersByTimeAsync(10000); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(2);
  control.setDisabled(false); await settle(); expect(api.observedCodexNativeQueueStatus).toHaveBeenCalledTimes(3);
});

it.each(['pause', 'hide', 'unmount'] as const)('ignores a late result after %s', async action => {
  const pending = deferred<ObservedCodexNativeQueueStatus>(); const { api, control } = setup(); await settle();
  api.observedCodexNativeQueueStatus.mockReturnValueOnce(pending.promise); const read = control.refresh();
  if (action === 'pause') control.setDisabled(true);
  if (action === 'hide') control.setVisible(false);
  if (action === 'unmount') stops.pop()!();
  pending.resolve(status({ items: [{ id: 'late', text: 'Late secret', nonTextItems: 0 }] })); await read;
  expect(control.getSnapshot().status).toBeUndefined();
});

it('a stale response cannot overwrite a newer resumed source snapshot', async () => {
  const old = deferred<ObservedCodexNativeQueueStatus>(); const { api, control } = setup(); await settle();
  api.observedCodexNativeQueueStatus.mockReturnValueOnce(old.promise); const pending = control.refresh();
  control.setDisabled(true); control.setDisabled(false); await settle();
  old.resolve(status({ items: [{ id: 'old', text: 'Stale', nonTextItems: 0 }] })); await pending;
  expect(control.getSnapshot().status?.items[0]?.text).toBe('Original prompt');
});

it('source navigation starts empty and rejects session or native thread mismatches', async () => {
  const { api, control } = setup(); await settle();
  const next = createCodexNativeQueueControl(api as unknown as AgentHostApi, 'next-observed', 'next-thread');
  expect(next.getSnapshot().status).toBeUndefined(); stops.push(next.start()); await settle();
  expect(next.getSnapshot().phase).toBe('unavailable'); expect(next.getSnapshot().status).toBeUndefined();
  api.observedCodexNativeQueueStatus.mockResolvedValueOnce(status({ threadId: 'other-thread' }));
  await control.refresh(); expect(control.getSnapshot()).toEqual({ phase: 'unavailable', refreshing: false });
});

it('invalidates a pending result when the API binding changes', async () => {
  const pending = deferred<ObservedCodexNativeQueueStatus>(); const { api, control } = setup(); await settle();
  api.observedCodexNativeQueueStatus.mockReturnValueOnce(pending.promise); const read = control.refresh();
  api.observedCodexNativeQueueStatus = vi.fn(async () => status({ items: [] }));
  pending.resolve(status()); await read;
  expect(control.getSnapshot()).toEqual({ phase: 'unavailable', refreshing: false });
});

it.each(['private', 'unavailable', 'unsupported'] as const)('clears a previous body on %s without treating it as an empty queue', async state => {
  const { api, control } = setup(); await settle();
  api.observedCodexNativeQueueStatus.mockResolvedValueOnce(status({ state })); await control.refresh();
  expect(control.getSnapshot()).toMatchObject({ phase: state, status: { state, items: [] } });
  expect(JSON.stringify(control.getSnapshot())).not.toContain('Original prompt');
});

it('does not expose host error details and supports older hosts without reading', async () => {
  const { api, control } = setup(); await settle();
  api.observedCodexNativeQueueStatus.mockRejectedValueOnce(new Error('private diagnostic')); await control.refresh();
  expect(control.getSnapshot()).toEqual({ phase: 'unavailable', refreshing: false });
  const unsupported = createCodexNativeQueueControl({} as AgentHostApi, id, threadId); stops.push(unsupported.start());
  await unsupported.refresh(); expect(unsupported.getSnapshot()).toEqual({ phase: 'unsupported', refreshing: false });
});

it('bounds item count, text length and combined UTF-8 display data', () => {
  const many = status({ items: Array.from({ length: 60 }, (_, n) => ({ id: `item-${n}`, text: '界'.repeat(17000), nonTextItems: 2 })) });
  const safe = validateCodexNativeQueue(many, id, threadId);
  expect(safe.items.length).toBeLessThanOrEqual(50); expect(safe.truncated).toBe(true);
  expect(safe.items.every(item => item.text.length <= 16000)).toBe(true);
  expect(safe.items.reduce((bytes, item) => bytes + new TextEncoder().encode(item.text).byteLength, 0)).toBeLessThanOrEqual(CODEX_NATIVE_QUEUE_LIMITS.bytes);
  expect(validateCodexNativeQueue(status({ items: many.items.map(item => ({ ...item, text: '' })) }), id, threadId).items).toHaveLength(50);
});

it('accepts JSON escaping without treating it as raw prompt bytes', () => {
  const escaped = status({ items: Array.from({ length: 16 }, (_, n) => ({ id: `item-${n}`, text: '\0'.repeat(16000), nonTextItems: 0 })) });
  const safe = validateCodexNativeQueue(escaped, id, threadId);
  expect(safe.truncated).toBeUndefined(); expect(safe.items).toEqual(escaped.items);
  expect(new TextEncoder().encode(JSON.stringify(safe)).byteLength).toBeGreaterThan(CODEX_NATIVE_QUEUE_LIMITS.bytes);
});

it.each([
  { items: [{ id: 'entry', text: 'body', nonTextItems: -1 }] },
  { items: [{ id: 'entry', text: 'body', nonTextItems: 1.5 }] },
  { items: [{ id: 'entry', text: 'body', nonTextItems: 1025 }] },
  { observedAt: 'invalid date' },
  { items: [{ id: 'same', text: '', nonTextItems: 0 }, { id: 'same', text: '', nonTextItems: 0 }] },
])('rejects malformed source data', patch => {
  expect(() => validateCodexNativeQueue(status(patch), id, threadId)).toThrow();
});

it.each(['en', 'id'] as const)('renders safe clickable links and escaped markup with honest read-only snapshot copy (%s)', language => {
  const { control } = setup(); const t = MESSAGES[language];
  const source = status({ observedAt: '2026-11-09T00:00:00Z', items: [{ id: 'item', text: '<script>private()</script>\n[link](https://example.com/file)', nonTextItems: 2 }] });
  const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t, control, view: { phase: 'ready', status: source, refreshing: false } }));
  expect(html).toContain(t.observedCodexNativeQueue.helper); expect(html).toContain('&lt;script&gt;');
  expect(html).toContain('href="https://example.com/file"'); expect(html).toContain(t.observedCodexNativeQueue.nonText.replace('{count}', '2'));
  expect(html).not.toMatch(/<(?:script|img|textarea|input)\b/); expect(html.match(/<button/g)).toHaveLength(1);
  expect(html).toContain('dateTime="2026-11-09T00:00:00Z"');
});

it('masks ready contents synchronously when paused, and non-Codex/managed sources never mount the reader', () => {
  const { api, control } = setup();
  const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t: MESSAGES.en, control, disabled: true, view: { phase: 'ready', status: status(), refreshing: false } }));
  expect(html).not.toContain('Original prompt'); expect(html).toContain(MESSAGES.en.observedCodexNativeQueue.states.paused);
  api.observedCodexNativeQueueStatus.mockClear();
  for (const session of [{ id, control: 'managed' }, { id, control: 'observed', observation: { sourceId: 'hermes' } }]) {
    expect(renderToStaticMarkup(createElement(ObservedCodexNativeQueue, { t: MESSAGES.en, agents: api as unknown as AgentHostApi, session: session as SessionSummary }))).toBe('');
  }
  expect(api.observedCodexNativeQueueStatus).not.toHaveBeenCalled();
});

it('renders ready empty differently from unavailable, private and unsupported', () => {
  const { control } = setup(); const t = MESSAGES.en;
  const empty = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t, control, view: { phase: 'ready', status: status({ items: [] }), refreshing: false } }));
  expect(empty).toBe('');
  for (const phase of ['unavailable', 'private', 'unsupported'] as const) {
    const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t, control, view: { phase, refreshing: false } }));
    expect(html).not.toContain(t.observedCodexNativeQueue.empty); expect(html).toContain(t.observedCodexNativeQueue.states[phase]);
  }
});

it('validates passive attachment metadata and drops remote previews independently of the host', () => {
  const safe = validateCodexNativeQueue(status({ items: [{ id: 'media', text: '', nonTextItems: 2, attachments: [
    { kind: 'image', name: 'image.png', thumbnail: 'https://example.com/tracker.png' }, { kind: 'file', name: 'notes.md' },
  ] }] }), id, threadId);
  expect(safe.items[0]?.attachments).toEqual([{ kind: 'image', name: 'image.png' }, { kind: 'file', name: 'notes.md' }]);
  for (const name of ['/tmp/private.png', '..\\private.png', 'bad\0name']) {
    expect(() => validateCodexNativeQueue(status({ items: [{ id: 'media', text: '', nonTextItems: 1,
      attachments: [{ kind: 'image', name }] }] }), id, threadId)).toThrow();
  }
  const privateStatus = validateCodexNativeQueue(status({ state: 'private', items: safe.items }), id, threadId);
  expect(privateStatus.items).toEqual([]);
});

it('polls observedNativeQueueStatus and renders Antigravity native queue labels', async () => {
  const agyId = 'session-agy', cascadeId = 'cascade-1';
  const api: AgentHostApi = {
    observedNativeQueueStatus: vi.fn(async () => ({
      sessionId: agyId,
      threadId: cascadeId,
      state: 'ready' as const,
      observedAt: '2026-11-13T00:00:00Z',
      items: [{ id: 'queued-1', text: 'Next cascade prompt', nonTextItems: 0, truncated: false }],
      truncated: false,
    })),
  } as unknown as AgentHostApi;
  const control = createCodexNativeQueueControl(api, agyId, cascadeId, 'antigravity');
  const stop = control.start();
  await settle();
  expect(api.observedNativeQueueStatus).toHaveBeenCalledWith(agyId);
  const view = control.getSnapshot();
  expect(view.phase).toBe('ready');
  const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t: MESSAGES.en,
    control,
    view,
    sourceLabel: 'Antigravity',
  }));
  expect(html).toContain('Next cascade prompt');
  expect(html).toContain('Antigravity');
  expect(html).toContain('Waiting · 1');
  expect(html).toContain('<details class="observed-queue-item">');
  expect(html).not.toContain('draggable="true"');
  expect(html).not.toContain('Codex');
  stop();
});

it('accepts only valid Antigravity enqueue grants for the complete observed cascade', () => {
  const antigravityEnqueue = { revision: 'a'.repeat(64), model: 'Gemini' };
  const withGrant = status({ antigravityEnqueue, writeEnabled: true, addEnabled: true, revision: 'codex-revision' });
  expect(validateCodexNativeQueue(withGrant, id, threadId, 'antigravity')).toEqual(status({ antigravityEnqueue }));
  expect(validateCodexNativeQueue(withGrant, id, threadId, 'codex').antigravityEnqueue).toBeUndefined();
  for (const patch of [{ truncated: true }, { queueUnavailable: true }, { threadId: undefined },
    { antigravityEnqueue: { ...antigravityEnqueue, model: 'Bad\0model' } }, { antigravityEnqueue: { ...antigravityEnqueue, revision: 'malformed' } }]) {
    expect(validateCodexNativeQueue({ ...withGrant, ...patch }, id, threadId, 'antigravity').antigravityEnqueue).toBeUndefined();
  }
  expect(validateCodexNativeQueue({ ...withGrant, state: 'private' }, id, threadId, 'antigravity').antigravityEnqueue).toBeUndefined();
});

const removalRevision = 'd'.repeat(64);
const removableMessage = { id: 'native-entry', text: '  /literal <b>example</b>\nReview the queue.  ', nonTextItems: 0,
  antigravityRemoval: { revision: removalRevision } };
const removalReview = { itemId: removableMessage.id, text: removableMessage.text, revision: removalRevision };

it('only exposes removal grants for complete text items in the matching Antigravity queue', () => {
  const snapshot = status({ items: [removableMessage] });
  expect(validateCodexNativeQueue(snapshot, id, threadId, 'antigravity').items).toEqual(snapshot.items);
  for (const sourceId of ['codex', 'claude-code', undefined]) {
    expect(validateCodexNativeQueue(snapshot, id, threadId, sourceId).items[0]?.antigravityRemoval).toBeUndefined();
  }
  for (const patch of [{ state: 'private' as const }, { queueUnavailable: true }, { threadId: undefined }, { truncated: true },
    { items: [removableMessage, { id: 'truncated', text: 'Other message', truncated: true, nonTextItems: 0 }] }]) {
    expect(validateCodexNativeQueue({ ...snapshot, ...patch }, id, threadId, 'antigravity').items[0]?.antigravityRemoval).toBeUndefined();
  }
  for (const patch of [{ text: ' ' }, { text: '[Attached file: example.png]' }, { text: 'invalid\0text' },
    { text: 'x'.repeat(CODEX_NATIVE_QUEUE_LIMITS.text + 1) }, { id: ' other' }, { id: 'invalid\0id' }, { nonTextItems: 1 },
    { nonTextItems: 1, attachments: [{ kind: 'image' as const }] }, { antigravityRemoval: { revision: 'D'.repeat(64) } },
    { antigravityRemoval: { revision: removalRevision + '\n' } }]) {
    const safe = validateCodexNativeQueue(status({ items: [{ ...removableMessage, ...patch }] }), id, threadId, 'antigravity');
    expect(safe.items[0]?.antigravityRemoval).toBeUndefined();
  }
});

function setupRemoval() {
  const read = vi.fn(async () => status({ items: [removableMessage] }));
  const remove = vi.fn(async ({ operationId }: AntigravityQueueRemoval): Promise<AntigravityQueueReceipt> => ({ sessionId: id, threadId, operationId, outcome: 'confirmed' }));
  const outbox = vi.fn();
  const api = { observedNativeQueueStatus: read, removeObservedAntigravity: (_sessionId: string, input: AntigravityQueueRemoval) => remove(input), changePromptQueue: outbox };
  const control = createCodexNativeQueueControl(api as unknown as AgentHostApi, id, threadId, 'antigravity');
  stops.push(control.start());
  return { api, control, outbox, read, remove };
}

it.each(['en', 'id'] as const)('shows a labeled Antigravity removal action and reviews the exact text only after opening it (%s)', async language => {
  const { control, remove } = setupRemoval(); await settle();
  const t = MESSAGES[language], c = t.observedCodexNativeQueue;
  const render = (disabled = false) => renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, view: control.getSnapshot(), sourceLabel: 'Antigravity', disabled,
  }));
  expect(render()).toContain(c.antigravityRemoveReviewItem.replace('{number}', '1'));
  expect(render()).not.toContain(c.antigravityRemoveConfirm);
  expect(control.reviewAntigravityRemoval(removalReview)).toBe(true);
  const review = render();
  expect(review).toContain(c.antigravityRemoveTitle);
  expect(review).toContain(c.antigravityRemoveHint);
  expect(review).toContain('<blockquote dir="auto">  /literal &lt;b&gt;example&lt;/b&gt;\nReview the queue.  </blockquote>');
  expect(review).toContain(c.antigravityRemoveConfirm);
  expect(review).toContain(t.promptQueue.cancel);
  expect(render(true)).not.toContain('Review the queue.');
  control.cancelAntigravityRemoval(); await control.removeAntigravity();
  expect(remove).not.toHaveBeenCalled();
  expect(render()).not.toContain(c.antigravityRemoveConfirm);
});

it('withdraws only once from the original Antigravity queue and reports a matching receipt', async () => {
  const { control, outbox, read, remove } = setupRemoval(); await settle();
  const result = deferred<AntigravityQueueReceipt>();
  remove.mockReturnValueOnce(result.promise);
  expect(control.reviewAntigravityRemoval(removalReview)).toBe(true);
  const pending = control.removeAntigravity();
  await control.removeAntigravity();
  expect(control.getSnapshot().antigravityRemoving).toBe(true);
  expect(remove).toHaveBeenCalledExactlyOnceWith({ itemId: removableMessage.id, revision: removalRevision, operationId: expect.any(String) });
  read.mockResolvedValueOnce(status({ items: [] }));
  result.resolve({ sessionId: id, threadId, operationId: remove.mock.calls[0]![0].operationId, outcome: 'confirmed' });
  await pending;
  expect(control.getSnapshot()).toMatchObject({ antigravityRemovalNotice: 'confirmed', status: { items: [] } });
  expect(outbox).not.toHaveBeenCalled();
});

it.each(['changed', 'unknown', 'wrong receipt', 'network error'] as const)('requires manual refresh and another review after %s', async outcome => {
  vi.useFakeTimers();
  const { control, remove } = setupRemoval(); await settle();
  if (outcome === 'network error') remove.mockRejectedValueOnce(new Error('Connection closed'));
  else remove.mockImplementationOnce(async ({ operationId }) => ({ sessionId: id, threadId,
    operationId: outcome === 'wrong receipt' ? 'different-operation' : operationId, outcome: outcome === 'wrong receipt' ? 'confirmed' : outcome }));
  expect(control.reviewAntigravityRemoval(removalReview)).toBe(true);
  await control.removeAntigravity();
  expect(control.getSnapshot().antigravityRemovalNotice).toBe(outcome === 'changed' ? 'changed' : 'unknown');
  await vi.advanceTimersByTimeAsync(5000);
  expect(control.reviewAntigravityRemoval(removalReview)).toBe(false);
  await control.refresh();
  expect(control.reviewAntigravityRemoval(removalReview)).toBe(true);
  expect(remove).toHaveBeenCalledTimes(1);
});

it.each(['revision', 'text', 'privacy', 'pause', 'hide', 'session'] as const)('discards an open removal review after a change in %s', async change => {
  const { control, read, remove } = setupRemoval(); await settle();
  expect(control.reviewAntigravityRemoval(removalReview)).toBe(true);
  if (change === 'pause') control.setDisabled(true);
  else if (change === 'hide') control.setVisible(false);
  else {
    const item = change === 'revision' ? { ...removableMessage, antigravityRemoval: { revision: 'e'.repeat(64) } }
      : change === 'text' ? { ...removableMessage, text: 'Updated text' } : removableMessage;
    const changed = status({ items: [item], ...(change === 'privacy' ? { state: 'private' } : {}), ...(change === 'session' ? { sessionId: 'other-session' } : {}) });
    read.mockResolvedValueOnce(changed);
    await control.refresh();
  }
  expect(control.getSnapshot().antigravityRemoval).toBeUndefined();
  await control.removeAntigravity();
  expect(remove).not.toHaveBeenCalled();
});

it('uses Antigravity wording for unavailable states and never previews hidden text', () => {
  const { control } = setup();
  const t = MESSAGES.en;
  const unavailable = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, sourceLabel: 'Antigravity', onGoalAccess: vi.fn(), view: { phase: 'unavailable', refreshing: false },
  }));
  expect(unavailable).toContain(t.observedCodexNativeQueue.antigravityStatusUnavailable);
  expect(unavailable).not.toContain('Codex');
  const hidden = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, sourceLabel: 'Antigravity', view: { phase: 'private', refreshing: false },
  }));
  expect(hidden).not.toContain('Original prompt');
});

const antigravityGoal = { status: 'active', objective: 'Review native goal', instanceId: 'a'.repeat(64) } as const;

it('requires exact source and instance evidence for Antigravity goals without hiding a valid queue', () => {
  const withGoal = status({ goal: antigravityGoal });
  expect(validateCodexNativeQueue(withGoal, id, threadId, 'antigravity').goal).toEqual(antigravityGoal);
  expect(validateCodexNativeQueue(withGoal, id, threadId, 'claude-code').goal).toBeUndefined();
  expect(validateCodexNativeQueue(withGoal, id, threadId).goal).toBeUndefined();
  expect(() => validateCodexNativeQueue(withGoal, 'different-session', threadId, 'antigravity')).toThrow();
  expect(() => validateCodexNativeQueue(withGoal, id, 'different-thread', 'antigravity')).toThrow();
  for (const patch of [
    { threadId: undefined },
    { goal: { ...antigravityGoal, instanceId: undefined } },
    { goal: { ...antigravityGoal, instanceId: 'A'.repeat(64) } },
    { goal: { ...antigravityGoal, instanceId: 'a'.repeat(64) + '\n' } },
    { goal: { ...antigravityGoal, status: 'finished' as ObservedCodexNativeGoal['status'] } },
    { goal: { ...antigravityGoal, status: 'paused' as const } },
    { goal: { ...antigravityGoal, objective: 'hidden\0text' } },
    { goal: null },
  ]) {
    const safe = validateCodexNativeQueue({ ...withGoal, ...patch }, id, threadId, 'antigravity');
    expect(safe.goal).toBeUndefined();
    expect(safe.items).toEqual(withGoal.items);
  }
  expect(validateCodexNativeQueue({ ...withGoal, state: 'private' }, id, threadId, 'antigravity'))
    .toEqual({ sessionId: id, state: 'private', items: [] });
});

it.each(['en', 'id'] as const)('shows read-only Antigravity goal status separately from an unavailable queue (%s)', language => {
  const t = MESSAGES[language], c = t.observedCodexNativeQueue;
  const { control } = setup();
  for (const lifecycle of ['active', 'complete', 'cancelled'] as const) {
    const safe = validateCodexNativeQueue(status({
      goal: { ...antigravityGoal, status: lifecycle }, queueUnavailable: true, writeEnabled: true, addEnabled: true, revision: 'writable',
    }), id, threadId, 'antigravity');
    const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
      t, control, sourceLabel: 'Antigravity', onTeamGoal: vi.fn(), onFollowSource: vi.fn(),
      view: { phase: 'ready', status: safe, refreshing: false },
    }));
    expect(html).toContain(antigravityGoal.objective);
    expect(html).toContain(c.statesGoal[lifecycle]);
    expect(html).toContain(c.antigravityGoalSnapshot);
    expect(html).toContain(c.antigravitySnapshotUnavailable);
    expect(html).toContain(c.antigravityGoalReadOnly);
    expect(html).toContain(c.reviewTeam);
    if (lifecycle === 'active') expect(html).toContain(c.followTeam);
    else expect(html).not.toContain(c.followTeam);
    for (const forbidden of [c.antigravitySnapshot, c.newGoal, c.editGoal, c.pauseGoal, c.resumeGoal, c.clearGoalReview,
      'observed-queue-count', 'Original prompt', antigravityGoal.instanceId]) expect(html).not.toContain(forbidden);
  }
  const oldHost = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, sourceLabel: 'Antigravity',
    view: { phase: 'ready', refreshing: false, status: status({ goal: { ...antigravityGoal, instanceId: undefined } }) },
  }));
  expect(oldHost).toContain(c.antigravityGoalUnavailable);
  expect(oldHost).toContain('Original prompt');
  expect(oldHost).not.toContain(antigravityGoal.objective);
});

it('binds every change to the displayed revision and prevents duplicate writes or replay after a hidden response', async () => {
  const writable = status({ writeEnabled: true, addEnabled: true, revision: 'r1', goal: null });
  const result = deferred<ObservedCodexNativeQueueStatus>();
  const write = vi.fn(() => result.promise);
  const api = { observedCodexNativeQueueStatus: async () => writable, mutateObservedCodexNativeQueue: write };
  const control = createCodexNativeQueueControl(api as unknown as AgentHostApi, id, threadId, 'codex');
  stops.push(control.start()); await settle();
  const input = { action: 'add', text: 'New task', revision: 'r1' } as const;
  expect(await control.mutate({ ...input, revision: 'stale' })).toBe(false);
  expect(control.getSnapshot().notice).toBe('changed');
  expect(write).not.toHaveBeenCalled();
  const pending = control.mutate(input);
  expect(await control.mutate(input)).toBe(false);
  control.setVisible(false);
  result.resolve(status({ items: [], revision: 'r2' }));
  expect(await pending).toBe(false);
  expect(control.getSnapshot().status).toBeUndefined();
  expect(await control.mutate(input)).toBe(false);
  expect(write).toHaveBeenCalledExactlyOnceWith(id, input);
});

it('refreshes after an uncertain change without repeating it and keeps an empty queue with a goal visible', async () => {
  const snapshot = status({ items: [], writeEnabled: true, revision: 'r1', goal: { objective: 'Verify changes', status: 'paused' } });
  const read = vi.fn(async () => snapshot), write = vi.fn(async () => { throw new Error('Connection closed'); });
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: read, mutateObservedCodexNativeQueue: write } as unknown as AgentHostApi, id, threadId, 'codex');
  stops.push(control.start()); await settle();
  expect(await control.mutate({ action: 'resumeGoal', revision: 'r1' })).toBe(false);
  await settle();
  expect(read).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledTimes(1);
  expect(control.getSnapshot().notice).toBe('uncertain');
  const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t: MESSAGES.id, control, view: control.getSnapshot() }));
  expect(html).toContain('Verify changes');
  expect(html).toContain(MESSAGES.id.observedCodexNativeQueue.statesGoal.paused);
  expect(validateCodexNativeQueue({ ...snapshot, state: 'unavailable' }, id, threadId).goal).toBeUndefined();
});

it('offers a separate clear review only for known non-active goals and displays the exact objective before confirmation', () => {
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: async () => status(),
    mutateObservedCodexNativeQueue: vi.fn(async () => status()) } as unknown as AgentHostApi, id, threadId, 'codex');
  const t = MESSAGES.en;
  const goal = { objective: 'Remove this exact goal', status: 'paused' as const };
  const review = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, view: { phase: 'ready', status: status({ items: [], writeEnabled: true, revision: 'r1', goal }), refreshing: false },
  }));
  expect(review).toContain(t.observedCodexNativeQueue.clearGoalReview);
  const confirmation = renderToStaticMarkup(createElement(NativeQueueEditor, {
    t, control, editor: { action: 'clearGoal', objective: goal.objective, revision: 'r1' }, revision: 'r1', busy: false, close: () => {},
  }));
  expect(confirmation).toContain(t.observedCodexNativeQueue.clearGoalWarning);
  expect(confirmation).toContain('Remove this exact goal');
  expect(confirmation).toContain(t.observedCodexNativeQueue.clearGoalConfirm);
  const active = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, view: { phase: 'ready', status: status({ items: [], writeEnabled: true, revision: 'r1', goal: { ...goal, status: 'active' } }), refreshing: false },
  }));
  expect(active).not.toContain(t.observedCodexNativeQueue.clearGoalReview);
  const truncated = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, view: { phase: 'ready', status: status({ items: [], writeEnabled: true, revision: 'r1', goal: { ...goal, truncated: true } }), refreshing: false },
  }));
  expect(truncated).not.toContain(t.observedCodexNativeQueue.clearGoalReview);
});

it.each(['active', 'paused'] as const)('offers completion review only for a writable, identified, complete Codex %s goal', lifecycle => {
  const goal = { objective: 'Finish the reviewed task', status: lifecycle, codexCreatedAt: 1_700_000_123 } as const;
  const write = vi.fn(async () => status());
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: async () => status(),
    mutateObservedCodexNativeQueue: write } as unknown as AgentHostApi, id, threadId, 'codex');
  const t = MESSAGES.en, c = t.observedCodexNativeQueue;
  const render = (snapshot: ObservedCodexNativeQueueStatus) => renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, view: { phase: 'ready', status: snapshot, refreshing: false },
  }));
  const review = render(status({ writeEnabled: true, revision: 'r1', goal }));
  expect(review).toContain(c.completeGoalReview);
  expect(renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, sourceLabel: 'Claude Code', view: { phase: 'ready', status: status({ writeEnabled: true, revision: 'r1', goal }), refreshing: false },
  }))).not.toContain(c.completeGoalReview);
  expect(write).not.toHaveBeenCalled();
  const confirmation = renderToStaticMarkup(createElement(NativeQueueEditor, {
    t, control, editor: { action: 'completeGoal', objective: goal.objective, codexCreatedAt: goal.codexCreatedAt, revision: 'r1' } as const,
    revision: 'r1', busy: false, close: () => {},
  }));
  expect(confirmation).toContain(c.completeGoalWarning);
  expect(confirmation).toContain(goal.objective);
  expect(confirmation).toContain(c.completeGoalConfirm);
  expect(confirmation).not.toMatch(/<(?:textarea|input)\b/);
  expect(write).not.toHaveBeenCalled();
  for (const snapshot of [
    status({ revision: 'r1', goal }),
    status({ writeEnabled: true, revision: 'r1', goal: { ...goal, codexCreatedAt: undefined } }),
    status({ writeEnabled: true, revision: 'r1', goal: { ...goal, truncated: true } }),
    status({ writeEnabled: true, revision: 'r1', truncated: true, goal }),
    status({ writeEnabled: true, revision: 'r1', queueUnavailable: true, goal }),
    status({ writeEnabled: true, revision: 'r1', goal: { ...goal, status: 'blocked' } }),
    status({ writeEnabled: true, revision: 'r1', goal: { ...goal, status: 'usageLimited' } }),
    status({ writeEnabled: true, revision: 'r1', goal: { ...goal, status: 'complete' } }),
  ]) expect(render(snapshot)).not.toContain(c.completeGoalReview);
});

it('never offers completion for a CLI goal without a positive Codex creation timestamp', () => {
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: async () => status(),
    mutateObservedCodexNativeQueue: vi.fn() } as unknown as AgentHostApi, id, threadId, 'codex');
  const t = MESSAGES.en;
  for (const codexCreatedAt of [undefined, 0, -1]) {
    const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
      t, control, view: { phase: 'ready', refreshing: false, status: status({ writeEnabled: true, revision: 'r1',
        goal: { objective: 'CLI goal without identity evidence', status: 'active', codexCreatedAt } }) },
    }));
    expect(html).not.toContain(t.observedCodexNativeQueue.completeGoalReview);
  }
});

it.each([true, false])('reconciles a lost completion reply against the original creation stamp only (matched %s)', async same => {
  const input = { action: 'completeGoal', revision: 'r1', objective: 'Finish this task', codexCreatedAt: 1_700_000_123 } as const;
  const goal = { objective: input.objective, codexCreatedAt: input.codexCreatedAt };
  const initial = status({ writeEnabled: true, revision: 'r1', goal: { ...goal, status: 'paused' } });
  const current = status({ writeEnabled: true, revision: 'r2',
    goal: { ...goal, codexCreatedAt: goal.codexCreatedAt + (same ? 0 : 1), status: 'complete' } });
  const read = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(current).mockResolvedValue(initial);
  const write = vi.fn().mockRejectedValue(new Error('No reply'));
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: read,
    mutateObservedCodexNativeQueue: write } as unknown as AgentHostApi, id, threadId, 'codex');
  stops.push(control.start()); await settle();
  expect(await control.mutate(input)).toBe(false);
  await settle();
  expect(control.getSnapshot().notice).toBe(same ? 'observedComplete' : 'uncertain');
  await control.refresh();
  expect(control.getSnapshot().notice).not.toBe('observedComplete');
  expect(write).toHaveBeenCalledTimes(1);
});

it('completes only the exact reviewed Codex goal and requires a changed revision with unchanged queue items', async () => {
  const initial = status({ writeEnabled: true, revision: 'r1', goal: { objective: 'Finish this task', status: 'active', codexCreatedAt: 1_700_000_123 } });
  const completed = status({ writeEnabled: true, revision: 'r2', goal: { objective: 'Finish this task', status: 'complete', codexCreatedAt: 1_700_000_123 } });
  const write = vi.fn(async () => completed);
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: async () => initial,
    mutateObservedCodexNativeQueue: write } as unknown as AgentHostApi, id, threadId, 'codex');
  stops.push(control.start()); await settle();
  const input = { action: 'completeGoal', revision: 'r1', objective: 'Finish this task', codexCreatedAt: 1_700_000_123 } as const;
  expect(await control.mutate(input)).toBe(true);
  expect(write).toHaveBeenCalledExactlyOnceWith(id, input);
  expect(control.getSnapshot()).toMatchObject({ notice: 'saved', status: { revision: 'r2', goal: { status: 'complete' }, items: initial.items } });
});

it.each([
  { name: 'revision', patch: { revision: 'stale' } },
  { name: 'objective', patch: { objective: 'Another goal' } },
  { name: 'creation time', patch: { codexCreatedAt: 1_700_000_124 } },
])('refuses a stale completion review when its $name changed', async ({ patch }) => {
  const initial = status({ writeEnabled: true, revision: 'r1', goal: { objective: 'Finish this task', status: 'active', codexCreatedAt: 1_700_000_123 } });
  const write = vi.fn(async () => initial);
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: async () => initial,
    mutateObservedCodexNativeQueue: write } as unknown as AgentHostApi, id, threadId, 'codex');
  stops.push(control.start()); await settle();
  const input = { action: 'completeGoal', revision: 'r1', objective: 'Finish this task', codexCreatedAt: 1_700_000_123, ...patch } as const;
  expect(await control.mutate(input)).toBe(false);
  expect(control.getSnapshot().notice).toBe('changed');
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { name: 'same revision', patch: { revision: 'r1' } },
  { name: 'different objective', patch: { goal: { objective: 'Different task', status: 'complete' as const, codexCreatedAt: 1_700_000_123 } } },
  { name: 'wrong goal status', patch: { goal: { objective: 'Finish this task', status: 'paused' as const, codexCreatedAt: 1_700_000_123 } } },
  { name: 'wrong creation time', patch: { goal: { objective: 'Finish this task', status: 'complete' as const, codexCreatedAt: 1_700_000_124 } } },
  { name: 'altered queue', patch: { items: [{ id: 'other-entry', text: 'Changed prompt', nonTextItems: 0 }] } },
])('treats a completion response with $name as uncertain and blocks repeat writes', async ({ patch }) => {
  const initial = status({ writeEnabled: true, revision: 'r1', goal: { objective: 'Finish this task', status: 'active', codexCreatedAt: 1_700_000_123 } });
  const response = status({ writeEnabled: true, revision: 'r2', goal: { objective: 'Finish this task', status: 'complete', codexCreatedAt: 1_700_000_123 }, ...patch });
  const write = vi.fn(async () => response);
  const control = createCodexNativeQueueControl({ observedCodexNativeQueueStatus: async () => initial,
    mutateObservedCodexNativeQueue: write } as unknown as AgentHostApi, id, threadId, 'codex');
  stops.push(control.start()); await settle();
  const input = { action: 'completeGoal', revision: 'r1', objective: 'Finish this task', codexCreatedAt: 1_700_000_123 } as const;
  expect(await control.mutate(input)).toBe(false);
  expect(control.getSnapshot().notice).toBe('uncertain');
  expect(await control.mutate(input)).toBe(false);
  expect(write).toHaveBeenCalledExactlyOnceWith(id, input);
});

it.each(['claude-code', 'antigravity'])('does not expose Codex writes on %s', async source => {
  const write = vi.fn();
  const api = { observedNativeQueueStatus: async () => status({ writeEnabled: true, revision: 'r1' }), mutateObservedCodexNativeQueue: write };
  const control = createCodexNativeQueueControl(api as unknown as AgentHostApi, id, threadId, source);
  stops.push(control.start()); await settle();
  expect(control.canMutate).toBe(false);
  expect(await control.mutate({ action: 'pauseGoal', revision: 'r1' })).toBe(false);
  expect(write).not.toHaveBeenCalled();
});

it('offers Team links only for identifiable active goals and complete text prompts', () => {
  const { control } = setup();
  const goal = { status: 'active' as const, objective: 'Review the plan' };
  const render = (sourceLabel: string, patch: Partial<ObservedCodexNativeQueueStatus> = {}) => {
    const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
      t: MESSAGES.en, control, sourceLabel, onTeamGoal: vi.fn(), onFollowSource: vi.fn(),
      view: { phase: 'ready', refreshing: false, status: status({ goal, ...patch }) },
    }));
    return html.split(MESSAGES.en.observedCodexNativeQueue.followTeam).length - 1;
  };
  for (const source of ['Codex', 'Claude Code']) {
    expect(render(source)).toBe(2);
    expect(render(source, { threadId: undefined })).toBe(0);
    expect(render(source, { goal: { ...goal, status: 'paused' }, items: [{ id: 'one', text: 'Image', nonTextItems: 1 }] })).toBe(0);
    expect(render(source, { goal: { ...goal, status: 'blocked' }, items: [{ id: 'one', text: '[Attached file: sample.png]', nonTextItems: 0 }] })).toBe(0);
  }
  expect(render('Antigravity')).toBe(1);
  expect(render('Antigravity', { goal: antigravityGoal })).toBe(2);
  expect(render('Antigravity', { goal: { ...antigravityGoal, truncated: true } })).toBe(1);
  expect(render('Claude Code', { goal: { ...goal, instanceId: threadId } })).toBe(2);
  for (const itemId of ['queuedMessages-1', 'queuedUserInputs-0', 'step-12']) {
    expect(render('Antigravity', { items: [{ id: itemId, text: 'By position', nonTextItems: 0 }] })).toBe(0);
  }
});

it.each([
  ['codex', 'Codex', 'en'], ['antigravity', 'Antigravity', 'id'], ['claude-code', 'Claude Code', 'en'],
] as const)('shows distinct Team progress beside exact %s goals and prompts (%s, %s)', (sourceId, sourceLabel, locale) => {
  const { control } = setup();
  const t = MESSAGES[locale], c = t.observedCodexNativeQueue;
  const workspaceId = 'workspace';
  const snapshot = validateCodexNativeQueue(status({
    goal: { objective: 'Review native goal', status: 'active',
      ...(sourceId === 'antigravity' ? { instanceId: antigravityGoal.instanceId }
        : sourceId === 'claude-code' ? { instanceId: threadId } : {}) },
    items: ['queued', 'running', 'paused', 'unlinked'].map(id => ({ id, text: `Prompt ${id}`, nonTextItems: 0 })),
    teamProgress: { workspaceId, sourceId, revision: 7, entries: [
      { state: 'completed' }, { itemId: 'queued', state: 'queued' }, { itemId: 'running', state: 'running' }, { itemId: 'paused', state: 'paused' },
    ] },
  }), id, threadId, sourceId);
  const render = (workspace?: string, provider = sourceId, disabled = false) => renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, sourceId: provider, sourceLabel, workspaceId: workspace, control, disabled, onTeamGoal: vi.fn(), onFollowSource: vi.fn(),
    view: { phase: 'ready', refreshing: false, status: snapshot },
  }));
  const html = render(workspaceId);
  const badge = (state: keyof typeof c.teamProgress) => `<span class="native-team-progress" data-state="${state}">${c.teamProgress[state]}</span>`;
  expect(html).toContain(`${c.statesGoal.active}</strong>${badge('completed')}`);
  for (const state of ['queued', 'running', 'paused'] as const) expect(html).toContain(`Prompt ${state}</span>${badge(state)}`);
  expect(html.split('class="native-team-progress"')).toHaveLength(5);
  expect(html.split(c.followTeam)).toHaveLength(6);
  expect(render('other-workspace')).not.toContain('native-team-progress');
  expect(render()).not.toContain('native-team-progress');
  expect(render(workspaceId, sourceId === 'codex' ? 'antigravity' : 'codex')).not.toContain('native-team-progress');
  expect(render(workspaceId, sourceId, true)).not.toContain('native-team-progress');

  const progress = snapshot.teamProgress!;
  const invalid = { ...progress, entries: [...progress.entries, { itemId: 'stale', state: 'running' as const }] };
  const sanitized = validateCodexNativeQueue({ ...snapshot, teamProgress: invalid }, id, threadId, sourceId);
  expect(sanitized.teamProgress).toBeUndefined();
  expect(sanitized.goal).toEqual(snapshot.goal);
  expect(sanitized.items).toEqual(snapshot.items);
});

it('shows a Team hold beside the original Codex quota status', () => {
  const { control } = setup();
  const t = MESSAGES.id, c = t.observedCodexNativeQueue;
  const workspaceId = 'workspace';
  const snapshot = validateCodexNativeQueue(status({ items: [],
    goal: { objective: 'Observe native quota', status: 'usageLimited', codexCreatedAt: 123 },
    teamProgress: { workspaceId, sourceId: 'codex', revision: 7, entries: [{ state: 'paused' }] },
  }), id, threadId, 'codex');
  const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
    t, control, workspaceId, onFollowSource: vi.fn(), view: { phase: 'ready', refreshing: false, status: snapshot },
  }));
  expect(html).toContain(`${c.statesGoal.usageLimited}</strong><span class="native-team-progress" data-state="paused">${c.teamProgress.paused}</span>`);
  expect(html).not.toContain(c.followTeam);
});

it('retains only valid native Codex creation markers for paired goal review', () => {
  const project = (codexCreatedAt: number, sourceId = 'codex') => validateCodexNativeQueue(
    status({ goal: { status: 'active', objective: 'Active objective', codexCreatedAt } }), id, threadId, sourceId).goal;
  expect(project(123)?.codexCreatedAt).toBe(123);
  for (const stamp of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(project(stamp)?.codexCreatedAt).toBeUndefined();
  expect(project(123, 'claude-code')?.codexCreatedAt).toBeUndefined();
});

it.each(['codex', 'antigravity', 'claude-code'])('supersedes a stale %s poll immediately after a Team write', async sourceId => {
  const old = deferred<ObservedCodexNativeQueueStatus>();
  const read = vi.fn(async () => status({ items: [] })).mockReturnValueOnce(old.promise);
  const api = { observedNativeQueueStatus: read, mutateObservedCodexNativeQueue: vi.fn(), removeObservedAntigravity: vi.fn() };
  const control = createCodexNativeQueueControl(api as unknown as AgentHostApi, id, threadId, sourceId);
  stops.push(control.start());
  await control.refreshAfterTeamWrite();
  expect(control.getSnapshot().status?.items).toEqual([]);
  old.resolve(status()); await settle();
  expect(control.getSnapshot().status?.items).toEqual([]);
  control.setVisible(false); await control.refreshAfterTeamWrite();
  expect(read).toHaveBeenCalledTimes(2);
  expect(api.mutateObservedCodexNativeQueue).not.toHaveBeenCalled();
  expect(api.removeObservedAntigravity).not.toHaveBeenCalled();
});

it.each([['codex', 'Codex', 'en'], ['antigravity', 'Antigravity', 'id'], ['claude-code', 'Claude Code', 'id']] as const)(
  'distinguishes a pending transfer review from a confirmed move in %s', (sourceId, sourceLabel, locale) => {
    const t = MESSAGES[locale], c = t.observedCodexNativeQueue;
    const { control } = setup();
    const workspaceId = 'workspace';
    for (const state of ['forwarded', 'review'] as const) {
      const snapshot = validateCodexNativeQueue(status({ teamProgress: { workspaceId, sourceId, revision: 8,
        entries: [{ itemId: 'entry', state }] } }), id, threadId, sourceId);
      if (sourceId === 'claude-code' && state === 'forwarded') {
        expect(snapshot.teamProgress).toBeUndefined();
        continue;
      }
      const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, {
        t, control, sourceId, sourceLabel, workspaceId, onFollowSource: vi.fn(), onTeamGoal: vi.fn(),
        view: { phase: 'ready', refreshing: false, status: snapshot },
      }));
      expect(html).toContain(c.teamProgress[state]);
      expect(html).toContain(state === 'review' ? c.transferPending : c.transferred);
      expect(html.includes(c.followTeam)).toBe(state === 'forwarded');
      expect(html.includes(c.reviewTeam)).toBe(state === 'forwarded');
      expect(html).toContain('Original prompt');
    }
  });
