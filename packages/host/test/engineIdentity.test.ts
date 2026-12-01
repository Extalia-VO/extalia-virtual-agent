import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildEngineInstanceId, type WorkerLeaseView } from '@extalia/platform';
import {
  ENGINE_IDENTITY_STORE_SCHEMA,
  EngineIdentityError,
  EngineIdentityStoreError,
  createEngineIdentityService,
  type EngineIdentityWorkspaceSnapshot,
} from '../src/engineIdentity.js';
import { createAgentHost, type AgentHostRuntime } from '../src/service.js';
import { mockModelDiscovery } from './modelDiscoveryFixture.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function makeTempRoot(prefix = 'extalia-engine-identity-'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function makeLease(overrides: Partial<WorkerLeaseView> = {}): WorkerLeaseView {
  return {
    leaseId: 'wl-111111111111',
    ownerId: 'host-1',
    taskId: 'task-1',
    sessionId: 's_session1',
    missionId: 'mission-1',
    fencingToken: 1,
    status: 'active',
    acquiredAt: '2026-11-29T10:00:00.000Z',
    heartbeatAt: '2026-11-29T10:00:00.000Z',
    leaseExpiresAt: '2026-11-29T10:05:00.000Z',
    ...overrides,
  };
}

function createHarness(
  storeFile: string,
  options: {
    profileId?: string;
    workspaces?: EngineIdentityWorkspaceSnapshot[];
    hermesAvailable?: boolean;
    activeSessionIds?: string[];
    activeMissionIds?: string[];
    leases?: WorkerLeaseView[];
    pendingApprovalIds?: string[];
    sessionCount?: number;
    sourceRefCount?: number;
    now?: () => string;
  } = {},
) {
  const workspaces = options.workspaces ?? [
    { workspaceId: 'w_alpha', workspaceName: 'Alpha Workspace', runtime: 'extalia-native' },
  ];
  const runtimeUpdates: Array<{ workspaceId: string; targetEngineId: 'extalia-native' | 'hermes' }> = [];
  let hermesAvailable = options.hermesAvailable ?? true;
  let activeSessionIds = options.activeSessionIds ?? [];
  let activeMissionIds = options.activeMissionIds ?? [];
  let leases = options.leases ?? [];
  let pendingApprovalIds = options.pendingApprovalIds ?? [];
  let sessionCount = options.sessionCount ?? 0;
  let sourceRefCount = options.sourceRefCount ?? 0;
  let tick = 0;

  const servicePromise = createEngineIdentityService({
    storeFile,
    getProfileId: () => options.profileId ?? 'profile-a',
    listWorkspaces: () => workspaces,
    isHermesAvailable: () => hermesAvailable,
    listActiveSessionIds: () => activeSessionIds,
    listActiveMissionIds: () => activeMissionIds,
    listWorkerLeases: () => leases,
    listPendingApprovalIds: () => pendingApprovalIds,
    countPreservedSessions: () => sessionCount,
    countPreservedSourceRefs: () => sourceRefCount,
    updateWorkspaceRuntime: async (workspaceId, targetEngineId) => {
      runtimeUpdates.push({ workspaceId, targetEngineId });
      const target = workspaces.find(item => item.workspaceId === workspaceId);
      if (target) target.runtime = targetEngineId;
    },
    now: options.now ?? (() => `2026-11-29T12:00:${String(tick++).padStart(2, '0')}.000Z`),
  });

  return {
    servicePromise,
    workspaces,
    runtimeUpdates,
    setHermesAvailable(value: boolean) { hermesAvailable = value; },
    setActiveSessionIds(ids: string[]) { activeSessionIds = ids; },
    setActiveMissionIds(ids: string[]) { activeMissionIds = ids; },
    setLeases(next: WorkerLeaseView[]) { leases = next; },
    setPendingApprovalIds(ids: string[]) { pendingApprovalIds = ids; },
    setCounts(sessions: number, sourceRefs: number) {
      sessionCount = sessions;
      sourceRefCount = sourceRefs;
    },
  };
}

