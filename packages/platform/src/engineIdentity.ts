import { canonicalSnapshotJson, sha256Utf8Hex } from '@extalia/core';

/**
 * Browser-safe contracts, pure deterministic digests, generation fencing helpers,
 * and input validators for Profile & Workspace Engine Identity, Monotonic Generation
 * & Safe Reviewed Switch (V2-07 / #45, FR-001, FR-002, FR-003, AR-14, AR-24).
 *
 * Zero Node built-ins. Runs cleanly in browser, CLI, and Host.
 */

export const ENGINE_KINDS = [
  'extalia-native',
  'hermes',
  'observe-only',
  'opencode',
  'openclaw',
] as const;
export type EngineKind = (typeof ENGINE_KINDS)[number];

export const WORKSPACE_ENGINE_STATUSES = [
  'active',
  'draining',
  'switched',
  'quarantined',
] as const;
export type WorkspaceEngineStatus = (typeof WORKSPACE_ENGINE_STATUSES)[number];

export const WORKSPACE_ENGINE_BLOCKER_KINDS = [
  'active-session',
  'active-mission',
  'active-worker-lease',
  'quarantined-worker-lease',
  'pending-approval',
  'engine-unavailable',
  'same-engine',
  'profile-mismatch',
] as const;
export type WorkspaceEngineBlockerKind = (typeof WORKSPACE_ENGINE_BLOCKER_KINDS)[number];

export interface EngineAvailabilityView {
  engineId: EngineKind;
  available: boolean;
  certified: boolean;
  reason?: string;
}

export interface WorkspaceEngineGenerationRecord {
  generation: number;
  engineId: EngineKind;
  profileId: string;
  engineInstanceId: string;
  startedAt: string;
  retiredAt?: string;
  switchedBy?: string;
  switchReason?: string;
  previousGeneration?: number;
  preservedSourceRefs: true;
}

export interface WorkspaceEngineIdentity {
  workspaceId: string;
  workspaceName?: string;
  profileId: string;
  currentGeneration: number;
  engineId: EngineKind;
  engineInstanceId: string;
  status: WorkspaceEngineStatus;
  stateDigest: string;
  updatedAt: string;
  history: WorkspaceEngineGenerationRecord[];
}

export interface WorkspaceEngineSwitchBlocker {
  kind: WorkspaceEngineBlockerKind;
  id?: string;
  message: string;
}

export interface WorkspaceEngineSwitchPreview {
  workspaceId: string;
  profileId: string;
  currentEngineId: EngineKind;
  currentGeneration: number;
  targetEngineId: EngineKind;
  nextGeneration: number;
  expectedStateDigest: string;
  canSwitch: boolean;
  blockers: WorkspaceEngineSwitchBlocker[];
  warnings: string[];
  preservedSessionCount: number;
  preservedSourceRefCount: number;
}

export interface CommitWorkspaceEngineSwitchInput {
  workspaceId: string;
  targetEngineId: EngineKind;
  expectedGeneration: number;
  expectedStateDigest: string;
  actor: string;
  reason: string;
  switchKey?: string;
}

export interface WorkspaceEngineSwitchReceipt {
  receiptId: string;
  switchKey: string;
  workspaceId: string;
  profileId: string;
  fromEngineId: EngineKind;
  toEngineId: EngineKind;
  previousGeneration: number;
  newGeneration: number;
  newEngineInstanceId: string;
  actor: string;
  reason: string;
  committedAt: string;
  preservedSourceRefs: true;
  oldGenerationFenced: true;
}

export type WorkspaceEngineGenerationInvalidReason =
  | 'profile_mismatch'
  | 'old_generation_fenced'
  | 'future_generation_invalid'
  | 'workspace_not_found';

export interface WorkspaceEngineGenerationVerification {
  workspaceId: string;
  profileId: string;
  checkedGeneration: number;
  valid: boolean;
  currentGeneration: number;
  currentEngineId: EngineKind;
  currentEngineInstanceId: string;
  reason?: WorkspaceEngineGenerationInvalidReason;
}

export interface WorkspaceEngineOverview {
  profileId: string;
  availableEngines: EngineAvailabilityView[];
  identities: WorkspaceEngineIdentity[];
  recentReceipts: WorkspaceEngineSwitchReceipt[];
}

export const ENGINE_IDENTITY_HOST_METHODS = [
  'listWorkspaceEngines',
  'previewWorkspaceEngineSwitch',
  'commitWorkspaceEngineSwitch',
  'verifyWorkspaceEngineGeneration',
] as const;

export type EngineIdentityHostMethod = (typeof ENGINE_IDENTITY_HOST_METHODS)[number];

const VALID_ENGINES = new Set<string>(ENGINE_KINDS);
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

/** True when `value` is a recognized Extalia workspace engine identifier. */
export function isEngineKind(value: unknown): value is EngineKind {
  return typeof value === 'string' && VALID_ENGINES.has(value);
}

