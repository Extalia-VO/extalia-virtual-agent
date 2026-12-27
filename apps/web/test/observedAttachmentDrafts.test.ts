import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import { describe, expect, it, vi } from 'vitest';
import { MAX_ATTACHMENTS } from '../src/chat/attachments';
import { MESSAGES } from '../src/i18n';
import { ObservedCodexPromptComposer } from '../src/observe/ObservedCodexPromptComposer';
import {
  createLocalAttachmentPreviewCache,
  observedAttachmentDraftKey,
  observedAttachmentDraftStore,
  type ObjectUrlApi,
} from '../src/observe/observedAttachmentDrafts';

const observed = (patch: Partial<SessionSummary> = {}, obsPatch: Partial<NonNullable<SessionSummary['observation']>> = {}): SessionSummary => ({
  id: 'observed-one',
  control: 'observed',
  workspaceId: 'workspace-one',
  running: false,
  observation: {
    sourceId: 'codex',
    nativeSessionId: '11111111-1111-4111-8111-111111111111',
    projectPath: '/projects/example',
    watching: true,
    status: 'watching',
    ...obsPatch,
  },
  ...patch,
} as SessionSummary);

const makeFile = (name: string, type = 'text/plain', content = 'hello') => new File([content], name, { type });

function fakeHost(): AgentHostApi {
  return {
    promptQueueStatus: vi.fn(),
    changePromptQueue: vi.fn(),
    uploadAttachment: vi.fn(),
  } as unknown as AgentHostApi;
}

