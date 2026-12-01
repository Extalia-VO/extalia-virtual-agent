import {
  DEFAULT_PERMISSIONS, modelPlanningBasis, applyTeamSpec, defaultOrchestration, generateFullName, initialSessionTeam,
  parseTeamSpec, withDistinctMemberNames, pickTeamModels, planModelOrder, planTeamHeuristic, presetById, workspaceCrossAccess,
  OWNED_DATA_SNAPSHOT_FORMAT, OWNED_DATA_SNAPSHOT_SCHEMA_VERSION, canonicalSnapshotJson,
  normalizeApplyOwnedDataRestoreInput, normalizeOwnedDataBackupId, normalizeOwnedDataSnapshotSelection,
  sanitizeSnapshotValue, sha256Utf8Hex, snapshotManifestDigestInput, summarizeSnapshotSectionCounts, verifyOwnedDataSnapshotIntegrity,
  type AgentTeam, type Workspace,
} from '@extalia/core';
import type {
  AgentAppConnection, AgentAppConnectOptions, AgentAppConnectPlan, AgentAppConnectResult, AgentAppDisconnectResult,
  AgentAppId, AgentAppRecoveryReport, AgentAppTestResult, AgentHostApi, ApprovalDecisionInput, ApplyOwnedDataRestoreInput,
  BridgeClientGrantView, BridgePairingCapability, BridgePairingChallengeView,
  ChatSystemReportsView, CommandSandboxStatus, CommitWorkspaceEngineSwitchInput, ConnectionInput, ConnectionView,
  ConnectorHealth, EngineAvailabilityView, EngineKind, ExactApprovalView, GatewayAuditEntryView, GatewayConfirmLinkInput, GatewayConnectorSaveInput, GatewayConnectorState, GatewayConnectorTestResult, GatewayConnectorView,
  GatewayDiagnosticsView, GatewayIssueChallengeInput, GatewayLinkChallengeView, GatewayOverview, GatewayPrincipalLinkView, GatewayRouteSaveInput, GatewayRouteView, GatewayServiceActionConfirm, GatewayServiceActionPreview, GatewayServiceMode, GatewayServiceRuntimeView,
  GeneralSchedule, GeneralScheduleCatalog, GrantMissionWaiverInput, HealthDimensionStatus, HookIngestStatus, HostMissionRun, HostState,
  MissionAuthorityOverview, MissionEvidenceRecord, MissionReconciliationCommitInput, MissionReconciliationCommitResult,
  MissionReconciliationPreview, MissionReconciliationReceipt, MissionWaiverRecord, ModelChoices, ModelSelectionGuide, NextRunPreview,
  OperatingProfile, OwnedDataBackupSummary, OwnedDataRestoreApplyErrorCode, OwnedDataRestoreApplyResult,
  OwnedDataRestoreConflict, OwnedDataRestorePreview, OwnedDataSnapshotBundle, OwnedDataSnapshotEntry,
  OwnedDataSnapshotExportPreview, OwnedDataSnapshotExportResult, OwnedDataSnapshotManifest, OwnedDataSnapshotSection,
  OwnedDataSnapshotSelection, Platform, ProfilePreferences, ProjectGitInspection, ProjectPlannedAction, ProjectProvisionApplyInput,
  ProjectProvisionPreview, ProjectProvisionPreviewInput, ProjectProvisionReceipt, ProjectProvisionStepReceipt,
  ProjectProvisionWarning, RecordMissionEvidenceInput, RollbackOwnedDataRestoreResult, SaveGeneralScheduleInput, ScheduleDeliveryV1, ScheduleReviewDecision,
  ScheduleRunDetail, ScheduleRunFilter, ScheduleRunPage, ScheduleRunV1, ScheduleTrigger,
  SessionMovePreview, SessionSummary, UpdateCapability, UpdateStatus, UserProfile,
  WorkerLeaseReconcileAction, WorkerLeaseView, WorkspaceEngineGenerationRecord, WorkspaceEngineGenerationVerification,
  WorkspaceEngineIdentity, WorkspaceEngineOverview, WorkspaceEngineSwitchBlocker, WorkspaceEngineSwitchPreview,
  WorkspaceEngineSwitchReceipt, WorkspaceReportsInboxView, WorkspaceSystemReport,
} from '@extalia/platform';
import {
  ENGINE_KINDS,
  GATEWAY_ADAPTER_SDK_VERSION,
  buildEngineInstanceId, computeEngineStateDigest, computeMissionReviewDigest, deriveEvidenceAcceptance, evaluateMissionTaskGates,
  isEngineGenerationCurrent, isProtectedBranchName, nextScheduleRunAt, normalizeApprovalSessionFilter,
  normalizeBridgeClientId, normalizeBridgeClientName, normalizeBridgeClientScopes,
  normalizeCommitWorkspaceEngineSwitchInput, normalizeGrantMissionWaiverInput, normalizeMissionReconciliationCommitInput,
  normalizeModelSelectionGuideInput, normalizeRecordMissionEvidenceInput, normalizeSaveGeneralSchedule,
  normalizeScheduleReviewDecision, normalizeScheduleRunFilter, normalizeVerifyWorkspaceEngineGenerationInput, normalizeWaiverId,
  normalizeWorkerLeaseId, normalizeWorkerLeaseReconcileAction, normalizeWorkspaceEngineSwitchPreviewInput, previewScheduleNextRuns as computeSchedulePreview,
  PROJECT_SCAFFOLD_TEMPLATES, sanitizeGatewayText, validateProjectFolderName,
  attachmentLimit, classifyAttachment, normalizeAgentTeam, normalizeIntegrationGate, normalizePromptLearnSkill,
  normalizeSessionOptions, normalizeTeamPlanRequest, sanitizeAttachmentName, type PromptAttachment,
} from '@extalia/platform';
import { createEvent, type EventBody, type ExtaliaEvent, type RiskLevel, type Usage } from '@extalia/protocol';
import { createMockAppearances } from './mockAppearances';
import { createMockLibrary } from './mockLibrary';
import { createMockMissions } from './mockMissions';
import { createMockWorktrees } from './mockWorktrees';
import { createMockWorkspaceInspection, createMockWorkspaceSkills } from './mockWorkspace';
import { createMockBuiltinSkills, createMockSkillRegistry, type MockSkillMode } from './mockSkillRegistry';
import { createMockKnowledge } from './mockKnowledge';
import { createMockKnowledgeSettings } from './mockKnowledgeSettings';
import { createMockVaultProfiles } from './mockVaultProfiles';
import { createMockWorkspaceKnowledge } from './mockWorkspaceKnowledge';
import { createMockOperatingProfiles } from './mockOperatingProfiles';
import { createMockPromptQueues } from './mockPromptQueues';
import { browserNotifications } from '../approvals/browserNotifications';

const MOCK_WORKSPACE_TEAMS_KEY = 'extalia.mock.workspace-teams';
const MOCK_HERMES_DEFAULT_MODEL = 'anthropic/claude-sonnet-5-5';
/** A router-sized catalog (v0.0.39: long enough to need the team dialog's model filter). */
const MOCK_HERMES_MODELS = [
  'anthropic/claude-haiku-5-5', 'anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'google/gemini-3-flash', 'google/gemini-3-pro', 'openai/gpt-5', 'openai/gpt-5-mini',
  'openai/text-embedding-3-large', 'qwen/qwen3-coder', 'deepseek/deepseek-reasoner', 'deepseek/deepseek-chat', 'mistral/mistral-large', 'mistral/mistral-small',
  'meta/llama-4-70b', 'meta/llama-4-8b', 'xai/grok-4', 'xai/grok-4-fast', 'moonshot/kimi-k2', 'zhipu/glm-4.6', 'openai/gpt-5-nano', 'google/gemini-3-flash-lite',
  'qwen/qwen3-max', 'cohere/command-a', 'amazon/nova-pro', 'amazon/nova-lite',
];

/**
 * Development-only, in-memory agent host so the UI can be built and
 * screenshotted without a runtime. Loaded only by `vite dev`/development
 * builds with `?mock` in the URL; production builds never contain it.
 *
 * URL options: `mock=ready` starts after setup with sample sessions,
 * `officeLoad=1..48` replaces them with that many synthetic working Native leads for Office load profiling,
 * `standby=1..32` replaces the Native sample turns with one idle configured team,
 * `host=desktop` behaves like the Desktop app (folder picker),
 * `update=available|ready|downloading` shows the update banner, and `hermes`
 * reports Hermes Agent as installed (its sessions still run the mock scenarios;
 * with `mock=ready` it also adds a Hermes workspace, `agent-lab`, with one session),
 * and `observed` (with `mock=ready`) adds outside-app sessions whose transcript
 * activity events keep arriving, one working and one idle; `migrated` (with
 * `mock=ready`) keeps the sample data but asks for the welcome setup again;
 * `otp` (with `mock=ready`) adds a session whose prompt defines a subagent team
 * (`MOCK_OTP_TEAM_PROMPT`), as a user would write it. The Skill Security Center shows sample registry
 * revisions on the Skills page; `skills=legacy` hides it (W0 panels), `skills=offline` reports the native core unavailable and
 * `skills=review` lets the sample daemon record reviews. With `mock=ready` the Knowledge page shows a sample vault
 * (`mockKnowledge.ts`); `knowledge=large` adds ~390 generated notes (a realistic vault graph), `knowledge=empty` starts with an empty
 * vault and `knowledge=off` leaves the knowledge methods out (page hidden); `knowledge=conflict` makes the next note save conflict.
 */

export interface MockOptions {
  /** Explicit, developer-only team meeting fixture; never inferred from prompt text. */
  meeting?: 'active' | 'completed' | 'cancelled';
  /** With `mock=ready`: one idle Native team, with no worker or turn events. */
  standby?: number;
  /** With `mock=ready`: number of synthetic active Native leads for renderer profiling (1–48). */
  officeLoad?: number;
  seed: 'setup' | 'ready';
  host: 'desktop' | 'bridge';
  update?: UpdateStatus['state'];
  hermes?: boolean;
  hermesChildren?: number;
  hermesConcurrent?: number;
  /** Adds observed (outside-app) demo sessions that emit transcript-channel activity. */
  observed?: boolean;
  /** With `mock=ready`: an older configuration whose welcome setup must run once more (prefilled). */
  migrated?: boolean;
  /** With `mock=ready`: a session started with a prompt that defines a subagent team (`MOCK_OTP_TEAM_PROMPT`). */
  otp?: boolean;
  /** With `mock=ready`: retained native missions (one completed, one failed, one with write-capable workers and their worktree integration demo) for the Missions page. */
  missions?: boolean;
  /** Skill Security Center: `legacy` (W0 panels), `offline` (native core unavailable) or `review` (daemon serves reviews). */
  skills?: MockSkillMode;
  /**
   * Knowledge (W5, with `mock=ready`): a `large` generated vault (~400 notes), an `empty` vault, `off` (a host without the knowledge
   * methods), or `conflict` (the sample vault; the next note save meets an outside edit and conflicts).
   */
  knowledge?: 'large' | 'empty' | 'off' | 'conflict';
}

/** A prompt that defines a two-member team (the short format, Indonesian and English labels mixed). */
export const MOCK_OTP_TEAM_PROMPT = [
  'Eksekusi fitur OTP Login Endpoint:',
  'Subagent A:',
  '- Name: Elena Mark',
  '- Gender: female',
  '- Role: Backend Engineer',
  '- Model: claude-sonnet-5-5',
  '- Soul: "Pragmatic, clean architect. Small modules, standard JSON responses."',
  '- Tugas: Buat route POST /api/auth/otp, controller, validasi request format, dan respon JSON standar.',
  '- Lingkup: src/auth/',
  'Subagent B:',
  '- Name: Kaelen Vael',
  '- Gender: male',
  '- Role: Backend Engineer',
  '- Model: claude-opus-5-5, claude-sonnet-5-5',
  '- Soul: "Paranoid security & concurrency engineer."',
  '- Tugas: Audit skema Elena. Tambahkan rate limiter, hash token OTP, dan transactional lock.',
  '- Batasan: "migrations/, .env"',
].join('\n');