async function openHost(
  dataDirectory: string,
  homeDirectory: string,
  extraEnv: Record<string, string | undefined> = {},
): Promise<AgentHostRuntime> {
  const fetchImpl: NonNullable<Parameters<typeof createAgentHost>[0]['fetch']> = async url => {
    if (String(url).endsWith('/models')) {
      return Response.json({ data: [{ id: 'mock-model' }] });
    }
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  };
  return createAgentHost({
    kind: 'desktop',
    version: '0.0.0-test',
    dataDirectory,
    homeDirectory,
    importHome: homeDirectory,
    observationIntervalMs: 60_000,
    env: {
      EXTALIA_SECRET_STORE: 'memory',
      PATH: '',
      HOME: homeDirectory,
      ...extraEnv,
    },
    fetch: fetchImpl,
    modelDiscovery: mockModelDiscovery(fetchImpl),
    knowledge: { autoSyncAfterMs: Infinity, watcher: false },
  });
}

describe('EngineIdentityService (V2-07 / #45)', () => {
  it('AR-14: isolates engine instances and generation verification across profiles', async () => {
    const root = await makeTempRoot();
    const sharedWorkspaceId = 'w_shared';

    const harnessA = createHarness(path.join(root, 'profile-a', 'engine-identities.json'), {
      profileId: 'profile-a',
      workspaces: [{ workspaceId: sharedWorkspaceId, workspaceName: 'Workspace', runtime: 'extalia-native' }],
    });
    const harnessB = createHarness(path.join(root, 'profile-b', 'engine-identities.json'), {
      profileId: 'profile-b',
      workspaces: [{ workspaceId: sharedWorkspaceId, workspaceName: 'Workspace', runtime: 'extalia-native' }],
    });

    const serviceA = await harnessA.servicePromise;
    const serviceB = await harnessB.servicePromise;

    const overviewA = await serviceA.overview();
    const overviewB = await serviceB.overview();

    expect(overviewA.profileId).toBe('profile-a');
    expect(overviewB.profileId).toBe('profile-b');
    expect(overviewA.identities[0]!.engineInstanceId).toBe(
      buildEngineInstanceId('profile-a', sharedWorkspaceId, 'extalia-native', 1),
    );
    expect(overviewB.identities[0]!.engineInstanceId).toBe(
      buildEngineInstanceId('profile-b', sharedWorkspaceId, 'extalia-native', 1),
    );
    expect(overviewA.identities[0]!.engineInstanceId).not.toBe(overviewB.identities[0]!.engineInstanceId);

    const sameProfileCheck = await serviceA.verifyGeneration({
      workspaceId: sharedWorkspaceId,
      generation: 1,
      profileId: 'profile-a',
    });
    expect(sameProfileCheck).toMatchObject({
      workspaceId: sharedWorkspaceId,
      profileId: 'profile-a',
      checkedGeneration: 1,
      valid: true,
      currentGeneration: 1,
    });

    const crossProfileCheckA = await serviceA.verifyGeneration({
      workspaceId: sharedWorkspaceId,
      generation: 1,
      profileId: 'profile-b',
    });
    expect(crossProfileCheckA).toMatchObject({
      workspaceId: sharedWorkspaceId,
      profileId: 'profile-b',
      checkedGeneration: 1,
      valid: false,
      reason: 'profile_mismatch',
    });

    const crossProfileCheckB = await serviceB.verifyGeneration({
      workspaceId: sharedWorkspaceId,
      generation: 1,
      profileId: 'profile-a',
    });
    expect(crossProfileCheckB).toMatchObject({
      workspaceId: sharedWorkspaceId,
      profileId: 'profile-a',
      checkedGeneration: 1,
      valid: false,
      reason: 'profile_mismatch',
    });
  });

  it('migrates legacy workspaces lazily on generation 1 while preserving sessions and source refs', async () => {
    const root = await makeTempRoot();
    const storeFile = path.join(root, 'state', 'engine-identities.json');
    const harness = createHarness(storeFile, {
      profileId: 'default',
      workspaces: [
        { workspaceId: 'w_native', workspaceName: 'Native', runtime: 'extalia-native' },
        { workspaceId: 'w_hermes', workspaceName: 'Hermes', runtime: 'hermes' },
        { workspaceId: 'w_observe', workspaceName: 'Observe', runtime: 'observe-only' },
      ],
      sessionCount: 4,
      sourceRefCount: 7,
    });

    const service = await harness.servicePromise;
    const overview = await service.overview();

    expect(overview.identities).toHaveLength(3);
    expect(overview.identities.map(item => [item.workspaceId, item.engineId, item.currentGeneration])).toEqual([
      ['w_native', 'extalia-native', 1],
      ['w_hermes', 'hermes', 1],
      ['w_observe', 'observe-only', 1],
    ]);
    for (const identity of overview.identities) {
      expect(identity.history).toHaveLength(1);
      expect(identity.history[0]).toMatchObject({
        generation: 1,
        engineId: identity.engineId,
        profileId: 'default',
        preservedSourceRefs: true,
      });
    }

    const preview = await service.previewSwitch('w_native', 'hermes');
    expect(preview.preservedSessionCount).toBe(4);
    expect(preview.preservedSourceRefCount).toBe(7);
    expect(preview.expectedStateDigest).toBe(overview.identities[0]!.stateDigest);

    if (process.platform !== 'win32') {
      const info = await stat(storeFile);
      expect(info.mode & 0o777).toBe(0o600);
    }
  });

  it('reports all safety and availability blockers accurately', async () => {
    const root = await makeTempRoot();
    const storeFile = path.join(root, 'engine-identities.json');
    const harness = createHarness(storeFile, {
      hermesAvailable: false,
      activeSessionIds: ['s_active1'],
      activeMissionIds: ['m_active1'],
      leases: [
        makeLease({ leaseId: 'wl-aaaaaaaaaaaa', status: 'active' }),
        makeLease({ leaseId: 'wl-bbbbbbbbbbbb', status: 'quarantined' }),
      ],
      pendingApprovalIds: ['apr-1'],
    });
    const service = await harness.servicePromise;

    const engines = await service.availableEngines();
    expect(engines).toEqual([
      { engineId: 'extalia-native', available: true, certified: true },
      { engineId: 'hermes', available: false, certified: false, reason: 'Hermes CLI binary was not detected on this host.' },
      { engineId: 'observe-only', available: true, certified: true },
      { engineId: 'opencode', available: false, certified: false, reason: 'Planned engine; adapter not certified in this build.' },
      { engineId: 'openclaw', available: false, certified: false, reason: 'Planned engine; adapter not certified in this build.' },
    ]);

    const hermesPreview = await service.previewSwitch('w_alpha', 'hermes');
    expect(hermesPreview.canSwitch).toBe(false);
    expect(hermesPreview.blockers.map(item => item.kind)).toEqual(
      expect.arrayContaining([
        'active-session',
        'active-mission',
        'active-worker-lease',
        'quarantined-worker-lease',
        'pending-approval',
        'engine-unavailable',
      ]),
    );

    const sameEnginePreview = await service.previewSwitch('w_alpha', 'extalia-native');
    expect(sameEnginePreview.canSwitch).toBe(false);
    expect(sameEnginePreview.blockers.some(item => item.kind === 'same-engine')).toBe(true);

    const openCodePreview = await service.previewSwitch('w_alpha', 'opencode');
    expect(openCodePreview.canSwitch).toBe(false);
    expect(openCodePreview.blockers.some(item => item.kind === 'engine-unavailable' && item.id === 'opencode')).toBe(true);

    const openClawPreview = await service.previewSwitch('w_alpha', 'openclaw');
    expect(openClawPreview.canSwitch).toBe(false);
    expect(openClawPreview.blockers.some(item => item.kind === 'engine-unavailable' && item.id === 'openclaw')).toBe(true);

    await expect(service.commitSwitch({
      workspaceId: 'w_alpha',
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: hermesPreview.expectedStateDigest,
      actor: 'operator',
      reason: 'blocked attempt',
    })).rejects.toThrow(EngineIdentityError);
  });

  it('AR-14: refuses stale expectedStateDigest and stale expectedGeneration', async () => {
    const root = await makeTempRoot();
    const storeFile = path.join(root, 'engine-identities.json');
    const harness = createHarness(storeFile, { hermesAvailable: true });
    const service = await harness.servicePromise;

    const cleanPreview = await service.previewSwitch('w_alpha', 'hermes');
    expect(cleanPreview.canSwitch).toBe(true);

    // Live state changes after preview: an active session appears -> digest becomes stale.
    harness.setActiveSessionIds(['s_late']);
    await expect(service.commitSwitch({
      workspaceId: 'w_alpha',
      targetEngineId: 'hermes',
      expectedGeneration: cleanPreview.currentGeneration,
      expectedStateDigest: cleanPreview.expectedStateDigest,
      actor: 'operator',
      reason: 'stale digest test',
    })).rejects.toThrow(/stale/i);

    // Session finishes and a valid switch commits generation 1 -> 2.
    harness.setActiveSessionIds([]);
    const refreshed = await service.previewSwitch('w_alpha', 'hermes');
    await service.commitSwitch({
      workspaceId: 'w_alpha',
      targetEngineId: 'hermes',
      expectedGeneration: refreshed.currentGeneration,
      expectedStateDigest: refreshed.expectedStateDigest,
      actor: 'operator',
      reason: 'valid switch',
    });

    // Attempting another switch with generation 1 is refused.
    await expect(service.commitSwitch({
      workspaceId: 'w_alpha',
      targetEngineId: 'extalia-native',
      expectedGeneration: 1,
      expectedStateDigest: refreshed.expectedStateDigest,
      actor: 'operator',
      reason: 'stale generation test',
    })).rejects.toThrow(/generation changed/i);
  });

  it('AR-24: increments generation monotonically, retires history, fences old generation after reload, and handles idempotent/conflicting switchKeys', async () => {
    const root = await makeTempRoot();
    const storeFile = path.join(root, 'engine-identities.json');
    const harness = createHarness(storeFile, { hermesAvailable: true });
    const service = await harness.servicePromise;

    const preview = await service.previewSwitch('w_alpha', 'hermes');
    expect(preview.canSwitch).toBe(true);
    expect(preview.currentGeneration).toBe(1);
    expect(preview.nextGeneration).toBe(2);

    const receipt = await service.commitSwitch({
      workspaceId: 'w_alpha',
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: preview.expectedStateDigest,
      actor: 'operator-1',
      reason: 'Adopt Hermes runtime for this workspace',
      switchKey: 'switch-alpha-1',
    });

    expect(receipt).toMatchObject({
      switchKey: 'switch-alpha-1',
      workspaceId: 'w_alpha',
      profileId: 'profile-a',
      fromEngineId: 'extalia-native',
      toEngineId: 'hermes',
      previousGeneration: 1,
      newGeneration: 2,
      newEngineInstanceId: buildEngineInstanceId('profile-a', 'w_alpha', 'hermes', 2),
      actor: 'operator-1',
      reason: 'Adopt Hermes runtime for this workspace',
      preservedSourceRefs: true,
      oldGenerationFenced: true,
    });
    expect(harness.runtimeUpdates).toEqual([{ workspaceId: 'w_alpha', targetEngineId: 'hermes' }]);

    // Idempotent replay returns exact same receipt without incrementing generation.
    const replay = await service.commitSwitch({
      workspaceId: 'w_alpha',
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: preview.expectedStateDigest,
      actor: 'operator-1',
      reason: 'Adopt Hermes runtime for this workspace',
      switchKey: 'switch-alpha-1',
    });
    expect(replay).toEqual(receipt);
    expect((await service.overview()).identities[0]!.currentGeneration).toBe(2);

    // Conflicting switchKey reuse is rejected.
    await expect(service.commitSwitch({
      workspaceId: 'w_alpha',
      targetEngineId: 'observe-only',
      expectedGeneration: 2,
      expectedStateDigest: (await service.overview()).identities[0]!.stateDigest,
      actor: 'operator-1',
      reason: 'Different switch reusing key',
      switchKey: 'switch-alpha-1',
    })).rejects.toThrow(/already used/i);

    // Reload service from disk and verify history, fencing of gen 1, validity of gen 2, and rejection of gen 3.
    const reloadedHarness = createHarness(storeFile, {
      profileId: 'profile-a',
      workspaces: [{ workspaceId: 'w_alpha', workspaceName: 'Alpha Workspace', runtime: 'hermes' }],
    });
    const reloaded = await reloadedHarness.servicePromise;
    const overview = await reloaded.overview();
    expect(overview.identities[0]!.currentGeneration).toBe(2);
    expect(overview.identities[0]!.engineId).toBe('hermes');
    expect(overview.identities[0]!.history).toHaveLength(2);
    expect(overview.identities[0]!.history[0]).toMatchObject({
      generation: 1,
      engineId: 'extalia-native',
      switchedBy: 'operator-1',
      switchReason: 'Adopt Hermes runtime for this workspace',
      preservedSourceRefs: true,
    });
    expect(overview.identities[0]!.history[0]!.retiredAt).toBeDefined();
    expect(overview.identities[0]!.history[1]).toMatchObject({
      generation: 2,
      previousGeneration: 1,
      engineId: 'hermes',
      preservedSourceRefs: true,
    });

    expect(await reloaded.verifyGeneration({ workspaceId: 'w_alpha', generation: 1 })).toMatchObject({
      valid: false,
      currentGeneration: 2,
      reason: 'old_generation_fenced',
    });
    expect(await reloaded.verifyGeneration({ workspaceId: 'w_alpha', generation: 2 })).toMatchObject({
      valid: true,
      currentGeneration: 2,
      currentEngineId: 'hermes',
    });
    expect(await reloaded.verifyGeneration({ workspaceId: 'w_alpha', generation: 3 })).toMatchObject({
      valid: false,
      currentGeneration: 2,
      reason: 'future_generation_invalid',
    });
    expect(await reloaded.verifyGeneration({ workspaceId: 'w_missing', generation: 1 })).toMatchObject({
      valid: false,
      reason: 'workspace_not_found',
    });
  });

  it('fails closed on corrupt JSON, mismatched schema, negative/non-integer generation, or future tamper', async () => {
    const root = await makeTempRoot();

    // 1. Corrupt JSON file is left untouched.
    const corruptFile = path.join(root, 'corrupt.json');
    await writeFile(corruptFile, '{not-json', 'utf8');
    await expect(createHarness(corruptFile).servicePromise).rejects.toThrow(EngineIdentityStoreError);
    expect(await readFile(corruptFile, 'utf8')).toBe('{not-json');

    // 2. Mismatched schema fails closed.
    const badSchemaFile = path.join(root, 'bad-schema.json');
    await writeFile(badSchemaFile, JSON.stringify({ schema: 'extalia.engine-identities.v99', identities: [], receipts: [] }), 'utf8');
    await expect(createHarness(badSchemaFile).servicePromise).rejects.toThrow(EngineIdentityStoreError);

    // 3. Negative or non-integer generation on disk fails closed.
    const negativeGenFile = path.join(root, 'negative-gen.json');
    await writeFile(negativeGenFile, JSON.stringify({
      schema: ENGINE_IDENTITY_STORE_SCHEMA,
      identities: [{
        workspaceId: 'w_alpha',
        profileId: 'profile-a',
        currentGeneration: -1,
        engineId: 'extalia-native',
        engineInstanceId: buildEngineInstanceId('profile-a', 'w_alpha', 'extalia-native', 1),
        status: 'active',
        stateDigest: 'a'.repeat(64),
        updatedAt: '2026-11-29T12:00:00.000Z',
        history: [],
      }],
      receipts: [],
    }), 'utf8');
    await expect(createHarness(negativeGenFile).servicePromise).rejects.toThrow(EngineIdentityStoreError);

    const floatGenFile = path.join(root, 'float-gen.json');
    await writeFile(floatGenFile, JSON.stringify({
      schema: ENGINE_IDENTITY_STORE_SCHEMA,
      identities: [{
        workspaceId: 'w_alpha',
        profileId: 'profile-a',
        currentGeneration: 1.5,
        engineId: 'extalia-native',
        engineInstanceId: buildEngineInstanceId('profile-a', 'w_alpha', 'extalia-native', 1),
        status: 'active',
        stateDigest: 'a'.repeat(64),
        updatedAt: '2026-11-29T12:00:00.000Z',
        history: [],
      }],
      receipts: [],
    }), 'utf8');
    await expect(createHarness(floatGenFile).servicePromise).rejects.toThrow(EngineIdentityStoreError);

    // 4. Future generation tamper (currentGeneration bumped without matching history / receipt ahead of generation) fails closed.
    const validFile = path.join(root, 'tampered.json');
    const validService = await createHarness(validFile).servicePromise;
    await validService.overview();
    const parsed = JSON.parse(await readFile(validFile, 'utf8')) as {
      schema: string;
      identities: Array<Record<string, unknown>>;
      receipts: unknown[];
    };
    parsed.identities[0]!.currentGeneration = 5;
    await writeFile(validFile, JSON.stringify(parsed), 'utf8');
    await expect(createHarness(validFile).servicePromise).rejects.toThrow(EngineIdentityStoreError);
  });

  it('exposes all 4 EngineIdentity RPC methods end-to-end on createAgentHost', async () => {
    const root = await makeTempRoot();
    const data = path.join(root, 'data');
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });

    const hermesBin = path.join(root, 'hermes-bin');
    await writeFile(hermesBin, '#!/usr/bin/env sh\necho "hermes mock"\n', 'utf8');
    await chmod(hermesBin, 0o755);

    const hostRuntime = await openHost(data, home, { EXTALIA_HERMES_BIN: hermesBin });
    try {
      const connState = await hostRuntime.host.saveConnection({
        name: 'Mock Provider',
        preset: 'custom',
        api: 'openai-chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'mock-model',
        credential: { kind: 'none' },
        features: { memory: 'off', skills: 'off', history: true },
      });
      const wsState = await hostRuntime.host.saveWorkspace({
        name: 'Host Engine Workspace',
        projectLocation: project,
        connectionId: connState.connections[0]!.id,
        permissions: { fileWrite: 'ask', commands: 'ask' },
      });
      const workspace = wsState.workspaces[0]!;
      const session = await hostRuntime.host.createSession(workspace.id);

      const overview = await hostRuntime.host.listWorkspaceEngines!();
      expect(overview.profileId).toBe('default');
      expect(overview.identities).toHaveLength(1);
      expect(overview.identities[0]).toMatchObject({
        workspaceId: workspace.id,
        engineId: 'extalia-native',
        currentGeneration: 1,
      });

      const preview = await hostRuntime.host.previewWorkspaceEngineSwitch!(workspace.id, 'hermes');
      expect(preview.canSwitch).toBe(true);
      expect(preview.preservedSessionCount).toBe(1);
      expect(preview.preservedSourceRefCount).toBeGreaterThanOrEqual(1);

      const receipt = await hostRuntime.host.commitWorkspaceEngineSwitch!({
        workspaceId: workspace.id,
        targetEngineId: 'hermes',
        expectedGeneration: preview.currentGeneration,
        expectedStateDigest: preview.expectedStateDigest,
        actor: 'host-test',
        reason: 'Switch host workspace to Hermes',
        switchKey: 'host-switch-1',
      });
      expect(receipt.newGeneration).toBe(2);
      expect(receipt.toEngineId).toBe('hermes');

      const updatedState = await hostRuntime.host.getState();
      expect(updatedState.workspaces[0]!.runtimeId).toBe('hermes');
      expect(updatedState.sessions.find(item => item.id === session.id)?.connectionId).toBe(connState.connections[0]!.id);
    } finally {
      await hostRuntime.close();
    }

    // Reopen host and verify generation 1 remains fenced while generation 2 is active.
    const reopened = await openHost(data, home, { EXTALIA_HERMES_BIN: hermesBin });
    try {
      const overview = await reopened.host.listWorkspaceEngines!();
      const workspaceId = overview.identities[0]!.workspaceId;
      expect(overview.identities[0]!.currentGeneration).toBe(2);
      expect(overview.identities[0]!.engineId).toBe('hermes');

      const oldCheck = await reopened.host.verifyWorkspaceEngineGeneration!(workspaceId, 1);
      expect(oldCheck).toMatchObject({ valid: false, reason: 'old_generation_fenced', currentGeneration: 2 });

      const currentCheck = await reopened.host.verifyWorkspaceEngineGeneration!(workspaceId, 2);
      expect(currentCheck).toMatchObject({ valid: true, currentGeneration: 2, currentEngineId: 'hermes' });
    } finally {
      await reopened.close();
    }
  });
});
