import { useMemo, useSyncExternalStore } from 'react';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import { type DraftDestination, composerDraftKey, composerDraftStore } from './composerDrafts';

export function useComposerDraft(agents: AgentHostApi, session?: SessionSummary, workspaceId?: string | null) {
  const key = composerDraftKey(session, workspaceId);
  const store = useMemo(() => composerDraftStore(agents), [agents]);
  const getSnapshot = () => store.entry(key).getSnapshot();
  const snapshot = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
  return { ...snapshot,
    setText: (next: string | ((current: string) => string)) => store.entry(key).setText(next),
    setDestination: (destination?: DraftDestination) => store.entry(key).setDestination(destination),
    beginSend: (direct?: 'team' | 'native' | 'claude') => store.entry(key).beginSend(direct), allowRetry: () => store.entry(key).allowRetry(),
    bindSession: (id: string) => !session && workspaceId !== undefined && store.bindSession(workspaceId, id),
  };
}
