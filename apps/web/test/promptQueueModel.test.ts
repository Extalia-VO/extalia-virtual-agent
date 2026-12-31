import type { AgentHostApi, PromptQueueItem, PromptQueueStatus } from '@extalia/platform';
import { afterEach, expect, it, vi } from 'vitest';
import { createPromptQueueControl } from '../src/chat/promptQueueModel';

const pending: PromptQueueItem = { id: 'first', state: 'pending', text: 'First prompt', createdAt: '2026-01-01T00:00:00Z' };
const second: PromptQueueItem = { ...pending, id: 'second', text: 'Second prompt' };
const status = (items: PromptQueueItem[] = [], patch: Partial<PromptQueueStatus> = {}): PromptQueueStatus => ({
  sessionId: 'session', revision: 'r1', supported: true, paused: true, maxTextLength: 16_000, items, ...patch,
});
const stops: Array<() => void> = [];

async function setup(initial = status([pending])) {
  const host = {
    promptQueueStatus: vi.fn(async () => initial),
    changePromptQueue: vi.fn(async () => status([pending, second], { revision: 'r2' })),
  };
  const control = createPromptQueueControl(host as unknown as AgentHostApi, 'session');
  const stop = control.start();
  stops.push(stop);
  await control.refresh();
  return { host, control, stop };
}

afterEach(() => stops.splice(0).forEach(stop => stop()));

it.each(['observing stops', 'session changes'])('blocks dispatch if %s while the fresh status is published', async cause => {
  const { host, control, stop } = await setup();
  const unsubscribe = control.subscribe(() => {
    const { busy, disabled } = control.getSnapshot();
    if (host.promptQueueStatus.mock.calls.length < 2 || !busy || disabled) return;
    if (cause === 'observing stops') control.setDisabled(true);
    else stop();
  });

  await expect(control.submit(second.text)).resolves.toBe(false);
  unsubscribe();
  expect(host.changePromptQueue).not.toHaveBeenCalled();
  expect(control.getSnapshot()).toMatchObject({ busy: false, delivery: 'failed' });
});

it('retains the last verified list and edit through a failed poll while blocking writes', async () => {
  const { host, control } = await setup();
  control.beginEdit(pending);
  control.setEditDraft('Keep this edit');
  host.promptQueueStatus.mockRejectedValueOnce(new Error('Transport offline'));
  await control.refresh();

  expect(control.getSnapshot()).toMatchObject({
    phase: 'error', status: { items: [pending] }, edit: { text: 'Keep this edit' },
  });
  expect(control.canSave()).toBe(false);
  await control.save();
  expect(host.changePromptQueue).not.toHaveBeenCalled();

  await control.refresh();
  expect(control.canSave()).toBe(true);
});

it('requires a later supported read before permitting an unconfirmed submission to be retried', async () => {
  const { host, control } = await setup(status());
  host.changePromptQueue.mockResolvedValueOnce(status());
  await expect(control.submit(second.text)).resolves.toBe(false);
  expect(control.getSnapshot().delivery).toBe('unknown');
  expect(control.allowRetry()).toBe(false);

  host.promptQueueStatus.mockResolvedValueOnce(status([], { supported: false }));
  await control.refresh();
  expect(control.allowRetry()).toBe(false);
  await control.refresh();
  expect(control.allowRetry()).toBe(true);
  expect(host.changePromptQueue).toHaveBeenCalledTimes(1);
});

it.each([
  { items: [pending], paused: true, preservePause: true, start: false },
  { items: [], paused: true, preservePause: true, start: true },
  { items: [pending], paused: false, preservePause: true, start: true },
  { items: [pending], paused: true, preservePause: false, start: true },
])('enqueues with start=$start when paused=$paused and preservePause=$preservePause ($items)', async ({ items, paused, preservePause, start }) => {
  const { host, control } = await setup(status(items, { paused }));

  await expect(control.submit(second.text, { preservePause })).resolves.toBe(true);
  expect(host.changePromptQueue).toHaveBeenCalledExactlyOnceWith('session', {
    action: 'add', revision: 'r1', text: second.text, start,
  });
});
