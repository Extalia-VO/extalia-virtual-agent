import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  ENGINE_KINDS,
  WORKSPACE_ENGINE_STATUSES,
  buildEngineInstanceId,
  computeEngineStateDigest,
  isEngineGenerationCurrent,
  isEngineKind,
  normalizeCommitWorkspaceEngineSwitchInput,
  normalizeVerifyWorkspaceEngineGenerationInput,
  normalizeWorkspaceEngineSwitchPreviewInput,
  type CommitWorkspaceEngineSwitchInput,
  type EngineAvailabilityView,
  type EngineKind,
  type WorkerLeaseView,
  type WorkspaceEngineGenerationRecord,
  type WorkspaceEngineGenerationVerification,
  type WorkspaceEngineIdentity,
  type WorkspaceEngineOverview,
  type WorkspaceEngineStatus,
  type WorkspaceEngineSwitchBlocker,
  type WorkspaceEngineSwitchPreview,
  type WorkspaceEngineSwitchReceipt,
} from '@extalia/platform';
import { CorruptFileError, readJson, writeJsonAtomic } from './jsonStore.js';
import { PRIVATE_FILE_MODE, ensurePrivateDirectory } from './paths.js';

export const ENGINE_IDENTITY_STORE_SCHEMA = 'extalia.engine-identities.v1';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const VALID_STATUSES = new Set<WorkspaceEngineStatus>(WORKSPACE_ENGINE_STATUSES);
const MAX_OVERVIEW_RECEIPTS = 50;

interface StoredEngineIdentityState {
  schema: typeof ENGINE_IDENTITY_STORE_SCHEMA;
  identities: WorkspaceEngineIdentity[];
  receipts: WorkspaceEngineSwitchReceipt[];
}

/** Fail-closed error raised when `state/engine-identities.json` is corrupt, tampered, or invalid. */
export class EngineIdentityStoreError extends Error {
  override name = 'EngineIdentityStoreError';
}

/** Safe user-facing error raised on invalid or blocked workspace engine operations. */
export class EngineIdentityError extends Error {
  override name = 'EngineIdentityError';
}

export interface EngineIdentityWorkspaceSnapshot {
  workspaceId: string;
  workspaceName?: string;
  runtime: EngineKind;
}

export interface EngineIdentityDeps {
  storeFile: string;
  getProfileId(): string;
  listWorkspaces(): readonly EngineIdentityWorkspaceSnapshot[];
  isHermesAvailable(): boolean | Promise<boolean>;
  listActiveSessionIds(workspaceId: string): readonly string[] | Promise<readonly string[]>;
  listActiveMissionIds(workspaceId: string): readonly string[] | Promise<readonly string[]>;
  listWorkerLeases(workspaceId: string): readonly WorkerLeaseView[] | Promise<readonly WorkerLeaseView[]>;
  listPendingApprovalIds(workspaceId: string): readonly string[] | Promise<readonly string[]>;
  countPreservedSessions(workspaceId: string): number | Promise<number>;
  countPreservedSourceRefs(workspaceId: string): number | Promise<number>;
  updateWorkspaceRuntime(workspaceId: string, targetEngineId: 'extalia-native' | 'hermes'): Promise<void>;
  now?: () => string;
}

export interface EngineIdentityService {
  availableEngines(): Promise<EngineAvailabilityView[]>;
  overview(): Promise<WorkspaceEngineOverview>;
  previewSwitch(workspaceId: string, targetEngineId: EngineKind): Promise<WorkspaceEngineSwitchPreview>;
  commitSwitch(input: CommitWorkspaceEngineSwitchInput): Promise<WorkspaceEngineSwitchReceipt>;
  verifyGeneration(input: { workspaceId: string; generation: number; profileId?: string }): Promise<WorkspaceEngineGenerationVerification>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isPositiveGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every(key => allowed.includes(key));
}

const GENERATION_RECORD_KEYS = [
  'generation',
  'engineId',
  'profileId',
  'engineInstanceId',
  'startedAt',
  'retiredAt',
  'switchedBy',
  'switchReason',
  'previousGeneration',
  'preservedSourceRefs',
] as const;

