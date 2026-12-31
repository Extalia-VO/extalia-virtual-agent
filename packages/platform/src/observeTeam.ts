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

export interface TeamPolicy { supervisor: TeamTarget | null; workers: TeamTarget[] }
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
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  steps: TeamStep[];
  error?: 'permission' | 'runtime' | 'limit' | 'response';
}
export interface ObserveTeamSnapshot extends TeamPolicy {
  discoveryPartial?: boolean;
  revision: number;
  runtimes: TeamRuntime[];
  runs: TeamRun[];
}
export type ObserveTeamRequest = { workspaceId: string } & (
  | { action: 'read' | 'refresh' }
  | { action: 'save'; revision: number; policy: TeamPolicy }
  | { action: 'start'; revision: number; goal: string; editPaths?: string[] }
  | { action: 'undo'; runId: string; revision: number }
  | { action: 'stop'; runId: string }
);
