import type { AgentHostApi } from '@extalia/platform';
import type { ChatSelection, resolveChat } from './selection';

export interface ChatScheduleTarget {
  sessionId: string;
  workspaceId: string;
}

export interface ChatScheduleDraft extends ChatScheduleTarget {
  key: string;
  prompt?: string;
}

export function canOpenChatSchedule(agents: AgentHostApi | undefined): boolean {
  return !!(agents?.listSchedules && agents.saveSchedule && agents.setScheduleEnabled && agents.runScheduleNow && agents.deleteSchedule);
}

export function chatScheduleTarget(selection: ChatSelection, { workspace, session }: Pick<ReturnType<typeof resolveChat>, 'workspace' | 'session'>): ChatScheduleTarget | undefined {
  if (!workspace || workspace.mode === 'observe' || !session || session.control !== 'managed' || session.runtime
    || session.transient || session.workspaceReviewRequired || session.workspaceId !== workspace.id) return undefined;
  // Chat can display a fallback after an old selection disappears. Scheduling must wait
  // for an explicit new selection in that case rather than scheduling the fallback.
  if (selection.workspaceId !== undefined && selection.workspaceId !== workspace.id
    || selection.sessionId !== undefined && selection.sessionId !== session.id) return undefined;
  return { sessionId: session.id, workspaceId: workspace.id };
}