const IDENTITY_KEYS = [
  'workspaceId',
  'workspaceName',
  'profileId',
  'currentGeneration',
  'engineId',
  'engineInstanceId',
  'status',
  'stateDigest',
  'updatedAt',
  'history',
] as const;

const RECEIPT_KEYS = [
  'receiptId',
  'switchKey',
  'workspaceId',
  'profileId',
  'fromEngineId',
  'toEngineId',
  'previousGeneration',
  'newGeneration',
  'newEngineInstanceId',
  'actor',
  'reason',
  'committedAt',
  'preservedSourceRefs',
  'oldGenerationFenced',
] as const;

function isValidGenerationRecord(
  raw: unknown,
  workspaceId: string,
  profileId: string,
  expectedGeneration: number,
  isCurrent: boolean,
): raw is WorkspaceEngineGenerationRecord {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, GENERATION_RECORD_KEYS)) return false;
  if (
    !isPositiveGeneration(raw.generation)
    || raw.generation !== expectedGeneration
    || !isEngineKind(raw.engineId)
    || raw.profileId !== profileId
    || typeof raw.engineInstanceId !== 'string'
    || raw.engineInstanceId !== buildEngineInstanceId(profileId, workspaceId, raw.engineId, expectedGeneration)
    || !isIsoTimestamp(raw.startedAt)
    || raw.preservedSourceRefs !== true
  ) {
    return false;
  }
  if (expectedGeneration === 1) {
    if (raw.previousGeneration !== undefined) return false;
  } else if (raw.previousGeneration !== expectedGeneration - 1) {
    return false;
  }
  if (isCurrent) {
    if (raw.retiredAt !== undefined) return false;
  } else if (!isIsoTimestamp(raw.retiredAt)) {
    return false;
  }
  if (raw.switchedBy !== undefined && !isNonEmptyString(raw.switchedBy)) return false;
  if (raw.switchReason !== undefined && !isNonEmptyString(raw.switchReason)) return false;
  return true;
}

function isValidIdentity(raw: unknown): raw is WorkspaceEngineIdentity {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, IDENTITY_KEYS)) return false;
  if (
    !isNonEmptyString(raw.workspaceId)
    || (raw.workspaceName !== undefined && typeof raw.workspaceName !== 'string')
    || !isNonEmptyString(raw.profileId)
    || !isPositiveGeneration(raw.currentGeneration)
    || !isEngineKind(raw.engineId)
    || typeof raw.engineInstanceId !== 'string'
    || raw.engineInstanceId !== buildEngineInstanceId(raw.profileId, raw.workspaceId, raw.engineId, raw.currentGeneration)
    || typeof raw.status !== 'string'
    || !VALID_STATUSES.has(raw.status as WorkspaceEngineStatus)
    || typeof raw.stateDigest !== 'string'
    || !SHA256_PATTERN.test(raw.stateDigest)
    || !isIsoTimestamp(raw.updatedAt)
    || !Array.isArray(raw.history)
    || raw.history.length !== raw.currentGeneration
  ) {
    return false;
  }
  const workspaceId = raw.workspaceId;
  const profileId = raw.profileId;
  const total = raw.history.length;
  for (let index = 0; index < total; index++) {
    const isCurrent = index === total - 1;
    if (!isValidGenerationRecord(raw.history[index], workspaceId, profileId, index + 1, isCurrent)) {
      return false;
    }
  }
  const currentRecord = raw.history[total - 1] as WorkspaceEngineGenerationRecord;
  return currentRecord.engineId === raw.engineId && currentRecord.engineInstanceId === raw.engineInstanceId;
}

function isValidReceipt(raw: unknown): raw is WorkspaceEngineSwitchReceipt {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, RECEIPT_KEYS)) return false;
  if (
    !isNonEmptyString(raw.receiptId)
    || !isNonEmptyString(raw.switchKey)
    || !isNonEmptyString(raw.workspaceId)
    || !isNonEmptyString(raw.profileId)
    || !isEngineKind(raw.fromEngineId)
    || !isEngineKind(raw.toEngineId)
    || !isPositiveGeneration(raw.previousGeneration)
    || !isPositiveGeneration(raw.newGeneration)
    || raw.newGeneration !== raw.previousGeneration + 1
    || typeof raw.newEngineInstanceId !== 'string'
    || raw.newEngineInstanceId !== buildEngineInstanceId(raw.profileId, raw.workspaceId, raw.toEngineId, raw.newGeneration)
    || !isNonEmptyString(raw.actor)
    || !isNonEmptyString(raw.reason)
    || !isIsoTimestamp(raw.committedAt)
    || raw.preservedSourceRefs !== true
    || raw.oldGenerationFenced !== true
  ) {
    return false;
  }
  return true;
}