describe('observed attachment drafts', () => {
  it('isolates drafts by host WeakMap, profileId, and exact observed identity (session, workspace, source, native id, project)', () => {
    const hostA = fakeHost(), hostB = fakeHost();
    const base = observed();
    const entry = observedAttachmentDraftStore(hostA).entry(observedAttachmentDraftKey(base, 'profile-a'));
    entry.addFiles([makeFile('notes.txt')]);

    // Non-identity metadata changes keep the same identity key.
    const sameIdentity = observed({ running: true, title: 'Updated title', model: 'example-model' });
    expect(observedAttachmentDraftKey(sameIdentity, 'profile-a')).toBe(observedAttachmentDraftKey(base, 'profile-a'));
    expect(observedAttachmentDraftStore(hostA).entry(observedAttachmentDraftKey(sameIdentity, 'profile-a')).getSnapshot().map(c => c.name)).toEqual(['notes.txt']);

    // Different host instance has an isolated store.
    expect(observedAttachmentDraftStore(hostB).entry(observedAttachmentDraftKey(base, 'profile-a')).getSnapshot()).toEqual([]);

    // Different profileId (or omitted profileId) produces a distinct key and isolated composer rendering.
    expect(observedAttachmentDraftKey(base, 'profile-b')).not.toBe(observedAttachmentDraftKey(base, 'profile-a'));
    expect(observedAttachmentDraftKey(base)).not.toBe(observedAttachmentDraftKey(base, 'profile-a'));
    expect(observedAttachmentDraftStore(hostA).entry(observedAttachmentDraftKey(base, 'profile-b')).getSnapshot()).toEqual([]);
    const profileAHtml = renderToStaticMarkup(createElement(ObservedCodexPromptComposer, {
      t: MESSAGES.en, agents: hostA, session: base, profileId: 'profile-a', showNativeQueue: false,
    }));
    const profileBHtml = renderToStaticMarkup(createElement(ObservedCodexPromptComposer, {
      t: MESSAGES.en, agents: hostA, session: base, profileId: 'profile-b', showNativeQueue: false,
    }));
    expect(profileAHtml).toContain('notes.txt');
    expect(profileBHtml).not.toContain('notes.txt');

    // Changing any observed identity field produces a distinct key and empty draft.
    const variants = [
      observed({ id: 'observed-two' }),
      observed({ workspaceId: 'workspace-two' }),
      observed({ workspaceId: null }),
      observed({}, { sourceId: 'claude-code' }),
      observed({}, { nativeSessionId: '22222222-2222-4222-8222-222222222222' }),
      observed({}, { projectPath: '/projects/other' }),
      observed({}, { projectPath: undefined }),
    ];
    for (const variant of variants) {
      expect(observedAttachmentDraftKey(variant, 'profile-a')).not.toBe(observedAttachmentDraftKey(base, 'profile-a'));
      expect(observedAttachmentDraftStore(hostA).entry(observedAttachmentDraftKey(variant, 'profile-a')).getSnapshot()).toEqual([]);
    }
  });

  it('exposes stable bound subscribe and hasDrafts on the store for restart protection', () => {
    const store = observedAttachmentDraftStore(fakeHost());
    const { subscribe, hasDrafts } = store;
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);

    expect(hasDrafts()).toBe(false);
    const entryA = store.entry(observedAttachmentDraftKey(observed({ id: 's1' }), 'profile-a'));
    const entryB = store.entry(observedAttachmentDraftKey(observed({ id: 's2' }), 'profile-a'));

    const [chipA] = entryA.addFiles([makeFile('a.txt')]).added;
    expect(hasDrafts()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    entryB.addFiles([makeFile('b.txt')]);
    expect(hasDrafts()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    entryA.remove(chipA!.key);
    expect(hasDrafts()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);

    const leaseB = entryB.beginSend();
    leaseB.finish('accepted');
    expect(hasDrafts()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(4);

    unsubscribe();
    entryA.addFiles([makeFile('after-unsub.txt')]);
    expect(hasDrafts()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it('retains chips across unmount/remount, never stores object URLs, and revokes local preview URLs per mount', () => {
    const host = fakeHost();
    const session = observed();
    const entry = observedAttachmentDraftStore(host).entry(observedAttachmentDraftKey(session));
    const { added } = entry.addFiles([
      makeFile('shot.png', 'image/png', 'png-bytes'),
      makeFile('notes.md', 'text/markdown', '# hi'),
    ]);
    expect(added).toHaveLength(2);
    expect(host.uploadAttachment).not.toHaveBeenCalled();
    for (const chip of entry.getSnapshot()) {
      expect('previewUrl' in chip).toBe(false);
    }

    // Rendered composer restores retained chips from the host store for the matching identity only.
    const mountedHtml = renderToStaticMarkup(createElement(ObservedCodexPromptComposer, { t: MESSAGES.en, agents: host, session, showNativeQueue: false }));
    expect(mountedHtml).toContain('shot.png');
    expect(mountedHtml).toContain('notes.md');
    expect(host.uploadAttachment).not.toHaveBeenCalled();

    const otherProjectHtml = renderToStaticMarkup(createElement(ObservedCodexPromptComposer, {
      t: MESSAGES.en, agents: host, session: observed({}, { projectPath: '/projects/other' }), showNativeQueue: false,
    }));
    expect(otherProjectHtml).not.toContain('shot.png');
    expect(otherProjectHtml).not.toContain('notes.md');

    // Per-mount preview URL lifecycle: create for images only, revoke on unmount, recreate on remount.
    let seq = 0;
    const created: string[] = [];
    const revoked: string[] = [];
    const urlApi: ObjectUrlApi = {
      createObjectURL: () => { const url = `blob:preview-${++seq}`; created.push(url); return url; },
      revokeObjectURL: url => { revoked.push(url); },
    };

    const mount1 = createLocalAttachmentPreviewCache(urlApi);
    const urls1 = mount1.sync(entry.getSnapshot());
    expect(urls1.get(added[0]!.key)).toBe('blob:preview-1');
    expect(urls1.has(added[1]!.key)).toBe(false);
    expect(created).toEqual(['blob:preview-1']);
    expect(revoked).toEqual([]);

    // Status patches do not recreate or leak preview URLs.
    entry.patch(added[0]!.key, { status: 'uploading' });
    expect(mount1.sync(entry.getSnapshot()).get(added[0]!.key)).toBe('blob:preview-1');
    expect(created).toEqual(['blob:preview-1']);

    // Unmount revokes all local URLs while chips remain in the store.
    mount1.dispose();
    expect(revoked).toEqual(['blob:preview-1']);
    expect(entry.getSnapshot()).toHaveLength(2);

    // Remount creates fresh local preview URLs and revokes on removal and unmount.
    const mount2 = createLocalAttachmentPreviewCache(urlApi);
    const urls2 = mount2.sync(entry.getSnapshot());
    expect(urls2.get(added[0]!.key)).toBe('blob:preview-2');
    expect(created).toEqual(['blob:preview-1', 'blob:preview-2']);

    entry.remove(added[0]!.key);
    const afterRemove = mount2.sync(entry.getSnapshot());
    expect(afterRemove.size).toBe(0);
    expect(revoked).toEqual(['blob:preview-1', 'blob:preview-2']);
    mount2.dispose();
    expect(revoked).toEqual(['blob:preview-1', 'blob:preview-2']);
  });

  it('enforces attachment count and size limits without uploading before submit', () => {
    const host = fakeHost();
    const entry = observedAttachmentDraftStore(host).entry(observedAttachmentDraftKey(observed()));
    const files = Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, i) => makeFile(`file-${i}.txt`));
    const result = entry.addFiles(files);
    expect(result.added).toHaveLength(MAX_ATTACHMENTS);
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected.every(r => r.rejection.reason === 'count')).toBe(true);
    expect(entry.getSnapshot()).toHaveLength(MAX_ATTACHMENTS);
    expect(host.uploadAttachment).not.toHaveBeenCalled();
  });

  it('clears sent chips only on accepted, keeps failed/unknown, keeps removed chips removed, and ignores stale completions', () => {
    const host = fakeHost();
    const entry = observedAttachmentDraftStore(host).entry(observedAttachmentDraftKey(observed()));
    const [chipA, chipB] = entry.addFiles([makeFile('a.txt'), makeFile('b.txt')]).added;

    // Failed and unknown outcomes keep remaining chips intact.
    const failedLease = entry.beginSend();
    failedLease.patch(chipA!.key, { status: 'uploaded', attachmentId: 'att-a' });
    failedLease.patch(chipB!.key, { status: 'failed', error: 'upload failed' });
    failedLease.finish('failed');
    expect(entry.getSnapshot().map(c => [c.name, c.status, c.attachmentId])).toEqual([
      ['a.txt', 'uploaded', 'att-a'],
      ['b.txt', 'failed', undefined],
    ]);

    const unknownLease = entry.beginSend();
    unknownLease.finish('unknown');
    expect(entry.getSnapshot().map(c => c.name)).toEqual(['a.txt', 'b.txt']);

    // Accepted clears only the chips captured in that send, preserving newer attachments.
    const sendLease = entry.beginSend();
    const [chipC] = entry.addFiles([makeFile('c.txt')]).added;
    // Removed attachments stay removed even if a patch arrives later.
    expect(entry.remove(chipA!.key)).toBe(true);
    sendLease.patch(chipA!.key, { status: 'uploaded', attachmentId: 'resurrected' });
    expect(entry.getSnapshot().map(c => c.name)).toEqual(['b.txt', 'c.txt']);

    sendLease.finish('accepted');
    expect(entry.getSnapshot().map(c => c.name)).toEqual(['c.txt']);

    // Duplicate finish on a settled lease does not clear newly added attachments.
    sendLease.finish('accepted');
    expect(entry.getSnapshot().map(c => c.name)).toEqual(['c.txt']);

    // Superseded lease cannot mutate or clear attachments belonging to a newer send.
    const staleLease = entry.beginSend();
    const [chipD] = entry.addFiles([makeFile('d.txt')]).added;
    const newerLease = entry.beginSend();
    staleLease.patch(chipC!.key, { status: 'failed', error: 'stale' });
    staleLease.finish('accepted');
    expect(entry.getSnapshot().map(c => [c.name, c.status])).toEqual([
      ['c.txt', 'ready'],
      ['d.txt', 'ready'],
    ]);
    expect(chipD).toBeDefined();

    newerLease.finish('accepted');
    expect(entry.getSnapshot()).toEqual([]);
  });
});
