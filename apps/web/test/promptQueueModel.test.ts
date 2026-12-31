import type { AgentHostApi, AttachmentPreview, PromptAttachment, PromptQueueItem, PromptQueueStatus } from '@extalia/platform';
import { afterEach, expect, it, vi } from 'vitest';
import { createPromptQueueControl } from '../src/chat/promptQueueModel';

const pending: PromptQueueItem = { id: 'first', state: 'pending', text: 'First prompt', createdAt: '2026-01-01T00:00:00Z' };
const second: PromptQueueItem = { ...pending, id: 'second', text: 'Second prompt' };
const preview: AttachmentPreview = { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
const existing: PromptAttachment = { id: `att_${'a'.repeat(24)}`, name: 'original.png', mimeType: 'image/png', kind: 'image', size: 8 };
const uploaded: PromptAttachment = { ...existing, id: `att_${'b'.repeat(24)}`, name: 'replacement.png' };
const original = { ...pending, attachments: [existing] };
const image = new File([Uint8Array.from(atob(preview.data), char => char.charCodeAt(0))], uploaded.name, { type: uploaded.mimeType });
const status = (items: PromptQueueItem[] = [], patch: Partial<PromptQueueStatus> = {}): PromptQueueStatus => ({
  sessionId: 'session', revision: 'r1', supported: true, paused: true, maxTextLength: 16_000, items, ...patch,
});
const stops: Array<() => void> = [];

async function setup(initial = status([pending])) {
  const host = {
    promptQueueStatus: vi.fn(async () => initial),
    changePromptQueue: vi.fn(async () => status([pending, second], { revision: 'r2' })),
    uploadAttachment: vi.fn(async () => uploaded),
    removeAttachment: vi.fn(async () => undefined),
    attachmentPreview: vi.fn(async () => preview),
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

it('submits attachment-only prompts by ID and confirms the same IDs in the receipt', async () => {
  const { host, control } = await setup(status([pending], { supportsAttachments: true }));
  host.changePromptQueue.mockResolvedValueOnce(status([pending, { ...second, text: '', attachments: [uploaded] }], { revision: 'r2' }));

  await expect(control.submit('', { preservePause: true, attachmentIds: [uploaded.id] })).resolves.toBe(true);
  expect(host.changePromptQueue).toHaveBeenCalledExactlyOnceWith('session', {
    action: 'add', revision: 'r1', text: '', start: false, attachmentIds: [uploaded.id],
  });
  expect(control.getSnapshot().deliveryItemId).toBe(second.id);
});

it('rejects duplicate IDs and blocks submission if attachment support changes before admission', async () => {
  const { host, control } = await setup(status([], { supportsAttachments: true }));
  await expect(control.submit('', { attachmentIds: [uploaded.id, uploaded.id] })).resolves.toBe(false);
  host.promptQueueStatus.mockResolvedValueOnce(status());
  await expect(control.submit('', { attachmentIds: [uploaded.id] })).resolves.toBe(false);
  expect(host.changePromptQueue).not.toHaveBeenCalled();
  expect(control.getSnapshot().notice).toBe('stale');
});

it('does not accept a same-text receipt with a different attachment', async () => {
  const { host, control } = await setup(status([], { supportsAttachments: true }));
  host.changePromptQueue.mockResolvedValueOnce(status([{ ...pending, attachments: [existing] }], { revision: 'r2' }));
  await expect(control.submit(pending.text, { attachmentIds: [uploaded.id] })).resolves.toBe(false);
  expect(control.getSnapshot().delivery).toBe('unknown');
});

it('previews by attachment ID, previews a new upload locally, and saves an image-only replacement', async () => {
  const { host, control } = await setup(status([original], { supportsAttachments: true }));
  control.beginEdit(original);
  await expect(control.previewAttachment(existing.id)).resolves.toEqual(preview);
  expect(host.attachmentPreview).toHaveBeenCalledExactlyOnceWith('session', `queue:${existing.id}`);
  await expect(control.previewAttachment('original.png')).resolves.toBeUndefined();

  control.removeEditAttachment(existing.id);
  control.setEditDraft('');
  expect(control.canSave()).toBe(false);
  await control.addEditFiles([image]);
  expect(control.getSnapshot().edit?.attachments).toEqual([uploaded]);
  expect(host.uploadAttachment).toHaveBeenCalledExactlyOnceWith('session', { name: uploaded.name, mimeType: uploaded.mimeType, data: preview.data });
  await expect(control.previewAttachment(uploaded.id)).resolves.toEqual(preview);
  expect(host.attachmentPreview).toHaveBeenCalledTimes(1);
  expect(control.canSave()).toBe(true);

  host.changePromptQueue.mockResolvedValueOnce(status([{ ...original, text: '', attachments: [uploaded] }], { revision: 'r2', supportsAttachments: true }));
  await expect(control.save()).resolves.toBe(true);
  expect(host.changePromptQueue).toHaveBeenCalledExactlyOnceWith('session', {
    action: 'edit', revision: 'r1', itemId: original.id, text: '', attachmentIds: [uploaded.id],
  });
  expect(control.getSnapshot().edit).toBeUndefined();
  expect(host.removeAttachment).not.toHaveBeenCalled();
});

it('rejects typed legacy tags in a bound edit and uses an explicit empty binding when removing the final file', async () => {
  const { host, control } = await setup(status([original], { supportsAttachments: true }));
  control.beginEdit(original);
  control.removeEditAttachment(existing.id);
  control.setEditDraft('[Attached file: example.png (/example/example.png)]');
  expect(control.canSave()).toBe(false);
  await control.save();
  expect(host.changePromptQueue).not.toHaveBeenCalled();

  const text = 'Move on without the photo';
  const saved = { ...original, text, attachments: [] };
  control.setEditDraft(text);
  host.changePromptQueue.mockResolvedValueOnce(status([saved], { revision: 'r2', supportsAttachments: true }));
  await expect(control.save()).resolves.toBe(true);
  expect(host.changePromptQueue).toHaveBeenCalledExactlyOnceWith('session', {
    action: 'edit', revision: 'r1', itemId: original.id, text, attachmentIds: [],
  });
  control.beginEdit(saved);
  expect(control.getSnapshot().edit?.attachments).toEqual([]);
  await expect(control.previewAttachment('example.png')).resolves.toBeUndefined();
  expect(host.attachmentPreview).not.toHaveBeenCalled();
});

it('keeps legacy raw file text editable without rebinding it or loading it as a path', async () => {
  const legacy = { ...pending, text: '[Attached file: legacy.png (/example/legacy.png)]\n\nKeep the file' };
  const { host, control } = await setup(status([legacy], { supportsAttachments: true }));
  control.beginEdit(legacy);
  expect(control.getSnapshot().edit).toMatchObject({ text: legacy.text, attachments: undefined });
  await control.addEditFiles([image]);
  expect(host.uploadAttachment).not.toHaveBeenCalled();
  await expect(control.previewAttachment('/example/legacy.png')).resolves.toBeUndefined();
  expect(host.attachmentPreview).not.toHaveBeenCalled();
  const text = legacy.text.replace('Keep the file', 'Describe the file');
  control.setEditDraft(text);
  host.changePromptQueue.mockResolvedValueOnce(status([{ ...legacy, text }], { revision: 'r2', supportsAttachments: true }));
  await expect(control.save()).resolves.toBe(true);
  expect(host.changePromptQueue).toHaveBeenCalledExactlyOnceWith('session', { action: 'edit', revision: 'r1', itemId: legacy.id, text });
});

it('releases only new edit uploads when the original attachment IDs change or the save fails', async () => {
  const { host, control } = await setup(status([original], { supportsAttachments: true }));
  control.beginEdit(original);
  await control.addEditFiles([image]);
  host.changePromptQueue.mockRejectedValueOnce(new Error('Connection interrupted'));
  await expect(control.save()).resolves.toBe(false);
  expect(host.removeAttachment).toHaveBeenCalledExactlyOnceWith('session', uploaded.id);
  expect(control.getSnapshot().edit?.attachments).toEqual([existing]);

  // Even a bad status implementation that fails to advance its revision cannot overwrite other attachments.
  await control.refresh();
  host.promptQueueStatus.mockResolvedValueOnce(status([{ ...original, attachments: [uploaded] }], { supportsAttachments: true }));
  await expect(control.save()).resolves.toBe(false);
  expect(host.changePromptQueue).toHaveBeenCalledTimes(1);
  expect(control.getSnapshot().notice).toBe('stale');
});

it.each(['cancel', 'unmount'] as const)('releases an upload returning after %s without altering a new editor', async mode => {
  const { host, control, stop } = await setup(status([original, second], { supportsAttachments: true }));
  let finish!: (file: PromptAttachment) => void;
  host.uploadAttachment.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  control.beginEdit(original);
  const adding = control.addEditFiles([image]);
  await vi.waitFor(() => expect(host.uploadAttachment).toHaveBeenCalledTimes(1));
  expect(control.canSave()).toBe(false);
  if (mode === 'unmount') stop();
  else { control.cancelEdit(); control.beginEdit(second); }
  finish(uploaded);
  await adding;

  expect(host.removeAttachment).toHaveBeenCalledExactlyOnceWith('session', uploaded.id);
  expect(control.getSnapshot().edit?.attachments).toEqual(mode === 'cancel' ? [] : undefined);
});
