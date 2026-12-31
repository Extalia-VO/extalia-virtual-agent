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
  for (const itemId of ['queuedMessages-1', 'queuedUserInputs-0', 'step-12']) {
    expect(render('Antigravity', { items: [{ id: itemId, text: 'By position', nonTextItems: 0 }] })).toBe(0);
  }
});
