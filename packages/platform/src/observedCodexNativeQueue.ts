/** Codex's persisted queue, separate from Extalia's outbox. */
export interface ObservedCodexNativeQueueItem {
  id: string;
  text: string;
  nonTextItems: number;
  /** Bounded display-only metadata; local paths and remote media URLs are never exposed. */
  attachments?: { kind: 'image' | 'audio' | 'skill' | 'file'; name?: string; thumbnail?: string }[];
  truncated?: boolean;
  editable?: boolean;
}
export interface ObservedCodexNativeGoal {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  truncated?: boolean;
}
export interface ObservedCodexNativeQueueStatus {
  sessionId: string;
  threadId?: string;
  state: 'ready' | 'unavailable' | 'unsupported' | 'private';
  items: ObservedCodexNativeQueueItem[];
  observedAt?: string;
  truncated?: boolean;
  /** Undefined when the installed Codex server cannot furnish goal state. */
  goal?: ObservedCodexNativeGoal | null;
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
  | { action: 'pauseGoal' | 'resumeGoal' }
);
