import { describe, expect, it } from 'vitest';
import {
  buildEngineInstanceId,
  computeEngineStateDigest,
  ENGINE_IDENTITY_HOST_METHODS,
  isEngineGenerationCurrent,
  isEngineKind,
  normalizeCommitWorkspaceEngineSwitchInput,
  normalizeVerifyWorkspaceEngineGenerationInput,
  normalizeWorkspaceEngineSwitchPreviewInput,
  requiredBridgeScopeForMethod,
} from '../src/index.js';

describe('V2-07 engine identity contracts, fencing & validation', () => {
  it('generates deterministic profile-bound engine instance ids and order-independent digests', () => {
    const idA = buildEngineInstanceId('prof-alpha', 'ws-1', 'extalia-native', 1);
    const idB = buildEngineInstanceId('prof-alpha', 'ws-1', 'extalia-native', 1);
    const idOtherProfile = buildEngineInstanceId('prof-beta', 'ws-1', 'extalia-native', 1);
    const idNextGen = buildEngineInstanceId('prof-alpha', 'ws-1', 'extalia-native', 2);

    expect(idA).toBe(idB);
    expect(idA).toMatch(/^eng_extalia-native_g1_[a-f0-9]{12}$/);
    expect(idOtherProfile).not.toBe(idA);
    expect(idNextGen).not.toBe(idA);

    const d1 = computeEngineStateDigest({
      profileId: 'prof-alpha',
      workspaceId: 'ws-1',
      engineId: 'extalia-native',
      currentGeneration: 1,
      engineInstanceId: idA,
      status: 'active',
      blockers: [
        { kind: 'active-mission', id: 'm-1', message: 'Mission running' },
        { kind: 'active-session', id: 's-1', message: 'Session active' },
      ],
    });
    const d2 = computeEngineStateDigest({
      profileId: 'prof-alpha',
      workspaceId: 'ws-1',
      engineId: 'extalia-native',
      currentGeneration: 1,
      engineInstanceId: idA,
      status: 'active',
      blockers: [
        { kind: 'active-session', id: 's-1', message: 'Session active' },
        { kind: 'active-mission', id: 'm-1', message: 'Mission running' },
      ],
    });
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^[a-f0-9]{64}$/);
  });

  it('fences retired generations and foreign profiles (AR-14, AR-24)', () => {
    const identity = {
      profileId: 'prof-work',
      currentGeneration: 3,
      status: 'active' as const,
    };
    expect(isEngineGenerationCurrent(identity, 3, 'prof-work')).toBe(true);
    expect(isEngineGenerationCurrent(identity, 2, 'prof-work')).toBe(false);
    expect(isEngineGenerationCurrent(identity, 4, 'prof-work')).toBe(false);
    expect(isEngineGenerationCurrent(identity, 3, 'prof-personal')).toBe(false);
    expect(isEngineGenerationCurrent({ ...identity, status: 'draining' }, 3, 'prof-work')).toBe(false);
  });

  it('validates engine ids, preview, switch commit, and generation verification inputs strictly', () => {
    expect(isEngineKind('extalia-native')).toBe(true);
    expect(isEngineKind('unknown-engine')).toBe(false);

    expect(normalizeWorkspaceEngineSwitchPreviewInput({ workspaceId: 'ws-1', targetEngineId: 'hermes' })).toEqual({
      workspaceId: 'ws-1',
      targetEngineId: 'hermes',
    });
    expect(() => normalizeWorkspaceEngineSwitchPreviewInput({ workspaceId: 'ws-1\n', targetEngineId: 'hermes' })).toThrow();
    expect(() => normalizeWorkspaceEngineSwitchPreviewInput({ workspaceId: 'ws-1', targetEngineId: 'bad' })).toThrow();

    const validDigest = 'a'.repeat(64);
    expect(normalizeCommitWorkspaceEngineSwitchInput({
      workspaceId: 'ws-1',
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: validDigest,
      actor: 'operator',
      reason: 'Need Hermes runtime for task',
      switchKey: 'sw-key-1',
    })).toEqual({
      workspaceId: 'ws-1',
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: validDigest,
      actor: 'operator',
      reason: 'Need Hermes runtime for task',
      switchKey: 'sw-key-1',
    });
    expect(() => normalizeCommitWorkspaceEngineSwitchInput({
      workspaceId: 'ws-1',
      targetEngineId: 'hermes',
      expectedGeneration: 0,
      expectedStateDigest: validDigest,
      actor: 'operator',
      reason: 'reason',
    })).toThrow();
    expect(() => normalizeCommitWorkspaceEngineSwitchInput({
      workspaceId: 'ws-1',
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: 'not-a-digest',
      actor: 'operator',
      reason: 'reason',
    })).toThrow();

    expect(normalizeVerifyWorkspaceEngineGenerationInput({
      workspaceId: 'ws-1',
      generation: 2,
      profileId: 'prof-1',
    })).toEqual({
      workspaceId: 'ws-1',
      generation: 2,
      profileId: 'prof-1',
    });
  });

  it('enforces read vs admin Bridge scopes across all ENGINE_IDENTITY_HOST_METHODS', () => {
    expect(ENGINE_IDENTITY_HOST_METHODS).toHaveLength(4);
    expect(requiredBridgeScopeForMethod('listWorkspaceEngines')).toBe('read');
    expect(requiredBridgeScopeForMethod('previewWorkspaceEngineSwitch')).toBe('read');
    expect(requiredBridgeScopeForMethod('verifyWorkspaceEngineGeneration')).toBe('read');
    expect(requiredBridgeScopeForMethod('commitWorkspaceEngineSwitch')).toBe('admin');
  });
});