/** Deterministic unique instance identifier for a workspace's profile-bound engine generation. */
export function buildEngineInstanceId(
  profileId: string,
  workspaceId: string,
  engineId: EngineKind,
  generation: number,
): string {
  const hash = sha256Utf8Hex(
    canonicalSnapshotJson({
      profileId: profileId.trim(),
      workspaceId: workspaceId.trim(),
      engineId,
      generation,
    }),
  ).slice(0, 12);
  return `eng_${engineId}_g${generation}_${hash}`;
}

/** Canonical SHA-256 digest binding current engine state, generation, and live switch blockers. */
export function computeEngineStateDigest(input: {
  profileId: string;
  workspaceId: string;
  engineId: EngineKind;
  currentGeneration: number;
  engineInstanceId: string;
  status: WorkspaceEngineStatus;
  blockers: readonly WorkspaceEngineSwitchBlocker[];
}): string {
  const blockers = [...input.blockers]
    .map(item => ({
      kind: item.kind,
      id: item.id ?? '',
      message: item.message,
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.message.localeCompare(b.message));
  return sha256Utf8Hex(
    canonicalSnapshotJson({
      profileId: input.profileId,
      workspaceId: input.workspaceId,
      engineId: input.engineId,
      currentGeneration: input.currentGeneration,
      engineInstanceId: input.engineInstanceId,
      status: input.status,
      blockers,
    }),
  );
}

/**
 * True only when `identity` belongs to `profileId`, is currently `'active'`,
 * and matches `generation` exactly (fencing retired generations and foreign profiles).
 */
export function isEngineGenerationCurrent(
  identity: Pick<WorkspaceEngineIdentity, 'profileId' | 'currentGeneration' | 'status'>,
  generation: number,
  profileId: string,
): boolean {
  return (
    identity.profileId === profileId &&
    identity.status === 'active' &&
    Number.isSafeInteger(generation) &&
    generation >= 1 &&
    generation === identity.currentGeneration
  );
}

function normalizeCleanId(raw: unknown, label: string, maxLength = 160): string {
  if (typeof raw !== 'string') throw new Error(`Invalid ${label}.`);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength || trimmed !== raw || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error(`Invalid ${label}.`);
  }
  return trimmed;
}

function normalizeBoundedText(raw: unknown, label: string, maxLength: number): string {
  if (typeof raw !== 'string') throw new Error(`Invalid ${label}.`);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error(`Invalid ${label}.`);
  }
  return trimmed;
}

/** Validate parameters for `previewWorkspaceEngineSwitch`. */
export function normalizeWorkspaceEngineSwitchPreviewInput(raw: unknown): {
  workspaceId: string;
  targetEngineId: EngineKind;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid workspace engine preview input.');
  }
  const value = raw as Record<string, unknown>;
  const workspaceId = normalizeCleanId(value.workspaceId, 'workspace id');
  if (!isEngineKind(value.targetEngineId)) {
    throw new Error('Unsupported target engine.');
  }
  return { workspaceId, targetEngineId: value.targetEngineId };
}

/** Validate parameters for `commitWorkspaceEngineSwitch`. */
export function normalizeCommitWorkspaceEngineSwitchInput(raw: unknown): CommitWorkspaceEngineSwitchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid workspace engine switch input.');
  }
  const value = raw as Record<string, unknown>;
  const workspaceId = normalizeCleanId(value.workspaceId, 'workspace id');
  if (!isEngineKind(value.targetEngineId)) {
    throw new Error('Unsupported target engine.');
  }
  if (typeof value.expectedGeneration !== 'number' || !Number.isSafeInteger(value.expectedGeneration) || value.expectedGeneration < 1) {
    throw new Error('Expected generation must be a positive integer.');
  }
  if (typeof value.expectedStateDigest !== 'string' || !SHA256_HEX_PATTERN.test(value.expectedStateDigest)) {
    throw new Error('Expected state digest must be a valid SHA-256 hex digest.');
  }
  const actor = normalizeBoundedText(value.actor, 'actor', 120);
  const reason = normalizeBoundedText(value.reason, 'switch reason', 500);
  const normalized: CommitWorkspaceEngineSwitchInput = {
    workspaceId,
    targetEngineId: value.targetEngineId,
    expectedGeneration: value.expectedGeneration,
    expectedStateDigest: value.expectedStateDigest,
    actor,
    reason,
  };
  if (value.switchKey !== undefined) {
    normalized.switchKey = normalizeCleanId(value.switchKey, 'switch key', 160);
  }
  return normalized;
}

/** Validate parameters for `verifyWorkspaceEngineGeneration`. */
export function normalizeVerifyWorkspaceEngineGenerationInput(raw: unknown): {
  workspaceId: string;
  generation: number;
  profileId?: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid workspace engine verification input.');
  }
  const value = raw as Record<string, unknown>;
  const workspaceId = normalizeCleanId(value.workspaceId, 'workspace id');
  if (typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 1) {
    throw new Error('Generation must be a positive integer.');
  }
  const normalized: { workspaceId: string; generation: number; profileId?: string } = {
    workspaceId,
    generation: value.generation,
  };
  if (value.profileId !== undefined) {
    normalized.profileId = normalizeCleanId(value.profileId, 'profile id');
  }
  return normalized;
}
