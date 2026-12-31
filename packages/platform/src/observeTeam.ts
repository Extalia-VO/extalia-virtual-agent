export interface TeamQuotaWindow {
  scope: 'account' | 'gemini' | '3p';
  window: '5h' | 'weekly';
  remainingPercent: number;
  resetAt?: string;
}

export interface TeamRuntime {
  quota?: TeamQuotaWindow[];
  pausedModels?: string[];
  id: string;
  name: string;
  models: string[];
  issue?: 'login' | 'unsupported' | 'unavailable' | 'quota';
}
export interface TeamTarget { id: string; model: string }
export function teamTargetPaused(runtimes: readonly TeamRuntime[], target: TeamTarget): boolean {
  const runtime = runtimes.find(item => item.id === target.id);
  return runtime?.issue === 'quota' || Boolean(runtime?.pausedModels?.includes(target.model));
}

/** Text consultation only. Leave one final supervisor review after the last worker turn. */
export function teamConsultationTurns(activeWorkers: number): number {
  return activeWorkers >= 4 ? 4 : 3;
}

export interface TeamPolicy { supervisor: TeamTarget | null; workers: TeamTarget[] }
export const MAX_TEAM_QUEUED_GOALS = 20;
export interface TeamQueuedGoal {
  id: string;
  goal: string;
  supervisor: TeamTarget;
  workers: TeamTarget[];
}
export interface TeamStep extends TeamTarget {
  quotaExhausted?: boolean;
  name: string;
  role: 'supervisor' | 'worker';
  task: string;
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'question';
  text?: string;
}
export interface TeamEditReceipt {
  path: string;
  created: boolean;
  beforeHash: string | null;
  afterHash: string;
}
export interface TeamRun {
  editPaths?: string[];
  changes?: TeamEditReceipt[];
  undone?: boolean;
  id: string;
  goal: string;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  /** Accumulated active time before the current interval, in milliseconds. */
  elapsedMs?: number;
  /** Epoch milliseconds at the start of the current active interval. */
  activeSince?: number;
  /** The file transaction has started and can no longer be paused or stopped. */
  applying?: boolean;
  steps: TeamStep[];
  error?: 'permission' | 'runtime' | 'limit' | 'response';
}
export interface ObserveTeamSnapshot extends TeamPolicy {
  workspaceId?: string;
  discoveryPartial?: boolean;
  revision: number;
  runtimes: TeamRuntime[];
  runs: TeamRun[];
  queue?: TeamQueuedGoal[];
  queuePaused?: boolean;
}
export type ObserveTeamRequest = { workspaceId: string } & (
  | { action: 'read' | 'refresh' | 'policy' }
  | { action: 'save'; revision: number; policy: TeamPolicy }
  | { action: 'start'; revision: number; goal: string; editPaths?: string[] }
  | { action: 'enqueue'; revision: number; goal: string }
  | { action: 'removeQueued'; revision: number; itemId: string }
  | { action: 'editQueued'; revision: number; itemId: string; goal: string }
  | { action: 'reorderQueued'; revision: number; itemIds: string[] }
  | { action: 'pauseQueue' | 'resumeQueue'; revision: number }
  | { action: 'pause' | 'resume'; runId: string; revision: number }
  | { action: 'editGoal'; runId: string; revision: number; goal: string }
  | { action: 'undo'; runId: string; revision: number }
  | { action: 'stop'; runId: string }
);