function decodeStore(raw: unknown): StoredEngineIdentityState {
  if (!isPlainObject(raw)) {
    throw new EngineIdentityStoreError('Engine identity store has an invalid root value. It was left unchanged.');
  }
  if (!hasOnlyKeys(raw, ['schema', 'identities', 'receipts'])) {
    throw new EngineIdentityStoreError('Engine identity store contains unexpected fields. It was left unchanged.');
  }
  if (
    raw.schema !== ENGINE_IDENTITY_STORE_SCHEMA
    || !Array.isArray(raw.identities)
    || !Array.isArray(raw.receipts)
  ) {
    throw new EngineIdentityStoreError('Engine identity store has an invalid schema. It was left unchanged.');
  }
  if (!raw.identities.every(isValidIdentity) || !raw.receipts.every(isValidReceipt)) {
    throw new EngineIdentityStoreError('Engine identity store contains malformed or tampered records. It was left unchanged.');
  }
  const byWorkspace = new Map<string, WorkspaceEngineIdentity>();
  for (const identity of raw.identities) {
    if (byWorkspace.has(identity.workspaceId)) {
      throw new EngineIdentityStoreError('Engine identity store contains duplicate workspace identities.');
    }
    byWorkspace.set(identity.workspaceId, identity);
  }
  const receiptIds = new Set<string>();
  const switchKeys = new Set<string>();
  for (const receipt of raw.receipts) {
    if (receiptIds.has(receipt.receiptId) || switchKeys.has(receipt.switchKey)) {
      throw new EngineIdentityStoreError('Engine identity store contains duplicate switch receipt identifiers.');
    }
    const owner = byWorkspace.get(receipt.workspaceId);
    if (owner && (owner.profileId !== receipt.profileId || receipt.newGeneration > owner.currentGeneration)) {
      throw new EngineIdentityStoreError('Engine identity store contains an out-of-range switch receipt.');
    }
    receiptIds.add(receipt.receiptId);
    switchKeys.add(receipt.switchKey);
  }
  return {
    schema: ENGINE_IDENTITY_STORE_SCHEMA,
    identities: structuredClone(raw.identities),
    receipts: structuredClone(raw.receipts),
  };
}