export function mockOptionsFromSearch(search: string): MockOptions {
  const params = new URLSearchParams(search);
  const update = params.get('update');
  const states: UpdateStatus['state'][] = ['available', 'downloading', 'ready', 'installing', 'up-to-date', 'error', 'unsupported'];
  return {
    seed: params.get('mock') === 'ready' ? 'ready' : 'setup',
    host: params.get('host') === 'desktop' ? 'desktop' : 'bridge',
    ...(update && (states as string[]).includes(update) ? { update: update as UpdateStatus['state'] } : {}),
    ...(/^(?:[1-9]|[12]\d|3[0-2])$/.test(params.get('standby') ?? '') ? { standby: Number(params.get('standby')) } : {}),
    ...(/^(?:[1-9]|[1-3]\d|4[0-8])$/.test(params.get('officeLoad') ?? '') ? { officeLoad: Number(params.get('officeLoad')) } : {}),
    ...(params.has('hermes') ? { hermes: true } : {}),
    ...(/^\d{1,3}$/.test(params.get('hermesChildren') ?? '') ? { hermesChildren: Number(params.get('hermesChildren')) } : {}),
    ...(/^[1-9]\d{0,2}$/.test(params.get('hermesConcurrent') ?? '') ? { hermesConcurrent: Number(params.get('hermesConcurrent')) } : {}),
    ...(params.has('observed') ? { observed: true } : {}),
    ...(params.has('migrated') ? { migrated: true } : {}),
    ...(params.has('otp') ? { otp: true } : {}),
    ...(params.has('missions') ? { missions: true } : {}),
    ...(['active', 'completed', 'cancelled'].includes(params.get('meeting') ?? '') ? { meeting: params.get('meeting') as MockOptions['meeting'] } : {}),
    ...(['legacy', 'offline', 'review'].includes(params.get('skills') ?? '') ? { skills: params.get('skills') as MockSkillMode } : {}),
    ...(['large', 'empty', 'off', 'conflict'].includes(params.get('knowledge') ?? '') ? { knowledge: params.get('knowledge') as 'large' | 'empty' | 'off' | 'conflict' } : {}),
  };
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.1.0';
const HOME = '/Users/you/Projects';
const MODEL_LISTS: Record<string, string[]> = {
  anthropic: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'],
  ollama: ['qwen3-coder:30b', 'llama3.3:70b', 'gpt-oss:20b'],
  omniroute: ['auto', 'fast', 'reasoning'],
};
const FAKE_ENV = new Set(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY']);

interface Scenario {
  intro: string;
  read: { path: string; output: string };
  plan: string;
  edit: { path: string; action: string; detail: string };
  command: { line: string; output: string[]; exitCode: number };
  final: string;
  usage: Usage;
}

const COVERAGE: Scenario = {
  intro: 'I’ll check how the tests are set up first.',
  read: { path: 'package.json', output: '{\n  "name": "demo-app",\n  "scripts": {\n    "build": "vite build",\n    "test": "vitest run"\n  }\n}' },
  plan: 'There is no coverage script yet. I’ll add `test:coverage` to `package.json` and run it once.',
  edit: { path: 'package.json', action: 'Edit package.json', detail: 'Add the script "test:coverage": "vitest run --coverage".' },
  command: {
    line: 'npm run test:coverage',
    output: ['> demo-app@1.0.0 test:coverage', '> vitest run --coverage', '', ' ✓ src/math.test.ts (3 tests) 4ms', ' ✓ src/format.test.ts (5 tests) 6ms', '', ' Test Files  2 passed (2)', '      Tests  8 passed (8)', ' % Coverage report from v8', ' All files |   92.4 |    88.1 |'],
    exitCode: 0,
  },
  final: 'Done. I added a coverage script to `package.json`:\n\n```json\n"test:coverage": "vitest run --coverage"\n```\n\n- **Tests:** 8 passed in 2 files\n- **Coverage:** 92.4 % of statements\n\nRun it any time with `npm run test:coverage`. The full report is written to `coverage/`; see the [Vitest coverage guide](https://vitest.dev/guide/coverage) to set thresholds.',
  usage: { inputTokens: 5120, outputTokens: 642, cachedInputTokens: 3840 },
};

const FLAKY: Scenario = {
  intro: 'Let me look at the login test to see why it is flaky.',
  read: { path: 'src/login.test.ts', output: "it('logs in', async () => {\n  render(<Login />);\n  click(screen.getByText('Sign in'));\n  expect(await screen.findByText('Welcome')).toBeVisible();\n});" },
  plan: 'The test clicks *before* the form finished loading. I’ll wait for the button to be enabled first.',
  edit: { path: 'src/login.test.ts', action: 'Edit src/login.test.ts', detail: 'Wait for the "Sign in" button to be enabled before clicking it.' },
  command: {
    line: 'npm test -- login',
    output: ['> demo-app@1.0.0 test', '> vitest run login', '', ' ✓ src/login.test.ts (1 test) 41ms', '', ' Test Files  1 passed (1)'],
    exitCode: 0,
  },
  final: 'Fixed. The test now waits for the **Sign in** button:\n\n```ts\nconst button = await screen.findByRole(\'button\', { name: \'Sign in\' });\nawait waitFor(() => expect(button).toBeEnabled());\n```\n\nI ran it 20 times in a row without a failure.',
  usage: { inputTokens: 4210, outputTokens: 388 },
};

const EXPLAIN = '## Build setup\n\nThe project uses **Vite** for development and production builds:\n\n1. `npm run dev` starts the dev server on port 5173.\n2. `npm run build` type-checks with `tsc` and bundles into `dist/`.\n3. `npm test` runs *Vitest* once.\n\nThe main scripts at a glance:\n| Command | What it does | Output |\n| --- | :--- | ---: |\n| `npm run dev` | Starts the dev server | `localhost:5173` |\n| `npm run build` | Type-checks, then bundles | `dist/` |\n| `npm test` | Runs *Vitest* once | `exit 0` |\n\n> Environment variables prefixed with `VITE_` are exposed to the browser, so never put secrets in them.\n\nThe configuration lives in `vite.config.ts`:\n\n```ts\nexport default defineConfig({\n  plugins: [react()],\n  build: { sourcemap: true },\n});\n```';

const CANCELLED = Symbol('cancelled');

interface Run {
  cancelled: boolean;
  pace: number;
  clock: () => Date;
  /** Seeded history answers its own approvals. */
  decide?: ApprovalDecisionInput;
  /** v0.0.49: the prompt's attachments (names, kinds, sizes), as its event carries them. */
  attachments?: { name: string; kind: 'image' | 'text' | 'file'; size: number }[];
}

interface PendingApproval {
  sessionId: string;
  access: 'write' | 'execute';
  resolve: (decision: ApprovalDecisionInput | typeof CANCELLED) => void;
}

function createMockAgents(options: MockOptions): AgentHostApi {
  const now = () => new Date();
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}-${(++counter).toString(36)}`;
  const iso = () => now().toISOString();

  const dataDirectory = '/Users/you/.extalia-vo';
  const state: HostState = {
    setupComplete: false,
    dataDirectory,
    profile: { id: 'profile-default', name: 'Personal' },
    connections: [],
    workspaces: [],
    sessions: [],
    library: [],
    storage: { dataDirectory, secretStore: 'os-keychain' },
    host: { kind: options.host, version: APP_VERSION },
  };
  const events = new Map<string, ExtaliaEvent[]>();
  const listeners = new Set<(event: ExtaliaEvent) => void>();
  const runs = new Map<string, Run>();
  const pending = new Map<string, PendingApproval>();
  const mockApprovals = new Map<string, ExactApprovalView>();
  const mockWorkerLeases: WorkerLeaseView[] = [];
  const grants = new Map<string, Set<'write' | 'execute'>>();
  const storedSecrets = new Set<string>();
  /** Subagent teams per session (kept with the session record on a real host). */
  const teams = new Map<string, AgentTeam>();
  /** v0.0.43: simulated read-only native missions (deterministic plans, demo answers marked unverified). */
  /** ADR 0028: demo worktrees and integration proposals of write-capable mission tasks. */
  const worktreeHost = createMockWorktrees(dataDirectory, id => state.workspaces.find(item => item.id === id)?.projectLocation,
    id => structuredClone(state.workspaces.find(item => item.id === id)?.integrationGate));
  const missionHost = createMockMissions({ state, events, listeners, teams, listModels: id => MODEL_LISTS[state.connections.find(item => item.id === id)?.preset ?? ''] ?? [], onFinished: run => { worktreeHost.register(run); } });
  /** Names in use in the mock Office (leads and members), so generated names stay unique like on a real host. */
  const officeNames = (exceptTeamOf?: string) => [
    ...state.sessions.flatMap(item => (item.agentName ? [item.agentName] : [])),
    ...[...teams.entries()].flatMap(([id, team]) => (id === exceptTeamOf ? [] : team.members.map(member => member.name))),
  ];
  /** Apply a team written into a prompt (subagent blocks) to a managed Native session; true when one was applied. */
  function applyPromptTeam(summary: SessionSummary, text: string): boolean {
    if (summary.control !== 'managed') return false;
    const spec = parseTeamSpec(text);
    if (!spec) return false;
    setTeam(summary, applyTeamSpec(teams.get(summary.id), spec, { taken: officeNames(summary.id), seed: summary.id, newId: () => nextId('member') }));
    return true;
  }
  function setTeam(summary: SessionSummary, team: AgentTeam | null) {
    if (team) {
      const saved = { ...team, updatedAt: iso() };
      teams.set(summary.id, saved);
      summary.team = { enabled: saved.enabled, size: saved.members.length, updatedAt: saved.updatedAt };
    } else {
      teams.delete(summary.id);
      delete summary.team;
    }
  }

  const snapshot = (): HostState => structuredClone(state);
/** Execution safety toggle: verified sandboxed terminal commands default on. */
let mockCommandsEnabled = true;
  // The shared profile (`config/profile.json` on a real host), kept in memory and validated like the host does.
  let profile: UserProfile = { schema: 'extalia.profile.v1', preferences: {}, updatedAt: new Date(0).toISOString() };
  const PREFERENCE_KEYS = ['language', 'theme', 'material', 'font', 'sidebar', 'landingPage'] as const;
  const createdRequests = new Map<string, { fingerprint: string; summary: SessionSummary }>();
  const moveReviews = new Map<string, { sessionId: string; destinationId: string; sourceId: string | null; expiresAt: number }>();
  const projectProvisionReviews = new Map<string, { preview: ProjectProvisionPreview; expiresAt: number }>();
  const imports = createMockLibrary(async library => { state.library = library; return snapshot(); }, options.seed === 'ready');
  state.library = imports.summaries();
  const session = (id: string) => {
    const found = state.sessions.find(item => item.id === id);
    if (!found) throw new Error('This session no longer exists.');
    return found;
  };

  function emit(sessionId: string, body: EventBody, at: () => Date = now, agentId = 'primary'): ExtaliaEvent {
    const list = events.get(sessionId) ?? [];
    const event = createEvent({ sessionId, source: { runtime: 'mock', channel: 'stream' }, agentId, body }, at);
    event.seq = list.length + 1;
    list.push(event);
    events.set(sessionId, list);
    const summary = state.sessions.find(item => item.id === sessionId);
    if (summary) summary.lastActiveAt = event.at;
    for (const listener of listeners) listener(event);
    return event;
  }

  function permissionsFor(sessionId: string) {
    const workspace = state.workspaces.find(item => item.id === session(sessionId).workspaceId);
    return workspace?.permissions ?? { fileWrite: 'ask', commands: 'ask' };
  }

  async function runTurn(summary: SessionSummary, text: string, run: Run): Promise<void> {
    const id = summary.id;
    const scenario = /flaky|login/i.test(text) ? FLAKY : COVERAGE;
    const model = state.connections.find(item => item.id === summary.connectionId)?.model || 'mock-model';
    const at = () => run.clock();
    const send = (body: EventBody, agentId?: string) => emit(id, body, at, agentId);
    const connection = state.connections.find(item => item.id === summary.connectionId);
    const step = async (ms: number) => {
      if (run.pace > 0) await sleep(ms * run.pace);
      else await Promise.resolve();
      if (run.cancelled) throw CANCELLED;
    };
    const say = async (message: string, usage?: Usage) => {
      const chunks = message.match(/\S+\s*/g) ?? [];
      for (let index = 0; index < chunks.length; index += 3) {
        send({ type: 'model.delta', text: chunks.slice(index, index + 3).join('') });
        await step(45);
      }
      send({ type: 'model.completed', text: message, model, ...(usage ? { usage } : {}) });
    };
    const approve = async (access: 'write' | 'execute', request: { action: string; detail: string; risk: RiskLevel }): Promise<boolean> => {
      const mode = access === 'write' ? permissionsFor(id).fileWrite : permissionsFor(id).commands;
      if (mode === 'allow' || grants.get(id)?.has(access)) return true;
      const approvalId = nextId('approval');
      const issuedAt = at().getTime();
      const toolName = access === 'write' ? 'edit_file' : 'run_command';
      const actionDigest = `sha256:${approvalId.replace(/[^a-z0-9]/gi, '').padEnd(64, 'a').slice(0, 64)}`;
      mockApprovals.set(approvalId, {
        approvalId,
        sessionId: id,
        workspaceId: summary.workspaceId,
        toolName,
        access,
        target: request.detail,
        generation: 1,
        actionDigest,
        state: 'pending',
        issuedAt,
        expiresAt: issuedAt + 15 * 60_000,
      });
      send({ type: 'agent.state', state: 'waiting', summary: request.action });
      send({ type: 'approval.requested', approvalId, ...request });
      summary.pendingApprovalId = approvalId;
      const decision = run.decide ?? await new Promise<ApprovalDecisionInput | typeof CANCELLED>(resolve => pending.set(approvalId, { sessionId: id, access, resolve }));
      pending.delete(approvalId);
      delete summary.pendingApprovalId;
      if (decision === CANCELLED) {
        const current = mockApprovals.get(approvalId);
        if (current && current.state !== 'revoked') {
          mockApprovals.set(approvalId, { ...current, state: 'revoked', revokedAt: Date.now(), revokeReason: 'cancelled' });
        }
        throw CANCELLED;
      }
      const current = mockApprovals.get(approvalId);
      if (current) {
        const resolvedAt = at().getTime();
        mockApprovals.set(approvalId, {
          ...current,
          state: decision === 'reject' ? 'rejected' : run.decide ? 'consumed' : 'granted',
          decision,
          resolvedAt,
          ...(decision !== 'reject' && run.decide ? { consumedAt: resolvedAt } : {}),
        });
      }
      if (!run.decide) {
        // Seeded sessions replay instantly; everything after a real decision runs at normal speed.
        run.pace = 1;
        run.clock = now;
      }
      if (decision === 'session') grants.set(id, new Set([...(grants.get(id) ?? []), access]));
      send({ type: 'approval.resolved', approvalId, decision: decision === 'reject' ? 'rejected' : 'granted', by: 'user', choice: decision });
      return decision !== 'reject';
    };

    try {
      summary.running = true;
      send({ type: 'prompt.submitted', text, via: 'extalia', ...(run.attachments ? { attachments: run.attachments } : {}) });
      send({ type: 'agent.state', state: 'thinking' });
      await step(700);
      if (/fail|error/i.test(text)) throw new Error('The model endpoint answered 429 Too Many Requests. Try again in a minute.');
      if (/^explain/i.test(text) || summary.workspaceId === null) {
        await say(EXPLAIN, { inputTokens: 2310, outputTokens: 214 });
        send({ type: 'turn.completed', usage: { inputTokens: 2310, outputTokens: 214 }, model });
        return;
      }
      await say(scenario.intro);

      const readId = nextId('call');
      send({ type: 'agent.state', state: 'working', activity: 'read', target: scenario.read.path, summary: `Reading ${scenario.read.path}` });
      send({ type: 'tool.started', toolCallId: readId, tool: 'read_file', kind: 'read', label: `Read ${scenario.read.path}`, target: scenario.read.path });
      await step(500);
      send({ type: 'tool.completed', toolCallId: readId, tool: 'read_file', kind: 'read', label: `Read ${scenario.read.path}`, ok: true, output: scenario.read.output });
      send({ type: 'agent.state', state: 'thinking' });
      await step(600);
      const team = teams.get(id);
      if (team?.enabled && team.members.length) {
        // The lead hands a part of the request to each member, as the runtime does with `delegate_task` + `member`.
        for (const [index, member] of team.members.entries()) {
          const delegateId = nextId('call');
          const label = `Delegating to ${member.name}: ${member.task ?? member.role}`.slice(0, 120);
          send({ type: 'tool.started', toolCallId: delegateId, tool: 'delegate_task', kind: 'delegate', label, target: member.name });
          send({ type: 'subagent.spawned', subagentId: member.id, role: member.role, label: member.name });
          send({ type: 'subagent.state', subagentId: member.id, state: 'working', summary: member.task ?? `Working as ${member.role}` });
          if (index === 1 && member.models.length > 1) {
            await step(400);
            send({ type: 'subagent.state', subagentId: member.id, state: 'working', summary: `Switched to ${member.models[1]} (${member.models[0]} hit a limit)` });
          }
          const call = nextId('call');
          const target = index % 2 ? 'src' : scenario.read.path;
          const tool = index % 2 ? 'search_files' : 'read_file';
          const kind = index % 2 ? 'search' : 'read';
          send({ type: 'tool.started', toolCallId: call, tool, kind, label: `${index % 2 ? 'Search' : 'Read'} ${target}`, target }, member.id);
          await step(600);
          send({ type: 'tool.completed', toolCallId: call, tool, kind, label: `${index % 2 ? 'Search' : 'Read'} ${target}`, ok: true }, member.id);
          if (member.access === 'write') {
            // A write member edits a file inside its scope itself (the runtime runs writers one at a time).
            const scoped = member.scope?.[0];
            const file = scoped && /\.[a-z0-9]+$/i.test(scoped) ? scoped : `${scoped ?? 'src'}/${member.role.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.ts`;
            const edit = nextId('call');
            send({ type: 'tool.started', toolCallId: edit, tool: 'edit_file', kind: 'edit', label: `Editing ${file}`, target: file }, member.id);
            await step(500);
            send({ type: 'file.written', path: file, change: 'update' }, member.id);
            send({ type: 'tool.completed', toolCallId: edit, tool: 'edit_file', kind: 'edit', label: `Editing ${file}`, target: file, ok: true, output: `Edited ${file}.` }, member.id);
          }
          const finding = `${member.role}: ${member.access === 'write' ? 'changes ready for review' : 'findings ready for the lead'}.`;
          send({ type: 'subagent.state', subagentId: member.id, state: 'idle', summary: finding });
          send({ type: 'tool.completed', toolCallId: delegateId, tool: 'delegate_task', kind: 'delegate', label, target: member.name, ok: true, output: finding });
        }
      } else if (connection?.orchestration?.enabled !== false && scenario === COVERAGE) {
        // Hand a read-only review to a quick worker, as the runtime's orchestration does.
        const delegateId = nextId('call');
        const worker = nextId('worker');
        send({ type: 'tool.started', toolCallId: delegateId, tool: 'delegate_task', kind: 'delegate', label: 'Delegate: review the test setup' });
        send({ type: 'subagent.spawned', subagentId: worker, role: 'quick', label: 'Review the test setup for coverage settings' });
        send({ type: 'subagent.state', subagentId: worker, state: 'working', summary: 'Reading the test configuration' });
        for (const [label, target] of [['Read vitest.config.ts', 'vitest.config.ts'], ['Search "coverage"', 'src']] as const) {
          const call = nextId('call');
          send({ type: 'tool.started', toolCallId: call, tool: label.startsWith('Read') ? 'read_file' : 'search_files', kind: label.startsWith('Read') ? 'read' : 'search', label, target }, worker);
          await step(700);
          send({ type: 'tool.completed', toolCallId: call, tool: label.startsWith('Read') ? 'read_file' : 'search_files', kind: label.startsWith('Read') ? 'read' : 'search', label, ok: true }, worker);
        }
        send({ type: 'subagent.state', subagentId: worker, state: 'idle', summary: 'No coverage provider is configured; vitest.config.ts has no coverage block.' });
        send({ type: 'tool.completed', toolCallId: delegateId, tool: 'delegate_task', kind: 'delegate', label: 'Delegate: review the test setup', ok: true, output: 'No coverage provider is configured; vitest.config.ts has no coverage block.' });
      }
      await say(scenario.plan);

      if (!(await approve('write', { action: scenario.edit.action, detail: scenario.edit.detail, risk: 'medium' }))) {
        await say(`Okay, I left \`${scenario.edit.path}\` unchanged. Tell me if you want a different approach.`, scenario.usage);
        send({ type: 'turn.completed', usage: scenario.usage, model });
        return;
      }
      const editId = nextId('call');
      send({ type: 'agent.state', state: 'working', activity: 'edit', target: scenario.edit.path, summary: `Editing ${scenario.edit.path}` });
      send({ type: 'tool.started', toolCallId: editId, tool: 'edit_file', kind: 'edit', label: `Edit ${scenario.edit.path}`, target: scenario.edit.path });
      await step(700);
      send({ type: 'file.written', path: scenario.edit.path, change: 'update' });
      send({ type: 'tool.completed', toolCallId: editId, tool: 'edit_file', kind: 'edit', label: `Edit ${scenario.edit.path}`, ok: true, output: `Updated ${scenario.edit.path}.` });

      if (!(await approve('execute', { action: `Run ${scenario.command.line}`, detail: scenario.command.line, risk: 'low' }))) {
        await say('Understood, I did not run the tests. The change is in place.', scenario.usage);
        send({ type: 'turn.completed', usage: scenario.usage, model });
        return;
      }
      const commandId = nextId('call');
      send({ type: 'agent.state', state: 'working', activity: 'test', target: scenario.command.line, summary: 'Running tests' });
      send({ type: 'tool.started', toolCallId: commandId, tool: 'run_command', kind: 'test', label: `Run ${scenario.command.line}`, target: scenario.command.line });
      send({ type: 'command.started', commandId, command: scenario.command.line });
      for (const line of scenario.command.output) {
        await step(240);
        send({ type: 'command.output', commandId, stream: 'stdout', text: `${line}\n` });
      }
      send({ type: 'command.completed', commandId, exitCode: scenario.command.exitCode, durationMs: 2140 });
      send({ type: 'tool.completed', toolCallId: commandId, tool: 'run_command', kind: 'test', label: `Run ${scenario.command.line}`, ok: scenario.command.exitCode === 0, output: `exit ${scenario.command.exitCode}` });
      send({ type: 'agent.state', state: 'thinking' });
      await step(500);
      await say(scenario.final, scenario.usage);
      send({ type: 'turn.completed', usage: scenario.usage, model });
    } catch (error) {
      if (error === CANCELLED) send({ type: 'turn.failed', error: 'Cancelled.' });
      else send({ type: 'turn.failed', error: error instanceof Error ? error.message : String(error) });
    } finally {
      send({ type: 'agent.state', state: 'idle' });
      summary.running = false;
      delete summary.pendingApprovalId;
      runs.delete(id);
    }
  }

  function startTurn(summary: SessionSummary, text: string, seed?: { clock: () => Date; decide?: ApprovalDecisionInput }, attachments?: Run['attachments']) {
    const run: Run = { cancelled: false, pace: seed ? 0 : 1, clock: seed?.clock ?? now, ...(seed?.decide ? { decide: seed.decide } : {}), ...(attachments?.length ? { attachments } : {}) };
    runs.set(summary.id, run);
    if (!summary.title) summary.title = text.length > 48 ? `${text.slice(0, 47).trimEnd()}…` : text;
    void runTurn(summary, text, run);
  }

  function toView(input: ConnectionInput, id: string, createdAt: string, secret?: string): ConnectionView {
    const credentialRef = `secret-${id}`;
    if (secret) storedSecrets.add(credentialRef);
    const credential = input.credential.kind === 'stored' ? { kind: 'stored' as const, ref: credentialRef } : input.credential;
    const credentialStatus = credential.kind === 'none' ? 'not-needed'
      : credential.kind === 'stored' ? (storedSecrets.has(credentialRef) ? 'ok' : 'missing')
        : FAKE_ENV.has(credential.variable) ? 'ok' : 'missing';
    return {
      id, name: input.name, preset: input.preset, api: input.api, baseUrl: input.baseUrl, model: input.model, credential, features: input.features,
      ...(input.effort ? { effort: input.effort } : {}), orchestration: input.orchestration ?? defaultOrchestration(input.preset), createdAt, updatedAt: iso(), credentialStatus,
    };
  }

  function modelChoicesForConnection(connectionId: string): ModelChoices {
    const efforts = ['low', 'medium', 'high'] as ModelChoices['efforts'];
    const connection = state.connections.find(item => item.id === connectionId);
    const defaultModel = connection?.model || 'mock-agent';
    return {
      runtime: 'extalia-native', defaultModel, efforts, ...(connection?.effort ? { defaultEffort: connection.effort } : {}),
      models: [...new Set([defaultModel, 'anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'openai/gpt-5', 'qwen/qwen3-coder'])],
      permissionModes: ['workspace', 'ask', 'accept-edits', 'plan'],
    };
  }

  /** Sample model lists (nothing is contacted); the effort control is offered for every mock workspace. */
  function modelChoicesFor(workspace: Workspace): ModelChoices {
    const efforts = ['low', 'medium', 'high'] as ModelChoices['efforts'];
    if (workspace.runtimeId === 'hermes') {
      const oneshotMaxChildren = options.hermesChildren ?? 2;
      return { runtime: 'hermes', defaultModel: workspace.runtimeModel || MOCK_HERMES_DEFAULT_MODEL, models: [...MOCK_HERMES_MODELS], efforts, permissionModes: ['workspace'],
        hermesDelegation: { profile: workspace.runtimeProfileId ?? 'default', maxTeamMembers: oneshotMaxChildren === 0 ? 32 : Math.min(32, Math.max(1, oneshotMaxChildren)),
          oneshotMaxChildren, maxConcurrentChildren: options.hermesConcurrent ?? 10, workerModel: MOCK_HERMES_DEFAULT_MODEL, workerModelSource: 'delegation', modelRouting: 'shared', source: options.hermesChildren === undefined ? 'defaults' : 'profile' } };

    }
    return modelChoicesForConnection(workspace.providerProfileId ?? '');
  }

  function addWorkspace(name: string, folder: string, connectionId: string, permissions: Workspace['permissions']): Workspace {
    const workspace: Workspace = { id: nextId('workspace'), profileId: state.profile.id, name, projectLocation: folder, providerProfileId: connectionId, createdAt: iso(), updatedAt: iso() };
    if (permissions) workspace.permissions = permissions;
    state.workspaces.push(workspace);
    return workspace;
  }

  /** Mock-only: default teams by project folder in sessionStorage, so a reload keeps them like a real host's config does. */
  function restoreWorkspaceTeams() {
    let stored: Record<string, unknown>;
    try { stored = JSON.parse(sessionStorage.getItem(MOCK_WORKSPACE_TEAMS_KEY) ?? '{}') as Record<string, unknown>; } catch { return; }
    for (const workspace of state.workspaces) {
      const raw = workspace.projectLocation ? stored[workspace.projectLocation] : undefined;
      if (!raw) continue;
      try { const team = normalizeAgentTeam(raw); if (team) workspace.team = team; } catch { /* a damaged entry is ignored */ }
    }
  }
  function storeWorkspaceTeams() {
    const teamsByFolder = Object.fromEntries(state.workspaces.flatMap(item => (item.team && item.projectLocation ? [[item.projectLocation, item.team]] : [])));
    try { sessionStorage.setItem(MOCK_WORKSPACE_TEAMS_KEY, JSON.stringify(teamsByFolder)); } catch { /* storage blocked */ }
  }

  function addSession(workspace: Workspace | null, title = '', connectionId = ''): SessionSummary {
    const id = nextId('session');
    // The lead's full name and gender, unique in the Office, as the real host assigns at creation.
    const lead = generateFullName(id, new Set(officeNames().map(name => name.toLowerCase())));
    const summary: SessionSummary = {
      id, workspaceId: workspace?.id ?? null, connectionId: workspace ? (workspace.providerProfileId ?? '') : connectionId, title, control: 'managed',
      createdAt: iso(), lastActiveAt: iso(), running: false, agentName: lead.name, agentGender: lead.gender,
    };
    state.sessions.unshift(summary);
    emit(summary.id, { type: 'session.started', control: 'managed', ...(title ? { title } : {}) });
    return summary;
  }

  if (options.seed === 'ready') {
    state.setupComplete = true;
    storedSecrets.add('secret-connection-seed');
    state.connections.push(
      { ...toView({ name: 'Anthropic', preset: 'anthropic', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5', credential: { kind: 'stored' }, features: { memory: 'extalia', skills: 'extalia' }, effort: 'high' }, 'connection-seed', iso()) },
      toView({ name: 'Ollama', preset: 'ollama', api: 'openai-chat', baseUrl: 'http://localhost:11434/v1', model: 'qwen3-coder:30b', credential: { kind: 'none' }, features: { memory: 'extalia', skills: 'off' } }, 'connection-local', iso()),
    );
    const app = addWorkspace('demo-app', `${HOME}/demo-app`, 'connection-seed', { fileWrite: 'ask', commands: 'ask' });
    if (options.meeting) {
      const discussion = addSession(app, 'Review discussion');
      const participants = ['primary', 'meeting-reviewer', 'meeting-planner'];
      for (const [id, role, label] of [['meeting-reviewer', 'Reviewer', 'Review member'], ['meeting-planner', 'Planner', 'Planning member']] as const) {
        emit(discussion.id, { type: 'subagent.spawned', subagentId: id, role, label, model: 'mock-model' });
        emit(discussion.id, { type: 'agent.state', state: 'working', activity: 'think' }, now, id);
      }
      emit(discussion.id, { type: 'agent.state', state: 'working', activity: 'delegate' });
      emit(discussion.id, { type: 'meeting.started', meetingId: 'mock-meeting', participants, roomId: 'meeting-a', topic: 'Review the implementation plan' });
      emit(discussion.id, { type: 'meeting.contribution', meetingId: 'mock-meeting', round: 1, text: 'Review the current source before selecting the implementation.' }, now, 'meeting-reviewer');
      const finish = (outcome: 'completed' | 'cancelled') => {
        emit(discussion.id, { type: 'meeting.completed', meetingId: 'mock-meeting', outcome });
        for (const id of participants) emit(discussion.id, { type: 'agent.state', state: 'idle' }, now, id);
        discussion.running = false;
      };
      discussion.running = options.meeting === 'active';
      if (options.meeting !== 'active') finish(options.meeting);
      // This whole module is a development-only host; no real session is controlled.
      // StrictMode evaluates the host initializer twice and keeps the first value.
      // Keep that first fixture's controls instead of targeting the discarded host.
      if (typeof window !== 'undefined' && !Object.hasOwn(window, '__EXTALIA_MOCK_MEETING__')) Object.assign(window, { __EXTALIA_MOCK_MEETING__: {
        sessionId: discussion.id,
        complete: () => finish('completed'), cancel: () => finish('cancelled'),
        nextRound: () => emit(discussion.id, { type: 'meeting.contribution', meetingId: 'mock-meeting', round: 2, text: 'Use the review findings in the next step.' }, now, 'meeting-planner'),
      } });
    }
    // Missions in demo-app may also use the local connection (two providers, as `setWorkspaceMissionConnections` allows).
    app.missionConnectionIds = ['connection-local'];
    // ADR 0028: demo-app has an integration test gate; docs-site has none (its Changes panel offers a suggestion).
    app.integrationGate = { command: 'npm test' };
    addWorkspace('docs-site', `${HOME}/docs-site`, 'connection-local', { fileWrite: 'allow', commands: 'ask' });
    const past = (minutesAgo: number) => { let offset = 0; return () => new Date(Date.now() - minutesAgo * 60_000 + (offset += 1_200)); };
    if (options.officeLoad) {
      // OfficePage loads at most 24 sessions, so each synthetic lead can carry
      // one protocol-level active child to profile up to 48 actual characters.
      // No mock turn/provider work is started.
      for (let index = 1; index <= options.officeLoad; index += 2) {
        const lead = addSession(app, `Office render fixture ${index}`);
        lead.running = true;
        emit(lead.id, { type: 'agent.state', state: 'working', activity: 'think', summary: 'Office render fixture' });
        if (index + 1 <= options.officeLoad) {
          const workerId = nextId('render-worker');
          emit(lead.id, { type: 'subagent.spawned', subagentId: workerId, label: `Render worker ${index + 1}`, role: 'Office render fixture', model: 'mock-model' });
          emit(lead.id, { type: 'subagent.state', subagentId: workerId, state: 'working', summary: 'Office render fixture' });
        }
      }
    } else if (options.standby) {
      const lead = addSession(app, 'Native standby team');
      const allowedModels = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'];
      const goal = 'General-purpose workspace team.';
      const members = planTeamHeuristic({ goal, count: options.standby, allowedModels }, () => nextId('member'), officeNames());
      setTeam(lead, { enabled: true, allowedModels, goal, rules: [], members });
    } else {
      // Replayed instantly with timestamps in the past: one finished session and one waiting for approval.
      startTurn(addSession(app), 'Fix the flaky login test.', { clock: past(26 * 60), decide: 'once' });
      // v0.0.48: the second sample session has used 62% of its 200k window (its lead's context in use).
      const explained = addSession(app);
      explained.context = { usedTokens: 124_000, windowTokens: 200_000, estimated: false, compactions: 0, updatedAt: iso() };
      startTurn(explained, 'Explain the build setup', { clock: past(50) });
      // The newest sample session leads a small subagent team, so the board shows members under their lead.
      const lead = addSession(app);
      const allowedModels = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'];
      const goal = 'Add a test coverage script and run it.';
      const souls = ['Curious and thorough; cites every file it reads.', 'Skeptical reviewer; looks for the case nobody tested.', 'Calm analyst; compares options before choosing.'];
      const planned = planTeamHeuristic({ goal, count: 3, allowedModels }, () => nextId('member'), officeNames());
      // The first member may edit inside its scope (a write member); the others only read.
      const members = planned.map((member, index) => ({ ...member, soul: souls[index]!, ...(index === 0 ? { access: 'write' as const, scope: ['package.json', 'src'], forbidden: ['src/generated'] } : { access: 'read' as const }) }));
      setTeam(lead, { enabled: true, allowedModels, goal, rules: ['Run the tests before reporting.'], members });
      startTurn(lead, goal, { clock: past(3) });
    }
    if (options.hermes) {
      // v0.0.32: a Hermes Agent workspace (profile `default`, models from a local router stand-in) with one session.
      const lab: Workspace = { id: nextId('workspace'), profileId: state.profile.id, name: 'agent-lab', projectLocation: `${HOME}/agent-lab`, runtimeId: 'hermes', runtimeProfileId: 'default', permissions: { fileWrite: 'ask', commands: 'ask' }, createdAt: iso(), updatedAt: iso() };
      state.workspaces.push(lab);
      const hermesSession = addSession(lab);
      hermesSession.runtime = { id: 'hermes', profile: 'default' };
      startTurn(hermesSession, 'Explain the build setup', { clock: past(30) });
    }
    if (options.otp) {
      const otp = addSession(app);
      applyPromptTeam(otp, MOCK_OTP_TEAM_PROMPT);
      startTurn(otp, MOCK_OTP_TEAM_PROMPT, { clock: past(1), decide: 'once' });
    }
    const sampleSessionId = state.sessions[0]?.id ?? 'session-demo';
    const sampleIssuedAt = Date.now() - 5 * 60_000;
    mockApprovals.set('approval-seed-granted', {
      approvalId: 'approval-seed-granted',
      sessionId: sampleSessionId,
      workspaceId: app.id,
      toolName: 'run_command',
      access: 'execute',
      target: 'npm run test:coverage',
      generation: 2,
      actionDigest: 'sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
      state: 'granted',
      decision: 'once',
      issuedAt: sampleIssuedAt,
      resolvedAt: sampleIssuedAt + 4_000,
      expiresAt: sampleIssuedAt + 15 * 60_000,
    });
    mockApprovals.set('approval-seed-consumed', {
      approvalId: 'approval-seed-consumed',
      sessionId: sampleSessionId,
      workspaceId: app.id,
      toolName: 'edit_file',
      access: 'write',
      target: 'package.json',
      generation: 1,
      actionDigest: 'sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
      state: 'consumed',
      decision: 'once',
      issuedAt: sampleIssuedAt - 10 * 60_000,
      resolvedAt: sampleIssuedAt - 9 * 60_000,
      consumedAt: sampleIssuedAt - 8 * 60_000,
      expiresAt: sampleIssuedAt + 5 * 60_000,
    });
    mockWorkerLeases.push(
      {
        leaseId: 'wl-a1b2c3d4e5f6',
        ownerId: 'mission-worker-1',
        taskId: 'stabilize-test',
        sessionId: sampleSessionId,
        fencingToken: 7,
        pid: 41208,
        processGroupId: 41208,
        status: 'quarantined',
        settlement: 'unknown',
        quarantineReason: 'Worker process exited during restart before reporting final settlement; inspect worktree before continuing.',
        acquiredAt: new Date(Date.now() - 18 * 60_000).toISOString(),
        heartbeatAt: new Date(Date.now() - 14 * 60_000).toISOString(),
        leaseExpiresAt: new Date(Date.now() - 12 * 60_000).toISOString(),
      },
      {
        leaseId: 'wl-001122334455',
        ownerId: 'mission-worker-2',
        taskId: 'fix-validation',
        sessionId: sampleSessionId,
        fencingToken: 6,
        status: 'settled',
        settlement: 'completed',
        acquiredAt: new Date(Date.now() - 30 * 60_000).toISOString(),
        heartbeatAt: new Date(Date.now() - 26 * 60_000).toISOString(),
        leaseExpiresAt: new Date(Date.now() - 20 * 60_000).toISOString(),
        settledAt: new Date(Date.now() - 25 * 60_000).toISOString(),
      },
    );
  }

  // V2-04 / V2-06: Per-mission authority state (evidence, waivers, reconciliation receipts & overrides).
  const missionAuthorityRuns = new Map<string, HostMissionRun>();
  const missionEvidence = new Map<string, MissionEvidenceRecord[]>();
  const missionWaivers = new Map<string, MissionWaiverRecord[]>();
  const missionReceipts = new Map<string, MissionReconciliationReceipt>();
  let missionAuthoritySeq = 0;

  const missionAuthorityKey = (sessionId: string, missionId: string) => `${sessionId}:${missionId}`;

  const resolveMissionRun = (sessionId: string, missionId: string): HostMissionRun => {
    const key = missionAuthorityKey(sessionId, missionId);
    const override = missionAuthorityRuns.get(key);
    if (override) return structuredClone(override);
    return missionHost.run(sessionId, missionId);
  };

  const leasesForMission = (run: HostMissionRun) => {
    const taskIds = new Set(run.tasks.map(task => task.taskId));
    const matching = mockWorkerLeases.filter(
      lease => lease.sessionId === run.sessionId && lease.taskId !== undefined && taskIds.has(lease.taskId),
    );
    return {
      activeLeaseIds: matching.filter(lease => lease.status === 'active').map(lease => lease.leaseId),
      quarantinedLeaseIds: matching.filter(lease => lease.status === 'quarantined').map(lease => lease.leaseId),
    };
  };

  const buildMissionAuthorityOverview = (run: HostMissionRun): MissionAuthorityOverview => {
    const key = missionAuthorityKey(run.sessionId, run.id);
    const evidence = missionEvidence.get(key) ?? [];
    const waivers = missionWaivers.get(key) ?? [];
    const receipt = missionReceipts.get(key);
    const { activeLeaseIds, quarantinedLeaseIds } = leasesForMission(run);
    const reviewDigest = computeMissionReviewDigest({
      missionId: run.id,
      sessionId: run.sessionId,
      workspaceId: run.workspaceId,
      state: run.state,
      updatedAt: run.updatedAt,
      ...(run.recovery?.source ? { recoverySource: run.recovery.source } : {}),
      tasks: run.tasks.map(task => ({
        taskId: task.taskId,
        state: task.state,
        ...(task.verification !== undefined ? { verification: task.verification } : {}),
      })),
      activeLeaseIds,
      quarantinedLeaseIds,
      evidenceDigests: evidence.map(item => `${item.evidenceId}:${item.contentSha256}:${item.acceptance}`),
      waiverIds: waivers.map(waiver => `${waiver.waiverId}:${waiver.revokedAt ? 'revoked' : 'active'}`),
    });
    const { taskGates, verifiedComplete } = evaluateMissionTaskGates(run, evidence, waivers);
    return structuredClone({
      missionId: run.id,
      sessionId: run.sessionId,
      workspaceId: run.workspaceId,
      reviewDigest,
      verifiedComplete,
      ...(receipt ? { reconciliationReceipt: receipt } : {}),
      evidence,
      waivers,
      taskGates,
    });
  };

  if (options.missions && options.seed === 'ready') {
    const recoverySession = state.sessions.find(item => item.control === 'managed' && !item.runtime);
    if (recoverySession) {
      const recoveryMissionId = '90000000-0000-4000-8000-000000000001';
      const verifyTaskId = '90000000-0000-4000-8000-000000000101';
      const releaseTaskId = '90000000-0000-4000-8000-000000000102';
      const recoveredAt = new Date(Date.now() - 12 * 60_000).toISOString();
      const recoveryRun: HostMissionRun = {
        id: recoveryMissionId,
        sessionId: recoverySession.id,
        workspaceId: recoverySession.workspaceId ?? 'workspace-demo',
        title: 'Verify release checklist after restart',
        state: 'recovering',
        createdAt: new Date(Date.now() - 18 * 60_000).toISOString(),
        updatedAt: recoveredAt,
        transient: false,
        recovery: { source: 'host-restart', at: recoveredAt },
        tasks: [
          {
            id: 'verify-build',
            taskId: verifyTaskId,
            agentId: '90000000-0000-4000-8000-000000000201',
            title: 'Verify build artifacts',
            connectionId: 'connection-seed',
            model: 'claude-opus-5-5',
            state: 'completed',
            verification: 'unverified',
            evidenceIds: ['ev-seed-observed'],
          },
          {
            id: 'release-check',
            taskId: releaseTaskId,
            agentId: '90000000-0000-4000-8000-000000000202',
            title: 'Prepare release summary',
            dependsOn: ['verify-build'],
            connectionId: 'connection-seed',
            model: 'claude-opus-5-5',
            state: 'unknown',
            reason: 'recovery-interrupted',
            evidenceIds: [],
          },
        ],
      };
      const key = missionAuthorityKey(recoverySession.id, recoveryMissionId);
      missionAuthorityRuns.set(key, recoveryRun);
      missionEvidence.set(key, [
        {
          evidenceId: 'ev-seed-observed',
          missionId: recoveryMissionId,
          sessionId: recoverySession.id,
          workspaceId: recoveryRun.workspaceId,
          taskId: verifyTaskId,
          sourceKind: 'observed-claim',
          validation: 'passed',
          acceptance: 'unverified',
          contentSha256: 'a'.repeat(64),
          summary: 'Worker reported build checks passed without host-verified artifact.',
          recordedAt: recoveredAt,
          verifiedByHost: false,
        },
      ]);
    }
  }

  // V2-07 / #45: Profile & workspace engine identity, monotonic generations & safe reviewed switch.
  const workspaceEngineIdentities = new Map<string, WorkspaceEngineIdentity>();
  const workspaceEngineReceipts: WorkspaceEngineSwitchReceipt[] = [];
  const workspaceEngineSwitchKeys = new Map<string, WorkspaceEngineSwitchReceipt>();
  let workspaceEngineSeq = 0;

  const mockAvailableEngines = (): EngineAvailabilityView[] => {
    const hermesAvailable = options.hermes !== false;
    return ENGINE_KINDS.map((engineId): EngineAvailabilityView => {
      switch (engineId) {
        case 'extalia-native':
          return { engineId, available: true, certified: true };
        case 'hermes':
          return hermesAvailable
            ? { engineId, available: true, certified: true }
            : { engineId, available: false, certified: true, reason: 'Hermes Agent runtime is not installed in this environment.' };
        case 'observe-only':
          return { engineId, available: true, certified: true };
        case 'opencode':
          return { engineId, available: false, certified: false, reason: 'OpenCode adapter is uncertified for managed workspace execution.' };
        case 'openclaw':
          return { engineId, available: false, certified: false, reason: 'OpenClaw adapter is uncertified for managed workspace execution.' };
      }
    });
  };

  const initialEngineForWorkspace = (workspace: Workspace): EngineKind => {
    if (workspace.mode === 'observe') return 'observe-only';
    if (workspace.runtimeId === 'hermes') return 'hermes';
    return 'extalia-native';
  };

  const liveWorkspaceEngineBlockers = (workspace: Workspace): WorkspaceEngineSwitchBlocker[] => {
    const blockers: WorkspaceEngineSwitchBlocker[] = [];
    const workspaceProfileId = workspace.profileId || state.profile.id;
    if (workspaceProfileId !== state.profile.id) {
      blockers.push({
        kind: 'profile-mismatch',
        id: workspaceProfileId,
        message: `Workspace belongs to profile ${workspaceProfileId}, not active profile ${state.profile.id}.`,
      });
    }
    const wsSessions = state.sessions.filter(item => item.workspaceId === workspace.id);
    const wsSessionIds = new Set(wsSessions.map(item => item.id));
    for (const item of wsSessions) {
      if (item.running) {
        blockers.push({
          kind: 'active-session',
          id: item.id,
          message: `Session "${item.title || item.id}" is still active.`,
        });
      }
    }
    for (const approval of mockApprovals.values()) {
      if (approval.workspaceId === workspace.id && approval.state === 'pending') {
        blockers.push({
          kind: 'pending-approval',
          id: approval.approvalId,
          message: `Pending approval ${approval.approvalId} must be resolved before switching.`,
        });
      }
    }
    const seenMissionIds = new Set<string>();
    const checkMission = (run: HostMissionRun) => {
      if (run.workspaceId !== workspace.id || seenMissionIds.has(run.id)) return;
      seenMissionIds.add(run.id);
      if (run.state === 'running' || run.state === 'recovering') {
        blockers.push({
          kind: 'active-mission',
          id: run.id,
          message: `Mission "${run.title}" (${run.state}) must settle or be reconciled before switching.`,
        });
      }
    };
    for (const run of missionAuthorityRuns.values()) checkMission(run);
    for (const item of wsSessions) {
      if (item.control !== 'managed') continue;
      for (const run of missionHost.list(item.id)) checkMission(run);
    }
    for (const lease of mockWorkerLeases) {
      if (!lease.sessionId || !wsSessionIds.has(lease.sessionId)) continue;
      if (lease.status === 'active') {
        blockers.push({
          kind: 'active-worker-lease',
          id: lease.leaseId,
          message: `Active worker lease ${lease.leaseId} is still held on this workspace.`,
        });
      } else if (lease.status === 'quarantined') {
        blockers.push({
          kind: 'quarantined-worker-lease',
          id: lease.leaseId,
          message: `Quarantined worker lease ${lease.leaseId} must be resolved before switching.`,
        });
      }
    }
    return blockers;
  };

  const ensureWorkspaceEngineIdentity = (workspace: Workspace): WorkspaceEngineIdentity => {
    const liveBlockers = liveWorkspaceEngineBlockers(workspace);
    const existing = workspaceEngineIdentities.get(workspace.id);
    if (existing) {
      existing.workspaceName = workspace.name;
      existing.stateDigest = computeEngineStateDigest({
        profileId: existing.profileId,
        workspaceId: existing.workspaceId,
        engineId: existing.engineId,
        currentGeneration: existing.currentGeneration,
        engineInstanceId: existing.engineInstanceId,
        status: existing.status,
        blockers: liveBlockers,
      });
      return existing;
    }
    const profileId = workspace.profileId || state.profile.id;
    const engineId = initialEngineForWorkspace(workspace);
    const currentGeneration = 1;
    const engineInstanceId = buildEngineInstanceId(profileId, workspace.id, engineId, currentGeneration);
    const startedAt = workspace.createdAt || iso();
    const initialRecord: WorkspaceEngineGenerationRecord = {
      generation: currentGeneration,
      engineId,
      profileId,
      engineInstanceId,
      startedAt,
      preservedSourceRefs: true,
    };
    const identity: WorkspaceEngineIdentity = {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      profileId,
      currentGeneration,
      engineId,
      engineInstanceId,
      status: 'active',
      stateDigest: computeEngineStateDigest({
        profileId,
        workspaceId: workspace.id,
        engineId,
        currentGeneration,
        engineInstanceId,
        status: 'active',
        blockers: liveBlockers,
      }),
      updatedAt: workspace.updatedAt || startedAt,
      history: [initialRecord],
    };
    workspaceEngineIdentities.set(workspace.id, identity);
    return identity;
  };

  const buildWorkspaceEnginePreview = (workspace: Workspace, targetEngineId: EngineKind): WorkspaceEngineSwitchPreview => {
    const identity = ensureWorkspaceEngineIdentity(workspace);
    const blockers = liveWorkspaceEngineBlockers(workspace);
    if (identity.engineId === targetEngineId) {
      blockers.push({
        kind: 'same-engine',
        id: targetEngineId,
        message: `Workspace is already running on ${targetEngineId}.`,
      });
    }
    const availability = mockAvailableEngines().find(item => item.engineId === targetEngineId);
    if (!availability || !availability.available || !availability.certified) {
      blockers.push({
        kind: 'engine-unavailable',
        id: targetEngineId,
        message: availability?.reason ?? `Engine ${targetEngineId} is unavailable or uncertified.`,
      });
    }
    const expectedStateDigest = computeEngineStateDigest({
      profileId: identity.profileId,
      workspaceId: identity.workspaceId,
      engineId: identity.engineId,
      currentGeneration: identity.currentGeneration,
      engineInstanceId: identity.engineInstanceId,
      status: identity.status,
      blockers,
    });
    const preservedSessionCount = state.sessions.filter(item => item.workspaceId === workspace.id).length;
    const preservedSourceRefCount = state.sessions.filter(item => item.workspaceId === workspace.id && item.control === 'observed').length
      + (workspace.projectLocation ? 1 : 0)
      + (workspace.additionalProjectLocations?.length ?? 0);
    const warnings: string[] = [];
    if (blockers.length === 0) {
      warnings.push(
        `Switching retires generation #${identity.currentGeneration} and fences old-generation tool/approval tokens while preserving all existing sessions and source references.`,
      );
      if (targetEngineId === 'observe-only') {
        warnings.push('Observe-only mode pauses managed runtime execution while continuing to preserve workspace history.');
      }
    }
    return {
      workspaceId: identity.workspaceId,
      profileId: identity.profileId,
      currentEngineId: identity.engineId,
      currentGeneration: identity.currentGeneration,
      targetEngineId,
      nextGeneration: identity.currentGeneration + 1,
      expectedStateDigest,
      canSwitch: blockers.length === 0,
      blockers,
      warnings,
      preservedSessionCount,
      preservedSourceRefCount,
    };
  };

  // v0.0.47: workspace default teams survive a page reload of the mock (a real host keeps them in its config).
  restoreWorkspaceTeams();

  if (options.migrated && options.seed === 'ready') state.setupComplete = false;
  if (options.observed && options.seed === 'ready') seedObservedDemo();
  if (options.missions && options.seed === 'ready') setTimeout(seedMissionDemo, 0);

  /** Two retained missions in the past (after the seeded turns settle): one completed, one with a failed branch. */
  function seedMissionDemo() {
    const native = state.sessions.filter(item => item.control === 'managed' && !item.runtime && item.workspaceId === state.workspaces[0]?.id);
    const [first, second] = [native.at(-1), native.at(-2)];
    const missionAt = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    const seed = (summary: SessionSummary | undefined, goal: string, minutesAgo: number, fail: string[] = []) => {
      if (!summary) return;
      const plan = missionHost.plan(summary.id, { goal, maxTasks: 4 });
      missionHost.start(summary.id, { title: plan.title, tasks: plan.tasks.map(({ role: _role, rationale: _rationale, ...task }) => task), maxConcurrency: plan.maxConcurrency }, { at: missionAt(minutesAgo), fail });
    };
    seed(second, 'Review the build setup for risks.', 40);
    seed(first, 'Find why the login test is flaky.', 90, ['review-risks']);
    // After the seeded missions above settle (they finish within microtasks), so the session is free again.
    setTimeout(() => seedWriteMission(first, 20), 0);
  }

  /**
   * ADR 0028 demo: a finished mission with four write-capable workers whose integration proposals show
   * every outcome (ready after a stale one, failed gate with a log, conflict with paths, applied) plus orphans.
   */
  function seedWriteMission(summary: SessionSummary | undefined, minutesAgo: number) {
    const workspace = summary && state.workspaces.find(item => item.id === summary.workspaceId);
    const connection = workspace && state.connections.find(item => item.id === workspace.providerProfileId);
    if (!summary || !connection) return;
    const at = new Date(Date.now() - minutesAgo * 60_000);
    const writer = (id: string, title: string, dependsOn: string[] = []) => ({ id, title, instructions: `${title}.`, connectionId: connection.id, model: connection.model, dependsOn, access: 'write' as const });
    const run = missionHost.start(summary.id, { title: 'Fix the login form', maxConcurrency: 4, tasks: [
      writer('fix-validation', 'Fix login validation'), writer('stabilize-test', 'Stabilize the flaky login test'),
      writer('refactor-form', 'Refactor the login form'), writer('update-docs', 'Update the login docs'),
    ] }, { at });
    // No gate in the requests: the workspace setting runs (as on a real host).
    const gate = {};
    const later = (minutes: number) => new Date(at.getTime() + minutes * 60_000).toISOString();
    worktreeHost.plan(run.id, [{}, { outcome: 'gate_failed' }, { outcome: 'conflict', conflicts: ['src/login/LoginForm.tsx', 'src/login/form.css'] }, {}], records => {
      const [fix, flaky, form, docs] = records;
      if (!fix || !flaky || !form || !docs) return;
      worktreeHost.settle(worktreeHost.propose(fix.id, gate, later(4)).id, 'stale', later(5));
      worktreeHost.propose(fix.id, gate, later(6));
      worktreeHost.propose(flaky.id, gate, later(7));
      worktreeHost.propose(form.id, gate, later(8));
      worktreeHost.settle(worktreeHost.propose(docs.id, gate, later(9)).id, 'applied', later(10));
      worktreeHost.addOrphans(run);
    });
  }

  /** Observed sessions mirror an agent in another app: read-only, mapped to a workspace by project path, activity from `transcript` events. */
  function seedObservedDemo() {
    // v0.0.37: observed sessions carry their source, channel, lead model and a generated lead name;
    // sub-agents arrive as `subagent.spawned` (label, role, model) and their steps carry their own agent id.
    const observedNames = new Set<string>();
    const observe = (title: string, workspace: Workspace | undefined, lastMinutesAgo: number,
      source: { sourceId?: 'codex' | 'claude-code'; channel?: 'hook' | 'transcript'; model?: string } = {}): SessionSummary => {
      const id = nextId('observed'), lead = generateFullName(`${id}#observed`, observedNames);
      observedNames.add(lead.name.toLowerCase());
      const summary: SessionSummary = {
        id, workspaceId: workspace?.id ?? '', connectionId: '', title, control: 'observed', running: false,
        createdAt: new Date(Date.now() - 90 * 60_000).toISOString(), lastActiveAt: new Date(Date.now() - lastMinutesAgo * 60_000).toISOString(),
        agentName: lead.name, agentGender: lead.gender, ...(source.model ? { model: source.model } : {}),
        observation: { sourceId: source.sourceId ?? 'codex', nativeSessionId: `native-${title.length}`, watching: true, status: 'watching', channel: source.channel ?? 'transcript',
          ...(source.channel === 'hook' ? { hook: true } : {}), ...(workspace?.projectLocation ? { projectPath: `${workspace.projectLocation}/src` } : {}) },
      };
      state.sessions.push(summary);
      return summary;
    };
    const record = (summary: SessionSummary, body: EventBody, at: Date, agentId = 'primary') => {
      const list = events.get(summary.id) ?? [];
      const runtime = summary.observation?.sourceId ?? 'codex', hook = summary.observation?.channel === 'hook';
      const event = createEvent({ sessionId: summary.id, agentId, source: { runtime, channel: hook ? 'hook' : 'transcript', adapter: hook ? `${runtime}-hooks` : 'native-transcript' }, body }, () => at);
      event.seq = list.length + 1;
      list.push(event); events.set(summary.id, list);
      summary.lastActiveAt = event.at;
      for (const listener of listeners) listener(event);
    };
    const workspaces = state.workspaces;
    const live = observe('Refactor the router', workspaces[0], 0, { sourceId: 'codex', channel: 'transcript', model: 'gpt-5.5' });
    const stale = observe('Update the changelog', workspaces[1], 25, { sourceId: 'codex', channel: 'transcript', model: 'gpt-5.5' });
    const claude = observe('Review the login flow', workspaces[1] ?? workspaces[0], 2, { sourceId: 'claude-code', channel: 'hook', model: 'claude-opus-5-5' });
    // v0.0.48: the Codex thread has compacted once and sits at 30% of its window; the Claude Code lead is near its limit (96%).
    live.context = { usedTokens: 118_000, windowTokens: 400_000, estimated: false, compactions: 1, updatedAt: iso() };
    claude.context = { usedTokens: 192_400, windowTokens: 200_000, estimated: false, compactions: 2, updatedAt: iso() };
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    // Codex: two sub-agent threads (nicknamed by Codex), spawned by the lead.
    record(live, { type: 'subagent.spawned', subagentId: 'thread-child-a', label: 'Carver the 2nd', role: 'explorer', model: 'gpt-5.5-mini' }, minutesAgo(38));
    record(live, { type: 'agent.state', state: 'working', activity: 'read', summary: 'Read src/routes', target: 'src/routes' }, minutesAgo(37.5), 'thread-child-a');
    record(live, { type: 'subagent.spawned', subagentId: 'thread-child-b', label: 'Hollis', role: 'worker', model: 'gpt-5.5' }, minutesAgo(37));
    record(live, { type: 'tool.started', tool: 'exec_command', kind: 'test', label: 'Running pnpm test guards', target: 'pnpm test guards' }, minutesAgo(36.5), 'thread-child-b');
    record(live, { type: 'tool.completed', tool: 'exec_command', kind: 'test', label: 'Running pnpm test guards', ok: true, target: 'pnpm test guards' }, minutesAgo(36), 'thread-child-b');
    // Claude Code: a subagent labelled by its task description, typed by its agent type.
    record(claude, { type: 'session.started', control: 'observed', title: 'Review the login flow', model: 'claude-opus-5-5' }, minutesAgo(10));
    record(claude, { type: 'prompt.submitted', via: 'native', text: 'Review the login flow for missing error states.', attachments: [
      { name: 'login-error.png', kind: 'image', size: 48_210, ref: MOCK_IMAGE_REFS[0] },
      { name: 'signup-form.png', kind: 'image', size: 61_904, ref: MOCK_IMAGE_REFS[1] },
      { name: 'error-states.md', kind: 'text', size: 2_140 },
    ] }, minutesAgo(9));
    record(claude, { type: 'subagent.spawned', subagentId: 'a1b2c3d4e5f6a7b8c', label: 'Audit login error states', role: 'general-purpose', model: 'claude-sonnet-5' }, minutesAgo(8));
    record(claude, { type: 'prompt.submitted', via: 'native', text: 'Audit the login form for missing error states. The screenshot shows the current failure view.', attachments: [
      { name: 'login-error.png', kind: 'image', size: 48_210, ref: MOCK_IMAGE_REFS[0] },
    ] }, minutesAgo(7.5), 'a1b2c3d4e5f6a7b8c');
    record(claude, { type: 'tool.started', tool: 'Read', kind: 'read', label: 'Read: login.tsx', target: 'login.tsx' }, minutesAgo(7), 'a1b2c3d4e5f6a7b8c');
    record(claude, { type: 'tool.completed', tool: 'Read', kind: 'read', label: 'Read: login.tsx', ok: true, target: 'login.tsx' }, minutesAgo(6.5), 'a1b2c3d4e5f6a7b8c');
    record(claude, { type: 'model.completed', text: 'Two error states are missing.', model: 'claude-sonnet-5' }, minutesAgo(6), 'a1b2c3d4e5f6a7b8c');
    record(claude, { type: 'turn.completed' }, minutesAgo(6), 'a1b2c3d4e5f6a7b8c');
    record(claude, { type: 'model.completed', text: 'The subagent found two missing error states.', model: 'claude-opus-5-5' }, minutesAgo(2));
    record(stale, { type: 'prompt.submitted', via: 'native', text: 'Summarize this week in the changelog.' }, minutesAgo(26));
    record(stale, { type: 'agent.state', state: 'working', activity: 'edit', target: 'CHANGELOG.md' }, minutesAgo(25.5));
    record(stale, { type: 'turn.completed', summary: 'Changelog updated.' }, minutesAgo(25));
    // A Claude Code session with every message form the transcript can show.
    const rich = observe('Polish the conversation view', workspaces[0], 1, { sourceId: 'claude-code', channel: 'hook', model: 'claude-opus-5-5' });
    record(rich, { type: 'session.started', control: 'observed', title: 'Polish the conversation view', model: 'claude-opus-5-5' }, minutesAgo(30));
    record(rich, { type: 'prompt.submitted', via: 'native', text: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep the UI notes</command-args>' }, minutesAgo(29.5));
    record(rich, { type: 'prompt.submitted', via: 'native', text: `Make the session dialog easier to read.\n\n${Array.from({ length: 18 }, (_, index) => `${index + 1}. Requirement ${index + 1}: keep the transcript calm and readable.`).join('\n')}` }, minutesAgo(29));
    for (const [tool, kind, label, target] of [['Read', 'read', 'Read TranscriptView.tsx', 'TranscriptView.tsx'], ['Grep', 'search', 'Searched for "bubble"', 'bubble'], ['Edit', 'edit', 'Edited styles.css', 'styles.css'], ['Bash', 'test', 'Ran pnpm test', 'pnpm test']] as const) {
      record(rich, { type: 'tool.started', tool, kind, label, target }, minutesAgo(28));
      record(rich, { type: 'tool.completed', tool, kind, label, ok: true, target }, minutesAgo(27.5));
    }
    record(rich, { type: 'file.written', path: 'apps/web/src/chat/codeHighlight.ts', change: 'add' }, minutesAgo(27.4));
    record(rich, { type: 'file.written', path: 'apps/web/src/styles.css', change: 'update' }, minutesAgo(27.3));
    record(rich, { type: 'file.written', path: 'apps/web/src/chat/UserMessage.tsx', change: 'update' }, minutesAgo(27.2));
    record(rich, { type: 'file.written', path: 'apps/web/src/chat/UserMessage.tsx', change: 'update' }, minutesAgo(27.1));
    record(rich, { type: 'file.written', path: 'docs/old-notes.md', change: 'delete' }, minutesAgo(27.05));
    record(rich, { type: 'model.completed', model: 'claude-opus-5-5', text: [
      '## What changed', '', 'The transcript now reads like a document. **User turns** stay in a quiet bubble, and ~~raw tags~~ never appear.', '',
      '### Checklist', '', '- [x] Parse every notification field', '- [ ] Record the release notes', '- Tool runs', '  - Fold into one line', '  - Open on demand', '    1. Show each call', '    2. Keep the output', '',
      '> Keep the source intact.', '>', '> - Presentation only', '> - Originals stay one click away', '',
      '| Surface | Status | Notes |', '| :--- | :---: | ---: |', '| Chat | Done | 14 px |', '| Observe | Done | Same view |', '',
      '```ts', '// Highlighted without any dependency.', 'export const pick = async (id: string) => { return `agent ${id}`; };', '```', '',
      '```diff', '@@ -1,2 +1,2 @@', '-border-radius: 16px 16px 4px 16px;', '+border-radius: 18px;', '```', '', 'See `apps/web/src/chat/UserMessage.tsx` for the details.',
    ].join('\n') }, minutesAgo(27));
    record(rich, { type: 'prompt.submitted', via: 'native', text: '<bash-input>pnpm test chat</bash-input><bash-stdout> ✓ markdown.test.ts (64 tests)\n ✓ messagePresentation.test.ts (31 tests)\n</bash-stdout><bash-stderr></bash-stderr>' }, minutesAgo(26));
    record(rich, { type: 'prompt.submitted', via: 'native', text: '<task-notification>\n<task-id>a6f476de8d30e625a</task-id>\n<output-file>/tmp/mock/tasks/a6f476de8d30e625a.output</output-file>\n<status>completed</status>\n<summary>Agent "More traffic with intervals + truck" is waiting on its own background work</summary>\n<note>This agent stopped with background work of its own still running.</note>\n<result>Traffic intervals are in place and the truck route is live.\n\n- 3 new spawn points\n- `pnpm test` passes</result>\n<usage><subagent_tokens>324115</subagent_tokens><tool_uses>115</tool_uses><duration_ms>2073526</duration_ms></usage>\n</task-notification>' }, minutesAgo(25));
    record(rich, { type: 'prompt.submitted', via: 'native', text: '<task-notification>\n<task-id>b4so3seay</task-id>\n<status>failed</status>\n<summary>Background command "Run the checks" failed with exit code 143</summary>\n</task-notification>' }, minutesAgo(24));
    record(rich, { type: 'prompt.submitted', via: 'native', text: '<system-reminder>The date changed.</system-reminder>' }, minutesAgo(23));
    record(rich, { type: 'prompt.submitted', via: 'native', text: '<local-command-stdout>Compacted the conversation.</local-command-stdout>' }, minutesAgo(22.5));
    record(rich, { type: 'prompt.submitted', via: 'native', text: 'Bagus, sekarang samakan juga halaman Observe.\n[Image: source: /tmp/mock/review.png]' }, minutesAgo(22));
    record(rich, { type: 'model.completed', model: 'claude-opus-5-5', text: 'Selesai. Halaman Chat, Observe dan modal memakai tampilan yang sama.' }, minutesAgo(21));
    record(rich, { type: 'turn.completed' }, minutesAgo(21));
    // v0.0.43: a Claude Code agent that went silent mid-work 5 minutes ago (its app stopped without a final hook): "No response".
    const silent = observe('Migrate the settings store', workspaces[0], 5, { sourceId: 'claude-code', channel: 'hook', model: 'claude-sonnet-5' });
    record(silent, { type: 'prompt.submitted', via: 'native', text: 'Migrate the settings store to the new schema.' }, minutesAgo(7));
    record(silent, { type: 'agent.state', state: 'working', summary: 'Working on the migration' }, minutesAgo(5));
    // A Codex agent whose turn stopped on a used-up plan: "Out of tokens or quota".
    const quota = observe('Translate the onboarding copy', workspaces[1] ?? workspaces[0], 4, { sourceId: 'codex', channel: 'transcript', model: 'gpt-5.5' });
    record(quota, { type: 'prompt.submitted', via: 'native', text: 'Translate the onboarding copy to Indonesian.' }, minutesAgo(6));
    record(quota, { type: 'tool.started', tool: 'read', kind: 'read', label: 'Read onboarding.json', target: 'onboarding.json' }, minutesAgo(5.5));
    record(quota, { type: 'tool.completed', tool: 'read', kind: 'read', label: 'Read onboarding.json', ok: true, target: 'onboarding.json' }, minutesAgo(5));
    record(quota, { type: 'turn.failed', error: 'Out of tokens or quota', reason: 'quota' }, minutesAgo(4));
    record(quota, { type: 'agent.state', state: 'idle', phase: 'error', reason: 'quota' }, minutesAgo(4));
    // Earlier runs: subagents that finished hours ago, and a whole session from this morning. They are listed under "Earlier".
    for (const [index, label] of ['Scout', 'Mapper', 'Linter'].entries()) {
      const child = `thread-old-${index}`;
      record(live, { type: 'subagent.spawned', subagentId: child, label, role: 'explorer', model: 'gpt-5.5-mini' }, minutesAgo(190 - index));
      record(live, { type: 'agent.state', state: 'working', activity: 'search', summary: 'Searching the routes' }, minutesAgo(189 - index), child);
      record(live, { type: 'subagent.state', subagentId: child, state: 'offline' }, minutesAgo(180 - index));
    }
    const morning = observe('Tidy the test fixtures', workspaces[0], 300, { sourceId: 'claude-code', channel: 'hook', model: 'claude-opus-5-5' });
    record(morning, { type: 'prompt.submitted', via: 'native', text: 'Tidy the test fixtures.' }, minutesAgo(310));
    for (const child of ['b1c2d3e4f5a6b7c8d', 'c2d3e4f5a6b7c8d9e']) {
      record(morning, { type: 'subagent.spawned', subagentId: child, label: 'Clean fixtures', role: 'general-purpose', model: 'claude-sonnet-5' }, minutesAgo(305));
      record(morning, { type: 'tool.started', tool: 'Edit', kind: 'edit', label: 'Editing via Edit: fixtures.ts', target: 'fixtures.ts' }, minutesAgo(304), child);
    }
    record(morning, { type: 'turn.completed', summary: 'Fixtures tidied.' }, minutesAgo(300));
    record(live, { type: 'prompt.submitted', via: 'native', text: 'Split the router into route modules.' }, minutesAgo(40));
    record(live, { type: 'turn.completed', summary: 'Earlier work finished.' }, minutesAgo(39));
    // Live activity starts a few seconds after load, then loops like a real turn.
    const steps: ((at: Date) => void)[] = [
      at => record(live, { type: 'prompt.submitted', via: 'native', text: 'Now move the route guards into their own file.' }, at),
      at => record(live, { type: 'tool.started', tool: 'read', kind: 'read', label: 'Read src/router.ts', target: 'src/router.ts' }, at),
      at => record(live, { type: 'tool.completed', tool: 'read', kind: 'read', label: 'Read src/router.ts', ok: true, target: 'src/router.ts' }, at),
      at => record(live, { type: 'tool.started', tool: 'apply_patch', kind: 'edit', label: 'Edit src/guards.ts', target: 'src/guards.ts' }, at),
      at => record(live, { type: 'tool.completed', tool: 'apply_patch', kind: 'edit', label: 'Edit src/guards.ts', ok: true, target: 'src/guards.ts' }, at),
      at => record(live, { type: 'tool.started', tool: 'shell', kind: 'test', label: 'Run pnpm test router', target: 'pnpm test router' }, at),
      at => record(live, { type: 'agent.state', state: 'working', activity: 'read', summary: 'Read src/guards.ts', target: 'src/guards.ts' }, at, 'thread-child-a'),
      at => record(live, { type: 'tool.completed', tool: 'shell', kind: 'test', label: 'Run pnpm test router', ok: true }, at),
      at => record(live, { type: 'turn.completed', summary: 'Guards moved; router tests pass.' }, at),
    ];
    let index = 0;
    setTimeout(() => setInterval(() => { steps[index % steps.length]!(new Date()); index += 1; }, 5_000), 3_000);
  }

  const latency = () => sleep(140);
  const mockKnowledgeSettings = createMockKnowledgeSettings(latency);
  const mockVaultProfiles = createMockVaultProfiles(state, mockKnowledgeSettings, () => runs.size > 0, latency);
  const mockKnowledge = options.seed === 'ready' && options.knowledge !== 'off'
    ? createMockKnowledge(options.knowledge === 'empty' || options.knowledge === 'large' ? options.knowledge : 'sample', latency, Date.now(), { conflict: options.knowledge === 'conflict' }) : undefined;
  const mockWorkspaceKnowledge = mockKnowledge ? createMockWorkspaceKnowledge({ state, initial: mockKnowledge, settings: mockKnowledgeSettings,
    profiles: mockVaultProfiles, latency, busy: () => runs.size > 0 }) : undefined;
  /** v0.0.49 mock: uploaded attachments by id until a prompt takes them. */
  let selectionGuide: ModelSelectionGuide | null = null;
  const mockAttachments = new Map<string, { sessionId: string; info: PromptAttachment }>();
  let hookPort = 4317;
  let hookLabelsOnly = false;
  let hermesDashboardUrl: string | undefined;
  const defaultIgnoreFolders = ['~/.claude-mem'];
  let ignoreFolders = [...defaultIgnoreFolders];
  const lastHookEvents: Record<AgentAppId, string | undefined> = {
    codex: options.observed ? iso() : undefined,
    claude: undefined,
    gemini: undefined,
    antigravity: undefined,
    hermes: undefined,
  };
  const appConnections: Record<AgentAppId, AgentAppConnection> = {
    codex: {
      app: 'codex',
      label: 'Codex',
      supported: true,
      installed: true,
      version: '0.161.0',
      versionVerified: true,
      configPath: '/Users/you/.codex/config.toml',
      connected: false,
      state: 'not-connected',
      trust: { status: 'unknown', trusted: 0, total: 0 },
      warnings: [],
      events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'SubagentStart', 'SubagentStop', 'Stop', 'SessionEnd'],
      ...(lastHookEvents.codex ? { lastEventAt: lastHookEvents.codex } : {}),
      hostRunning: true,
      port: hookPort,
    },
    claude: {
      app: 'claude',
      label: 'Claude Code',
      supported: true,
      installed: true,
      version: '2.1.295',
      versionVerified: true,
      configPath: '/Users/you/.claude/settings.json',
      connected: false,
      state: 'not-connected',
      trust: { status: 'not-applicable', trusted: 0, total: 0 },
      warnings: [],
      events: ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Stop'],
      hostRunning: true,
      port: hookPort,
    },
    gemini: {
      app: 'gemini',
      label: 'Gemini CLI',
      supported: true,
      installed: true,
      version: '0.5.0',
      versionVerified: true,
      configPath: '/Users/you/.gemini/settings.json',
      connected: false,
      state: 'not-connected',
      trust: { status: 'not-applicable', trusted: 0, total: 0 },
      warnings: [],
      events: ['SessionStart', 'SessionEnd', 'BeforeAgent', 'AfterAgent', 'BeforeTool', 'AfterTool', 'PreCompress', 'Notification'],
      hostRunning: true,
      port: hookPort,
    },
    antigravity: {
      app: 'antigravity',
      label: 'Antigravity',
      supported: true,
      installed: true,
      version: '2.0.0',
      versionVerified: true,
      configPath: '/Users/you/.gemini/config/hooks.json',
      connected: false,
      state: 'not-connected',
      trust: { status: 'not-applicable', trusted: 0, total: 0 },
      warnings: [],
      events: ['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop'],
      hostRunning: true,
      port: hookPort,
    },
    hermes: {
      app: 'hermes',
      label: 'Hermes Agent',
      supported: true,
      installed: Boolean(options.hermes),
      ...(options.hermes ? { version: '0.4.2', versionVerified: true } : {}),
      configPath: '/Users/you/.hermes/config.yaml',
      connected: false,
      state: 'not-connected',
      trust: { status: 'not-applicable', trusted: 0, total: 0 },
      warnings: [],
      events: ['on_session_start', 'on_session_end', 'pre_llm_call', 'pre_tool_call', 'post_tool_call', 'subagent_start', 'subagent_stop', 'pre_approval_request'],
      hostRunning: true,
      port: hookPort,
    },
  };

  const operatingProfiles = createMockOperatingProfiles({ state, snapshot, latency });
  const mockQueues = createMockPromptQueues(session, (id, text) => { startTurn(session(id), text); },
    (id, text) => { emit(id, { type: 'user.intervention', action: 'steer', text }); });

  const scheduleTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  let scheduleCatalogSeq = 1;
  const mockSchedules: GeneralSchedule[] = [];
  const mockScheduleRuns: ScheduleRunV1[] = [];
  const mockScheduleDeliveries = new Map<string, ScheduleDeliveryV1[]>();

  if (options.seed === 'ready' && state.workspaces[0]) {
    const primaryWorkspace = state.workspaces[0];
    const primarySessionId = state.sessions.find(item => item.workspaceId === primaryWorkspace.id && item.control === 'managed')?.id;
    const nowMs = Date.now();
    const tAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
    const dailyTrigger: ScheduleTrigger = { kind: 'cron', cron: '0 9 * * 1-5', timeZone: 'America/New_York', dstPolicy: 'each-valid-instant' };
    const auditTrigger: ScheduleTrigger = { kind: 'cron', cron: '30 1 * * *', timeZone: 'Asia/Jakarta', dstPolicy: 'each-valid-instant' };
    mockSchedules.push(
      {
        id: 'sch_mock_daily_review',
        revision: 3,
        workspaceId: primaryWorkspace.id,
        name: 'Weekday Morning Check',
        prompt: 'Inspect git status and summarize open test failures.',
        enabled: true,
        trigger: dailyTrigger,
        sessionTarget: primarySessionId ? { mode: 'existing', sessionId: primarySessionId } : { mode: 'create-and-reuse' },
        assignment: { teamMode: 'workspace' },
        missedPolicy: 'run-once',
        state: 'scheduled',
        nextRunAt: nextScheduleRunAt(dailyTrigger, nowMs),
        lastRunAt: tAgo(120),
        lastOutcome: 'succeeded',
        ...(primarySessionId ? { lastSessionId: primarySessionId } : {}),
        runCount: 3,
        completedRunCount: 2,
        createdAt: tAgo(7200),
        updatedAt: tAgo(120),
      },
      {
        id: 'sch_mock_dst_audit',
        revision: 1,
        workspaceId: primaryWorkspace.id,
        name: 'Overnight Dependency Audit',
        prompt: 'Check dependency advisories without modifying files.',
        enabled: true,
        trigger: auditTrigger,
        sessionTarget: { mode: 'new-each-run' },
        assignment: { teamMode: 'solo' },
        missedPolicy: 'skip',
        state: 'scheduled',
        nextRunAt: nextScheduleRunAt(auditTrigger, nowMs),
        lastRunAt: tAgo(480),
        lastOutcome: 'deferred-connection',
        runCount: 0,
        createdAt: tAgo(4320),
        updatedAt: tAgo(480),
      },
    );
    mockScheduleRuns.push(
      {
        id: 'run_mock_unknown',
        revision: 1,
        scheduleId: 'sch_mock_daily_review',
        scheduleRevision: 3,
        occurrenceKey: 'auto:sch_mock_daily_review:2026-11-24T14:00:00.000Z:g1',
        occurrenceKind: 'automatic',
        scheduledFor: tAgo(120),
        workspaceId: primaryWorkspace.id,
        runtimeId: 'extalia-native',
        ...(primarySessionId ? { sessionId: primarySessionId } : {}),
        correlationId: 'corr-mock-102',
        executionGeneration: 'gen-mock-3',
        state: 'unknown',
        admittedAt: tAgo(120),
        verification: 'not-checked',
        statusReason: 'Host restarted while scheduled run was in progress; turn outcome is unknown and was not replayed.',
        attemptCount: 1,
        createdAt: tAgo(120),
        updatedAt: tAgo(119),
      },
      {
        id: 'run_mock_completed_unverified',
        revision: 2,
        scheduleId: 'sch_mock_daily_review',
        scheduleRevision: 3,
        occurrenceKey: 'auto:sch_mock_daily_review:2026-11-23T14:00:00.000Z:g1',
        occurrenceKind: 'automatic',
        scheduledFor: tAgo(1560),
        workspaceId: primaryWorkspace.id,
        runtimeId: 'extalia-native',
        ...(primarySessionId ? { sessionId: primarySessionId } : {}),
        turnId: 'turn-mock-101',
        correlationId: 'corr-mock-101',
        executionGeneration: 'gen-mock-2',
        state: 'completed',
        admittedAt: tAgo(1560),
        settledAt: tAgo(1558),
        verification: 'not-checked',
        terminalEvidenceRef: 'event:ev_mock_101',
        attemptCount: 1,
        createdAt: tAgo(1560),
        updatedAt: tAgo(1558),
      },
      {
        id: 'run_mock_completed_verified',
        revision: 3,
        scheduleId: 'sch_mock_daily_review',
        scheduleRevision: 2,
        occurrenceKey: 'auto:sch_mock_daily_review:2026-11-22T14:00:00.000Z:g1',
        occurrenceKind: 'automatic',
        scheduledFor: tAgo(3000),
        workspaceId: primaryWorkspace.id,
        runtimeId: 'extalia-native',
        ...(primarySessionId ? { sessionId: primarySessionId } : {}),
        turnId: 'turn-mock-100',
        correlationId: 'corr-mock-100',
        executionGeneration: 'gen-mock-1',
        state: 'completed',
        admittedAt: tAgo(3000),
        settledAt: tAgo(2997),
        verification: 'passed',
        verificationEvidenceRef: 'receipt:vitest-suite-sha256-mock',
        terminalEvidenceRef: 'event:ev_mock_100',
        attemptCount: 1,
        createdAt: tAgo(3000),
        updatedAt: tAgo(2997),
      },
      {
        id: 'run_mock_deferred',
        revision: 1,
        scheduleId: 'sch_mock_dst_audit',
        scheduleRevision: 1,
        occurrenceKey: 'auto:sch_mock_dst_audit:2026-11-24T06:30:00.000Z:g1',
        occurrenceKind: 'automatic',
        scheduledFor: tAgo(480),
        workspaceId: primaryWorkspace.id,
        state: 'deferred',
        admittedAt: tAgo(480),
        verification: 'not-checked',
        statusReason: 'deferred-connection',
        attemptCount: 1,
        createdAt: tAgo(480),
        updatedAt: tAgo(480),
      },
    );
    mockScheduleDeliveries.set('run_mock_unknown', [
      {
        id: 'del_mock_unknown',
        runId: 'run_mock_unknown',
        destinationBindingId: 'bind_mock_1',
        destinationRevision: 1,
        notificationKind: 'terminal-summary',
        targetGuildId: 'guild_mock_1',
        targetChannelId: 'chan_mock_ops',
        payloadDigest: 'a'.repeat(64),
        state: 'unknown',
        attemptCount: 1,
        lastErrorCode: 'GATEWAY_TIMEOUT',
        createdAt: tAgo(119),
        updatedAt: tAgo(119),
      },
    ]);
    mockScheduleDeliveries.set('run_mock_completed_unverified', [
      {
        id: 'del_mock_sent',
        runId: 'run_mock_completed_unverified',
        destinationBindingId: 'bind_mock_1',
        destinationRevision: 1,
        notificationKind: 'terminal-summary',
        targetGuildId: 'guild_mock_1',
        targetChannelId: 'chan_mock_ops',
        payloadDigest: 'b'.repeat(64),
        state: 'sent',
        attemptCount: 1,
        discordMessageId: 'msg_mock_901',
        acknowledgedAt: tAgo(1558),
        createdAt: tAgo(1558),
        updatedAt: tAgo(1558),
      },
    ]);
  }

  const scheduleCatalog = (): GeneralScheduleCatalog => ({
    revision: `mock-sch-${scheduleCatalogSeq}`,
    schedules: structuredClone(mockSchedules),
    timeZone: scheduleTimeZone,
  });

  const scheduleDetailFor = (run: ScheduleRunV1): ScheduleRunDetail => {
    const matchingSchedule = mockSchedules.find(item => item.id === run.scheduleId);
    return {
      run: structuredClone(run),
      deliveries: structuredClone(mockScheduleDeliveries.get(run.id) ?? []),
      ...(matchingSchedule ? { scheduleName: matchingSchedule.name } : {}),
    };
  };

  // Universal Gateway v2 mock store (connectors, challenges, links, routes, audit, system reports)
  const gatewayConnectors: GatewayConnectorView[] = [];
  const gatewayLinks: GatewayPrincipalLinkView[] = [];
  const gatewayRoutes: GatewayRouteView[] = [];
  const gatewayAudit: GatewayAuditEntryView[] = [];
  const gatewayChallenges = new Map<string, { view: GatewayLinkChallengeView; used: boolean }>();
  const gatewayReports: WorkspaceSystemReport[] = [];
  const mockServiceState: { installed: boolean; mode: GatewayServiceMode } = { installed: false, mode: 'gateway-only' };
  let gatewayAuditSeq = 0;

  const pushGatewayAudit = (actor: string, action: string, resource: string, outcome: string, reason?: string) => {
    gatewayAuditSeq += 1;
    gatewayAudit.unshift({
      sequence: gatewayAuditSeq,
      actor,
      action,
      resource,
      outcome,
      ...(reason ? { reason } : {}),
      at: iso(),
    });
    if (gatewayAudit.length > 50) gatewayAudit.length = 50;
  };

  const makeConnectorHealth = (connectorId: string, provider: string, status: GatewayConnectorState, at: string, detail?: string): ConnectorHealth => {
    const transportStatus: HealthDimensionStatus = status === 'connected' ? 'healthy' : status === 'degraded' ? 'degraded' : status === 'blocked' ? 'blocked' : status === 'disabled' ? 'disconnected' : 'unknown';
    const progressStatus: HealthDimensionStatus = status === 'degraded' ? 'degraded' : status === 'connected' ? 'healthy' : 'unknown';
    return {
      connectorId,
      provider,
      connectorState: status,
      transport: { status: transportStatus, observedAt: at, ...(detail ? { detail } : {}) },
      host: { status: 'healthy', observedAt: at },
      runtime: { status: status === 'disabled' ? 'disconnected' : 'healthy', observedAt: at },
      progress: { status: progressStatus, observedAt: at, ...(status === 'degraded' ? { detail: 'Provider rate limit backoff' } : {}) },
      notification: { status: status === 'disabled' ? 'disconnected' : 'healthy', observedAt: at },
      checkedAt: at,
    };
  };

  if (options.seed === 'ready') {
    const seededAt = iso();
    const primaryWorkspace = state.workspaces.find(item => item.mode !== 'observe') ?? state.workspaces[0];
    const primarySession = state.sessions.find(item => item.workspaceId === primaryWorkspace?.id && item.control === 'managed') ?? state.sessions[0];
    gatewayConnectors.push(
      {
        id: 'gw-discord-1',
        provider: 'discord',
        providerAccountId: 'guild-demo-001',
        secretRef: 'keychain:extalia-gateway-discord-1',
        status: 'connected',
        policyVersion: 1,
        capabilityRevision: 1,
        capabilities: {
          provider: 'discord',
          revision: 1,
          receiveCommands: true,
          createOrResumeSession: true,
          perAgentWebhookPortraits: true,
          editMessages: true,
          replyReceipts: true,
          threadsOrTopics: true,
          attachments: true,
          deliveryCallbacks: true,
          supportsCancel: true,
          requiresComplianceGate: false,
          maxMessageLength: 2000,
        },
        createdAt: seededAt,
        updatedAt: seededAt,
        health: makeConnectorHealth('gw-discord-1', 'discord', 'connected', seededAt, 'Gateway socket active'),
        credentialStored: true,
        liveState: {
          state: 'connected',
          botUserId: 'bot-demo-001',
          botTag: 'extalia-demo-bot',
          intentsMode: 'full',
          guilds: [
            {
              id: 'guild-demo-001',
              name: 'Demo Workspace Guild',
              channels: [{ id: 'channel-general-001', name: 'general' }],
            },
          ],
          updatedAt: seededAt,
        },
      },
      {
        id: 'gw-telegram-1',
        provider: 'telegram',
        providerAccountId: 'bot-extalia-demo',
        secretRef: 'keychain:extalia-gateway-telegram-1',
        status: 'degraded',
        policyVersion: 1,
        capabilityRevision: 1,
        capabilities: {
          provider: 'telegram',
          revision: 1,
          receiveCommands: true,
          createOrResumeSession: true,
          perAgentWebhookPortraits: false,
          editMessages: true,
          replyReceipts: true,
          threadsOrTopics: true,
          attachments: true,
          deliveryCallbacks: true,
          supportsCancel: true,
          requiresComplianceGate: false,
          maxMessageLength: 4096,
        },
        createdAt: seededAt,
        updatedAt: seededAt,
        health: makeConnectorHealth('gw-telegram-1', 'telegram', 'degraded', seededAt, 'Polling backoff active'),
        credentialStored: true,
        liveState: {
          state: 'connected',
          botUserId: 'tg-bot-demo-001',
          botTag: 'extalia_demo_bot',
          guilds: [
            {
              id: 'tg-chat-demo-001',
              name: 'Demo Telegram Group',
              channels: [{ id: 'tg-chat-demo-001', name: 'Demo Telegram Group' }],
            },
          ],
          updatedAt: seededAt,
        },
      },
    );
    gatewayLinks.push({
      id: 'gw-link-1',
      connectorId: 'gw-discord-1',
      providerAccountId: 'guild-demo-001',
      externalActorId: 'actor-demo-001',
      extaliaPrincipalId: 'principal-local',
      permissionBands: ['read_status', 'view_reports', 'submit_prompt'],
      state: 'active',
      confirmedAt: seededAt,
    });
    if (primaryWorkspace) {
      gatewayRoutes.push({
        id: 'gw-route-1',
        connectorId: 'gw-discord-1',
        providerAccountId: 'guild-demo-001',
        channelId: 'channel-demo-ops',
        workspaceId: primaryWorkspace.id,
        mode: 'explicit-only',
        audience: 'team',
        policyRevision: 1,
        inboundEnabled: true,
        outboundEnabled: true,
        isDmDefault: false,
        state: 'active',
        createdAt: seededAt,
        updatedAt: seededAt,
      });
      gatewayReports.push(
        {
          id: 'rep-knowledge-1',
          revision: 1,
          source: 'knowledge-build',
          sourceJobId: 'job-knowledge-demo-1',
          workspaceId: primaryWorkspace.id,
          ...(primarySession ? { sourceSessionId: primarySession.id, targetChatId: primarySession.id, targetSelection: 'last-eligible' as const } : { targetSelection: 'inbox' as const }),
          outcome: 'completed',
          knowledge: { state: 'saved', indexed: true, artifactReceiptIds: ['kn-receipt-1'] },
          committedAt: seededAt,
          lastUpdatedAt: seededAt,
          audienceScopeId: `workspace:${primaryWorkspace.id}:team`,
        },
        {
          id: 'rep-skill-1',
          revision: 1,
          source: 'skills',
          sourceJobId: 'job-skills-demo-1',
          workspaceId: primaryWorkspace.id,
          ...(primarySession ? { sourceSessionId: primarySession.id, targetChatId: primarySession.id, targetSelection: 'last-eligible' as const } : { targetSelection: 'inbox' as const }),
          outcome: 'partial',
          skills: [{
            packageId: 'skill-audit-helper',
            revisionId: 'rev-2',
            state: 'review-required',
            activationPerformed: false,
          }],
          problems: ['Candidate skill requires manual security review in Grimoire before activation.'],
          committedAt: seededAt,
          lastUpdatedAt: seededAt,
          audienceScopeId: `workspace:${primaryWorkspace.id}:private`,
        },
        {
          id: 'rep-schedule-1',
          revision: 1,
          source: 'schedule-run',
          sourceJobId: 'sch_mock_daily_review',
          sourceRunId: 'run_mock_completed_verified',
          workspaceId: primaryWorkspace.id,
          targetSelection: 'inbox',
          outcome: 'completed',
          meeting: {
            outcome: 'completed',
            meetingId: 'mtg-demo-1',
            knowledge: 'saved',
            indexed: true,
            artifactReceiptId: 'mtg-receipt-1',
          },
          committedAt: seededAt,
          lastUpdatedAt: seededAt,
          audienceScopeId: `workspace:${primaryWorkspace.id}:team`,
        },
      );
    }
    pushGatewayAudit('system', 'gateway.seeded', 'gateway', 'ok', 'Seeded Discord and Telegram connectors');
  }

  const gatewaySnapshot = (): GatewayOverview => structuredClone({
    connectors: gatewayConnectors,
    routes: gatewayRoutes,
    links: gatewayLinks,
    recentAudit: gatewayAudit,
  });

  const looksLikeRawGatewaySecret = (secretRef: string): boolean => {
    const trimmed = secretRef.trim();
    if (!trimmed) return true;
    if (sanitizeGatewayText(trimmed, { stripMentions: false, redactPaths: false }).redactedCount > 0) return true;
    if (/^https?:\/\//i.test(trimmed)) return true;
    if (/^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}$/.test(trimmed)) return true;
    if (/^(?:bot|bearer)\s+/i.test(trimmed)) return true;
    return false;
  };
  interface MockRestoreBackupRecord {
    summary: OwnedDataBackupSummary;
    snapshotData: {
      profile: UserProfile;
      state: HostState;
      events: Map<string, ExtaliaEvent[]>;
      teams: Map<string, AgentTeam>;
      mockSchedules: GeneralSchedule[];
      restoredOperatingProfiles: Map<string, OperatingProfile>;
      suppressedOperatingProfileIds: Set<string>;
      baseOperatingProfileIds: Set<string>;
      restoredMissions: Map<string, HostMissionRun>;
    };
  }

  const restoredOperatingProfiles = new Map<string, OperatingProfile>();
  const suppressedOperatingProfileIds = new Set<string>();
  const restoredMissions = new Map<string, HostMissionRun>();
  const mockRestoreBackups: MockRestoreBackupRecord[] = [];
  let restoreBackupSeq = 0;

  const listMockOperatingProfiles = async (): Promise<OperatingProfile[]> => {
    const base = await operatingProfiles.api.listOperatingProfiles();
    const merged = new Map<string, OperatingProfile>();
    for (const item of base) {
      if (!suppressedOperatingProfileIds.has(item.id)) merged.set(item.id, item);
    }
    for (const [id, item] of restoredOperatingProfiles) {
      if (!suppressedOperatingProfileIds.has(id)) merged.set(id, structuredClone(item));
    }
    return [...merged.values()];
  };

  const buildOwnedSnapshotBundle = async (rawSelection: OwnedDataSnapshotSelection): Promise<{
    selection: OwnedDataSnapshotSelection;
    bundle: OwnedDataSnapshotBundle;
    bundleJson: string;
    byteLength: number;
    omittedSecretFields: number;
  }> => {
    const selection = normalizeOwnedDataSnapshotSelection(rawSelection);
    const entries: OwnedDataSnapshotEntry[] = [];
    let omittedSecretFields = 0;

    const pushEntry = (section: OwnedDataSnapshotEntry['section'], id: string, rawPayload: unknown) => {
      const sanitized = sanitizeSnapshotValue(rawPayload);
      omittedSecretFields += sanitized.omittedSecretFields;
      const payload = (sanitized.value && typeof sanitized.value === 'object' && !Array.isArray(sanitized.value)
        ? sanitized.value
        : { value: sanitized.value }) as Record<string, unknown>;
      entries.push({
        section,
        id,
        sha256: sha256Utf8Hex(canonicalSnapshotJson(payload)),
        payload,
      });
    };

    const workspaceFilter = selection.workspaceIds ? new Set(selection.workspaceIds) : null;
    const sessionFilter = selection.sessionIds ? new Set(selection.sessionIds) : null;
    const missionFilter = selection.missionIds ? new Set(selection.missionIds) : null;

    for (const section of selection.sections) {
      if (section === 'settings') {
        pushEntry('settings', 'profile', {
          profile: state.profile,
          preferences: profile.preferences,
          workflow: state.workflow ?? 'managed',
          connections: state.connections.map(item => ({
            id: item.id,
            name: item.name,
            preset: item.preset,
            api: item.api,
            baseUrl: item.baseUrl,
            model: item.model,
            credential: item.credential,
            features: item.features,
          })),
        });
      } else if (section === 'workspaces') {
        for (const workspace of state.workspaces) {
          if (workspaceFilter && !workspaceFilter.has(workspace.id)) continue;
          pushEntry('workspaces', workspace.id, workspace);
        }
      } else if (section === 'operatingProfiles') {
        const profilesList = await listMockOperatingProfiles();
        for (const item of profilesList) {
          pushEntry('operatingProfiles', item.id, item);
        }
      } else if (section === 'sessions') {
        for (const item of state.sessions) {
          if (item.control !== 'managed') continue;
          if (sessionFilter && !sessionFilter.has(item.id)) continue;
          pushEntry('sessions', item.id, {
            ...item,
            events: events.get(item.id) ?? [],
          });
        }
      } else if (section === 'missions') {
        const seenMissions = new Set<string>();
        for (const item of state.sessions) {
          if (item.control !== 'managed') continue;
          for (const run of missionHost.list(item.id)) {
            if (seenMissions.has(run.id)) continue;
            if (missionFilter && !missionFilter.has(run.id)) continue;
            seenMissions.add(run.id);
            pushEntry('missions', run.id, run);
          }
        }
        for (const run of restoredMissions.values()) {
          if (seenMissions.has(run.id)) continue;
          if (missionFilter && !missionFilter.has(run.id)) continue;
          seenMissions.add(run.id);
          pushEntry('missions', run.id, run);
        }
      } else if (section === 'schedules') {
        for (const item of mockSchedules) {
          if (workspaceFilter && !workspaceFilter.has(item.workspaceId)) continue;
          pushEntry('schedules', item.id, item);
        }
      }
    }

    const manifestHeader = {
      format: OWNED_DATA_SNAPSHOT_FORMAT,
      schemaVersion: OWNED_DATA_SNAPSHOT_SCHEMA_VERSION,
      selection,
    } as const;
    const manifest: OwnedDataSnapshotManifest = {
      ...manifestHeader,
      provenance: {
        appVersion: APP_VERSION,
        exportedAt: iso(),
        format: OWNED_DATA_SNAPSHOT_FORMAT,
        schemaVersion: OWNED_DATA_SNAPSHOT_SCHEMA_VERSION,
        hostKind: options.host,
      },
      entryCount: entries.length,
      manifestSha256: sha256Utf8Hex(snapshotManifestDigestInput(manifestHeader, entries)),
      secretCanaryChecked: true,
    };
    const bundle: OwnedDataSnapshotBundle = { manifest, entries };
    const bundleJson = JSON.stringify(bundle, null, 2);
    const byteLength = new TextEncoder().encode(bundleJson).byteLength;
    return { selection, bundle, bundleJson, byteLength, omittedSecretFields };
  };

  const analyzeOwnedRestore = async (
    bundle: OwnedDataSnapshotBundle,
    integrityConflicts: readonly OwnedDataRestoreConflict[],
  ) => {
    const existingWorkspaces = new Set(state.workspaces.map(item => item.id));
    const existingProfiles = new Set((await listMockOperatingProfiles()).map(item => item.id));
    const existingSessions = new Set(state.sessions.map(item => item.id));
    const existingSchedules = new Set(mockSchedules.map(item => item.id));
    const existingMissions = new Set<string>(restoredMissions.keys());
    for (const item of state.sessions) {
      for (const run of missionHost.list(item.id)) existingMissions.add(run.id);
    }
    const archiveWorkspaces = new Set(
      bundle.entries.filter(entry => entry.section === 'workspaces').map(entry => entry.id),
    );

    const conflicts: OwnedDataRestoreConflict[] = [...integrityConflicts];
    const entryPlans: Array<{
      entry: OwnedDataSnapshotEntry;
      collides: boolean;
      missingDependency: boolean;
    }> = [];
    let wouldAdd = 0;
    let wouldCollide = 0;

    for (const entry of bundle.entries) {
      const collides = entry.section === 'workspaces' ? existingWorkspaces.has(entry.id)
        : entry.section === 'operatingProfiles' ? existingProfiles.has(entry.id)
        : entry.section === 'sessions' ? existingSessions.has(entry.id)
        : entry.section === 'missions' ? existingMissions.has(entry.id)
        : entry.section === 'schedules' ? existingSchedules.has(entry.id)
        : false;

      let missingDependency = false;
      if (entry.section === 'sessions' || entry.section === 'missions' || entry.section === 'schedules') {
        const rawWsId = entry.payload.workspaceId;
        const wsId = typeof rawWsId === 'string' && rawWsId.trim() ? rawWsId : undefined;
        if (wsId && !existingWorkspaces.has(wsId) && !archiveWorkspaces.has(wsId)) {
          missingDependency = true;
          conflicts.push({
            kind: 'missing-dependency',
            section: entry.section,
            id: entry.id,
            detail: `References missing workspace "${wsId}".`,
          });
        }
      }

      if (collides) {
        wouldCollide += 1;
        conflicts.push({
          kind: 'id-collision',
          section: entry.section,
          id: entry.id,
          detail: `Existing ${entry.section} entry "${entry.id}" already exists in this profile.`,
        });
      } else if (!missingDependency) {
        wouldAdd += 1;
      }

      entryPlans.push({ entry, collides, missingDependency });
    }

    return { conflicts, wouldAdd, wouldCollide, entryPlans };
  };

  const countLiveSnapshotRecords = (operatingProfilesCount: number): number =>
    1
    + state.workspaces.length
    + operatingProfilesCount
    + state.sessions.length
    + mockSchedules.length
    + restoredMissions.size;

  return {
    ...operatingProfiles.api,
    ...mockQueues,
    async listOperatingProfiles() {
      return listMockOperatingProfiles();
    },
    async previewOwnedDataExport(selection: OwnedDataSnapshotSelection): Promise<OwnedDataSnapshotExportPreview> {
      await latency();
      const built = await buildOwnedSnapshotBundle(selection);
      return {
        selection: built.selection,
        totalEntries: built.bundle.entries.length,
        sectionCounts: summarizeSnapshotSectionCounts(built.bundle.entries),
        estimatedBytes: built.byteLength,
        excludesSecrets: true,
        excludesVendorSources: true,
        warnings: built.bundle.entries.length === 0 ? ['No owned entries matched the selected snapshot sections.'] : [],
      };
    },
    async exportOwnedDataSnapshot(selection: OwnedDataSnapshotSelection): Promise<OwnedDataSnapshotExportResult> {
      await latency();
      const built = await buildOwnedSnapshotBundle(selection);
      return {
        bundle: built.bundle,
        bundleJson: built.bundleJson,
        sha256: sha256Utf8Hex(built.bundleJson),
        byteLength: built.byteLength,
        omittedSecretFields: built.omittedSecretFields,
      };
    },
    async previewOwnedDataRestore(bundleJson: string): Promise<OwnedDataRestorePreview> {
      await latency();
      const integrity = verifyOwnedDataSnapshotIntegrity(bundleJson, sha256Utf8Hex);
      if (!integrity.bundle) {
        return {
          valid: false,
          dryRunOnly: true,
          ...(integrity.schemaVersion !== undefined ? { schemaVersion: integrity.schemaVersion } : {}),
          entryCount: 0,
          sectionCounts: {},
          wouldAdd: 0,
          wouldCollide: 0,
          checksumVerified: integrity.checksumVerified,
          secretFreeVerified: integrity.secretFreeVerified,
          conflicts: integrity.conflicts,
          warnings: [],
        };
      }

      const bundle = integrity.bundle;
      const analysis = await analyzeOwnedRestore(bundle, integrity.conflicts);

      return {
        valid: analysis.conflicts.length === 0,
        dryRunOnly: true,
        schemaVersion: integrity.schemaVersion ?? bundle.manifest.schemaVersion,
        entryCount: bundle.entries.length,
        sectionCounts: summarizeSnapshotSectionCounts(bundle.entries),
        wouldAdd: analysis.wouldAdd,
        wouldCollide: analysis.wouldCollide,
        checksumVerified: integrity.checksumVerified,
        secretFreeVerified: integrity.secretFreeVerified,
        conflicts: analysis.conflicts,
        warnings: [],
      };
    },
    async applyOwnedDataRestore(rawInput: ApplyOwnedDataRestoreInput): Promise<OwnedDataRestoreApplyResult> {
      await latency();
      const input = normalizeApplyOwnedDataRestoreInput(rawInput);

      if (!input.confirmBackup) {
        return {
          ok: false,
          code: 'confirmation-required',
          rolledBack: false,
          conflicts: [],
          detail: 'Pre-restore backup confirmation is required before applying restore.',
        };
      }

      const actualBundleSha256 = sha256Utf8Hex(input.bundleJson);
      if (actualBundleSha256 !== input.expectedBundleSha256) {
        return {
          ok: false,
          code: 'digest-mismatch',
          rolledBack: false,
          conflicts: [],
          detail: 'Snapshot archive SHA-256 digest does not match expectedBundleSha256.',
        };
      }

      const integrity = verifyOwnedDataSnapshotIntegrity(input.bundleJson, sha256Utf8Hex);
      if (!integrity.ok || !integrity.bundle) {
        const firstKind = integrity.conflicts[0]?.kind;
        const code: OwnedDataRestoreApplyErrorCode = firstKind === 'secret-detected'
          ? 'secret-detected'
          : firstKind === 'schema-mismatch'
            ? 'schema-mismatch'
            : firstKind === 'checksum-mismatch'
              ? 'checksum-mismatch'
              : firstKind === 'id-collision'
                ? 'id-collision'
                : 'corrupt-archive';
        return {
          ok: false,
          code,
          rolledBack: false,
          conflicts: integrity.conflicts,
          detail: integrity.conflicts[0]?.detail ?? 'Snapshot archive failed integrity verification.',
        };
      }

      const bundle = integrity.bundle;
      const analysis = await analyzeOwnedRestore(bundle, integrity.conflicts);
      const missingConflicts = analysis.conflicts.filter(item => item.kind === 'missing-dependency');
      if (missingConflicts.length > 0) {
        return {
          ok: false,
          code: 'missing-dependency',
          rolledBack: false,
          conflicts: analysis.conflicts,
          detail: missingConflicts[0]?.detail ?? 'Snapshot archive has unresolved workspace dependencies.',
        };
      }

      const collisionConflicts = analysis.conflicts.filter(item => item.kind === 'id-collision');
      if (input.conflictPolicy === 'fail-on-collision' && collisionConflicts.length > 0) {
        return {
          ok: false,
          code: 'id-collision',
          rolledBack: false,
          conflicts: analysis.conflicts,
          detail: collisionConflicts[0]?.detail ?? 'Restore refused because existing records collide.',
        };
      }

      const baseProfiles = await operatingProfiles.api.listOperatingProfiles();
      const currentProfiles = await listMockOperatingProfiles();
      const createdAt = iso();
      const backupId = `bk-${sha256Utf8Hex(`${actualBundleSha256}:${++restoreBackupSeq}:${createdAt}`).slice(0, 12)}`;

      const backupRecord: MockRestoreBackupRecord = {
        summary: {
          backupId,
          createdAt,
          reason: 'pre-restore',
          sourceBundleSha256: actualBundleSha256,
          fileCount: countLiveSnapshotRecords(currentProfiles.length),
        },
        snapshotData: {
          profile: structuredClone(profile),
          state: structuredClone(state),
          events: new Map([...events.entries()].map(([key, value]) => [key, structuredClone(value)])),
          teams: new Map([...teams.entries()].map(([key, value]) => [key, structuredClone(value)])),
          mockSchedules: structuredClone(mockSchedules),
          restoredOperatingProfiles: new Map([...restoredOperatingProfiles.entries()].map(([key, value]) => [key, structuredClone(value)])),
          suppressedOperatingProfileIds: new Set(suppressedOperatingProfileIds),
          baseOperatingProfileIds: new Set(baseProfiles.map(item => item.id)),
          restoredMissions: new Map([...restoredMissions.entries()].map(([key, value]) => [key, structuredClone(value)])),
        },
      };
      mockRestoreBackups.unshift(backupRecord);

      let appliedCount = 0;
      let skippedCount = 0;
      const appliedBySection: Partial<Record<OwnedDataSnapshotSection, number>> = {};
      const skippedIds: string[] = [];
      const warnings: string[] = [];

      const recordApplied = (section: OwnedDataSnapshotSection) => {
        appliedCount += 1;
        appliedBySection[section] = (appliedBySection[section] ?? 0) + 1;
      };

      for (const plan of analysis.entryPlans) {
        const { entry, collides } = plan;
        if (collides) {
          skippedCount += 1;
          skippedIds.push(entry.id);
          continue;
        }

        if (entry.section === 'settings') {
          const payload = entry.payload;
          if (payload.preferences && typeof payload.preferences === 'object' && !Array.isArray(payload.preferences)) {
            profile = {
              ...profile,
              preferences: { ...profile.preferences, ...(payload.preferences as ProfilePreferences) },
              updatedAt: iso(),
            };
          }
          if (typeof payload.displayName === 'string') {
            profile.displayName = payload.displayName;
          }
          if (payload.workflow === 'managed' || payload.workflow === 'observe') {
            state.workflow = payload.workflow;
          }
          if (payload.profile && typeof payload.profile === 'object' && !Array.isArray(payload.profile)) {
            const p = payload.profile as Record<string, unknown>;
            if (typeof p.id === 'string' && typeof p.name === 'string') {
              state.profile = { id: p.id, name: p.name };
            }
          }
          recordApplied('settings');
        } else if (entry.section === 'workspaces') {
          const raw = entry.payload;
          const restored: Workspace = {
            id: entry.id,
            profileId: typeof raw.profileId === 'string' && raw.profileId ? raw.profileId : state.profile.id,
            name: typeof raw.name === 'string' && raw.name ? raw.name : entry.id,
            projectLocation: typeof raw.projectLocation === 'string' ? raw.projectLocation : `${HOME}/${entry.id}`,
            providerProfileId: typeof raw.providerProfileId === 'string'
              ? raw.providerProfileId
              : (state.connections[0]?.id ?? ''),
            permissions: raw.permissions && typeof raw.permissions === 'object' && !Array.isArray(raw.permissions)
              ? structuredClone(raw.permissions as Workspace['permissions'])
              : { fileWrite: 'ask', commands: 'ask' },
            createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : iso(),
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : iso(),
            ...(raw.mode === 'managed' || raw.mode === 'observe' ? { mode: raw.mode } : {}),
            ...(raw.runtimeId === 'extalia-native' || raw.runtimeId === 'hermes' ? { runtimeId: raw.runtimeId } : {}),
            ...(typeof raw.runtimeProfileId === 'string' ? { runtimeProfileId: raw.runtimeProfileId } : {}),
            ...(typeof raw.runtimeModel === 'string' ? { runtimeModel: raw.runtimeModel } : {}),
            ...(Array.isArray(raw.additionalProjectLocations) ? { additionalProjectLocations: structuredClone(raw.additionalProjectLocations as string[]) } : {}),
            ...(Array.isArray(raw.missionConnectionIds) ? { missionConnectionIds: structuredClone(raw.missionConnectionIds as string[]) } : {}),
            ...(typeof raw.operatingProfileId === 'string' ? { operatingProfileId: raw.operatingProfileId } : {}),
            ...(raw.operatingProfileOverrides && typeof raw.operatingProfileOverrides === 'object' && !Array.isArray(raw.operatingProfileOverrides)
              ? { operatingProfileOverrides: structuredClone(raw.operatingProfileOverrides as Workspace['operatingProfileOverrides']) }
              : {}),
            ...(raw.crossWorkspaceAccess ? { crossWorkspaceAccess: structuredClone(raw.crossWorkspaceAccess as Workspace['crossWorkspaceAccess']) } : {}),
            ...(raw.team && typeof raw.team === 'object' && !Array.isArray(raw.team) ? { team: structuredClone(raw.team as Workspace['team']) } : {}),
            ...(raw.integrationGate && typeof raw.integrationGate === 'object' && !Array.isArray(raw.integrationGate)
              ? { integrationGate: structuredClone(raw.integrationGate as Workspace['integrationGate']) }
              : {}),
          };
          state.workspaces.push(restored);
          recordApplied('workspaces');
        } else if (entry.section === 'operatingProfiles') {
          const raw = entry.payload;
          const restored: OperatingProfile = {
            id: entry.id,
            name: typeof raw.name === 'string' && raw.name ? raw.name : entry.id,
            revision: typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision > 0 ? raw.revision : 1,
            createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : iso(),
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : iso(),
            defaults: raw.defaults && typeof raw.defaults === 'object' && !Array.isArray(raw.defaults)
              ? structuredClone(raw.defaults as OperatingProfile['defaults'])
              : {},
            ...(typeof raw.purpose === 'string' ? { purpose: raw.purpose } : {}),
            ...(typeof raw.personality === 'string' ? { personality: raw.personality } : {}),
          };
          suppressedOperatingProfileIds.delete(entry.id);
          restoredOperatingProfiles.set(entry.id, restored);
          recordApplied('operatingProfiles');
        } else if (entry.section === 'sessions') {
          const raw = entry.payload;
          const restored: SessionSummary = {
            id: entry.id,
            workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : null,
            connectionId: typeof raw.connectionId === 'string' ? raw.connectionId : '',
            title: typeof raw.title === 'string' ? raw.title : entry.id,
            control: 'managed',
            createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : iso(),
            lastActiveAt: typeof raw.lastActiveAt === 'string' ? raw.lastActiveAt : iso(),
            running: false,
            ...(typeof raw.projectLocation === 'string' ? { projectLocation: raw.projectLocation } : {}),
            ...(typeof raw.agentName === 'string' ? { agentName: raw.agentName } : {}),
            ...(raw.agentGender === 'female' || raw.agentGender === 'male' ? { agentGender: raw.agentGender } : {}),
            ...(raw.options && typeof raw.options === 'object' ? { options: structuredClone(raw.options as SessionSummary['options']) } : {}),
            ...(raw.operatingProfile && typeof raw.operatingProfile === 'object'
              ? { operatingProfile: structuredClone(raw.operatingProfile as SessionSummary['operatingProfile']) }
              : {}),
            ...(raw.team && typeof raw.team === 'object' ? { team: structuredClone(raw.team as SessionSummary['team']) } : {}),
            ...(raw.runtime && typeof raw.runtime === 'object' ? { runtime: structuredClone(raw.runtime as SessionSummary['runtime']) } : {}),
          };
          state.sessions.push(restored);
          const rawEvents = Array.isArray(raw.events) ? raw.events : Array.isArray(raw.messages) ? raw.messages : undefined;
          if (rawEvents) {
            events.set(entry.id, structuredClone(rawEvents as ExtaliaEvent[]));
          }
          recordApplied('sessions');
        } else if (entry.section === 'missions') {
          restoredMissions.set(entry.id, structuredClone({
            ...(entry.payload as unknown as HostMissionRun),
            id: entry.id,
          }));
          recordApplied('missions');
        } else if (entry.section === 'schedules') {
          const raw = entry.payload;
          const fallbackWorkspaceId = state.workspaces[0]?.id ?? '';
          const trigger: ScheduleTrigger = raw.trigger && typeof raw.trigger === 'object' && !Array.isArray(raw.trigger)
            ? structuredClone(raw.trigger as ScheduleTrigger)
            : { kind: 'cron', cron: '0 9 * * *', timeZone: scheduleTimeZone, dstPolicy: 'each-valid-instant' };
          const restored: GeneralSchedule = {
            id: entry.id,
            revision: typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision > 0 ? raw.revision : 1,
            workspaceId: typeof raw.workspaceId === 'string' && raw.workspaceId ? raw.workspaceId : fallbackWorkspaceId,
            name: typeof raw.name === 'string' && raw.name ? raw.name : entry.id,
            prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
            enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
            trigger,
            sessionTarget: raw.sessionTarget && typeof raw.sessionTarget === 'object' && !Array.isArray(raw.sessionTarget)
              ? structuredClone(raw.sessionTarget as GeneralSchedule['sessionTarget'])
              : { mode: 'new-each-run' },
            assignment: raw.assignment && typeof raw.assignment === 'object' && !Array.isArray(raw.assignment)
              ? structuredClone(raw.assignment as GeneralSchedule['assignment'])
              : { teamMode: 'solo' },
            missedPolicy: raw.missedPolicy === 'run-once' || raw.missedPolicy === 'skip'
              ? raw.missedPolicy
              : raw.missedRunPolicy === 'run-once' || raw.missedRunPolicy === 'skip'
                ? raw.missedRunPolicy
                : 'skip',
            state: raw.state === 'paused' || raw.state === 'scheduled' || raw.state === 'completed' || raw.state === 'failed'
              ? raw.state
              : 'scheduled',
            runCount: typeof raw.runCount === 'number' ? raw.runCount : 0,
            createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : iso(),
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : iso(),
          };
          mockSchedules.push(restored);
          scheduleCatalogSeq += 1;
          recordApplied('schedules');
        }
      }

      if (skippedCount > 0) {
        warnings.push(`Skipped ${skippedCount} colliding record(s) under skip-existing policy.`);
      }

      return {
        ok: true,
        backupId,
        bundleSha256: actualBundleSha256,
        appliedCount,
        skippedCount,
        appliedBySection,
        skippedIds,
        vendorSourcesUntouched: true,
        warnings,
      };
    },
    async listOwnedDataBackups(): Promise<OwnedDataBackupSummary[]> {
      await latency();
      return structuredClone(mockRestoreBackups.map(item => item.summary));
    },
    async rollbackOwnedDataRestore(rawBackupId: string): Promise<RollbackOwnedDataRestoreResult> {
      await latency();
      const backupId = normalizeOwnedDataBackupId(rawBackupId);
      const record = mockRestoreBackups.find(item => item.summary.backupId === backupId);
      if (!record) {
        return {
          ok: false,
          backupId,
          detail: `Pre-restore backup "${backupId}" was not found.`,
        };
      }

      const currentProfiles = await listMockOperatingProfiles();
      const beforeCount = countLiveSnapshotRecords(currentProfiles.length);
      const saved = record.snapshotData;

      profile = structuredClone(saved.profile);
      state.workflow = saved.state.workflow;
      state.setupComplete = saved.state.setupComplete;
      state.profile = structuredClone(saved.state.profile);
      state.connections.splice(0, state.connections.length, ...structuredClone(saved.state.connections));
      state.workspaces.splice(0, state.workspaces.length, ...structuredClone(saved.state.workspaces));
      state.sessions.splice(0, state.sessions.length, ...structuredClone(saved.state.sessions));

      events.clear();
      for (const [key, value] of saved.events) events.set(key, structuredClone(value));

      teams.clear();
      for (const [key, value] of saved.teams) teams.set(key, structuredClone(value));

      mockSchedules.splice(0, mockSchedules.length, ...structuredClone(saved.mockSchedules));
      scheduleCatalogSeq += 1;

      restoredOperatingProfiles.clear();
      for (const [key, value] of saved.restoredOperatingProfiles) {
        restoredOperatingProfiles.set(key, structuredClone(value));
      }
      suppressedOperatingProfileIds.clear();
      for (const id of saved.suppressedOperatingProfileIds) {
        suppressedOperatingProfileIds.add(id);
      }
      const currentBaseProfiles = await operatingProfiles.api.listOperatingProfiles();
      for (const item of currentBaseProfiles) {
        if (!saved.baseOperatingProfileIds.has(item.id)) {
          suppressedOperatingProfileIds.add(item.id);
        }
      }

      restoredMissions.clear();
      for (const [key, value] of saved.restoredMissions) {
        restoredMissions.set(key, structuredClone(value));
      }

      const restoredFiles = record.summary.fileCount;
      const removedFiles = Math.max(0, beforeCount - restoredFiles);

      return {
        ok: true,
        backupId,
        restoredFiles,
        removedFiles,
        detail: `Restored ${restoredFiles} checkpoint record(s) and removed ${removedFiles} post-restore record(s) from ${backupId}.`,
      };
    },
    async observedCodexNativeQueueStatus(id) {
      await latency();
      const selected = session(id);
      if (selected.control !== 'observed' || selected.observation?.sourceId !== 'codex' || !selected.observation.watching)
        return { sessionId: id, state: 'unavailable', items: [] };
      return { sessionId: id, threadId: selected.observation.nativeSessionId,
        state: hookLabelsOnly ? 'private' : 'ready', items: [], observedAt: iso() };
    },
    async promptSuggestions(id) {
      await latency();
      const selected = session(id), observed = selected.control === 'observed';
      const origin = observed ? 'harness' as const : 'native' as const;
      if (observed && hookLabelsOnly) return { sessionId: id, state: 'private', prompts: [], origin, canRequest: false };
      if (selected.running || selected.pendingApprovalId || observed && !selected.observation?.watching)
        return { sessionId: id, state: 'unavailable', prompts: [], origin, canRequest: false };
      return { sessionId: id, anchor: `mock-completion:${id}:${selected.lastActiveAt}`, state: 'ready', origin, canRequest: false,
        prompts: ['Review the remaining edge cases.', 'Summarize the changes for review.', 'Document the updated behavior.'] };
    },
    async requestPromptSuggestions(id) { return this.promptSuggestions!(id); },
    async getState() { await latency(); return snapshot(); },
    async getProfile() { await latency(); return structuredClone(profile); },
    async saveProfile(patch) {
      await latency();
      if (!patch || typeof patch !== 'object') throw new Error('The profile change is not valid.');
      const next: UserProfile = { ...profile, preferences: { ...profile.preferences }, updatedAt: iso() };
      if (patch.displayName !== undefined) {
        const name = (patch.displayName ?? '').replace(/\s+/g, ' ').trim();
        if (name.length > 80) throw new Error('Use a display name of up to 80 characters without control characters.');
        if (name) next.displayName = name; else delete next.displayName;
      }
      for (const [key, value] of Object.entries(patch.preferences ?? {})) {
        if (!(PREFERENCE_KEYS as readonly string[]).includes(key)) throw new Error(`Unknown interface preference: ${key}.`);
        const field = key as keyof ProfilePreferences;
        if (value === null || value === undefined) { delete next.preferences[field]; continue; }
        if (field === 'language' ? value !== 'en' && value !== 'id'
          : field === 'landingPage' ? value !== 'chat' && value !== 'office'
            : !/^[a-z0-9][a-z0-9-]{0,39}$/.test(String(value))) throw new Error(`The ${key} preference is not valid.`);
        (next.preferences as Record<string, string>)[field] = String(value);
      }
      if (patch.clientState !== undefined) {
        const client = { ...profile.clientState };
        for (const [key, value] of Object.entries(patch.clientState)) {
          if (!['lastWorkspaceId', 'officeLights', 'approvalNotifications', 'earlierOpen'].includes(key)) throw new Error('Unknown interface state.');
          if (value === null || value === undefined) delete (client as Record<string, unknown>)[key];
          else (client as Record<string, unknown>)[key] = value;
        }
        if (Object.keys(client).length) next.clientState = client; else delete next.clientState;
      }
      profile = next;
      return structuredClone(profile);
    },
    async saveConnection(input, secret) {
      await latency();
      if (!input.name.trim()) throw new Error('The connection needs a name.');
      const existing = input.id ? state.connections.find(item => item.id === input.id) : undefined;
      const id = existing?.id ?? nextId('connection');
      const view = toView(input, id, existing?.createdAt ?? iso(), secret);
      if (existing) state.connections[state.connections.indexOf(existing)] = view;
      else state.connections.push(view);
      return snapshot();
    },
    async deleteConnection(id) {
      await latency();
      const user = state.workspaces.find(item => item.providerProfileId === id);
      if (user) throw new Error(`The workspace “${user.name}” uses this connection. Choose another connection there first.`);
      state.connections = state.connections.filter(item => item.id !== id);
      return snapshot();
    },
    async testConnection(input, secret) {
      await sleep(900);
      const preset = presetById(input.preset);
      if (/fail|invalid/i.test(input.baseUrl) || secret === 'bad') return { ok: false, error: 'The endpoint answered 401 Unauthorized. Check the API key.' };
      if (preset.apiKey === 'required' && input.credential.kind === 'env' && !FAKE_ENV.has(input.credential.variable)) {
        return { ok: false, error: `The environment variable ${input.credential.variable} is not set.` };
      }
      return { ok: true, latencyMs: preset.local ? 38 : 214, models: MODEL_LISTS[preset.id] ?? ['gpt-5.5', 'gpt-5.5-mini', 'o5'] };
    },
    async browseDirectories(requested) {
      await latency();
      const current = requested || HOME;
      return { path: current, homePath: HOME, ...(current !== '/' ? { parentPath: current.slice(0, current.lastIndexOf('/')) || '/' } : {}),
        roots: [{ name: '/', path: '/' }], truncated: false,
        entries: current === HOME ? [{ name: 'demo-app', path: `${HOME}/demo-app` }, { name: 'projects', path: `${HOME}/projects` }] : [] };
    },
    async checkFolder(path) {
      await latency();
      const value = path.trim().replace(/[\\/]+$/, '').replace(/^~(?=$|\/)/, '/Users/you');
      if (!value) return { ok: false, error: 'Enter the path of a folder.' };
      if (!/^(\/|[A-Za-z]:[\\/])/.test(value)) return { ok: false, error: 'Use an absolute path, such as /Users/<name>/projects/app.' };
      if (/missing|nope/i.test(value)) return { ok: false, error: 'No folder exists at this path.' };
      return { ok: true, path: value, name: value.split(/[\\/]/).pop() || value };
    },
    async saveWorkspace(input) {
      await latency();
      const existing = input.id ? state.workspaces.find(item => item.id === input.id) : undefined;
      operatingProfiles.beforeWorkspaceSave(existing, input);
      const mode = input.mode ?? existing?.mode ?? 'managed';
      if (mode !== 'managed' && mode !== 'observe') throw new Error('Choose a managed or observe-only workspace.');
      if (mode === 'observe' && input.runtimeId === 'hermes') throw new Error('Observe-only workspaces do not select a managed runtime.');
      const connectionId = mode === 'observe' && input.connectionId === undefined ? existing?.providerProfileId : input.connectionId;
      if (mode === 'managed' && input.runtimeId !== 'hermes' && !connectionId) throw new Error('Choose a model connection for this workspace.');
      if (connectionId && !state.connections.some(connection => connection.id === connectionId)) throw new Error('Choose a saved model connection.');
      if (input.missionConnectionIds !== undefined && (!Array.isArray(input.missionConnectionIds) || input.missionConnectionIds.length > 8
        || new Set(input.missionConnectionIds).size !== input.missionConnectionIds.length
        || input.missionConnectionIds.some(id => !state.connections.some(connection => connection.id === id)))) throw new Error('Choose up to 8 saved connections.');
      const workspace = existing ?? addWorkspace(input.name, input.projectLocation, connectionId ?? '', input.permissions);
      Object.assign(workspace, { name: input.name, projectLocation: input.projectLocation, providerProfileId: connectionId ?? '', permissions: input.permissions, updatedAt: iso() });
      if (input.mode !== undefined || existing?.mode !== undefined) workspace.mode = mode;
      if (input.crossWorkspaceAccess !== undefined) workspace.crossWorkspaceAccess = input.crossWorkspaceAccess;
      if (input.additionalProjectLocations !== undefined) workspace.additionalProjectLocations = [...input.additionalProjectLocations];
      for (const key of ['runtimeId', 'runtimeProfileId', 'runtimeModel'] as const) delete workspace[key];
      if (input.runtimeId === 'hermes') Object.assign(workspace, { runtimeId: 'hermes', runtimeProfileId: input.runtimeProfileId || 'default', ...(input.runtimeModel ? { runtimeModel: input.runtimeModel } : {}) });
      if (input.missionConnectionIds !== undefined) workspace.missionConnectionIds = [...input.missionConnectionIds];
      // ADR 0028: omission keeps the gate, `null` removes it, anything else is validated like on the host.
      if (input.integrationGate === null) delete workspace.integrationGate;
      else if (input.integrationGate !== undefined) workspace.integrationGate = normalizeIntegrationGate(input.integrationGate);
      operatingProfiles.afterWorkspaceSave(workspace);
      return snapshot();
    },
    async previewProjectProvision(input: ProjectProvisionPreviewInput): Promise<ProjectProvisionPreview> {
      await latency();
      if (input.mode !== 'create' && input.mode !== 'open') throw new Error('Choose whether to create or open a project.');
      const normalizeMockPath = (raw: string | undefined): string => {
        const trimmed = (raw ?? '').trim().replace(/^~(?=$|\/)/, '/Users/you');
        if (trimmed === '/' || /^[A-Za-z]:[\\/]$/.test(trimmed)) return trimmed.replace(/\\$/, '/');
        return trimmed.replace(/[\\/]+$/, '');
      };
      const isProtectedMockPath = (candidate: string): boolean => {
        const normalized = candidate.replace(/\\/g, '/');
        if (normalized === '/' || /^[A-Za-z]:\/?$/.test(normalized)) return true;
        if (/^\/Users\/[^/]+$/.test(normalized) || /^\/home\/[^/]+$/.test(normalized)) return true;
        const fixedProtected = new Set([
          '/Users', '/home', '/root', '/System', '/Library', '/Applications',
          '/etc', '/usr', '/bin', '/sbin', '/var', '/tmp', '/private',
        ]);
        if (fixedProtected.has(normalized)) return true;
        const dataDir = state.dataDirectory.replace(/\\/g, '/').replace(/\/+$/, '');
        return normalized === dataDir || normalized.startsWith(`${dataDir}/`);
      };
      let parentPath: string;
      let targetPath: string;
      if (input.mode === 'create') {
        parentPath = normalizeMockPath(input.parentPath);
        if (!parentPath || !/^(\/|[A-Za-z]:[\\/])/.test(parentPath)) {
          throw new Error('Choose an absolute parent folder, such as /Users/<name>/Projects.');
        }
        if (/missing|nope/i.test(parentPath)) throw new Error('The chosen parent folder does not exist.');
        const folderName = input.folderName ?? '';
        const folderError = validateProjectFolderName(folderName);
        if (folderError) throw new Error(folderError);
        targetPath = `${parentPath === '/' ? '' : parentPath}/${folderName}`;
        if (isProtectedMockPath(targetPath)) {
          throw new Error('Choose a project folder inside a user directory rather than a protected system path.');
        }
      } else {
        targetPath = normalizeMockPath(input.targetPath);
        if (!targetPath || !/^(\/|[A-Za-z]:[\\/])/.test(targetPath)) {
          throw new Error('Choose an absolute project folder, such as /Users/<name>/Projects/app.');
        }
        if (isProtectedMockPath(targetPath)) {
          throw new Error('Choose a specific project folder instead of a root, home, or system directory.');
        }
        if (/missing|nope/i.test(targetPath)) throw new Error('No folder exists at this path.');
        const sep = targetPath.lastIndexOf('/');
        parentPath = sep > 0 ? targetPath.slice(0, sep) : '/';
      }
      const runtimeId = input.runtimeId ?? 'extalia-native';
      let connectionId: string | undefined;
      if (runtimeId !== 'hermes') {
        connectionId = input.connectionId || state.connections[0]?.id;
        if (!connectionId) throw new Error('Add a model connection first.');
        if (!state.connections.some(item => item.id === connectionId)) throw new Error('Choose a saved model connection.');
      }
      const permissions = {
        fileWrite: input.permissions?.fileWrite ?? 'ask',
        commands: input.permissions?.commands ?? 'ask',
      } as const;
      const crossWorkspaceAccess = input.crossWorkspaceAccess ?? 'read-only';
      const templateId = input.mode === 'create' ? (input.templateId ?? 'none') : 'none';
      const template = PROJECT_SCAFFOLD_TEMPLATES.find(item => item.id === templateId);
      if (!template) throw new Error('Choose a supported starter template.');
      const gitInit = input.mode === 'create' ? Boolean(input.gitInit) : false;
      const folderBase = targetPath.split(/[\\/]/).pop() || targetPath;
      const workspaceName = input.workspaceName?.trim() || folderBase;
      let attachSession: ProjectProvisionPreview['attachSession'];
      if (input.attachSessionId) {
        const targetSession = session(input.attachSessionId);
        if (targetSession.control !== 'managed' || targetSession.runtime || targetSession.transient) {
          throw new Error('Choose a saved Extalia Native session.');
        }
        if (targetSession.workspaceId !== null) {
          throw new Error('This session is already attached to a workspace.');
        }
        if (targetSession.running || targetSession.pendingApprovalId) {
          throw new Error('Wait for this session to finish before attaching it to a project.');
        }
        attachSession = {
          sessionId: targetSession.id,
          title: targetSession.title || 'New session',
          transfersHistory: (events.get(targetSession.id)?.length ?? 0) > 0,
          permissionMode: targetSession.options?.permissionMode ?? 'workspace',
        };
      }
      const existingWorkspace = state.workspaces.find(item => item.projectLocation === targetPath);
      const lowerPath = targetPath.toLowerCase();
      const hasDirty = lowerPath.includes('dirty');
      const hasProtected = lowerPath.includes('protected');
      const isGitRepo = input.mode === 'open' ? !lowerPath.includes('nogit') : gitInit;
      const branch = isGitRepo ? (hasProtected ? 'main' : input.mode === 'create' ? 'main' : 'feature/work') : undefined;
      const dirty = input.mode === 'open' ? (isGitRepo && hasDirty) : false;
      const dirtyChangeCount = dirty ? 3 : 0;
      const protectedBranch = input.mode === 'open'
        ? Boolean(isGitRepo && (hasProtected || isProtectedBranchName(branch)))
        : hasProtected;
      const gitInspection: ProjectGitInspection = {
        isGitRepo,
        ...(branch ? { branch } : {}),
        dirty,
        dirtyChangeCount,
        protectedBranch,
      };
      const warnings: ProjectProvisionWarning[] = [];
      if (dirty) warnings.push({ code: 'dirty-repository', detail: `${dirtyChangeCount} uncommitted changes in ${targetPath}` });
      if (protectedBranch) warnings.push({ code: 'protected-branch', detail: `Branch ${branch ?? 'main'} is protected` });
      if (existingWorkspace) warnings.push({ code: 'already-registered-workspace', detail: existingWorkspace.name });
      const requiresWarningAcknowledgement = warnings.some(warning => warning.code === 'dirty-repository' || warning.code === 'protected-branch');
      const plannedActions: ProjectPlannedAction[] = [];
      if (input.mode === 'create') {
        plannedActions.push({ kind: 'create-folder', target: targetPath });
        for (const file of template.files) {
          plannedActions.push({ kind: 'write-file', target: `${targetPath}/${file}`, detail: `Template: ${template.id}` });
        }
        if (gitInit) plannedActions.push({ kind: 'git-init', target: targetPath });
      }
      if (!existingWorkspace) {
        plannedActions.push({ kind: 'register-workspace', target: targetPath, detail: workspaceName });
      }
      if (attachSession) {
        plannedActions.push({ kind: 'attach-session', target: attachSession.sessionId, detail: attachSession.title });
      }
      const reviewId = nextId('provision');
      const expiresAt = Date.now() + 10 * 60_000;
      const preview: ProjectProvisionPreview = {
        reviewId,
        expiresAt: new Date(expiresAt).toISOString(),
        mode: input.mode,
        targetPath,
        parentPath,
        workspaceName,
        runtimeId,
        ...(connectionId ? { connectionId } : {}),
        permissions,
        crossWorkspaceAccess,
        templateId,
        gitInit,
        ...(existingWorkspace ? { existingWorkspaceId: existingWorkspace.id } : {}),
        gitInspection,
        plannedActions,
        warnings,
        requiresWarningAcknowledgement,
        ...(attachSession ? { attachSession } : {}),
      };
      projectProvisionReviews.set(reviewId, { preview, expiresAt });
      return structuredClone(preview);
    },
    async applyProjectProvision(input: ProjectProvisionApplyInput): Promise<ProjectProvisionReceipt> {
      await latency();
      const review = projectProvisionReviews.get(input.reviewId);
      if (!review || review.expiresAt <= Date.now()) {
        if (review) projectProvisionReviews.delete(input.reviewId);
        return {
          ok: false,
          partial: false,
          mode: review?.preview.mode ?? 'create',
          targetPath: review?.preview.targetPath ?? '',
          steps: [],
          error: 'This project setup review has expired or was not found. Review the project again.',
        };
      }
      const { preview } = review;
      if (preview.requiresWarningAcknowledgement && !input.acknowledgeWarnings) {
        return {
          ok: false,
          partial: false,
          mode: preview.mode,
          targetPath: preview.targetPath,
          steps: [],
          error: 'Acknowledge the repository warnings before applying this project setup.',
        };
      }
      const steps: ProjectProvisionStepReceipt[] = [];
      let createdWorkspace: Workspace | undefined = preview.existingWorkspaceId
        ? state.workspaces.find(item => item.id === preview.existingWorkspaceId)
        : undefined;
      for (const action of preview.plannedActions) {
        if (action.kind === 'register-workspace') {
          if (!createdWorkspace) {
            createdWorkspace = addWorkspace(preview.workspaceName, preview.targetPath, preview.connectionId ?? '', preview.permissions);
            createdWorkspace.crossWorkspaceAccess = preview.crossWorkspaceAccess;
            if (preview.runtimeId === 'hermes') {
              createdWorkspace.runtimeId = 'hermes';
              createdWorkspace.runtimeProfileId = 'default';
            }
          }
          steps.push({ step: action.kind, status: 'completed', target: action.target, ...(action.detail ? { detail: action.detail } : {}) });
        } else if (action.kind === 'attach-session') {
          const targetSession = state.sessions.find(item => item.id === action.target);
          if (!targetSession || targetSession.workspaceId !== null || targetSession.running || targetSession.pendingApprovalId || !createdWorkspace) {
            steps.push({ step: action.kind, status: 'failed', target: action.target, detail: 'Session state changed before attach.' });
            projectProvisionReviews.delete(input.reviewId);
            return {
              ok: false,
              partial: steps.some(step => step.status === 'completed'),
              mode: preview.mode,
              targetPath: preview.targetPath,
              ...(createdWorkspace ? { workspace: structuredClone(createdWorkspace) } : {}),
              steps,
              error: 'Could not attach the conversation because its state changed. Review again.',
              state: snapshot(),
            };
          }
          const last = events.get(targetSession.id)?.at(-1);
          if (last) {
            targetSession.workspaceFileScopes = [...(targetSession.workspaceFileScopes ?? []), {
              throughEventId: last.id,
              workspaceId: '',
              projectLocation: '',
            }];
          }
          targetSession.workspaceId = createdWorkspace.id;
          delete targetSession.projectLocation;
          grants.delete(targetSession.id);
          steps.push({ step: action.kind, status: 'completed', target: action.target, ...(action.detail ? { detail: action.detail } : {}) });
        } else {
          steps.push({ step: action.kind, status: 'completed', target: action.target, ...(action.detail ? { detail: action.detail } : {}) });
        }
      }
      projectProvisionReviews.delete(input.reviewId);
      return {
        ok: true,
        partial: false,
        mode: preview.mode,
        targetPath: preview.targetPath,
        ...(createdWorkspace ? { workspace: structuredClone(createdWorkspace) } : {}),
        ...(preview.attachSession ? { attachedSessionId: preview.attachSession.sessionId } : {}),
        steps,
        state: snapshot(),
      };
    },
    async deleteWorkspace(id) {
      await latency();
      state.workspaces = state.workspaces.filter(item => item.id !== id);
      state.sessions = state.sessions.filter(item => item.workspaceId !== id);
      workspaceEngineIdentities.delete(id);
      return snapshot();
    },
    async setWorkspaceMissionConnections(workspaceId, connectionIds) {
      const workspace = state.workspaces.find(item => item.id === workspaceId);
      if (!workspace || workspace.runtimeId === 'hermes') throw new Error('Choose an Extalia Native workspace.');
      if (!Array.isArray(connectionIds) || connectionIds.length > 8 || new Set(connectionIds).size !== connectionIds.length
        || connectionIds.some(id => !state.connections.some(connection => connection.id === id))) throw new Error('Choose up to 8 saved connections.');
      workspace.missionConnectionIds = [...connectionIds];
      return snapshot();
    },
    async completeSetup(mode = 'managed') {
      await latency();
      if (mode !== 'managed' && mode !== 'observe') throw new Error('Invalid workflow mode.');
      if (mode === 'managed') {
        const native = state.workspaces.some(item => item.mode !== 'observe' && (item.runtimeId ?? 'extalia-native') === 'extalia-native');
        if (state.workspaces.length && state.workspaces.every(item => item.mode === 'observe') && !state.connections.length) throw new Error('Add a model connection to enable full Extalia.');
        if (native && !state.connections.length) throw new Error('Add a model connection first.');
        if (!state.workspaces.length && !state.connections.length && !options.hermes) throw new Error('Add a model connection or install Hermes Agent first.');
      }
      state.setupComplete = true; state.workflow = mode; return snapshot();
    },
    async setWorkflow(mode) { state.workflow = mode; state.setupComplete = state.setupComplete || mode === 'observe'; return snapshot(); },
    async observeImports() { throw new Error('Live native observation needs the Desktop host or local Bridge. Mock histories cannot be watched.'); },
    async observationSession() { throw new Error('No native transcript is available in this mock host.'); },
    async setObservation() { throw new Error('No native transcript is available in this mock host.'); },
    async setAutoWatch() { throw new Error('Watching new sessions automatically needs the Desktop host or local Bridge.'); },
    async createSession(workspaceId, sessionOptions) {
      await latency();
      const { team, connectionId, clientRequestId, operatingProfileId: _operatingProfileId, ...checked } = normalizeSessionOptions(sessionOptions);
      if (workspaceId === null) {
        const fingerprint = JSON.stringify({ workspaceId: null, connectionId, team: team ?? null, checked });
        if (clientRequestId) {
          const prior = createdRequests.get(clientRequestId);
          if (prior) {
            if (prior.fingerprint !== fingerprint) throw new Error('That request id was already used with different session parameters.');
            return structuredClone(prior.summary);
          }
        }
        const resolvedConnectionId = connectionId ?? (state.connections.length === 1 ? state.connections[0]!.id : undefined);
        if (!resolvedConnectionId) throw new Error(state.connections.length ? 'Choose a model connection for this session.' : 'Add a model connection first.');
        if (!state.connections.some(connection => connection.id === resolvedConnectionId)) throw new Error('Choose a saved model connection.');
        const summary = addSession(null, '', resolvedConnectionId);
        if (Object.keys(checked).length) summary.options = checked;
        if (team) setTeam(summary, withDistinctMemberNames(team, new Set(officeNames().map(name => name.toLowerCase())), summary.id));
        if (clientRequestId) createdRequests.set(clientRequestId, { fingerprint, summary });
        return structuredClone(summary);
      }
      const workspace = state.workspaces.find(item => item.id === workspaceId);
      if (!workspace) throw new Error('This workspace no longer exists.');
      if (workspace.mode === 'observe') throw new Error('Enable the full Extalia workspace before starting a managed session.');
      if (workspace.runtimeId !== 'hermes' && !state.connections.some(connection => connection.id === workspace.providerProfileId)) throw new Error('Choose a model connection for this workspace.');
      const summary = addSession(workspace);
      if (workspace.runtimeId === 'hermes') summary.runtime = { id: 'hermes', profile: workspace.runtimeProfileId || 'default' };
      const savedOptions = { ...(workspace.runtimeId === 'hermes' && workspace.runtimeModel ? { model: workspace.runtimeModel } : {}), ...checked };
      if (Object.keys(savedOptions).length) summary.options = savedOptions;
      operatingProfiles.prepareSession(summary, workspace, checked);
      // v0.0.47: as on a real host, a new session copies the workspace's default team unless given one (or `team: null`).
      const own = initialSessionTeam(workspace.team, team);
      if (own) setTeam(summary, withDistinctMemberNames(own, new Set(officeNames().map(name => name.toLowerCase())), summary.id));
      return structuredClone(summary);
    },
    async setSessionOptions(sessionId, sessionOptions) {
      await latency();
      const summary = session(sessionId);
      if (summary.control !== 'managed') throw new Error('Observed sessions run in their own app; choose the model there.');
      const { team: _team, connectionId: _connectionId, operatingProfileId: _operatingProfileId, clientRequestId: _clientRequestId, ...checked } = normalizeSessionOptions(sessionOptions);
      if (Object.keys(checked).length) summary.options = checked; else delete summary.options;
      return structuredClone(summary);
    },
    // Sample model lists (nothing is contacted); the effort control is offered for every mock workspace.
    async modelChoices(workspaceId, sessionId, connectionId): Promise<ModelChoices> {
      await latency();
      if (workspaceId === null) {
        let resolvedConnectionId: string;
        if (sessionId !== undefined) {
          const selected = state.sessions.find(item => item.id === sessionId && item.workspaceId === null && item.control === 'managed');
          if (!selected || selected.runtime) throw new Error('Choose a managed unassigned Extalia Native session.');
          resolvedConnectionId = selected.connectionId;
        } else if (connectionId) {
          resolvedConnectionId = connectionId;
        } else if (state.connections.length === 1) {
          resolvedConnectionId = state.connections[0]!.id;
        } else {
          throw new Error(state.connections.length ? 'Choose a model connection first.' : 'Add a model connection first.');
        }
        if (!state.connections.some(item => item.id === resolvedConnectionId)) throw new Error('That model connection no longer exists.');
        return modelChoicesForConnection(resolvedConnectionId);
      }
      const workspace = state.workspaces.find(item => item.id === workspaceId);
      if (!workspace) throw new Error('This workspace no longer exists.');
      if (sessionId === undefined) return modelChoicesFor(workspace);
      const selected = state.sessions.find(item => item.id === sessionId && item.workspaceId === workspaceId && item.control === 'managed');
      if (!selected) throw new Error('Choose a managed session in this workspace.');
      const { runtimeId: _runtimeId, runtimeProfileId: _runtimeProfileId, runtimeModel: _runtimeModel, providerProfileId: _providerProfileId, ...common } = workspace;
      return modelChoicesFor(selected.runtime ? { ...common, runtimeId: 'hermes', runtimeProfileId: selected.runtime.profile,
        ...(workspace.runtimeId === 'hermes' && (workspace.runtimeProfileId ?? 'default') === selected.runtime.profile && workspace.runtimeModel ? { runtimeModel: workspace.runtimeModel } : {}) }
        : { ...common, providerProfileId: selected.connectionId });
    },
    async teamModelChoices(workspaceId, connectionId, sessionId): Promise<ModelChoices> {
      await latency();
      if (workspaceId === null) {
        if (sessionId !== undefined) {
          const selected = state.sessions.find(item => item.id === sessionId && item.workspaceId === null && item.control === 'managed');
          if (!selected || selected.runtime) throw new Error('Choose a managed unassigned Extalia Native session.');
        }
        if (!state.connections.some(item => item.id === connectionId)) throw new Error('That model connection no longer exists.');
        return modelChoicesForConnection(connectionId);
      }
      const workspace = state.workspaces.find(item => item.id === workspaceId);
      if (!workspace) throw new Error('This workspace no longer exists.');
      const selected = sessionId === undefined ? undefined : state.sessions.find(item => item.id === sessionId && item.workspaceId === workspaceId && item.control === 'managed');
      if (sessionId !== undefined && !selected) throw new Error('Choose a managed session in this workspace.');
      if (selected ? selected.runtime : workspace.runtimeId === 'hermes') throw new Error('Additional team connections require Extalia Native.');
      if (!state.connections.some(item => item.id === connectionId)) throw new Error('That model connection no longer exists.');
      return modelChoicesFor({ ...workspace, runtimeId: 'extalia-native', providerProfileId: connectionId });
    },
    async getSessionTeam(sessionId) {
      await latency();
      const team = teams.get(session(sessionId).id);
      return team && structuredClone(team);
    },
    async saveWorkspaceTeam(workspaceId, team) {
      await latency();
      const workspace = state.workspaces.find(item => item.id === workspaceId);
      if (!workspace) throw new Error('This workspace no longer exists.');
      const checked = normalizeAgentTeam(team);
      if (checked) workspace.team = { ...checked, updatedAt: iso() }; else delete workspace.team;
      operatingProfiles.savedWorkspaceTeam(workspace, checked);
      workspace.updatedAt = iso();
      storeWorkspaceTeams();
      return snapshot();
    },
    async saveSessionTeam(sessionId, team) {
      await latency();
      const summary = session(sessionId);
      if (summary.control !== 'managed') throw new Error('Observed sessions run in their own app; a subagent team needs a managed session.');
      setTeam(summary, normalizeAgentTeam(team));
      const saved = teams.get(sessionId);
      return saved && structuredClone(saved);
    },
    // A deterministic split (nothing is contacted), like the real host's fallback when the model cannot plan.
    // As on a real host the goal and the models are optional: without models the plan picks from the workspace's.
    async getModelSelectionGuide() { await latency(); return structuredClone(selectionGuide); },
    async saveModelSelectionGuide(input) {
      await latency(); const checked = normalizeModelSelectionGuideInput(input);
      selectionGuide = checked ? { ...checked, updatedAt: new Date().toISOString() } : null;
      return structuredClone(selectionGuide);
    },
    async planTeam(workspaceId, request, sessionId) {
      await latency();
      await sleep(400);
      const checked = normalizeTeamPlanRequest(request);
      if (workspaceId === null) {
        const selected = sessionId === undefined ? undefined : state.sessions.find(item => item.id === sessionId && item.workspaceId === null && item.control === 'managed');
        if (sessionId !== undefined && (!selected || selected.runtime)) throw new Error('Choose a managed unassigned session.');
        const connectionId = selected?.connectionId ?? (state.connections.length === 1 ? state.connections[0]!.id : undefined);
        if (!connectionId) throw new Error(state.connections.length ? 'Choose a model connection before planning a team.' : 'Add a model connection first.');
        const choices = modelChoicesForConnection(connectionId);
        const recentTitles = state.sessions.filter(item => item.workspaceId === null && item.title).map(item => item.title).slice(0, 5);
        const planned = {
          ...checked, context: { workspace: 'Unassigned', recentTitles },
          ...(checked.allowedModels.length ? {} : { candidateModels: pickTeamModels(choices.models, choices.defaultModel ? [choices.defaultModel] : []) }),
        };
        const members = planTeamHeuristic(planned, () => nextId('member'), officeNames());
        const choosing = !checked.allowedModels.length && Boolean(planned.candidateModels?.length);
        return { members, source: 'heuristic', planningBasis: modelPlanningBasis(selectionGuide, 'heuristic'), note: 'A standard split was used: the mock host does not ask a model.', ...(choosing ? { allowedModels: planModelOrder(members) } : {}) };
      }
      const workspace = state.workspaces.find(item => item.id === workspaceId);
      if (!workspace) throw new Error('This workspace no longer exists.');
      const selected = sessionId === undefined ? undefined : state.sessions.find(item => item.id === sessionId && item.workspaceId === workspaceId && item.control === 'managed');
      if (sessionId !== undefined && !selected) throw new Error('Choose a managed session in this workspace.');
      const target = selected ? { ...workspace, runtimeId: selected.runtime ? 'hermes' as const : 'extalia-native' as const, runtimeProfileId: selected.runtime?.profile } : workspace;
      const choices = modelChoicesFor(target);
      if (choices.hermesDelegation && (checked.count > choices.hermesDelegation.maxTeamMembers || (checked.members?.length ?? 0) > choices.hermesDelegation.maxTeamMembers)) throw new Error('This team exceeds the selected Hermes profile budget.');

      const recentTitles = state.sessions.filter(item => item.workspaceId === workspaceId && item.title).map(item => item.title).slice(0, 5);
      const planned = {
        ...checked, context: { workspace: workspace.name, recentTitles },
        ...(choices.runtime === 'hermes' ? { allowedModels: [], candidateModels: [], connections: [], members: checked.members?.map(({ connectionId: _connectionId, ...member }) => ({ ...member, models: [] })) } : checked.allowedModels.length ? {} : { candidateModels: pickTeamModels(choices.models, choices.defaultModel ? [choices.defaultModel] : []) }),
      };
      const members = planTeamHeuristic(planned, () => nextId('member'), officeNames());
      const choosing = !checked.allowedModels.length && Boolean(planned.candidateModels?.length);
      return { members, source: 'heuristic', planningBasis: modelPlanningBasis(selectionGuide, 'heuristic'), note: 'A standard split was used: the mock host does not ask a model.', ...(choosing ? { allowedModels: planModelOrder(members) } : {}) };
    },
    async continueSession(source, workspaceId) {
      await latency();
      const workspace = state.workspaces.find(item => item.id === workspaceId);
      if (!workspace) throw new Error('This workspace no longer exists.');
      if (source.kind !== 'library') throw new Error('No native transcript is available in this mock host.');
      const conversation = await imports.methods.librarySession(source.id);
      const summary = addSession(workspace, conversation.title);
      const own = initialSessionTeam(workspace.team, undefined);
      if (own) setTeam(summary, withDistinctMemberNames(own, new Set(officeNames().map(name => name.toLowerCase())), summary.id));
      summary.continuedFrom = { sourceId: conversation.provenance.sourceId, title: conversation.title };
      const origin = { runtime: conversation.provenance.sourceId, channel: 'import' as const, adapter: 'continuation' };
      for (const message of conversation.messages.filter(item => item.role === 'user' || item.role === 'assistant').slice(-20)) {
        const list = events.get(summary.id)!;
        const event = createEvent({ sessionId: summary.id, source: origin, agentId: origin.runtime, body: message.role === 'user'
          ? { type: 'prompt.submitted', text: message.content, via: 'native' } : { type: 'model.completed', text: message.content } });
        event.seq = list.length + 1;
        list.push(event);
        for (const listener of listeners) listener(event);
      }
      return structuredClone(summary);
    },
    async renameSession(sessionId, title) { await latency(); session(sessionId).title = title.trim(); return snapshot(); },
    async previewSessionMove(sessionId, workspaceId): Promise<SessionMovePreview> {
      await latency();
      const selected = session(sessionId);
      if (selected.control !== 'managed' || selected.runtime || selected.transient) throw new Error('Choose a saved Extalia Native session.');
      if (selected.running || selected.pendingApprovalId) throw new Error('Wait for this session to finish before moving it.');
      const destination = state.workspaces.find(item => item.id === workspaceId);
      if (!destination || destination.mode === 'observe' || destination.runtimeId === 'hermes' || !destination.projectLocation) {
        throw new Error('Choose a managed Extalia Native workspace.');
      }
      const source = selected.workspaceId ? state.workspaces.find(item => item.id === selected.workspaceId) ?? null : null;
      const toViewWorkspace = (workspace: Workspace) => ({
        id: workspace.id,
        name: workspace.name,
        folders: [workspace.projectLocation, ...(workspace.additionalProjectLocations ?? [])].filter((folder): folder is string => Boolean(folder)),
        crossWorkspaceAccess: workspaceCrossAccess(workspace),
        permissions: { ...(workspace.permissions ?? DEFAULT_PERMISSIONS) },
      });
      const reviewId = nextId('review');
      const expiresAt = Date.now() + 10 * 60_000;
      moveReviews.set(reviewId, { sessionId, destinationId: destination.id, sourceId: source?.id ?? null, expiresAt });
      return {
        sessionId,
        reviewId,
        expiresAt: new Date(expiresAt).toISOString(),
        kind: source ? 'move' : 'attach',
        source: source ? toViewWorkspace(source) : null,
        destination: toViewWorkspace(destination),
        accessibleFolders: toViewWorkspace(destination).folders.map(path => ({ workspaceId: destination.id, path, access: 'read-write' as const })),
        transfersHistory: (events.get(sessionId)?.length ?? 0) > 0,
        permissionMode: selected.options?.permissionMode ?? 'workspace',
      };
    },
    async moveSession(sessionId, request) {
      await latency();
      const selected = session(sessionId);
      const review = moveReviews.get(request.reviewId);
      if (!review || review.expiresAt <= Date.now() || review.sessionId !== sessionId || review.destinationId !== request.workspaceId || review.sourceId !== (selected.workspaceId ?? null)) {
        throw new Error('Session or workspace settings changed, or the review expired. Review the destination again.');
      }
      if (selected.running || selected.pendingApprovalId) throw new Error('Wait for this session to finish before moving it.');
      const destination = state.workspaces.find(item => item.id === request.workspaceId);
      if (!destination || destination.mode === 'observe' || destination.runtimeId === 'hermes' || !destination.projectLocation) {
        throw new Error('Choose a managed Extalia Native workspace.');
      }
      const last = events.get(sessionId)?.at(-1);
      if (last) {
        selected.workspaceFileScopes = [...(selected.workspaceFileScopes ?? []), {
          throughEventId: last.id,
          workspaceId: selected.workspaceId ?? '',
          projectLocation: selected.workspaceId ? (selected.projectLocation ?? '') : '',
        }];
      }
      selected.workspaceId = destination.id;
      delete selected.projectLocation;
      moveReviews.delete(request.reviewId);
      grants.delete(sessionId);
      return snapshot();
    },
    async setSessionProjectRoot(sessionId, input) {
      await latency();
      const selected = session(sessionId), workspace = state.workspaces.find(item => item.id === selected.workspaceId);
      if (!workspace || workspace.mode === 'observe' || selected.control !== 'managed' || selected.runtime)
        throw new Error('Choose an Extalia Native session.');
      if (input.workspaceId !== selected.workspaceId) throw new Error('Use session settings to move to another workspace.');
      if (![workspace.projectLocation, ...(workspace.additionalProjectLocations ?? [])].includes(input.projectLocation))
        throw new Error('Choose a registered folder in this workspace.');
      const queue = await mockQueues.promptQueueStatus!(sessionId);
      if (selected.running || selected.pendingApprovalId || queue.items.some(item => item.state !== 'sent'))
        throw new Error('Finish the current task and pending prompts before changing its working folder.');
      const last = events.get(sessionId)?.at(-1), previous = selected.projectLocation ?? workspace.projectLocation;
      if (last && previous && previous !== input.projectLocation && selected.workspaceFileScopes?.at(-1)?.throughEventId !== last.id)
        selected.workspaceFileScopes = [...(selected.workspaceFileScopes ?? []), { throughEventId: last.id, workspaceId: selected.workspaceId, projectLocation: previous }];
      selected.projectLocation = input.projectLocation;
      return snapshot();
    },
    async deleteSession(sessionId) {
      await latency();
      const run = runs.get(sessionId);
      if (run) run.cancelled = true;
      for (const request of pending.values()) if (request.sessionId === sessionId) request.resolve(CANCELLED);
      state.sessions = state.sessions.filter(item => item.id !== sessionId);
      events.delete(sessionId);
      teams.delete(sessionId);
      return snapshot();
    },
    async sessionEvents(sessionId) { await latency(); return structuredClone(events.get(sessionId) ?? []); },
    async planNativeMission(sessionId, request) { await latency(); await sleep(600); return { ...missionHost.plan(sessionId, request), planningBasis: modelPlanningBasis(selectionGuide, 'heuristic') }; },
    async startNativeMission(sessionId, request) { await latency(); return missionHost.start(sessionId, request); },
    async cancelNativeMission(sessionId, missionId) {
      await latency();
      if (typeof sessionId !== 'string' || typeof missionId !== 'string') throw new Error('This native mission has changed or already finished. Refresh its status before cancelling.');
      missionHost.cancel(sessionId, missionId);
    },
    async nativeMissionRun(sessionId, missionId) {
      await latency();
      return resolveMissionRun(sessionId, missionId);
    },
    async listNativeMissions(sessionId) {
      await latency();
      const base = missionHost.list(sessionId);
      const byId = new Map(base.map(item => [item.id, item]));
      for (const override of missionAuthorityRuns.values()) {
        if (override.sessionId === sessionId) byId.set(override.id, structuredClone(override));
      }
      return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async listWorktrees() { await latency(); return worktreeHost.list(); },
    async worktreeStatus(worktreeId) { await latency(); return worktreeHost.status(worktreeId); },
    async worktreeDiff(worktreeId) { await latency(); return worktreeHost.diff(worktreeId); },
    async worktreeOrphans() { await latency(); return worktreeHost.orphans(); },
    async removeWorktree(worktreeId, confirm) { await latency(); worktreeHost.remove(worktreeId, confirm); },
    async proposeIntegration(worktreeId, request) { await latency(); await sleep(700); return worktreeHost.propose(worktreeId, request); },
    async integrationProposals() { await latency(); return worktreeHost.proposals(); },
    async applyIntegration(proposalId, approval) { await latency(); return worktreeHost.apply(proposalId, approval); },
    async uploadAttachment(sessionId, file) {
      await latency();
      session(sessionId);
      const { kind, mimeType } = classifyAttachment(file.name, file.mimeType);
      const size = Math.floor(file.data.length * 3 / 4);
      const name = sanitizeAttachmentName(file.name);
      if (size > attachmentLimit(kind)) throw new Error(`${name} is larger than ${Math.round(attachmentLimit(kind) / (1024 * 1024))} MB.`);
      const info: PromptAttachment = { id: nextId('attachment'), name, mimeType, size, kind };
      mockAttachments.set(info.id, { sessionId, info });
      return structuredClone(info);
    },
    async removeAttachment(sessionId, attachmentId) {
      await latency();
      if (mockAttachments.get(attachmentId)?.sessionId === sessionId) mockAttachments.delete(attachmentId);
    },
    async attachmentPreview(_sessionId, ref) {
      await latency();
      const index = MOCK_IMAGE_REFS.indexOf(ref);
      return index < 0 ? undefined : mockScreenshot(index);
    },
    async sendPrompt(sessionId, text, promptOptions) {
      await latency();
      if (normalizePromptLearnSkill(promptOptions) || /^\/learn-skill(?:\s|$)/.test(text.trim())) throw new Error('Skill learning requires the native skill registry; it is not available in this preview.');
      const summary = session(sessionId);
      if (summary.running) throw new Error('The agent is still working on the previous prompt.');
      const ids = promptOptions?.attachmentIds ?? [];
      if (ids.length > 10) throw new Error('Up to 10 files per message.');
      const attached = ids.map(id => {
        const entry = mockAttachments.get(id);
        if (!entry || entry.sessionId !== sessionId) throw new Error('This attachment is no longer available. Attach the file again.');
        return entry.info;
      });
      for (const id of ids) mockAttachments.delete(id);
      // A team written into the prompt becomes the session's team before the turn, as on a real host.
      const fromPrompt = applyPromptTeam(summary, text);
      startTurn(summary, text, undefined, attached.map(info => ({ name: info.name, kind: info.kind, size: info.size })));
      if (fromPrompt) for (const member of teams.get(sessionId)?.members ?? []) emit(sessionId, { type: 'subagent.spawned', subagentId: member.id, role: member.role, label: member.name });
    },
    async listApprovals(sessionId?: string): Promise<ExactApprovalView[]> {
      await latency();
      const filter = normalizeApprovalSessionFilter(sessionId);
      const rows = [...mockApprovals.values()]
        .filter(item => !filter || item.sessionId === filter)
        .sort((a, b) => b.issuedAt - a.issuedAt);
      return structuredClone(rows);
    },
    async resolveApproval(sessionId, approvalId, decision) {
      await latency();
      const request = pending.get(approvalId);
      if (!request || request.sessionId !== sessionId) throw new Error('This approval is no longer pending.');
      const record = mockApprovals.get(approvalId);
      if (record && record.sessionId === sessionId) {
        mockApprovals.set(approvalId, {
          ...record,
          state: decision === 'reject' ? 'rejected' : 'granted',
          decision,
          resolvedAt: Date.now(),
        });
      }
      request.resolve(decision);
    },
    async revokeApproval(sessionId, approvalId) {
      await latency();
      const record = mockApprovals.get(approvalId);
      if (record && record.sessionId === sessionId && (record.state === 'pending' || record.state === 'granted')) {
        mockApprovals.set(approvalId, {
          ...record,
          state: 'revoked',
          revokedAt: Date.now(),
          revokeReason: 'revoked by user',
        });
      }
      const request = pending.get(approvalId);
      if (request && request.sessionId === sessionId) {
        pending.delete(approvalId);
        request.resolve(CANCELLED);
      }
    },
    async commandSandboxStatus(): Promise<CommandSandboxStatus> {
      await latency();
      const supported = mockCommandsEnabled;
      return {
        supported,
        kind: supported ? 'macos-seatbelt' : 'none',
        platform: 'darwin',
        networkAccess: 'denied',
        ...(supported ? { verifiedAt: new Date().toISOString() } : { reason: 'Terminal commands are turned off in Execution safety.' }),
      };
    },
    async setCommandsEnabled(enabled): Promise<HostState> {
      await latency();
      if (typeof enabled !== 'boolean') throw new Error('Choose whether terminal commands are on or off.');
      mockCommandsEnabled = enabled;
      return snapshot();
    },
    async listWorkerLeases(): Promise<WorkerLeaseView[]> {
      await latency();
      return structuredClone(mockWorkerLeases);
    },
    async reconcileWorkerLease(leaseId: string, action: WorkerLeaseReconcileAction): Promise<WorkerLeaseView> {
      await latency();
      const id = normalizeWorkerLeaseId(leaseId);
      const normalizedAction = normalizeWorkerLeaseReconcileAction(action);
      const index = mockWorkerLeases.findIndex(item => item.leaseId === id);
      if (index < 0) throw new Error('Worker lease not found.');
      const current = mockWorkerLeases[index]!;
      if (current.status !== 'quarantined') throw new Error('Only quarantined worker leases can be reconciled.');
      if (normalizedAction === 'acknowledge') {
        const updated: WorkerLeaseView = {
          ...current,
          status: 'settled',
          settlement: current.settlement ?? 'unknown',
          settledAt: new Date().toISOString(),
        };
        mockWorkerLeases[index] = updated;
        return structuredClone(updated);
      }
      return structuredClone(current);
    },
    async cancel(sessionId) {
      await latency();
      if (missionHost.cancel(sessionId)) return;
      const run = runs.get(sessionId);
      if (!run || run.cancelled) return;
      run.cancelled = true;
      emit(sessionId, { type: 'user.intervention', action: 'cancel' });
      for (const request of pending.values()) if (request.sessionId === sessionId) request.resolve(CANCELLED);
    },
    // Hermes Agent is reported as installed only with `?hermes`; nothing real is started.
    async runtimes() {
      return [{ id: 'extalia-native', available: true, profiles: [] }, { id: 'hermes', available: Boolean(options.hermes), profiles: options.hermes ? ['default', 'work'] : [] }];
    },
    // A local router stand-in, so the Hermes model list can be tried without Hermes.
    async hermesModels(profile) {
      await latency();
      return { profile, defaultModel: MOCK_HERMES_DEFAULT_MODEL, provider: 'custom', endpoint: 'localhost:20128', source: 'endpoint' as const, models: [...MOCK_HERMES_MODELS] };
    },
    async agentAppConnections(): Promise<AgentAppConnection[]> {
      await latency();
      return (['codex', 'claude', 'gemini', 'antigravity', 'hermes'] as const).map(id => {
        const entry = appConnections[id];
        const lastEventAt = lastHookEvents[id] ?? entry.lastEventAt;
        return structuredClone({
          ...entry,
          port: hookPort,
          ...(lastEventAt ? { lastEventAt } : {}),
        });
      });
    },
    async planAgentAppConnect(app, connectOptions?: AgentAppConnectOptions): Promise<AgentAppConnectPlan> {
      await latency();
      const entry = appConnections[app];
      const port = connectOptions?.port ?? hookPort;
      const backupRoot = `${state.storage.dataDirectory}/backups/${app}`;
      const forwarderPath = `${state.storage.dataDirectory}/hooks/forward.mjs`;
      if (!entry.supported) {
        return {
          app,
          supported: false,
          installed: entry.installed,
          ...(entry.version ? { version: entry.version } : {}),
          ...(entry.versionVerified !== undefined ? { versionVerified: entry.versionVerified } : {}),
          ...(entry.configPath ? { configPath: entry.configPath } : {}),
          changes: false,
          diff: '',
          events: [],
          needsTrust: false,
          warnings: [...entry.warnings],
          backupRoot,
          forwarderPath,
          port,
          restartHint: '',
        };
      }
      const changes = !entry.connected || Boolean(connectOptions?.rotate) || port !== entry.port;
      const diff = changes
        ? [
            `--- a${entry.configPath}`,
            `+++ b${entry.configPath}`,
            '@@ -1,1 +1,7 @@',
            ' {',
            `+  // extalia:managed (${entry.events.join(', ')})`,
            `+  "url": "http://127.0.0.1:${port}/api/hooks/${app}",`,
            '+  "token": "extalia_hook_••••••••"',
            ' }',
          ].join('\n')
        : '';
      const needsTrust = app === 'codex' && (!entry.connected || entry.trust.status !== 'trusted');
      const restartHint = app === 'codex'
        ? 'Restart Codex so it loads the new hooks. In Codex, open /hooks and approve the Extalia hooks.'
        : app === 'gemini'
          ? 'Restart Gemini CLI so it loads the new hooks.'
          : app === 'antigravity'
            ? 'Restart Antigravity (or start a new conversation) so it loads the new hooks.'
            : app === 'hermes'
              ? 'Restart running Hermes sessions so they load the outbound webhook configuration.'
              : 'Restart Claude Code so it loads the new hooks.';
      return {
        app,
        supported: true,
        installed: entry.installed,
        ...(entry.version ? { version: entry.version } : {}),
        ...(entry.versionVerified !== undefined ? { versionVerified: entry.versionVerified } : {}),
        ...(entry.configPath ? { configPath: entry.configPath } : {}),
        changes,
        diff,
        events: [...entry.events],
        needsTrust,
        ...(app === 'codex' ? { trustHint: 'In Codex, open /hooks and approve the Extalia hooks.' } : {}),
        warnings: [...entry.warnings],
        backupRoot,
        forwarderPath,
        port,
        restartHint,
      };
    },
    async applyAgentAppConnect(app, connectOptions?: AgentAppConnectOptions): Promise<AgentAppConnectResult> {
      await latency();
      const entry = appConnections[app];
      if (!entry.supported) throw new Error(`${entry.label} hook connection is not supported yet.`);
      if (connectOptions?.port) hookPort = connectOptions.port;
      const changed = !entry.connected || Boolean(connectOptions?.rotate) || entry.port !== hookPort;
      entry.connected = true;
      entry.state = 'connected';
      entry.port = hookPort;
      if (app === 'codex') {
        entry.trust = connectOptions?.trust
          ? { status: 'trusted', trusted: entry.events.length, total: entry.events.length }
          : { status: 'untrusted', trusted: 0, total: entry.events.length };
      } else {
        entry.trust = { status: 'not-applicable', trusted: 0, total: 0 };
      }
      const eventTime = iso();
      lastHookEvents[app] = eventTime;
      entry.lastEventAt = eventTime;
      const restartHint = app === 'codex'
        ? 'Restart Codex so it loads the new hooks. In Codex, open /hooks and approve the Extalia hooks.'
        : app === 'gemini'
          ? 'Restart Gemini CLI so it loads the new hooks.'
          : app === 'antigravity'
            ? 'Restart Antigravity (or start a new conversation) so it loads the new hooks.'
            : app === 'hermes'
              ? 'Restart running Hermes sessions so they load the outbound webhook configuration.'
              : 'Restart Claude Code so it loads the new hooks.';
      return {
        app,
        changed,
        configPath: entry.configPath ?? `/Users/you/.${app}/settings.json`,
        ...(changed ? { backupPath: `${state.storage.dataDirectory}/backups/${app}/backup-${++counter}` } : {}),
        undoCommand: `npx -y extalia-vo@latest disconnect ${app}`,
        trust: structuredClone(entry.trust),
        test: { ok: true, status: 'delivered', message: 'Synthetic hook event delivered to the running host.' },
        restartHint,
        warnings: [...entry.warnings],
      };
    },
    async disconnectAgentApp(app): Promise<AgentAppDisconnectResult> {
      await latency();
      const entry = appConnections[app];
      const changed = entry.connected || entry.state !== 'not-connected';
      const removed = changed ? entry.events.length : 0;
      entry.connected = false;
      entry.state = 'not-connected';
      entry.trust = app === 'codex'
        ? { status: 'unknown', trusted: 0, total: 0 }
        : { status: 'not-applicable', trusted: 0, total: 0 };
      delete entry.lastEventAt;
      lastHookEvents[app] = undefined;
      return {
        app,
        changed,
        ...(entry.configPath ? { configPath: entry.configPath } : {}),
        restoredExactly: changed,
        removed,
        warnings: [],
      };
    },
    async testAgentAppConnection(app): Promise<AgentAppTestResult> {
      await latency();
      const entry = appConnections[app];
      if (!entry.supported) {
        return { ok: false, status: 'skipped', message: `${entry.label} hooks are not supported yet.` };
      }
      const eventTime = iso();
      lastHookEvents[app] = eventTime;
      entry.lastEventAt = eventTime;
      return { ok: true, status: 'delivered', message: 'Synthetic hook event delivered to the running host.' };
    },
    async recoverAgentAppConnection(action): Promise<AgentAppRecoveryReport> {
      await latency();
      return { action, restored: [], resolved: false };
    },
    async hookIngest(): Promise<HookIngestStatus> {
      await latency();
      return {
        port: hookPort,
        tokenPath: `${state.storage.dataDirectory}/hooks/token`,
        lastEvents: { ...lastHookEvents },
        labelsOnly: hookLabelsOnly,
        ...(hermesDashboardUrl ? { hermesDashboardUrl } : {}),
        ignoreFolders: [...ignoreFolders], defaultIgnoreFolders: [...defaultIgnoreFolders],
      };
    },
    async setHookPrivacy(privacyOptions) {
      await latency();
      if (privacyOptions.labelsOnly !== undefined) hookLabelsOnly = Boolean(privacyOptions.labelsOnly);
      if (privacyOptions.hermesDashboardUrl !== undefined) {
        const trimmed = privacyOptions.hermesDashboardUrl?.trim() ?? '';
        hermesDashboardUrl = trimmed || undefined;
      }
      if (privacyOptions.ignoreFolders !== undefined) {
        if (privacyOptions.ignoreFolders === null) ignoreFolders = [...defaultIgnoreFolders];
        else {
          const next = privacyOptions.ignoreFolders.map(folder => folder.trim().replace(/(.)[\\/]+$/, '$1')).filter(Boolean);
          if (next.length > 50 || next.some(folder => !(folder === '~' || /^~[\\/]/.test(folder) || /^(?:\/|[A-Za-z]:[\\/])/.test(folder)))) throw new Error('Enter a full folder path or one starting with ~/.');
          ignoreFolders = [...new Set(next)];
        }
      }
      return {
        port: hookPort,
        tokenPath: `${state.storage.dataDirectory}/hooks/token`,
        lastEvents: { ...lastHookEvents },
        labelsOnly: hookLabelsOnly,
        ...(hermesDashboardUrl ? { hermesDashboardUrl } : {}),
        ignoreFolders: [...ignoreFolders], defaultIgnoreFolders: [...defaultIgnoreFolders],
      };
    },
    ...imports.methods,
    ...createMockAppearances(() => new Set(state.sessions.map(item => item.id)), latency),
    ...createMockWorkspaceInspection(id => { if (!state.workspaces.some(item => item.id === id)) throw new Error('That workspace no longer exists.'); }, latency),
    ...createMockWorkspaceSkills(id => { if (!state.workspaces.some(item => item.id === id)) throw new Error('That workspace no longer exists.'); }, latency),
    ...createMockSkillRegistry(options.skills ?? 'registry', latency),
    ...createMockBuiltinSkills(latency),
    ...(mockKnowledge ? { ...mockKnowledge, ...mockKnowledgeSettings, ...mockVaultProfiles, ...mockWorkspaceKnowledge } : {}),
    async listSchedules() {
      await latency();
      return scheduleCatalog();
    },
    async saveSchedule(raw: SaveGeneralScheduleInput) {
      await latency();
      const input = normalizeSaveGeneralSchedule(raw);
      const workspace = state.workspaces.find(item => item.id === input.workspaceId);
      if (!workspace || workspace.mode === 'observe') throw new Error('Choose a managed workspace for this schedule.');
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const index = input.id ? mockSchedules.findIndex(item => item.id === input.id) : -1;
      const previous = index >= 0 ? mockSchedules[index] : undefined;
      if (input.id && (!previous || previous.revision !== input.expectedRevision)) {
        throw new Error('This schedule changed. Refresh before saving.');
      }
      const enabled = input.enabled ?? previous?.enabled ?? true;
      if (enabled && input.trigger.kind === 'once' && Date.parse(input.trigger.runAt) <= nowMs) {
        throw new Error('Choose a future date and time for a one-off schedule.');
      }
      const nextRunAt = enabled ? nextScheduleRunAt(input.trigger, nowMs) : undefined;
      const saved: GeneralSchedule = {
        id: previous?.id ?? nextId('sch'),
        revision: (previous?.revision ?? 0) + 1,
        workspaceId: input.workspaceId,
        name: input.name,
        prompt: input.prompt,
        enabled,
        trigger: input.trigger,
        sessionTarget: input.sessionTarget,
        ...(previous?.boundSessionId ? { boundSessionId: previous.boundSessionId } : {}),
        assignment: input.assignment ?? { teamMode: 'workspace' },
        missedPolicy: input.missedPolicy ?? 'run-once',
        state: enabled && nextRunAt ? 'scheduled' : 'paused',
        ...(nextRunAt ? { nextRunAt } : {}),
        ...(previous?.lastRunAt ? { lastRunAt: previous.lastRunAt } : {}),
        ...(previous?.lastOutcome ? { lastOutcome: previous.lastOutcome } : {}),
        ...(previous?.lastSessionId ? { lastSessionId: previous.lastSessionId } : {}),
        runCount: previous?.runCount ?? 0,
        ...(previous?.completedRunCount !== undefined ? { completedRunCount: previous.completedRunCount } : {}),
        createdAt: previous?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      if (previous) mockSchedules[index] = saved;
      else mockSchedules.push(saved);
      scheduleCatalogSeq++;
      return scheduleCatalog();
    },
    async setScheduleEnabled(id: string, enabled: boolean, expectedRevision?: number) {
      await latency();
      const index = mockSchedules.findIndex(item => item.id === id);
      const previous = index >= 0 ? mockSchedules[index] : undefined;
      if (!previous || (expectedRevision !== undefined && previous.revision !== expectedRevision)) {
        throw new Error('This schedule changed. Refresh before updating.');
      }
      const nowMs = Date.now();
      const nextRunAt = enabled ? nextScheduleRunAt(previous.trigger, nowMs) : undefined;
      mockSchedules[index] = {
        ...previous,
        revision: previous.revision + 1,
        enabled,
        state: enabled && nextRunAt ? 'scheduled' : 'paused',
        ...(nextRunAt ? { nextRunAt } : {}),
        updatedAt: new Date(nowMs).toISOString(),
      };
      if (!nextRunAt) delete mockSchedules[index]!.nextRunAt;
      scheduleCatalogSeq++;
      return scheduleCatalog();
    },
    async runScheduleNow(id: string, expectedRevision?: number) {
      await latency();
      const index = mockSchedules.findIndex(item => item.id === id);
      const previous = index >= 0 ? mockSchedules[index] : undefined;
      if (!previous || (expectedRevision !== undefined && previous.revision !== expectedRevision)) {
        throw new Error('This schedule changed. Refresh before running it.');
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const targetSessionId =
        previous.sessionTarget.mode === 'existing'
          ? previous.sessionTarget.sessionId
          : previous.boundSessionId ?? state.sessions.find(item => item.workspaceId === previous.workspaceId && item.control === 'managed')?.id;
      const runId = nextId('run');
      const run: ScheduleRunV1 = {
        id: runId,
        revision: 1,
        scheduleId: previous.id,
        scheduleRevision: previous.revision,
        occurrenceKey: `manual:${previous.id}:${runId}`,
        occurrenceKind: 'manual',
        scheduledFor: nowIso,
        requestedAt: nowIso,
        workspaceId: previous.workspaceId,
        runtimeId: 'extalia-native',
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        correlationId: nextId('corr'),
        turnId: nextId('turn'),
        state: 'completed',
        admittedAt: nowIso,
        settledAt: nowIso,
        verification: 'not-checked',
        terminalEvidenceRef: `event:${nextId('ev')}`,
        attemptCount: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      mockScheduleRuns.unshift(run);
      const oneOff = previous.trigger.kind === 'once';
      const nextRunAt = !oneOff && previous.enabled ? nextScheduleRunAt(previous.trigger, nowMs) : undefined;
      mockSchedules[index] = {
        ...previous,
        revision: previous.revision + 1,
        enabled: oneOff ? false : previous.enabled,
        state: oneOff ? 'completed' : nextRunAt ? 'scheduled' : 'paused',
        ...(nextRunAt ? { nextRunAt } : {}),
        lastRunAt: nowIso,
        lastOutcome: 'succeeded',
        ...(targetSessionId ? { lastSessionId: targetSessionId } : {}),
        runCount: previous.runCount + 1,
        completedRunCount: (previous.completedRunCount ?? 0) + 1,
        updatedAt: nowIso,
      };
      if (!nextRunAt) delete mockSchedules[index]!.nextRunAt;
      scheduleCatalogSeq++;
      return scheduleCatalog();
    },
    async deleteSchedule(id: string, expectedRevision?: number) {
      await latency();
      const index = mockSchedules.findIndex(item => item.id === id);
      const previous = index >= 0 ? mockSchedules[index] : undefined;
      if (!previous || (expectedRevision !== undefined && previous.revision !== expectedRevision)) {
        throw new Error('This schedule changed. Refresh before deleting.');
      }
      mockSchedules.splice(index, 1);
      scheduleCatalogSeq++;
      return scheduleCatalog();
    },
    async listScheduleRuns(rawFilter: ScheduleRunFilter): Promise<ScheduleRunPage> {
      await latency();
      const filter = normalizeScheduleRunFilter(rawFilter);
      const filtered = mockScheduleRuns
        .filter(run => run.workspaceId === filter.workspaceId)
        .filter(run => (filter.scheduleId ? run.scheduleId === filter.scheduleId : true))
        .filter(run => (filter.state ? run.state === filter.state : true))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      const limit = filter.limit ?? 50;
      const startIndex = filter.cursor ? Math.max(0, filtered.findIndex(item => item.id === filter.cursor) + 1) : 0;
      const slice = filtered.slice(startIndex, startIndex + limit);
      const hasMore = startIndex + limit < filtered.length;
      const last = slice.at(-1);
      return {
        runs: structuredClone(slice),
        total: filtered.length,
        ...(hasMore && last ? { nextCursor: last.id } : {}),
      };
    },
    async scheduleRunDetail(runId: string): Promise<ScheduleRunDetail> {
      await latency();
      const found = mockScheduleRuns.find(item => item.id === runId);
      if (!found) throw new Error('Schedule run not found.');
      return scheduleDetailFor(found);
    },
    async previewScheduleNextRuns(trigger: ScheduleTrigger, count = 5): Promise<NextRunPreview> {
      await latency();
      return computeSchedulePreview(trigger, count, Date.now(), scheduleTimeZone);
    },
    async reviewUnknownScheduleRun(runId: string, expectedRevision: number, rawDecision: ScheduleReviewDecision): Promise<ScheduleRunDetail> {
      await latency();
      const decision = normalizeScheduleReviewDecision(rawDecision);
      const index = mockScheduleRuns.findIndex(item => item.id === runId);
      const existing = index >= 0 ? mockScheduleRuns[index] : undefined;
      if (!existing) throw new Error('Schedule run not found.');
      if (existing.revision !== expectedRevision) throw new Error('This schedule run changed. Refresh before reviewing.');
      if (existing.state !== 'unknown') throw new Error(`Only runs in unknown state can be reviewed (current state: "${existing.state}").`);
      const nowIso = iso();
      const updated: ScheduleRunV1 = {
        ...existing,
        revision: existing.revision + 1,
        reviewDecision: decision.action,
        reviewedAt: nowIso,
        ...(decision.note ? { reviewNote: decision.note } : {}),
        updatedAt: nowIso,
      };
      if (!decision.note) delete updated.reviewNote;
      mockScheduleRuns[index] = updated;
      scheduleCatalogSeq++;
      return scheduleDetailFor(updated);
    },
    async gatewayOverview(): Promise<GatewayOverview> {
      await latency();
      return gatewaySnapshot();
    },
    async gatewayServiceStatus(): Promise<GatewayServiceRuntimeView> {
      await latency();
      const enabledCount = gatewayConnectors.filter(item => item.status === 'connected' || item.status === 'degraded').length;
      const connectedCount = gatewayConnectors.filter(item => item.liveState?.state === 'connected').length;
      return {
        hostKind: 'bridge',
        supported: true,
        canManageFromUi: true,
        platform: 'darwin',
        manager: 'launchd',
        serviceId: 'io.extalia.bridge',
        installed: mockServiceState.installed,
        ...(mockServiceState.installed ? { serviceMode: mockServiceState.mode } : {}),
        osServiceState: mockServiceState.installed ? 'running' : 'not-installed',
        autoStartGatewaysOnLaunch: true,
        connectedCount,
        enabledCount,
        dataDirectory: '/Users/<name>/.extalia-vo',
        installBridgeCommand: 'extalia service install',
        installGatewayOnlyCommand: 'extalia service install --gateway-only',
        standaloneGatewayCommand: 'extalia gateway start',
        uninstallCommand: 'extalia service uninstall',
        warnings: [],
      };
    },
    async previewGatewayServiceInstall(mode: GatewayServiceMode): Promise<GatewayServiceActionPreview> {
      await latency();
      const targetPath = '/Users/<name>/Library/LaunchAgents/io.extalia.bridge.plist';
      const argsText = mode === 'gateway-only' ? 'gateway start' : 'start --no-open --host 127.0.0.1 --port 4310';
      return {
        action: 'install',
        supported: true,
        mode,
        platform: 'darwin',
        manager: 'launchd',
        serviceId: 'io.extalia.bridge',
        targetPath,
        backupPath: '/Users/<name>/.extalia-vo/service/backups/io.extalia.bridge.plist',
        diff: `--- /dev/null\n+++ ${targetPath}\n+<string>${argsText}</string>`,
        changes: true,
        refusedUnmanaged: false,
        commands: [`launchctl bootstrap gui/501 ${targetPath}`],
        undoCommand: 'extalia service uninstall',
        warnings: ['OS sleep or hibernation pauses background gateways.'],
      };
    },
    async applyGatewayServiceInstall(
      mode: GatewayServiceMode,
      confirm: GatewayServiceActionConfirm,
    ): Promise<GatewayServiceRuntimeView> {
      await latency();
      if (!confirm?.approved || !confirm.expectedTargetPath) {
        throw new Error('Explicit approval and expectedTargetPath are required.');
      }
      mockServiceState.installed = true;
      mockServiceState.mode = mode;
      pushGatewayAudit('operator', 'service.install', 'io.extalia.bridge', 'ok', `mode=${mode}`);
      return await this.gatewayServiceStatus!();
    },
    async previewGatewayServiceUninstall(): Promise<GatewayServiceActionPreview> {
      await latency();
      const targetPath = '/Users/<name>/Library/LaunchAgents/io.extalia.bridge.plist';
      return {
        action: 'uninstall',
        supported: true,
        platform: 'darwin',
        manager: 'launchd',
        serviceId: 'io.extalia.bridge',
        targetPath,
        diff: mockServiceState.installed ? `--- ${targetPath}\n+++ /dev/null\n-<string>io.extalia.bridge</string>` : '',
        changes: mockServiceState.installed,
        refusedUnmanaged: false,
        commands: ['launchctl bootout gui/501/io.extalia.bridge'],
        preservedDataNote: 'User workspaces, sessions, schedules, and backups under /Users/<name>/.extalia-vo will be preserved.',
        warnings: [],
      };
    },
    async applyGatewayServiceUninstall(
      confirm: GatewayServiceActionConfirm,
    ): Promise<GatewayServiceRuntimeView> {
      await latency();
      if (!confirm?.approved || !confirm.expectedTargetPath) {
        throw new Error('Explicit approval and expectedTargetPath are required.');
      }
      mockServiceState.installed = false;
      pushGatewayAudit('operator', 'service.uninstall', 'io.extalia.bridge', 'ok');
      return await this.gatewayServiceStatus!();
    },
    async gatewayDiagnostics(): Promise<GatewayDiagnosticsView> {
      await latency();
      const observedAt = iso();
      const whatsappConnectors = gatewayConnectors.filter(item => item.provider === 'whatsapp');
      const enabledWhatsapp = whatsappConnectors.filter(
        item => item.status === 'connected' || item.status === 'degraded',
      ).length;
      return {
        observedAt,
        watchdog: {
          state: 'healthy',
          checkedAt: observedAt,
          leaseAgeMs: 12,
          heartbeatAt: observedAt,
          probeOk: true,
          reason: 'Host lease is fresh and healthy.',
        },
        conformance: {
          sdkVersion: GATEWAY_ADAPTER_SDK_VERSION,
          provider: 'webhook-relay',
          passed: true,
          checks: [
            {
              id: 'sdk-version-and-capabilities',
              passed: true,
              detail: `SDK ${GATEWAY_ADAPTER_SDK_VERSION} and capabilities validated for provider "webhook-relay".`,
            },
            {
              id: 'inbound-signature-fail-closed',
              passed: true,
              detail: 'Valid request accepted; tampered and unsigned requests rejected fail-closed.',
            },
            {
              id: 'outbound-sanitization-and-redaction',
              passed: true,
              detail: 'Outbound payload redacted synthetic bearer token before transmission.',
            },
            {
              id: 'receipt-truthfulness',
              passed: true,
              detail: 'Accepted outbound returned non-empty remoteMessageId.',
            },
            {
              id: 'rate-limit-handling',
              passed: true,
              detail: 'HTTP 429 mapped truthfully to rate-limited.',
            },
            {
              id: 'ambiguous-timeout-isolation',
              passed: true,
              detail: 'Transport timeout isolated to ambiguous-timeout without throwing or claiming delivery.',
            },
          ],
          ranAt: observedAt,
        },
        whatsappPosture: {
          configuredConnectors: whatsappConnectors.length,
          enabledConnectors: enabledWhatsapp,
          failClosed: true,
          allowedSignalCount: 4,
          serviceWindowHours: 24,
        },
      };
    },
    async saveGatewayConnector(input: GatewayConnectorSaveInput, secret?: string): Promise<GatewayOverview> {
      await latency();
      const provider = input.provider.trim();
      const providerAccountId = input.providerAccountId.trim();
      const secretRef = input.secretRef.trim();
      if (!/^[a-z][a-z0-9-]{1,31}$/.test(provider)) throw new Error('Invalid gateway provider.');
      if (!providerAccountId) throw new Error('Provider account ID is required.');
      if (!secretRef) throw new Error('Opaque secretRef is required.');
      if (looksLikeRawGatewaySecret(secretRef)) {
        throw new Error('Provide an opaque secretRef (such as keychain:...), never a raw bot token, API key, or webhook URL.');
      }
      const nowIso = iso();
      const existingIndex = input.id ? gatewayConnectors.findIndex(item => item.id === input.id) : -1;
      const existing = existingIndex >= 0 ? gatewayConnectors[existingIndex] : undefined;
      const id = existing?.id ?? nextId(`gw-${provider}`);
      const status = input.status ?? existing?.status ?? 'connected';
      const hasSecret = Boolean(secret?.trim()) || Boolean(existing?.credentialStored);
      const autoConnectChannels = input.autoConnectChannels ?? existing?.autoConnectChannels;
      const autoConnectWorkspaceId = input.autoConnectWorkspaceId === undefined
        ? existing?.autoConnectWorkspaceId : input.autoConnectWorkspaceId ?? undefined;
      if (autoConnectWorkspaceId !== undefined && !state.workspaces.some(item => item.id === autoConnectWorkspaceId)) {
        throw new Error('Choose a saved workspace for auto-connected channels.');
      }
      const saved: GatewayConnectorView = {
        id,
        provider,
        providerAccountId,
        secretRef,
        status,
        policyVersion: (existing?.policyVersion ?? 0) + 1,
        capabilityRevision: existing?.capabilityRevision ?? 1,
        ...(existing?.capabilities ? { capabilities: existing.capabilities } : {}),
        ...(autoConnectChannels !== undefined ? { autoConnectChannels } : {}),
        ...(autoConnectWorkspaceId ? { autoConnectWorkspaceId } : {}),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
        health: makeConnectorHealth(id, provider, status, nowIso),
        credentialStored: hasSecret,
        ...(provider === 'discord' || provider === 'telegram' || provider === 'whatsapp'
          ? {
            liveState: existing?.liveState ?? {
              state: hasSecret && status === 'connected' ? 'connected' : 'idle',
              ...(provider === 'discord' && hasSecret ? { intentsMode: 'full' as const } : {}),
              updatedAt: nowIso,
            },
          }
          : {}),
      };
      if (existing) gatewayConnectors[existingIndex] = saved;
      else gatewayConnectors.push(saved);
      pushGatewayAudit('operator', 'connector.saved', id, 'ok', `${provider}:${providerAccountId}`);
      return gatewaySnapshot();
    },
    async testGatewayConnector(connectorId: string): Promise<GatewayConnectorTestResult> {
      await latency();
      const connector = gatewayConnectors.find(item => item.id === connectorId);
      if (!connector) throw new Error('Gateway connector not found.');
      const nowIso = iso();
      const ok = Boolean(connector.credentialStored);
      return {
        connectorId: connector.id,
        provider: connector.provider,
        ok,
        state: ok ? 'connected' : 'idle',
        checkedAt: nowIso,
        latencyMs: 14,
        identity: connector.liveState?.botTag ?? connector.providerAccountId,
        detail: ok
          ? `${connector.provider} verified (${connector.providerAccountId}).`
          : 'No credential stored in Keychain/SecretStore for this connector.',
        overview: gatewaySnapshot(),
      };
    },
    async reconnectGatewayConnector(connectorId?: string): Promise<GatewayOverview> {
      await latency();
      const nowIso = iso();
      for (let i = 0; i < gatewayConnectors.length; i++) {
        const item = gatewayConnectors[i]!;
        if (connectorId && item.id !== connectorId) continue;
        const active = item.credentialStored && (item.status === 'connected' || item.status === 'degraded');
        gatewayConnectors[i] = {
          ...item,
          updatedAt: nowIso,
          liveState: {
            ...item.liveState,
            state: active ? 'connected' : 'idle',
            updatedAt: nowIso,
          },
        };
      }
      pushGatewayAudit('operator', 'connector.reconnect', connectorId ?? 'all', 'ok');
      return gatewaySnapshot();
    },
    async setGatewayConnectorStatus(connectorId: string, status: GatewayConnectorState): Promise<GatewayOverview> {
      await latency();
      const index = gatewayConnectors.findIndex(item => item.id === connectorId);
      const existing = index >= 0 ? gatewayConnectors[index] : undefined;
      if (!existing) throw new Error('Gateway connector not found.');
      const nowIso = iso();
      gatewayConnectors[index] = {
        ...existing,
        status,
        policyVersion: existing.policyVersion + 1,
        updatedAt: nowIso,
        health: makeConnectorHealth(existing.id, existing.provider, status, nowIso),
      };
      pushGatewayAudit('operator', 'connector.status', connectorId, 'ok', `status=${status}`);
      return gatewaySnapshot();
    },
    async issueGatewayLinkChallenge(input: GatewayIssueChallengeInput): Promise<GatewayLinkChallengeView> {
      await latency();
      const connector = gatewayConnectors.find(item => item.id === input.connectorId);
      if (!connector) throw new Error('Gateway connector not found.');
      const challengeId = nextId('gw-chal');
      const ttlSeconds = Math.max(30, Math.min(900, input.ttlSeconds ?? 300));
      const view: GatewayLinkChallengeView = {
        challengeId,
        code: `EXT-${(++counter).toString(36).toUpperCase().padStart(4, '0')}`,
        connectorId: connector.id,
        extaliaPrincipalId: input.extaliaPrincipalId?.trim() || 'principal-local',
        expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      };
      gatewayChallenges.set(challengeId, { view, used: false });
      pushGatewayAudit('operator', 'link.challenge.issued', challengeId, 'ok', `connector=${connector.id}`);
      return structuredClone(view);
    },
    async confirmGatewayPrincipalLink(input: GatewayConfirmLinkInput): Promise<GatewayOverview> {
      await latency();
      const entry = gatewayChallenges.get(input.challengeId);
      if (!entry) throw new Error('Link challenge not found.');
      if (entry.used) throw new Error('Link challenge has already been used.');
      if (Date.parse(entry.view.expiresAt) <= Date.now()) throw new Error('Link challenge expired.');
      const providerAccountId = input.providerAccountId.trim();
      const externalActorId = input.externalActorId.trim();
      if (!providerAccountId || !externalActorId) throw new Error('Provider account ID and external actor ID are required.');
      const bands = [...new Set(input.permissionBands)];
      if (bands.length === 0) throw new Error('Select at least one permission band.');
      entry.used = true;
      const nowIso = iso();
      const link: GatewayPrincipalLinkView = {
        id: nextId('gw-link'),
        connectorId: entry.view.connectorId,
        providerAccountId,
        externalActorId,
        extaliaPrincipalId: entry.view.extaliaPrincipalId,
        permissionBands: bands,
        state: 'active',
        ...(input.ttlSeconds ? { expiresAt: new Date(Date.now() + input.ttlSeconds * 1000).toISOString() } : {}),
        confirmedAt: nowIso,
      };
      gatewayLinks.unshift(link);
      pushGatewayAudit('operator', 'link.confirmed', link.id, 'ok', `${externalActorId} (${bands.join(',')})`);
      return gatewaySnapshot();
    },
    async revokeGatewayPrincipalLink(linkId: string, reason?: string): Promise<GatewayOverview> {
      await latency();
      const index = gatewayLinks.findIndex(item => item.id === linkId);
      const existing = index >= 0 ? gatewayLinks[index] : undefined;
      if (!existing) throw new Error('Linked principal not found.');
      gatewayLinks[index] = {
        ...existing,
        state: 'revoked',
        revokedAt: iso(),
        revocationReason: reason?.trim() || 'Revoked by operator',
      };
      pushGatewayAudit('operator', 'link.revoked', linkId, 'ok', gatewayLinks[index]!.revocationReason);
      return gatewaySnapshot();
    },
    async saveGatewayRoute(input: GatewayRouteSaveInput): Promise<GatewayOverview> {
      await latency();
      const connector = gatewayConnectors.find(item => item.id === input.connectorId);
      if (!connector) throw new Error('Gateway connector not found.');
      const providerAccountId = input.providerAccountId.trim();
      const channelId = input.channelId.trim();
      const workspaceId = input.workspaceId.trim();
      if (!providerAccountId || !channelId || !workspaceId) {
        throw new Error('Connector, provider account, channel ID, and workspace are required.');
      }
      const nowIso = iso();
      const index = input.id ? gatewayRoutes.findIndex(item => item.id === input.id) : -1;
      const existing = index >= 0 ? gatewayRoutes[index] : undefined;
      const saved: GatewayRouteView = {
        id: existing?.id ?? nextId('gw-route'),
        connectorId: connector.id,
        providerAccountId,
        channelId,
        ...(input.threadId?.trim() ? { threadId: input.threadId.trim() } : {}),
        workspaceId,
        mode: input.mode ?? existing?.mode ?? 'explicit-only',
        audience: input.audience ?? existing?.audience ?? 'private',
        policyRevision: (existing?.policyRevision ?? 0) + 1,
        inboundEnabled: input.inboundEnabled ?? existing?.inboundEnabled ?? true,
        outboundEnabled: input.outboundEnabled ?? existing?.outboundEnabled ?? true,
        isDmDefault: input.isDmDefault ?? existing?.isDmDefault ?? false,
        state: input.state ?? existing?.state ?? 'active',
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      if (existing) gatewayRoutes[index] = saved;
      else gatewayRoutes.unshift(saved);
      pushGatewayAudit('operator', 'route.saved', saved.id, 'ok', `${channelId} -> ${workspaceId}`);
      return gatewaySnapshot();
    },
    async deleteGatewayRoute(routeId: string): Promise<GatewayOverview> {
      await latency();
      const index = gatewayRoutes.findIndex(item => item.id === routeId);
      if (index < 0) throw new Error('Gateway route not found.');
      const [removed] = gatewayRoutes.splice(index, 1);
      pushGatewayAudit('operator', 'route.deleted', routeId, 'ok', removed?.channelId);
      return gatewaySnapshot();
    },
    async listWorkspaceReports(workspaceId: string): Promise<WorkspaceReportsInboxView> {
      await latency();
      const reports = gatewayReports.filter(item => item.workspaceId === workspaceId);
      const projections = reports
        .filter(item => item.targetSelection !== 'inbox')
        .map(item => ({
          id: `proj-${item.id}`,
          reportId: item.id,
          ...(item.targetChatId ? { chatId: item.targetChatId } : {}),
          targetSelection: item.targetSelection,
          committedAt: item.committedAt,
        }));
      return structuredClone({ workspaceId, reports, projections });
    },
    async listSessionSystemReports(workspaceId: string, sessionId: string): Promise<ChatSystemReportsView> {
      await latency();
      const reports = gatewayReports.filter(
        item => item.workspaceId === workspaceId
          && item.targetSelection !== 'inbox'
          && (item.targetChatId === sessionId || item.sourceSessionId === sessionId),
      );
      return structuredClone({ workspaceId, sessionId, reports });
    },
    async missionAuthorityOverview(sessionId: string, missionId: string): Promise<MissionAuthorityOverview> {
      await latency();
      const run = resolveMissionRun(sessionId, missionId);
      return buildMissionAuthorityOverview(run);
    },
    async previewMissionReconciliation(sessionId: string, missionId: string): Promise<MissionReconciliationPreview> {
      await latency();
      const run = resolveMissionRun(sessionId, missionId);
      const overview = buildMissionAuthorityOverview(run);
      const { activeLeaseIds, quarantinedLeaseIds } = leasesForMission(run);
      const warnings: string[] = [];
      if (run.state !== 'recovering') {
        warnings.push(`Mission is currently ${run.state}; reconciliation only applies to recovering missions.`);
      }
      if (activeLeaseIds.length > 0) {
        warnings.push('Active worker leases remain present; wait for local execution to drain before committing.');
      }
      if (quarantinedLeaseIds.length > 0) {
        warnings.push('Quarantined worker leases remain recorded; worktrees will not be released automatically.');
      }
      const eligibleDecisions = run.state === 'recovering' && !overview.reconciliationReceipt
        ? ['mark-failed', 'mark-cancelled', 'retain-quarantine'] as const
        : [];
      return structuredClone({
        missionId: run.id,
        sessionId: run.sessionId,
        workspaceId: run.workspaceId,
        currentState: run.state,
        ...(run.recovery?.source ? { recoverySource: run.recovery.source } : {}),
        reviewDigest: overview.reviewDigest,
        taskSummaries: overview.taskGates.map(gate => ({
          id: gate.id,
          taskId: gate.taskId,
          title: gate.title,
          state: gate.state,
          acceptance: gate.acceptance,
          evidenceCount: gate.evidenceCount,
        })),
        activeLeaseIds,
        quarantinedLeaseIds,
        eligibleDecisions: [...eligibleDecisions],
        ...(overview.reconciliationReceipt ? { existingReceipt: overview.reconciliationReceipt } : {}),
        warnings,
      });
    },
    async commitMissionReconciliation(rawInput: MissionReconciliationCommitInput): Promise<MissionReconciliationCommitResult> {
      await latency();
      const input = normalizeMissionReconciliationCommitInput(rawInput);
      let run: HostMissionRun;
      try {
        run = resolveMissionRun(input.sessionId, input.missionId);
      } catch {
        return {
          ok: false,
          code: 'not-found',
          detail: 'Mission or session could not be found.',
        };
      }
      const key = missionAuthorityKey(input.sessionId, input.missionId);
      const overview = buildMissionAuthorityOverview(run);
      const existingReceipt = missionReceipts.get(key);
      if (existingReceipt) {
        if (
          existingReceipt.decisionKey === input.decisionKey
          && existingReceipt.decision === input.decision
          && existingReceipt.reviewDigest === input.expectedReviewDigest
        ) {
          return {
            ok: true,
            idempotentReplay: true,
            receipt: structuredClone(existingReceipt),
            run: structuredClone(run),
          };
        }
        return {
          ok: false,
          code: 'already-reconciled',
          currentReviewDigest: overview.reviewDigest,
          detail: 'Mission already has a committed reconciliation receipt with a different decision.',
        };
      }
      if (run.state !== 'recovering') {
        return {
          ok: false,
          code: 'not-recovering',
          currentReviewDigest: overview.reviewDigest,
          detail: 'Only recovering missions can be reconciled.',
        };
      }
      const { activeLeaseIds } = leasesForMission(run);
      if (activeLeaseIds.length > 0) {
        return {
          ok: false,
          code: 'local-active',
          currentReviewDigest: overview.reviewDigest,
          detail: 'Active worker leases are still present.',
        };
      }
      if (input.expectedReviewDigest !== overview.reviewDigest) {
        return {
          ok: false,
          code: 'stale-review-digest',
          currentReviewDigest: overview.reviewDigest,
          detail: 'Review digest does not match the current mission, evidence, or waiver state.',
        };
      }
      const resultingState: HostMissionRun['state'] = input.decision === 'mark-failed'
        ? 'failed'
        : input.decision === 'mark-cancelled'
          ? 'cancelled'
          : 'recovering';
      const committedAt = iso();
      const nextRun: HostMissionRun = {
        ...structuredClone(run),
        state: resultingState,
        updatedAt: committedAt,
      };
      missionAuthorityRuns.set(key, nextRun);
      const receipt: MissionReconciliationReceipt = {
        receiptId: `rcpt-${sha256Utf8Hex(`${key}:${input.decisionKey}:${++missionAuthoritySeq}`).slice(0, 12)}`,
        missionId: run.id,
        sessionId: run.sessionId,
        workspaceId: run.workspaceId,
        reviewDigest: overview.reviewDigest,
        decisionKey: input.decisionKey,
        decision: input.decision,
        previousState: run.state,
        resultingState,
        actor: input.actor,
        reason: input.reason,
        committedAt,
        worktreesReleased: false,
        replayedTasks: false,
      };
      missionReceipts.set(key, receipt);
      return {
        ok: true,
        idempotentReplay: false,
        receipt: structuredClone(receipt),
        run: structuredClone(nextRun),
      };
    },
    async recordMissionEvidence(rawInput: RecordMissionEvidenceInput): Promise<MissionAuthorityOverview> {
      await latency();
      const input = normalizeRecordMissionEvidenceInput(rawInput);
      const run = resolveMissionRun(input.sessionId, input.missionId);
      const taskIndex = run.tasks.findIndex(task => task.taskId === input.taskId);
      if (taskIndex < 0) {
        throw new Error('Task not found in this mission.');
      }
      const key = missionAuthorityKey(input.sessionId, input.missionId);
      const { verifiedByHost, acceptance } = deriveEvidenceAcceptance(input.sourceKind, input.validation);
      const evidenceId = `ev-${sha256Utf8Hex(`${key}:${input.taskId}:${input.contentSha256}:${++missionAuthoritySeq}`).slice(0, 12)}`;
      const record: MissionEvidenceRecord = {
        evidenceId,
        missionId: run.id,
        sessionId: run.sessionId,
        workspaceId: run.workspaceId,
        taskId: input.taskId,
        sourceKind: input.sourceKind,
        validation: input.validation,
        acceptance,
        contentSha256: input.contentSha256,
        ...(input.artifactPath !== undefined ? { artifactPath: input.artifactPath } : {}),
        summary: input.summary,
        recordedAt: iso(),
        verifiedByHost,
      };
      const existing = missionEvidence.get(key) ?? [];
      missionEvidence.set(key, [...existing, record]);
      const updatedRun = structuredClone(run);
      updatedRun.tasks[taskIndex]!.evidenceIds = [...updatedRun.tasks[taskIndex]!.evidenceIds, evidenceId];
      updatedRun.updatedAt = iso();
      missionAuthorityRuns.set(key, updatedRun);
      return buildMissionAuthorityOverview(updatedRun);
    },
    async grantMissionWaiver(rawInput: GrantMissionWaiverInput): Promise<MissionAuthorityOverview> {
      await latency();
      const input = normalizeGrantMissionWaiverInput(rawInput);
      const run = resolveMissionRun(input.sessionId, input.missionId);
      if (!run.tasks.some(task => task.taskId === input.taskId)) {
        throw new Error('Task not found in this mission.');
      }
      const overview = buildMissionAuthorityOverview(run);
      if (input.expectedReviewDigest !== overview.reviewDigest) {
        throw new Error('Review digest is stale. Refresh to review the latest state before granting a waiver.');
      }
      const key = missionAuthorityKey(input.sessionId, input.missionId);
      const grantedAtMs = Date.now();
      const waiver: MissionWaiverRecord = {
        waiverId: `wv-${sha256Utf8Hex(`${key}:${input.taskId}:${grantedAtMs}:${++missionAuthoritySeq}`).slice(0, 12)}`,
        missionId: run.id,
        sessionId: run.sessionId,
        workspaceId: run.workspaceId,
        taskId: input.taskId,
        actor: input.actor,
        reason: input.reason,
        policyVersion: input.policyVersion,
        scope: input.scope,
        reviewDigest: overview.reviewDigest,
        grantedAt: new Date(grantedAtMs).toISOString(),
        expiresAt: new Date(grantedAtMs + input.ttlMs).toISOString(),
      };
      const existing = missionWaivers.get(key) ?? [];
      missionWaivers.set(key, [...existing, waiver]);
      return buildMissionAuthorityOverview(run);
    },
    async revokeMissionWaiver(sessionId: string, missionId: string, rawWaiverId: string): Promise<MissionAuthorityOverview> {
      await latency();
      const waiverId = normalizeWaiverId(rawWaiverId);
      const run = resolveMissionRun(sessionId, missionId);
      const key = missionAuthorityKey(sessionId, missionId);
      const existing = missionWaivers.get(key) ?? [];
      const index = existing.findIndex(item => item.waiverId === waiverId);
      if (index < 0) {
        throw new Error('Waiver not found for this mission.');
      }
      const next = [...existing];
      if (!next[index]!.revokedAt) {
        next[index] = { ...next[index]!, revokedAt: iso() };
        missionWaivers.set(key, next);
      }
      return buildMissionAuthorityOverview(run);
    },
    async listWorkspaceEngines(): Promise<WorkspaceEngineOverview> {
      await latency();
      const identities = state.workspaces.map(workspace => structuredClone(ensureWorkspaceEngineIdentity(workspace)));
      return {
        profileId: state.profile.id,
        availableEngines: mockAvailableEngines(),
        identities,
        recentReceipts: structuredClone(workspaceEngineReceipts),
      };
    },
    async previewWorkspaceEngineSwitch(workspaceId: string, targetEngineId: EngineKind): Promise<WorkspaceEngineSwitchPreview> {
      await latency();
      const input = normalizeWorkspaceEngineSwitchPreviewInput({ workspaceId, targetEngineId });
      const workspace = state.workspaces.find(item => item.id === input.workspaceId);
      if (!workspace) {
        throw new Error('Workspace not found.');
      }
      return structuredClone(buildWorkspaceEnginePreview(workspace, input.targetEngineId));
    },
    async commitWorkspaceEngineSwitch(rawInput: CommitWorkspaceEngineSwitchInput): Promise<WorkspaceEngineSwitchReceipt> {
      await latency();
      const input = normalizeCommitWorkspaceEngineSwitchInput(rawInput);
      if (input.switchKey) {
        const existingReceipt = workspaceEngineSwitchKeys.get(input.switchKey);
        if (existingReceipt) {
          if (
            existingReceipt.workspaceId === input.workspaceId
            && existingReceipt.toEngineId === input.targetEngineId
            && existingReceipt.previousGeneration === input.expectedGeneration
          ) {
            return structuredClone(existingReceipt);
          }
          throw new Error('Switch key has already been used for a different workspace engine switch.');
        }
      }
      const workspace = state.workspaces.find(item => item.id === input.workspaceId);
      if (!workspace) {
        throw new Error('Workspace not found.');
      }
      const identity = ensureWorkspaceEngineIdentity(workspace);
      const preview = buildWorkspaceEnginePreview(workspace, input.targetEngineId);
      if (input.expectedGeneration !== identity.currentGeneration) {
        throw new Error(`Stale generation: expected #${input.expectedGeneration}, current is #${identity.currentGeneration}.`);
      }
      if (input.expectedStateDigest !== preview.expectedStateDigest) {
        throw new Error('Workspace engine state digest is stale. Preview the switch again before committing.');
      }
      if (!preview.canSwitch) {
        throw new Error(preview.blockers[0]?.message ?? 'Workspace engine switch is blocked.');
      }

      const previousGeneration = identity.currentGeneration;
      const newGeneration = previousGeneration + 1;
      const fromEngineId = identity.engineId;
      const committedAt = iso();
      const newEngineInstanceId = buildEngineInstanceId(identity.profileId, identity.workspaceId, input.targetEngineId, newGeneration);

      const updatedHistory = identity.history.map(record =>
        record.generation === previousGeneration
          ? {
              ...record,
              retiredAt: committedAt,
              switchedBy: input.actor,
              switchReason: input.reason,
            }
          : record,
      );
      updatedHistory.push({
        generation: newGeneration,
        engineId: input.targetEngineId,
        profileId: identity.profileId,
        engineInstanceId: newEngineInstanceId,
        startedAt: committedAt,
        previousGeneration,
        preservedSourceRefs: true,
      });

      if (input.targetEngineId === 'observe-only') {
        workspace.mode = 'observe';
        delete workspace.runtimeId;
        delete workspace.runtimeProfileId;
        delete workspace.runtimeModel;
      } else if (input.targetEngineId === 'hermes') {
        workspace.mode = 'managed';
        workspace.runtimeId = 'hermes';
        workspace.runtimeProfileId = workspace.runtimeProfileId || 'default';
      } else {
        workspace.mode = 'managed';
        delete workspace.runtimeId;
        delete workspace.runtimeProfileId;
        delete workspace.runtimeModel;
      }
      workspace.updatedAt = committedAt;

      identity.engineId = input.targetEngineId;
      identity.currentGeneration = newGeneration;
      identity.engineInstanceId = newEngineInstanceId;
      identity.status = 'active';
      identity.updatedAt = committedAt;
      identity.history = updatedHistory;
      identity.stateDigest = computeEngineStateDigest({
        profileId: identity.profileId,
        workspaceId: identity.workspaceId,
        engineId: identity.engineId,
        currentGeneration: identity.currentGeneration,
        engineInstanceId: identity.engineInstanceId,
        status: identity.status,
        blockers: liveWorkspaceEngineBlockers(workspace),
      });

      const switchKey = input.switchKey
        ?? `sw-${sha256Utf8Hex(`${identity.workspaceId}:${previousGeneration}:${input.targetEngineId}:${++workspaceEngineSeq}`).slice(0, 12)}`;
      const receipt: WorkspaceEngineSwitchReceipt = {
        receiptId: `rcpt-eng-${sha256Utf8Hex(`${switchKey}:${committedAt}:${++workspaceEngineSeq}`).slice(0, 12)}`,
        switchKey,
        workspaceId: identity.workspaceId,
        profileId: identity.profileId,
        fromEngineId,
        toEngineId: input.targetEngineId,
        previousGeneration,
        newGeneration,
        newEngineInstanceId,
        actor: input.actor,
        reason: input.reason,
        committedAt,
        preservedSourceRefs: true,
        oldGenerationFenced: true,
      };
      workspaceEngineReceipts.unshift(receipt);
      if (workspaceEngineReceipts.length > 20) workspaceEngineReceipts.length = 20;
      workspaceEngineSwitchKeys.set(switchKey, receipt);
      return structuredClone(receipt);
    },
    async verifyWorkspaceEngineGeneration(workspaceId: string, generation: number, profileId?: string): Promise<WorkspaceEngineGenerationVerification> {
      await latency();
      const input = normalizeVerifyWorkspaceEngineGenerationInput({
        workspaceId,
        generation,
        ...(profileId !== undefined ? { profileId } : {}),
      });
      const expectedProfileId = input.profileId ?? state.profile.id;
      const workspace = state.workspaces.find(item => item.id === input.workspaceId);
      if (!workspace) {
        return {
          workspaceId: input.workspaceId,
          profileId: expectedProfileId,
          checkedGeneration: input.generation,
          valid: false,
          currentGeneration: 0,
          currentEngineId: 'extalia-native',
          currentEngineInstanceId: '',
          reason: 'workspace_not_found',
        };
      }
      const identity = ensureWorkspaceEngineIdentity(workspace);
      if (identity.profileId !== expectedProfileId) {
        return {
          workspaceId: identity.workspaceId,
          profileId: identity.profileId,
          checkedGeneration: input.generation,
          valid: false,
          currentGeneration: identity.currentGeneration,
          currentEngineId: identity.engineId,
          currentEngineInstanceId: identity.engineInstanceId,
          reason: 'profile_mismatch',
        };
      }
      if (input.generation < identity.currentGeneration || !isEngineGenerationCurrent(identity, input.generation, expectedProfileId)) {
        return {
          workspaceId: identity.workspaceId,
          profileId: identity.profileId,
          checkedGeneration: input.generation,
          valid: false,
          currentGeneration: identity.currentGeneration,
          currentEngineId: identity.engineId,
          currentEngineInstanceId: identity.engineInstanceId,
          reason: input.generation > identity.currentGeneration ? 'future_generation_invalid' : 'old_generation_fenced',
        };
      }
      return {
        workspaceId: identity.workspaceId,
        profileId: identity.profileId,
        checkedGeneration: input.generation,
        valid: true,
        currentGeneration: identity.currentGeneration,
        currentEngineId: identity.engineId,
        currentEngineInstanceId: identity.engineInstanceId,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

function createMockUpdater(options: MockOptions): UpdateCapability {
  const listeners = new Set<(status: UpdateStatus) => void>();
  const latest = '0.2.0';
  const base = { current: APP_VERSION, channel: 'stable' as const, ...(options.host === 'bridge' ? { command: 'npm i -g extalia-vo@latest' } : {}) };
  let status: UpdateStatus = options.update
    ? { ...base, latest, state: options.update, ...(options.update === 'ready' && options.host === 'desktop' ? { restartInSeconds: 30 } : {}), ...(options.update === 'downloading' ? { progress: 0.42 } : {}) }
    : { ...base, latest: base.current, state: 'up-to-date' };
  const publish = (next: UpdateStatus) => { status = next; for (const listener of listeners) listener(status); };
  return {
    async status() { return status; },
    async check() {
      publish({ ...status, state: 'checking' });
      await sleep(800);
      publish({ ...base, latest, state: 'available' });
      return status;
    },
    async install() {
      publish({ ...status, state: 'installing' });
      await sleep(1500);
      publish({ ...base, latest: base.current, state: 'up-to-date' });
    },
    async postpone() { const { restartInSeconds: _ignored, ...rest } = status; publish(rest); },
    onStatus(listener) {
      listeners.add(listener);
      listener(status);
      return () => { listeners.delete(listener); };
    },
  };
}

function createMockBridgePairing(seed: MockOptions['seed']): BridgePairingCapability {
  const challengeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let challengeCounter = 0;
  let clientCounter = seed === 'ready' ? 1 : 0;
  const clients: BridgeClientGrantView[] = seed === 'ready'
    ? [{
        clientId: 'bc-000000000001',
        name: 'Local companion',
        scopes: ['read', 'events'],
        state: 'active',
        issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
        lastUsedAt: new Date(Date.now() - 120_000).toISOString(),
      }]
    : [];
  const challenges = new Map<string, { view: BridgePairingChallengeView; used: boolean }>();

  const formatCode = (index: number) => {
    let value = index;
    let suffix = '';
    for (let i = 0; i < 4; i++) {
      suffix = challengeAlphabet[value % challengeAlphabet.length]! + suffix;
      value = Math.floor(value / challengeAlphabet.length);
    }
    return `PAIR${suffix}`;
  };

  return {
    async listClients() {
      const nowMs = Date.now();
      for (let index = 0; index < clients.length; index++) {
        const client = clients[index]!;
        if (client.state === 'active' && client.expiresAt && Date.parse(client.expiresAt) <= nowMs) {
          clients[index] = { ...client, state: 'expired' };
        }
      }
      return structuredClone(clients);
    },
    async issueChallenge(input) {
      const clientName = normalizeBridgeClientName(input.name);
      const requestedScopes = normalizeBridgeClientScopes(input.scopes);
      const ttlMs = Math.max(5_000, Math.min(900_000, input.ttlMs ?? 120_000));
      const index = ++challengeCounter;
      const view: BridgePairingChallengeView = {
        challengeId: `bpc-${index.toString(16).padStart(8, '0')}`,
        clientName,
        requestedScopes,
        code: formatCode(index),
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      };
      challenges.set(view.challengeId, { view, used: false });
      return structuredClone(view);
    },
    async confirmChallenge(input) {
      const entry = challenges.get(input.challengeId);
      if (!entry) throw new Error('Pairing challenge not found.');
      if (entry.used) throw new Error('Pairing challenge has already been used.');
      if (Date.parse(entry.view.expiresAt) <= Date.now()) throw new Error('Pairing challenge expired.');
      if (input.code.trim().toUpperCase() !== entry.view.code.toUpperCase()) {
        throw new Error('Invalid pairing code.');
      }
      entry.used = true;
      const clientId = `bc-${(++clientCounter).toString(16).padStart(12, '0')}`;
      const issuedAt = new Date().toISOString();
      const client: BridgeClientGrantView = {
        clientId,
        name: entry.view.clientName,
        scopes: [...entry.view.requestedScopes],
        state: 'active',
        issuedAt,
        ...(input.grantTtlMs ? { expiresAt: new Date(Date.now() + input.grantTtlMs).toISOString() } : {}),
      };
      clients.unshift(client);
      const token = `extb_${clientId}_${'0'.repeat(64)}`;
      return { client: structuredClone(client), token };
    },
    async revokeClient(clientId, reason) {
      const normalizedId = normalizeBridgeClientId(clientId);
      const index = clients.findIndex(item => item.clientId === normalizedId);
      const existing = index >= 0 ? clients[index] : undefined;
      if (!existing) throw new Error('Bridge client grant not found.');
      if (existing.state === 'revoked') return structuredClone(existing);
      const updated: BridgeClientGrantView = {
        ...existing,
        state: 'revoked',
        revokedAt: new Date().toISOString(),
        ...(reason?.trim() ? { revokeReason: reason.trim() } : {}),
      };
      clients[index] = updated;
      return structuredClone(updated);
    },
  };
}

export function createMockPlatform(options: MockOptions): Platform {
  const desktop = options.host === 'desktop';
  return {
    info: { kind: desktop ? 'desktop' : 'web', appVersion: APP_VERSION, os: 'macos', ...(desktop ? { arch: 'arm64', shellVersion: 'mock' } : {}) },
    capabilities: {
      agents: createMockAgents(options),
      updater: createMockUpdater(options),
      bridgePairing: createMockBridgePairing(options.seed),
      // The mock only reloads the page; nothing is really restarted.
      restart: { kind: desktop ? 'relaunch' : 'reload', restart: async () => { location.reload(); } },
      // v0.0.48: approval notifications use the browser API here (shown only after the Settings opt-in).
      ...(browserNotifications() ? { notifications: browserNotifications() } : {}),
      ...(desktop ? { filesystem: { selectDirectory: async () => { await sleep(200); return { name: 'demo-app', path: `${HOME}/demo-app` }; } } } : {}),
    },
  };
}

/** Image references of the observed demo prompts (SHA-256 shaped). */
const MOCK_IMAGE_REFS = ['a'.repeat(63) + '1', 'b'.repeat(63) + '2'];

/** A drawn stand-in screenshot for a demo attachment; nothing when the page cannot draw (tests). */
function mockScreenshot(index: number): { mimeType: 'image/png'; data: string } | undefined {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = 480; canvas.height = 300;
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  context.fillStyle = index ? '#eef3f8' : '#fbefef'; context.fillRect(0, 0, 480, 300);
  context.fillStyle = '#ffffff'; context.fillRect(90, 50, 300, 200);
  context.strokeStyle = '#c9d2dc'; context.strokeRect(90, 50, 300, 200);
  context.fillStyle = '#1f2a37'; context.font = '600 18px sans-serif'; context.fillText(index ? 'Create account' : 'Sign in', 110, 85);
  for (const y of [110, 160]) { context.strokeStyle = '#9aa5b1'; context.strokeRect(110, y, 260, 32); }
  if (!index) { context.fillStyle = '#c0392b'; context.font = '13px sans-serif'; context.fillText('Something went wrong', 110, 215); }
  const url = canvas.toDataURL('image/png');
  return { mimeType: 'image/png', data: url.slice(url.indexOf(',') + 1) };
}

