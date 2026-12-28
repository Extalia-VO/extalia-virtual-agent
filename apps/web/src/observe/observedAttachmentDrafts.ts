import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import {
  attachmentKind,
  planAttachments,
  type AttachmentPlan,
  type PendingAttachment,
} from '../chat/attachments';

let observedChipSequence = 0;

/** Unsent observed-session file draft kept in memory without object URLs. */
export type ObservedAttachmentDraft = Omit<PendingAttachment, 'previewUrl'>;

export type ObservedAttachmentSendOutcome = 'accepted' | 'failed' | 'unknown';

export interface ObservedAttachmentAddResult {
  added: ObservedAttachmentDraft[];
  rejected: AttachmentPlan<File>['rejected'];
}

export interface ObservedAttachmentSendLease {
  readonly chips: readonly ObservedAttachmentDraft[];
  patch(key: string, change: Partial<PendingAttachment>): void;
  finish(outcome: ObservedAttachmentSendOutcome): void;
}

export interface ObjectUrlApi {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

export interface LocalAttachmentPreviewCache {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ReadonlyMap<string, string>;
  sync(chips: readonly ObservedAttachmentDraft[]): ReadonlyMap<string, string>;
  dispose(): void;
}

/** Exact observed recipient identity: profile, session id, workspace, source, native id and project path. */
export function observedAttachmentDraftKey(session: SessionSummary, profileId?: string | null): string {
  return JSON.stringify([
    profileId ?? null,
    session.id,
    session.workspaceId ?? null,
    session.observation?.sourceId ?? '',
    session.observation?.nativeSessionId ?? '',
    session.observation?.projectPath ?? null,
  ]);
}

export class ObservedAttachmentDraftEntry {
  private chips: readonly ObservedAttachmentDraft[] = [];
  private operation = 0;
  private listeners = new Set<() => void>();

  constructor(private changed: () => void = () => undefined) {}

  getSnapshot = (): readonly ObservedAttachmentDraft[] => this.chips;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(next: readonly ObservedAttachmentDraft[]) {
    this.chips = next;
    for (const listener of [...this.listeners]) listener();
    this.changed();
  }

  addFiles = (incoming: readonly File[]): ObservedAttachmentAddResult => {
    if (incoming.length === 0) return { added: [], rejected: [] };
    const plan = planAttachments(this.chips.length, incoming);
    const added = plan.accepted.map((file): ObservedAttachmentDraft => {
      observedChipSequence += 1;
      return {
        key: `observed-chip-${observedChipSequence}`,
        file,
        name: file.name,
        mimeType: file.type,
        size: file.size,
        kind: attachmentKind(file.name, file.type),
        status: 'ready',
      };
    });
    if (added.length > 0) this.update([...this.chips, ...added]);
    return { added, rejected: plan.rejected };
  };

  remove = (key: string): boolean => {
    const next = this.chips.filter(chip => chip.key !== key);
    if (next.length === this.chips.length) return false;
    this.update(next);
    return true;
  };

  patch = (key: string, change: Partial<PendingAttachment>): boolean => {
    const index = this.chips.findIndex(chip => chip.key === key);
    if (index === -1) return false;
    const { previewUrl: _ignored, ...safeChange } = change;
    const next = this.chips.slice();
    next[index] = { ...next[index]!, ...safeChange };
    this.update(next);
    return true;
  };

  beginSend = (): ObservedAttachmentSendLease => {
    const operation = ++this.operation;
    const chips = [...this.chips];
    const sentKeys = new Set(chips.map(chip => chip.key));
    let settled = false;
    return {
      chips,
      patch: (key, change) => {
        if (settled || operation !== this.operation || !sentKeys.has(key)) return;
        this.patch(key, change);
      },
      finish: outcome => {
        if (settled || operation !== this.operation) return;
        settled = true;
        if (outcome === 'accepted' && sentKeys.size > 0) {
          const remaining = this.chips.filter(chip => !sentKeys.has(chip.key));
          if (remaining.length !== this.chips.length) this.update(remaining);
        }
      },
    };
  };
}

/** App-lifetime in-memory attachment drafts per host: never persisted to disk or localStorage. */
export class ObservedAttachmentDraftStore {
  private entries = new Map<string, ObservedAttachmentDraftEntry>();
  private listeners = new Set<() => void>();
  private dirty = 0;

