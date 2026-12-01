import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { createAgentHost } from '@extalia/host';
import type {
  CommitWorkspaceEngineSwitchInput,
  WorkspaceEngineGenerationVerification,
  WorkspaceEngineOverview,
  WorkspaceEngineSwitchPreview,
  WorkspaceEngineSwitchReceipt,
} from '@extalia/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOKEN_HEADER } from '../src/bridge/server';
import { run, type CliHost } from '../src/cli';
import {
  ENGINE_USAGE,
  parseLoopbackEngineBridgeUrl,
  runEngineCommand,
  type EngineCliHost,
} from '../src/engineIdentity';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function buildOverview(): WorkspaceEngineOverview {
  return {
    profileId: 'prof-alpha',
    availableEngines: [
      { engineId: 'extalia-native', available: true, certified: true },
      { engineId: 'hermes', available: true, certified: true },
      { engineId: 'observe-only', available: true, certified: true },
      { engineId: 'opencode', available: false, certified: false, reason: 'Binary not installed' },
    ],
    identities: [
      {
        workspaceId: 'ws-alpha',
        workspaceName: 'Alpha Workspace',
        profileId: 'prof-alpha',
        currentGeneration: 2,
        engineId: 'hermes',
        engineInstanceId: 'eng_hermes_g2_0123456789ab',
        status: 'active',
        stateDigest: DIGEST_A,
        updatedAt: '2026-11-29T10:00:00.000Z',
        history: [
          {
            generation: 1,
            engineId: 'extalia-native',
            profileId: 'prof-alpha',
            engineInstanceId: 'eng_extalia-native_g1_abcdef012345',
            startedAt: '2026-11-28T09:00:00.000Z',
            retiredAt: '2026-11-29T10:00:00.000Z',
            switchedBy: 'operator',
            switchReason: 'Switch to Hermes',
            preservedSourceRefs: true,
          },
          {
            generation: 2,
            engineId: 'hermes',
            profileId: 'prof-alpha',
            engineInstanceId: 'eng_hermes_g2_0123456789ab',
            startedAt: '2026-11-29T10:00:00.000Z',
            previousGeneration: 1,
            preservedSourceRefs: true,
          },
        ],
      },
      {
        workspaceId: 'ws-beta',
        workspaceName: 'Beta Workspace',
        profileId: 'prof-alpha',
        currentGeneration: 1,
        engineId: 'extalia-native',
        engineInstanceId: 'eng_extalia-native_g1_fedcba987654',
        status: 'active',
        stateDigest: DIGEST_B,
        updatedAt: '2026-11-29T08:00:00.000Z',
        history: [
          {
            generation: 1,
            engineId: 'extalia-native',
            profileId: 'prof-alpha',
            engineInstanceId: 'eng_extalia-native_g1_fedcba987654',
            startedAt: '2026-11-29T08:00:00.000Z',
            preservedSourceRefs: true,
          },
        ],
      },
    ],
    recentReceipts: [
      {
        receiptId: 'eng-rcpt-1',
        switchKey: 'sw-1',
        workspaceId: 'ws-alpha',
        profileId: 'prof-alpha',
        fromEngineId: 'extalia-native',
        toEngineId: 'hermes',
        previousGeneration: 1,
        newGeneration: 2,
        newEngineInstanceId: 'eng_hermes_g2_0123456789ab',
        actor: 'operator',
        reason: 'Switch to Hermes',
        committedAt: '2026-11-29T10:00:00.000Z',
        preservedSourceRefs: true,
        oldGenerationFenced: true,
      },
    ],
  };
}

