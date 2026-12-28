import { useEffect, useId, useSyncExternalStore } from 'react';
import type { AgentHostApi } from '@extalia/platform';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { observedAttachmentDraftStore } from '../observe/observedAttachmentDrafts';
import { composerDraftStore } from './composerDrafts';

const empty = () => false;
const noSubscription = () => () => undefined;
/** Retained text or attachments still protects restart/navigation when no composer is mounted. */
export function useComposerDraftWarning(agents?: AgentHostApi): void {
  const store = agents ? composerDraftStore(agents) : undefined;
  const files = agents ? observedAttachmentDraftStore(agents) : undefined;
  const hasFiles = useSyncExternalStore(files?.subscribe ?? noSubscription, files?.hasDrafts ?? empty, empty);
  const dirty = useSyncExternalStore(store?.subscribe ?? noSubscription, store?.hasDrafts ?? empty, empty) || hasFiles;
  const owner = useId();
  useUnsavedDraft(owner, dirty);
  useEffect(() => {
    if (!store || !dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!store.hasDrafts() && !files?.hasDrafts()) return;
      event.preventDefault(); event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [store, files, dirty]);
}
