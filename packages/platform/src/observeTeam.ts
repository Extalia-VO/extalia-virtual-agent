export interface TeamRuntime {
  id: string;
  name: string;
  models: string[];
  issue?: 'login' | 'unsupported' | 'unavailable' | 'quota';
}
export interface TeamTarget { id: string; model: string }
export interface TeamPolicy { supervisor: TeamTarget | null; workers: TeamTarget[] }
export interface TeamStep extends TeamTarget {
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