describe('extalia engine CLI', () => {
  let root: string;
  let homeDirectory: string;
  let dataDirectory: string;

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'extalia-engine-cli-'));
    homeDirectory = path.join(root, 'home');
    dataDirectory = path.join(root, 'extalia-data');
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(dataDirectory, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  function makeHost(
    overrides: Partial<CliHost> & {
      fetch?: typeof fetch;
      dataDirectory?: string;
      createAgentHost?: typeof createAgentHost;
    } = {},
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const value: EngineCliHost = {
      version: '0.0.0-test',
      out: line => out.push(line),
      err: line => err.push(line),
      readFile: file => readFile(file, 'utf8'),
      exists: async file => {
        try {
          await stat(file);
          return true;
        } catch {
          return false;
        }
      },
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      env: { EXTALIA_HOME: dataDirectory, EXTALIA_SECRET_STORE: 'memory' },
      homeDirectory,
      dataDirectory,
      start: async () => 0,
      update: async () => 0,
      ...overrides,
    };
    return { value, out, err };
  }

  it('includes engine <action> in extalia --help and handles help and invalid usage with exit 2', async () => {
    const helpIo = makeHost();
    expect(await run(['--help'], helpIo.value)).toBe(0);
    expect(helpIo.out.join('\n')).toContain('engine <action>');

    for (const args of [
      ['help'],
      ['--help'],
      ['-h'],
      ['status', '--help'],
      ['preview-switch', '-h'],
      ['switch', '--help'],
      ['verify', '-h'],
    ]) {
      const io = makeHost();
      expect(await runEngineCommand(io.value, args)).toBe(0);
      expect(io.out.join('\n')).toBe(ENGINE_USAGE);
      expect(io.out.join('\n')).toContain('Usage: extalia engine');
    }

    const routedHelpIo = makeHost();
    expect(await run(['engine', '--help'], routedHelpIo.value)).toBe(0);
    expect(routedHelpIo.out.join('\n')).toBe(ENGINE_USAGE);

    for (const args of [
      [],
      ['bogus'],
      ['status', '--unknown-flag'],
      ['status', '--workspace'],
      ['status', 'extra-arg'],
      ['status', '--workspace', 'ws-alpha\nbad'],
      ['status', '--workspace', 'ws-alpha', '--workspace', 'ws-beta'],
      ['preview-switch', '--workspace', 'ws-alpha'],
      ['preview-switch', '--target', 'hermes'],
      ['preview-switch', '--workspace', 'ws-alpha', '--target', 'not-an-engine'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'hermes'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'bad-engine', '--generation', '1', '--digest', DIGEST_A, '--actor', 'op', '--reason', 'test'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--generation', '1.5', '--digest', DIGEST_A, '--actor', 'op', '--reason', 'test'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--generation', '0', '--digest', DIGEST_A, '--actor', 'op', '--reason', 'test'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--generation', '-2', '--digest', DIGEST_A, '--actor', 'op', '--reason', 'test'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--generation', 'abc', '--digest', DIGEST_A, '--actor', 'op', '--reason', 'test'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--generation', '1', '--digest', 'short', '--actor', 'op', '--reason', 'test'],
      ['switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--generation', '1', '--digest', DIGEST_A, '--actor', 'op\x00', '--reason', 'test'],
      ['verify', '--workspace', 'ws-alpha'],
      ['verify', '--generation', '2'],
      ['verify', '--workspace', 'ws-alpha', '--generation', 'not-int'],
      ['verify', '--workspace', 'ws-alpha', '--generation', '0'],
      ['verify', '--workspace', 'ws-alpha', '--generation', '2', '--profile', 'prof\n1'],
      ['status', '--url', 'http://127.0.0.1:4310'],
      ['status', '--token', 'secret-tok'],
      ['status', '--url', 'http://127.0.0.1:4310', '--token', 'secret-tok', '--data-dir', dataDirectory],
    ]) {
      const io = makeHost();
      expect(await runEngineCommand(io.value, args)).toBe(2);
      expect(io.err.length).toBeGreaterThan(0);
      expect(io.err.join('\n')).not.toContain('secret-tok');
    }
  });

  it('refuses non-loopback Bridge URLs fail-closed with exit 2 and never leaks tokens', async () => {
    expect(parseLoopbackEngineBridgeUrl('http://127.0.0.1:4310')?.origin).toBe('http://127.0.0.1:4310');
    expect(parseLoopbackEngineBridgeUrl('http://localhost:4310/')?.origin).toBe('http://localhost:4310');
    expect(parseLoopbackEngineBridgeUrl('http://[::1]:4310')?.origin).toBe('http://[::1]:4310');
    expect(parseLoopbackEngineBridgeUrl('https://evil.example.com')).toBeUndefined();
    expect(parseLoopbackEngineBridgeUrl('http://evil.example.com:4310')).toBeUndefined();
    expect(parseLoopbackEngineBridgeUrl('https://127.0.0.1:4310')).toBeUndefined();
    expect(parseLoopbackEngineBridgeUrl('http://user:pass@127.0.0.1:4310')).toBeUndefined();
    expect(parseLoopbackEngineBridgeUrl('http://127.0.0.1:4310/api/call')).toBeUndefined();
    expect(parseLoopbackEngineBridgeUrl('http://127.0.0.1:4310/?a=1')).toBeUndefined();
    expect(parseLoopbackEngineBridgeUrl('http://127.0.0.1:4310\n')).toBeUndefined();

    const secretToken = 'super-secret-bridge-token-123';
    const fetchSpy = vi.fn();

    const badArgIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await run(
        [
          'engine',
          'status',
          '--url', 'https://evil.example.com',
          '--token', secretToken,
        ],
        badArgIo.value,
      ),
    ).toBe(2);
    expect(badArgIo.err.join('\n')).toContain('loopback');
    expect(badArgIo.out.join('\n')).not.toContain(secretToken);
    expect(badArgIo.err.join('\n')).not.toContain(secretToken);
    expect(fetchSpy).not.toHaveBeenCalled();

    const badEnvIo = makeHost({
      fetch: fetchSpy as unknown as typeof fetch,
      env: {
        EXTALIA_HOME: dataDirectory,
        EXTALIA_BRIDGE_URL: 'http://evil.example.com:4310',
        EXTALIA_BRIDGE_TOKEN: secretToken,
      },
    });
    expect(await runEngineCommand(badEnvIo.value, ['status'])).toBe(2);
    expect(badEnvIo.err.join('\n')).toContain('loopback');
    expect(badEnvIo.err.join('\n')).not.toContain(secretToken);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('runs status via mocked Bridge RPC (full, --workspace filter, unknown workspace exit 1, and --json)', async () => {
    const overview = buildOverview();
    const token = 'tok-engine-status';
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:4310/api/call');
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${token}`);
      expect(headers.get(TOKEN_HEADER)).toBe(token);
      const body = JSON.parse(String(init?.body)) as { method: string; args: unknown[] };
      expect(body).toEqual({ method: 'listWorkspaceEngines', args: [] });
      return new Response(JSON.stringify({ result: overview }), { status: 200 });
    });

    // Full human-readable
    const fullTextIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await run(
        ['engine', 'status', '--url', 'http://127.0.0.1:4310', '--token', token],
        fullTextIo.value,
      ),
    ).toBe(0);
    const fullText = fullTextIo.out.join('\n');
    expect(fullText).toContain('Profile: prof-alpha');
    expect(fullText).toContain('ws-alpha');
    expect(fullText).toContain('ws-beta');
    expect(fullText).toContain('eng_hermes_g2_0123456789ab');
    expect(fullText).not.toContain(token);

    // Full --json
    const fullJsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        fullJsonIo.value,
        ['status', '--url', 'http://127.0.0.1:4310', '--token', token, '--json'],
      ),
    ).toBe(0);
    expect(JSON.parse(fullJsonIo.out.join('\n'))).toEqual(overview);

    // Filtered --workspace human-readable
    const filteredTextIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        filteredTextIo.value,
        ['status', '--workspace', 'ws-alpha', '--url', 'http://127.0.0.1:4310', '--token', token],
      ),
    ).toBe(0);
    const filteredText = filteredTextIo.out.join('\n');
    expect(filteredText).toContain('ws-alpha');
    expect(filteredText).toContain('Alpha Workspace');
    expect(filteredText).not.toContain('ws-beta');

    // Filtered --workspace --json
    const filteredJsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        filteredJsonIo.value,
        ['status', '--workspace', 'ws-alpha', '--url', 'http://127.0.0.1:4310', '--token', token, '--json'],
      ),
    ).toBe(0);
    const filteredParsed = JSON.parse(filteredJsonIo.out.join('\n')) as WorkspaceEngineOverview;
    expect(filteredParsed.identities).toHaveLength(1);
    expect(filteredParsed.identities[0]?.workspaceId).toBe('ws-alpha');
    expect(filteredParsed.recentReceipts).toHaveLength(1);

    // Unknown --workspace exits 1
    const unknownWsIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        unknownWsIo.value,
        ['status', '--workspace', 'ws-missing', '--url', 'http://127.0.0.1:4310', '--token', token],
      ),
    ).toBe(1);
    expect(unknownWsIo.err.join('\n')).toContain('ws-missing');
  });

  it('runs preview-switch for allowed and blocked cases in human-readable and --json modes', async () => {
    const allowedPreview: WorkspaceEngineSwitchPreview = {
      workspaceId: 'ws-alpha',
      profileId: 'prof-alpha',
      currentEngineId: 'extalia-native',
      currentGeneration: 1,
      targetEngineId: 'hermes',
      nextGeneration: 2,
      expectedStateDigest: DIGEST_A,
      canSwitch: true,
      blockers: [],
      warnings: ['Existing native sessions remain preserved as read-only history.'],
      preservedSessionCount: 3,
      preservedSourceRefCount: 5,
    };
    const blockedPreview: WorkspaceEngineSwitchPreview = {
      workspaceId: 'ws-alpha',
      profileId: 'prof-alpha',
      currentEngineId: 'hermes',
      currentGeneration: 2,
      targetEngineId: 'observe-only',
      nextGeneration: 3,
      expectedStateDigest: DIGEST_B,
      canSwitch: false,
      blockers: [
        { kind: 'active-mission', id: 'mission-42', message: 'Active mission must complete or pause before switching.' },
        { kind: 'pending-approval', id: 'appr-7', message: 'Pending command approval must be resolved.' },
      ],
      warnings: [],
      preservedSessionCount: 2,
      preservedSourceRefCount: 4,
    };

    let callCount = 0;
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('http://localhost:4310/api/call');
      const body = JSON.parse(String(init?.body)) as { method: string; args: unknown[] };
      expect(body.method).toBe('previewWorkspaceEngineSwitch');
      callCount += 1;
      const result = callCount <= 2 ? allowedPreview : blockedPreview;
      return new Response(JSON.stringify({ result }), { status: 200 });
    });

    const allowedTextIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        allowedTextIo.value,
        ['preview-switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--url', 'http://localhost:4310', '--token', 'tok-1'],
      ),
    ).toBe(0);
    expect(allowedTextIo.out.join('\n')).toContain('Can switch:      true');
    expect(allowedTextIo.out.join('\n')).toContain(DIGEST_A);
    expect(allowedTextIo.out.join('\n')).toContain('Warnings (1):');

    const allowedJsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        allowedJsonIo.value,
        ['preview-switch', '--workspace', 'ws-alpha', '--target', 'hermes', '--url', 'http://localhost:4310', '--token', 'tok-1', '--json'],
      ),
    ).toBe(0);
    expect(JSON.parse(allowedJsonIo.out.join('\n'))).toEqual(allowedPreview);

    const blockedTextIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        blockedTextIo.value,
        ['preview-switch', '--workspace', 'ws-alpha', '--target', 'observe-only', '--url', 'http://localhost:4310', '--token', 'tok-1'],
      ),
    ).toBe(0);
    const blockedText = blockedTextIo.out.join('\n');
    expect(blockedText).toContain('Can switch:      false');
    expect(blockedText).toContain('Blockers (2):');
    expect(blockedText).toContain('active-mission');
    expect(blockedText).toContain('mission-42');

    const blockedJsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        blockedJsonIo.value,
        ['preview-switch', '--workspace', 'ws-alpha', '--target', 'observe-only', '--url', 'http://localhost:4310', '--token', 'tok-1', '--json'],
      ),
    ).toBe(0);
    expect(JSON.parse(blockedJsonIo.out.join('\n'))).toEqual(blockedPreview);
  });

  it('runs switch via mocked Bridge RPC in human-readable and --json modes', async () => {
    const receipt: WorkspaceEngineSwitchReceipt = {
      receiptId: 'eng-rcpt-99',
      switchKey: 'sw-key-99',
      workspaceId: 'ws-alpha',
      profileId: 'prof-alpha',
      fromEngineId: 'extalia-native',
      toEngineId: 'hermes',
      previousGeneration: 1,
      newGeneration: 2,
      newEngineInstanceId: 'eng_hermes_g2_0123456789ab',
      actor: 'operator',
      reason: 'Need Hermes runtime',
      committedAt: '2026-11-29T12:00:00.000Z',
      preservedSourceRefs: true,
      oldGenerationFenced: true,
    };

    const recordedInputs: CommitWorkspaceEngineSwitchInput[] = [];
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('http://[::1]:4310/api/call');
      const body = JSON.parse(String(init?.body)) as { method: string; args: [CommitWorkspaceEngineSwitchInput] };
      expect(body.method).toBe('commitWorkspaceEngineSwitch');
      recordedInputs.push(body.args[0]);
      return new Response(JSON.stringify({ result: receipt }), { status: 200 });
    });

    const textIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        textIo.value,
        [
          'switch',
          '--workspace', 'ws-alpha',
          '--target', 'hermes',
          '--generation', '1',
          '--digest', DIGEST_A,
          '--actor', 'operator',
          '--reason', 'Need Hermes runtime',
          '--url', 'http://[::1]:4310',
          '--token', 'tok-1',
        ],
      ),
    ).toBe(0);
    expect(recordedInputs[0]).toEqual({
      workspaceId: 'ws-alpha',
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: DIGEST_A,
      actor: 'operator',
      reason: 'Need Hermes runtime',
    });
    const textOut = textIo.out.join('\n');
    expect(textOut).toContain('eng-rcpt-99');
    expect(textOut).toContain('extalia-native (g1) -> hermes (g2)');
    expect(textOut).toContain('eng_hermes_g2_0123456789ab');

    const jsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        jsonIo.value,
        [
          'switch',
          '--workspace', 'ws-alpha',
          '--target', 'hermes',
          '--generation', '1',
          '--digest', DIGEST_A,
          '--actor', 'operator',
          '--reason', 'Need Hermes runtime',
          '--key', 'sw-key-99',
          '--url', 'http://[::1]:4310',
          '--token', 'tok-1',
          '--json',
        ],
      ),
    ).toBe(0);
    expect(recordedInputs[1]?.switchKey).toBe('sw-key-99');
    expect(JSON.parse(jsonIo.out.join('\n'))).toEqual(receipt);
  });

  it('runs verify with exit 0 when valid and exit 1 when old_generation_fenced or profile_mismatch', async () => {
    const validResult: WorkspaceEngineGenerationVerification = {
      workspaceId: 'ws-alpha',
      profileId: 'prof-alpha',
      checkedGeneration: 2,
      valid: true,
      currentGeneration: 2,
      currentEngineId: 'hermes',
      currentEngineInstanceId: 'eng_hermes_g2_0123456789ab',
    };
    const fencedResult: WorkspaceEngineGenerationVerification = {
      workspaceId: 'ws-alpha',
      profileId: 'prof-alpha',
      checkedGeneration: 1,
      valid: false,
      currentGeneration: 2,
      currentEngineId: 'hermes',
      currentEngineInstanceId: 'eng_hermes_g2_0123456789ab',
      reason: 'old_generation_fenced',
    };
    const mismatchResult: WorkspaceEngineGenerationVerification = {
      workspaceId: 'ws-alpha',
      profileId: 'prof-alpha',
      checkedGeneration: 2,
      valid: false,
      currentGeneration: 2,
      currentEngineId: 'hermes',
      currentEngineInstanceId: 'eng_hermes_g2_0123456789ab',
      reason: 'profile_mismatch',
    };

    const recordedArgs: unknown[][] = [];
    const responses = [validResult, validResult, fencedResult, fencedResult, mismatchResult, mismatchResult];
    const fetchSpy = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; args: unknown[] };
      expect(body.method).toBe('verifyWorkspaceEngineGeneration');
      recordedArgs.push(body.args);
      const result = responses.shift();
      return new Response(JSON.stringify({ result }), { status: 200 });
    });

    // Valid (human-readable + --json)
    const okTextIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        okTextIo.value,
        ['verify', '--workspace', 'ws-alpha', '--generation', '2', '--url', 'http://127.0.0.1:4310', '--token', 'tok-1'],
      ),
    ).toBe(0);
    expect(recordedArgs[0]).toEqual(['ws-alpha', 2]);
    expect(okTextIo.out.join('\n')).toContain('Engine generation verified');

    const okJsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        okJsonIo.value,
        ['verify', '--workspace', 'ws-alpha', '--generation', '2', '--profile', 'prof-alpha', '--url', 'http://127.0.0.1:4310', '--token', 'tok-1', '--json'],
      ),
    ).toBe(0);
    expect(recordedArgs[1]).toEqual(['ws-alpha', 2, 'prof-alpha']);
    expect(JSON.parse(okJsonIo.out.join('\n'))).toEqual(validResult);

    // old_generation_fenced -> exit 1
    const fencedTextIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        fencedTextIo.value,
        ['verify', '--workspace', 'ws-alpha', '--generation', '1', '--url', 'http://127.0.0.1:4310', '--token', 'tok-1'],
      ),
    ).toBe(1);
    expect(fencedTextIo.err.join('\n')).toContain('old_generation_fenced');

    const fencedJsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        fencedJsonIo.value,
        ['verify', '--workspace', 'ws-alpha', '--generation', '1', '--url', 'http://127.0.0.1:4310', '--token', 'tok-1', '--json'],
      ),
    ).toBe(1);
    expect(JSON.parse(fencedJsonIo.out.join('\n'))).toMatchObject({
      valid: false,
      reason: 'old_generation_fenced',
    });

    // profile_mismatch -> exit 1
    const mismatchTextIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        mismatchTextIo.value,
        ['verify', '--workspace', 'ws-alpha', '--generation', '2', '--profile', 'prof-foreign', '--url', 'http://127.0.0.1:4310', '--token', 'tok-1'],
      ),
    ).toBe(1);
    expect(recordedArgs[4]).toEqual(['ws-alpha', 2, 'prof-foreign']);
    expect(mismatchTextIo.err.join('\n')).toContain('profile_mismatch');

    const mismatchJsonIo = makeHost({ fetch: fetchSpy as unknown as typeof fetch });
    expect(
      await runEngineCommand(
        mismatchJsonIo.value,
        ['verify', '--workspace', 'ws-alpha', '--generation', '2', '--profile', 'prof-foreign', '--url', 'http://127.0.0.1:4310', '--token', 'tok-1', '--json'],
      ),
    ).toBe(1);
    expect(JSON.parse(mismatchJsonIo.out.join('\n'))).toMatchObject({
      valid: false,
      reason: 'profile_mismatch',
    });
  });

  it('supports local Host mode via --data-dir and closes runtime', async () => {
    const overview = buildOverview();
    const customDataDir = path.join(root, 'custom-data');
    const closeSpy = vi.fn(async () => undefined);
    const listSpy = vi.fn(async () => overview);
    const createAgentHostSpy = vi.fn(async (options: Parameters<typeof createAgentHost>[0]) => {
      expect(options.kind).toBe('bridge');
      expect(options.dataDirectory).toBe(path.resolve(customDataDir));
      return {
        host: {
          listWorkspaceEngines: listSpy,
        } as unknown as Awaited<ReturnType<typeof createAgentHost>>['host'],
        close: closeSpy,
      } as unknown as Awaited<ReturnType<typeof createAgentHost>>;
    });

    const io = makeHost({
      createAgentHost: createAgentHostSpy as unknown as typeof createAgentHost,
    });
    expect(
      await runEngineCommand(io.value, ['status', '--data-dir', customDataDir, '--json']),
    ).toBe(0);
    expect(createAgentHostSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(io.out.join('\n'))).toEqual(overview);
  });
});