  hasDrafts = (): boolean => this.dirty > 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private changed() {
    this.dirty = [...this.entries.values()].filter(item => item.getSnapshot().length > 0).length;
    for (const listener of [...this.listeners]) listener();
  }

  entry(key: string): ObservedAttachmentDraftEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = new ObservedAttachmentDraftEntry(() => this.changed());
      this.entries.set(key, entry);
    }
    return entry;
  }
}

const stores = new WeakMap<AgentHostApi, ObservedAttachmentDraftStore>();

export function observedAttachmentDraftStore(agents: AgentHostApi): ObservedAttachmentDraftStore {
  let store = stores.get(agents);
  if (!store) {
    store = new ObservedAttachmentDraftStore();
    stores.set(agents, store);
  }
  return store;
}

/** Per-mount object URL cache for image thumbnails; always revoked on removal or unmount. */
export function createLocalAttachmentPreviewCache(
  urlApi: Partial<ObjectUrlApi> = URL,
): LocalAttachmentPreviewCache {
  const entries = new Map<string, { file: File; url: string }>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, string> = new Map();

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const rebuild = () => {
    const next = new Map<string, string>();
    for (const [key, entry] of entries) next.set(key, entry.url);
    snapshot = next;
    notify();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot() {
      return snapshot;
    },
    sync(chips) {
      if (typeof urlApi.createObjectURL !== 'function') return snapshot;
      const activeKeys = new Set<string>();
      let changed = false;

      for (const chip of chips) {
        if (chip.kind !== 'image') continue;
        activeKeys.add(chip.key);
        const existing = entries.get(chip.key);
        if (!existing) {
          entries.set(chip.key, { file: chip.file, url: urlApi.createObjectURL(chip.file) });
          changed = true;
        } else if (existing.file !== chip.file) {
          if (typeof urlApi.revokeObjectURL === 'function') urlApi.revokeObjectURL(existing.url);
          entries.set(chip.key, { file: chip.file, url: urlApi.createObjectURL(chip.file) });
          changed = true;
        }
      }

      for (const [key, entry] of entries) {
        if (!activeKeys.has(key)) {
          if (typeof urlApi.revokeObjectURL === 'function') urlApi.revokeObjectURL(entry.url);
          entries.delete(key);
          changed = true;
        }
      }

      if (changed) rebuild();
      return snapshot;
    },
    dispose() {
      if (entries.size === 0) return;
      if (typeof urlApi.revokeObjectURL === 'function') {
        for (const entry of entries.values()) urlApi.revokeObjectURL(entry.url);
      }
      entries.clear();
      snapshot = new Map();
      notify();
    },
  };
}

function useLocalPreviewUrls(chips: readonly ObservedAttachmentDraft[]): ReadonlyMap<string, string> {
  const cache = useMemo(() => createLocalAttachmentPreviewCache(), []);
  const urls = useSyncExternalStore(cache.subscribe, cache.getSnapshot, cache.getSnapshot);

  useEffect(() => {
    cache.sync(chips);
  }, [cache, chips]);

  useEffect(() => () => {
    cache.dispose();
  }, [cache]);

  return urls;
}

export function useObservedAttachmentDrafts(
  agents: AgentHostApi,
  session: SessionSummary,
  profileId?: string | null,
) {
  const key = observedAttachmentDraftKey(session, profileId);
  const store = useMemo(() => observedAttachmentDraftStore(agents), [agents]);
  const entry = useMemo(() => store.entry(key), [store, key]);
  const chips = useSyncExternalStore(entry.subscribe, entry.getSnapshot, entry.getSnapshot);
  const previewUrls = useLocalPreviewUrls(chips);
  return {
    chips,
    previewUrls,
    addFiles: entry.addFiles,
    remove: entry.remove,
    beginSend: entry.beginSend,
  };
}
