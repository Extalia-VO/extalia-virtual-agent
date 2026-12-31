import type { PromptAttachment } from './attachments.js';
import type { TeamFeedSource } from './observeTeam.js';

export interface PromptSupervisorRoute { workspaceId: string; routeKey: string }
export type PromptSupervisorOutcome = 'accepted' | 'rejected' | 'unknown';

export type PromptQueueItemState = 'pending' | 'sending' | 'sent' | 'unknown';

export interface PromptQueueItem {
  id: string;
  text: string;
  state: PromptQueueItemState;
  createdAt: string;
  /** Files bound by the host. An empty list also identifies a plain-text submission. */
  attachments?: PromptAttachment[];
  /** Uncertain admission. Only a receipt check or explicit acknowledgement may clear it. */
  supervisorTransfer?: PromptSupervisorRoute;
}

/** Extalia owns pending items; handed-off prompts are receipts, not editable source queues. */
export interface PromptQueueStatus {
  sessionId: string;
  revision: string;
  supported: boolean;
  /** The current source can accept text into its exact live turn. Absent on older hosts. */
  canSteer?: boolean;
  canMoveToSupervisor?: true;
  /** Only the direct response to a reviewed move or a receipt check. */
  supervisorMove?: { itemId: string; outcome: PromptSupervisorOutcome };
  /** The host can bind uploaded files to pending prompts by ID. */
  supportsAttachments?: boolean;
  /** Pending prompt that could not be handed off because its files were unavailable. */
  missingAttachmentItemId?: string;
  paused: boolean;
  maxTextLength: number;
  items: PromptQueueItem[];
  problem?: string;
}

export type PromptQueueChange = { revision: string } & (
  | { action: 'add'; text: string; start?: boolean; attachmentIds?: string[] }
  /** Hands one pending item to the current live turn, without starting a replacement turn. */
  | { action: 'steer'; itemId: string }
  | { action: 'moveToSupervisor'; itemId: string; route: PromptSupervisorRoute; conversation: TeamFeedSource }
  | { action: 'verifySupervisor'; itemId: string; conversation: TeamFeedSource }
  | { action: 'edit'; itemId: string; text: string; attachmentIds?: string[] }
  | { action: 'delete'; itemId: string }
  | { action: 'reorder'; itemIds: string[] }
  | { action: 'pause'; paused: boolean }
  /** Acknowledges a local receipt after inspecting the source; never retracts a source prompt. */
  | { action: 'acknowledge'; itemId: string }
);
