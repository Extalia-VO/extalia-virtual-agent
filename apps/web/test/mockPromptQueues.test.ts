import { expect, it, vi } from 'vitest';
import type { PromptAttachment, SessionSummary } from '@extalia/platform';
import { createMockPromptQueues } from '../src/host/mockPromptQueues';

it('keeps preview prompts intact during a nontrivial drag permutation and promotes only the selected text', async () => {
  const session = { id: 'session', control: 'managed', running: true } as SessionSummary;
  const dispatch = vi.fn(), steer = vi.fn();
  const api = createMockPromptQueues(() => session, dispatch, steer);
  let queue = await api.promptQueueStatus!('session');
  for (const text of ['first', 'second', 'third']) queue = await api.changePromptQueue!('session', { revision: queue.revision, action: 'add', text, start: true });
  const [first, second, third] = queue.items;
  queue = await api.changePromptQueue!('session', { revision: queue.revision, action: 'reorder', itemIds: [third!.id, first!.id, second!.id] });
  expect((await api.promptQueueStatus!('session')).items.map(item => item.text)).toEqual(['third', 'first', 'second']);
  queue = await api.changePromptQueue!('session', { revision: queue.revision, action: 'steer', itemId: third!.id });
  expect(steer).toHaveBeenCalledExactlyOnceWith('session', 'third');
  expect(queue.items.map(item => item.state)).toEqual(['sent', 'pending', 'pending']);
  expect(dispatch).not.toHaveBeenCalled();
});

it('keeps same-name files attached to their individual observed prompts during edit and reorder', async () => {
  const session = { id: 'session', control: 'observed', running: true, observation: { sourceId: 'codex' } } as SessionSummary;
  const image: PromptAttachment = { id: `att_${'a'.repeat(24)}`, name: 'capture.png', kind: 'image', mimeType: 'image/png', size: 8 };
  const otherImage = { ...image, id: `att_${'b'.repeat(24)}` };
  const dispatch = vi.fn(), steer = vi.fn();
  const api = createMockPromptQueues(() => session, dispatch, steer, (sessionId, id) =>
    sessionId === session.id ? [image, otherImage].find(file => file.id === id) : undefined);
  let queue = await api.promptQueueStatus!('session');
  expect(queue.supportsAttachments).toBe(true);
  queue = await api.changePromptQueue!('session', { revision: queue.revision, action: 'add', text: '', attachmentIds: [image.id] });
  queue = await api.changePromptQueue!('session', { revision: queue.revision, action: 'add', text: '', attachmentIds: [otherImage.id] });
  const [first, second] = queue.items;
  queue = await api.changePromptQueue!('session', { revision: queue.revision, action: 'edit', text: 'Use this', itemId: first!.id, attachmentIds: [image.id] });
  queue = await api.changePromptQueue!('session', { revision: queue.revision, action: 'reorder', itemIds: [second!.id, first!.id] });
  expect(queue.items.map(item => [item.id, item.attachments?.[0]?.id])).toEqual([[second!.id, otherImage.id], [first!.id, image.id]]);
  expect(api.hasAttachment('session', image.id)).toBe(true);
  expect(api.hasAttachment('other-session', image.id)).toBe(false);
  await api.changePromptQueue!('session', { revision: queue.revision, action: 'steer', itemId: first!.id });
  expect(steer).toHaveBeenCalledExactlyOnceWith('session', 'Use this', [image]);
});
