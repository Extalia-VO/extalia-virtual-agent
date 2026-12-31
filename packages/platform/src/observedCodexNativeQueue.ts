/** Provider queue snapshots, separate from Extalia's outbox. */
export interface ObservedCodexNativeQueueItem {
  id: string;
  text: string;
  nonTextItems: number;
  /** Bounded display-only metadata; local paths and remote media URLs are never exposed. */
  attachments?: { kind: 'image' | 'audio' | 'skill' | 'file'; name?: string; thumbnail?: string }[];
  truncated?: boolean;
  editable?: boolean;
  /** Only present for an individually identified pending Antigravity message. */
  antigravityRemoval?: { revision: string };
}
export interface ObservedCodexNativeGoal {
  /** Codex creation time in seconds. A change invalidates continuity. Equality alone cannot authorize resume. */
  codexCreatedAt?: number;
  /** Provider goal instance. Stable across continuations, distinct after replacement. */
  instanceId?: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete' | 'cancelled';
  truncated?: boolean;
}
export interface ObservedCodexNativeQueueStatus {
  /** Display only. The host derives these links from the current workspace, never from provider data. */
  teamProgress?: {
    workspaceId: string;
    sourceId: 'codex' | 'antigravity' | 'claude-code';
    revision: number;
    /** A targeted verification started. Refresh Team once without assuming any work was accepted. */
    checking?: true;
    entries: { itemId?: string; state: 'queued' | 'running' | 'paused' | 'completed' | 'forwarded' | 'review' | 'held' }[];
  };
  sessionId: string;
  threadId?: string;
  state: 'ready' | 'unavailable' | 'unsupported' | 'private';
  items: ObservedCodexNativeQueueItem[];
  observedAt?: string;
  truncated?: boolean;
  /** Goal evidence is available, but no complete pending queue could be reconstructed. */
  queueUnavailable?: boolean;
  /** Antigravity reports a complete queue with no uncertain message identities. */
  antigravityQueueComplete?: true;
  /** Source-reported goal. Null means cleared. Absent when unavailable. */
  goal?: ObservedCodexNativeGoal | null;
  /** Text-only, explicit delivery to a running cascade with an attested queue. */
  antigravityEnqueue?: { revision: string; model: string };
  /** Opaque review revision for the explicitly paired Claude queue. Never a dispatch capability. */
  claudeHandoff?: { revision: string };
  /** Available only on the verified, opted-in owning server. */
  revision?: string;
  writeEnabled?: boolean;
  /** Native enqueue may dispatch as soon as the active turn finishes. */
  addEnabled?: boolean;
  reorderEnabled?: boolean;
}

export type ObservedCodexNativeQueueMutation = { revision: string } & (
  | { action: 'add'; text: string }
  | { action: 'update'; itemId: string; text: string }
  | { action: 'delete'; itemId: string }
  | { action: 'reorder'; itemIds: string[] }
  | { action: 'saveGoal'; objective: string }
  | { action: 'clearGoal' }
  | { action: 'completeGoal'; objective: string; codexCreatedAt: number }
  | { action: 'pauseGoal' | 'resumeGoal' }
);

export interface AntigravityQueueRemoval {
  operationId: string;
  revision: string;
  itemId: string;
}
export interface AntigravityQueueSubmission {
  operationId: string;
  revision: string;
  text: string;
}
export interface AntigravityQueueReceipt {
  sessionId: string;
  threadId: string;
  operationId: string;
  outcome: 'confirmed' | 'changed' | 'unknown';
}