class HostEngineIdentityService implements EngineIdentityService {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: EngineIdentityDeps,
    private readonly state: StoredEngineIdentityState,
  ) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private nowIso(): string {
    return this.deps.now ? this.deps.now() : new Date().toISOString();
  }

  private async persist(): Promise<void> {
    await ensurePrivateDirectory(path.dirname(this.deps.storeFile));
    await writeJsonAtomic(this.deps.storeFile, this.state, { mode: PRIVATE_FILE_MODE });
  }

  async availableEngines(): Promise<EngineAvailabilityView[]> {
    const hermesAvailable = Boolean(await this.deps.isHermesAvailable());
    return ENGINE_KINDS.map((engineId): EngineAvailabilityView => {
      switch (engineId) {
        case 'extalia-native':
          return { engineId: 'extalia-native', available: true, certified: true };
        case 'observe-only':
          return { engineId: 'observe-only', available: true, certified: true };
        case 'hermes':
          return {
            engineId: 'hermes',
            available: hermesAvailable,
            certified: false,
            ...(hermesAvailable ? {} : { reason: 'Hermes CLI binary was not detected on this host.' }),
          };
        case 'opencode':
          return {
            engineId: 'opencode',
            available: false,
            certified: false,
            reason: 'Planned engine; adapter not certified in this build.',
          };
        case 'openclaw':
          return {
            engineId: 'openclaw',
            available: false,
            certified: false,
            reason: 'Planned engine; adapter not certified in this build.',
          };
      }
    });
  }

  private createInitialIdentity(workspace: EngineIdentityWorkspaceSnapshot, profileId: string): WorkspaceEngineIdentity {
    const startedAt = this.nowIso();
    const generation = 1;
    const engineId = workspace.runtime;
    const engineInstanceId = buildEngineInstanceId(profileId, workspace.workspaceId, engineId, generation);
    const initialRecord: WorkspaceEngineGenerationRecord = {
      generation,
      engineId,
      profileId,
      engineInstanceId,
      startedAt,
      preservedSourceRefs: true,
    };
    const stateDigest = computeEngineStateDigest({
      profileId,
      workspaceId: workspace.workspaceId,
      engineId,
      currentGeneration: generation,
      engineInstanceId,
      status: 'active',
      blockers: [],
    });
    return {
      workspaceId: workspace.workspaceId,
      ...(workspace.workspaceName !== undefined ? { workspaceName: workspace.workspaceName } : {}),
      profileId,
      currentGeneration: generation,
      engineId,
      engineInstanceId,
      status: 'active',
      stateDigest,
      updatedAt: startedAt,
      history: [initialRecord],
    };
  }

  private async ensureWorkspaceIdentityLocked(
    workspace: EngineIdentityWorkspaceSnapshot,
    persistIfCreated: boolean,
  ): Promise<{ identity: WorkspaceEngineIdentity; created: boolean }> {
    const existing = this.state.identities.find(item => item.workspaceId === workspace.workspaceId);
    if (existing) {
      return { identity: existing, created: false };
    }
    const created = this.createInitialIdentity(workspace, this.deps.getProfileId());
    this.state.identities.push(created);
    if (persistIfCreated) {
      try {
        await this.persist();
      } catch (error) {
        this.state.identities.pop();
        throw error;
      }
    }
    return { identity: created, created: true };
  }

  private async collectSafetyBlockers(workspaceId: string, identityProfileId: string): Promise<WorkspaceEngineSwitchBlocker[]> {
    const blockers: WorkspaceEngineSwitchBlocker[] = [];
    const currentProfileId = this.deps.getProfileId();
    if (identityProfileId !== currentProfileId) {
      blockers.push({
        kind: 'profile-mismatch',
        id: identityProfileId,
        message: 'Workspace engine identity belongs to a different profile.',
      });
    }
    const [activeSessionIds, activeMissionIds, leases, pendingApprovalIds] = await Promise.all([
      this.deps.listActiveSessionIds(workspaceId),
      this.deps.listActiveMissionIds(workspaceId),
      this.deps.listWorkerLeases(workspaceId),
      this.deps.listPendingApprovalIds(workspaceId),
    ]);
    for (const sessionId of activeSessionIds) {
      blockers.push({
        kind: 'active-session',
        id: sessionId,
        message: `Session ${sessionId} has an active run.`,
      });
    }
    for (const missionId of activeMissionIds) {
      blockers.push({
        kind: 'active-mission',
        id: missionId,
        message: `Mission ${missionId} is active or recovering.`,
      });
    }
    const seenLeaseIds = new Set<string>();
    for (const lease of leases) {
      if (seenLeaseIds.has(lease.leaseId)) continue;
      seenLeaseIds.add(lease.leaseId);
      if (lease.status === 'active') {
        blockers.push({
          kind: 'active-worker-lease',
          id: lease.leaseId,
          message: `Worker lease ${lease.leaseId} is still active.`,
        });
      } else if (lease.status === 'quarantined') {
        blockers.push({
          kind: 'quarantined-worker-lease',
          id: lease.leaseId,
          message: `Quarantined worker lease ${lease.leaseId} requires reconciliation.`,
        });
      }
    }
    for (const approvalId of pendingApprovalIds) {
      blockers.push({
        kind: 'pending-approval',
        id: approvalId,
        message: `Approval ${approvalId} is waiting for review.`,
      });
    }
    return blockers;
  }

  private async buildPreviewLocked(
    workspace: EngineIdentityWorkspaceSnapshot,
    identity: WorkspaceEngineIdentity,
    targetEngineId: EngineKind,
  ): Promise<WorkspaceEngineSwitchPreview> {
    const [safetyBlockers, availableEngines, preservedSessionCount, preservedSourceRefCount] = await Promise.all([
      this.collectSafetyBlockers(workspace.workspaceId, identity.profileId),
      this.availableEngines(),
      this.deps.countPreservedSessions(workspace.workspaceId),
      this.deps.countPreservedSourceRefs(workspace.workspaceId),
    ]);

    const expectedStateDigest = computeEngineStateDigest({
      profileId: identity.profileId,
      workspaceId: workspace.workspaceId,
      engineId: identity.engineId,
      currentGeneration: identity.currentGeneration,
      engineInstanceId: identity.engineInstanceId,
      status: identity.status,
      blockers: safetyBlockers,
    });

    const blockers: WorkspaceEngineSwitchBlocker[] = [...safetyBlockers];
    if (identity.engineId === targetEngineId) {
      blockers.push({
        kind: 'same-engine',
        id: targetEngineId,
        message: `Workspace is already using ${targetEngineId}.`,
      });
    }
    const targetAvailability = availableEngines.find(item => item.engineId === targetEngineId);
    if (!targetAvailability || !targetAvailability.available) {
      blockers.push({
        kind: 'engine-unavailable',
        id: targetEngineId,
        message: targetAvailability?.reason ?? `Engine '${targetEngineId}' is unavailable on this host.`,
      });
    }

    const warnings: string[] = [];
    if (preservedSessionCount > 0 || preservedSourceRefCount > 0) {
      warnings.push(
        `Switching preserves ${preservedSessionCount} session(s) and ${preservedSourceRefCount} source reference(s) without altering session history.`,
      );
    }
    if (targetEngineId === 'hermes') {
      warnings.push('Hermes Agent manages its own tool approvals and is not certified as an Extalia Native engine.');
    }

    return {
      workspaceId: workspace.workspaceId,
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
  }

  overview(): Promise<WorkspaceEngineOverview> {
    return this.serial(async () => {
      const profileId = this.deps.getProfileId();
      const workspaces = this.deps.listWorkspaces();
      const previousLength = this.state.identities.length;
      let createdAny = false;
      for (const workspace of workspaces) {
        const { created } = await this.ensureWorkspaceIdentityLocked(workspace, false);
        if (created) createdAny = true;
      }
      if (createdAny) {
        try {
          await this.persist();
        } catch (error) {
          this.state.identities.length = previousLength;
          throw error;
        }
      }

      const [availableEngines, identities] = await Promise.all([
        this.availableEngines(),
        Promise.all(
          workspaces.map(async workspace => {
            const identity = this.state.identities.find(item => item.workspaceId === workspace.workspaceId)!;
            const safetyBlockers = await this.collectSafetyBlockers(workspace.workspaceId, identity.profileId);
            const stateDigest = computeEngineStateDigest({
              profileId: identity.profileId,
              workspaceId: identity.workspaceId,
              engineId: identity.engineId,
              currentGeneration: identity.currentGeneration,
              engineInstanceId: identity.engineInstanceId,
              status: identity.status,
              blockers: safetyBlockers,
            });
            const view = structuredClone(identity);
            view.stateDigest = stateDigest;
            if (workspace.workspaceName !== undefined) {
              view.workspaceName = workspace.workspaceName;
            }
            return view;
          }),
        ),
      ]);

      const visibleIdentities = identities.filter(identity => identity.profileId === profileId);
      const recentReceipts = structuredClone(
        this.state.receipts
          .filter(receipt => receipt.profileId === profileId)
          .slice(-MAX_OVERVIEW_RECEIPTS)
          .reverse(),
      );

      return {
        profileId,
        availableEngines,
        identities: visibleIdentities,
        recentReceipts,
      };
    });
  }

  previewSwitch(workspaceId: string, targetEngineId: EngineKind): Promise<WorkspaceEngineSwitchPreview> {
    const input = normalizeWorkspaceEngineSwitchPreviewInput({ workspaceId, targetEngineId });
    return this.serial(async () => {
      const workspace = this.deps.listWorkspaces().find(item => item.workspaceId === input.workspaceId);
      if (!workspace) {
        throw new EngineIdentityError('That workspace no longer exists.');
      }
      const { identity } = await this.ensureWorkspaceIdentityLocked(workspace, true);
      return this.buildPreviewLocked(workspace, identity, input.targetEngineId);
    });
  }

  commitSwitch(rawInput: CommitWorkspaceEngineSwitchInput): Promise<WorkspaceEngineSwitchReceipt> {
    const input = normalizeCommitWorkspaceEngineSwitchInput(rawInput);
    return this.serial(async () => {
      const currentProfileId = this.deps.getProfileId();

      if (input.switchKey !== undefined) {
        const existingReceipt = this.state.receipts.find(receipt => receipt.switchKey === input.switchKey);
        if (existingReceipt) {
          const matchesSameSwitch = (
            existingReceipt.profileId === currentProfileId
            && existingReceipt.workspaceId === input.workspaceId
            && existingReceipt.toEngineId === input.targetEngineId
            && existingReceipt.previousGeneration === input.expectedGeneration
            && existingReceipt.actor === input.actor
            && existingReceipt.reason === input.reason
          );
          if (matchesSameSwitch) {
            return structuredClone(existingReceipt);
          }
          throw new EngineIdentityError('This switch key was already used for a different engine switch.');
        }
      }

      const workspace = this.deps.listWorkspaces().find(item => item.workspaceId === input.workspaceId);
      if (!workspace) {
        throw new EngineIdentityError('That workspace no longer exists.');
      }
      const { identity } = await this.ensureWorkspaceIdentityLocked(workspace, true);
      const preview = await this.buildPreviewLocked(workspace, identity, input.targetEngineId);

      if (identity.currentGeneration !== input.expectedGeneration) {
        throw new EngineIdentityError('Workspace engine generation changed. Refresh preview before switching.');
      }
      if (preview.expectedStateDigest !== input.expectedStateDigest) {
        throw new EngineIdentityError('Workspace engine state digest is stale. Refresh preview before switching.');
      }
      if (!preview.canSwitch) {
        throw new EngineIdentityError(preview.blockers[0]?.message ?? 'Workspace engine switch is blocked.');
      }

      const committedAt = this.nowIso();
      const previousIdentity = structuredClone(identity);
      const previousReceiptsLength = this.state.receipts.length;

      const previousGeneration = identity.currentGeneration;
      const previousEngineId = identity.engineId;
      const newGeneration = previousGeneration + 1;
      const newEngineInstanceId = buildEngineInstanceId(
        identity.profileId,
        workspace.workspaceId,
        input.targetEngineId,
        newGeneration,
      );

      const priorRecord = identity.history[identity.history.length - 1];
      if (!priorRecord || priorRecord.generation !== previousGeneration) {
        throw new EngineIdentityStoreError('Workspace engine generation history is inconsistent.');
      }
      priorRecord.retiredAt = committedAt;
      priorRecord.switchedBy = input.actor;
      priorRecord.switchReason = input.reason;

      const nextRecord: WorkspaceEngineGenerationRecord = {
        generation: newGeneration,
        engineId: input.targetEngineId,
        profileId: identity.profileId,
        engineInstanceId: newEngineInstanceId,
        startedAt: committedAt,
        previousGeneration,
        preservedSourceRefs: true,
      };

      identity.history.push(nextRecord);
      identity.currentGeneration = newGeneration;
      identity.engineId = input.targetEngineId;
      identity.engineInstanceId = newEngineInstanceId;
      identity.status = 'active';
      identity.updatedAt = committedAt;
      if (workspace.workspaceName !== undefined) {
        identity.workspaceName = workspace.workspaceName;
      }
      identity.stateDigest = computeEngineStateDigest({
        profileId: identity.profileId,
        workspaceId: workspace.workspaceId,
        engineId: identity.engineId,
        currentGeneration: newGeneration,
        engineInstanceId: newEngineInstanceId,
        status: identity.status,
        blockers: [],
      });

      const receipt: WorkspaceEngineSwitchReceipt = {
        receiptId: `esr-${randomBytes(6).toString('hex')}`,
        switchKey: input.switchKey ?? `sw-${randomBytes(8).toString('hex')}`,
        workspaceId: workspace.workspaceId,
        profileId: identity.profileId,
        fromEngineId: previousEngineId,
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
      this.state.receipts.push(receipt);

      try {
        if (
          (input.targetEngineId === 'extalia-native' || input.targetEngineId === 'hermes')
          && workspace.runtime !== input.targetEngineId
        ) {
          await this.deps.updateWorkspaceRuntime(workspace.workspaceId, input.targetEngineId);
        }
        await this.persist();
      } catch (error) {
        Object.assign(identity, previousIdentity);
        identity.history = previousIdentity.history;
        this.state.receipts.length = previousReceiptsLength;
        throw error;
      }

      return structuredClone(receipt);
    });
  }

  verifyGeneration(rawInput: {
    workspaceId: string;
    generation: number;
    profileId?: string;
  }): Promise<WorkspaceEngineGenerationVerification> {
    const input = normalizeVerifyWorkspaceEngineGenerationInput(rawInput);
    return this.serial(async () => {
      const currentProfileId = this.deps.getProfileId();
      const expectedProfileId = input.profileId ?? currentProfileId;
      const workspace = this.deps.listWorkspaces().find(item => item.workspaceId === input.workspaceId);
      const existing = this.state.identities.find(item => item.workspaceId === input.workspaceId);

      if (!workspace) {
        if (existing && existing.profileId !== expectedProfileId) {
          return {
            workspaceId: input.workspaceId,
            profileId: expectedProfileId,
            checkedGeneration: input.generation,
            valid: false,
            currentGeneration: existing.currentGeneration,
            currentEngineId: existing.engineId,
            currentEngineInstanceId: existing.engineInstanceId,
            reason: 'profile_mismatch',
          };
        }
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

      const { identity } = await this.ensureWorkspaceIdentityLocked(workspace, true);

      if (identity.profileId !== expectedProfileId) {
        return {
          workspaceId: input.workspaceId,
          profileId: expectedProfileId,
          checkedGeneration: input.generation,
          valid: false,
          currentGeneration: identity.currentGeneration,
          currentEngineId: identity.engineId,
          currentEngineInstanceId: identity.engineInstanceId,
          reason: 'profile_mismatch',
        };
      }
      if (input.generation < identity.currentGeneration) {
        return {
          workspaceId: input.workspaceId,
          profileId: identity.profileId,
          checkedGeneration: input.generation,
          valid: false,
          currentGeneration: identity.currentGeneration,
          currentEngineId: identity.engineId,
          currentEngineInstanceId: identity.engineInstanceId,
          reason: 'old_generation_fenced',
        };
      }
      if (input.generation > identity.currentGeneration) {
        return {
          workspaceId: input.workspaceId,
          profileId: identity.profileId,
          checkedGeneration: input.generation,
          valid: false,
          currentGeneration: identity.currentGeneration,
          currentEngineId: identity.engineId,
          currentEngineInstanceId: identity.engineInstanceId,
          reason: 'future_generation_invalid',
        };
      }

      const valid = isEngineGenerationCurrent(identity, input.generation, expectedProfileId);
      return {
        workspaceId: input.workspaceId,
        profileId: identity.profileId,
        checkedGeneration: input.generation,
        valid,
        currentGeneration: identity.currentGeneration,
        currentEngineId: identity.engineId,
        currentEngineInstanceId: identity.engineInstanceId,
      };
    });
  }
}

/**
 * Open the durable host engine identity store (`state/engine-identities.json`).
 * Fails closed on corrupt JSON, mismatched schema, or tampered generations without modifying the file.
 */
export async function createEngineIdentityService(deps: EngineIdentityDeps): Promise<EngineIdentityService> {
  let stored: unknown;
  try {
    stored = await readJson<unknown>(deps.storeFile, undefined);
  } catch (error) {
    if (error instanceof CorruptFileError) {
      throw new EngineIdentityStoreError(error.message);
    }
    throw error;
  }
  const state: StoredEngineIdentityState = stored === undefined
    ? { schema: ENGINE_IDENTITY_STORE_SCHEMA, identities: [], receipts: [] }
    : decodeStore(stored);
  return new HostEngineIdentityService(deps, state);
}
