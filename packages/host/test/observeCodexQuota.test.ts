import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCodexQuota } from '../src/observeCodexQuota.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface FixtureOptions {
  onRateLimits?: string;
  onInitialize?: string;
  onStartup?: string;
  beforeRateLimits?: string;
  crlf?: boolean;
  exitOnStdinEnd?: boolean;
  executableName?: string;
}

async function createFakeCodexFixture(options: FixtureOptions = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'extalia-codex-quota-')));
  tempDirs.push(root);

  const home = path.join(root, 'home');
  const codexHome = path.join(home, '.codex');
  const cwd = path.join(root, 'work');
  const binDir = path.join(root, 'bin');
  const captureFile = path.join(root, 'capture.jsonl');

  await Promise.all([
    mkdir(codexHome, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(binDir, { recursive: true }),
  ]);

  const eol = options.crlf ? '\\r\\n' : '\\n';
  const executable = path.join(binDir, options.executableName ?? 'fake-codex');
  const defaultRateLimits = `send({ jsonrpc: '2.0', id: 2, result: { rateLimits: { limitId: 'codex', limitName: null, normalModelSlug: null, primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1767225600 }, secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1767830400 } } } });`;
  const defaultInit = `send({ jsonrpc: '2.0', id: 1, result: { userAgent: 'fake-codex/1.0' } });`;

  const script = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const capture = process.env.CAPTURE_FILE;
const record = value => { if (capture) fs.appendFileSync(capture, JSON.stringify(value) + '\\n'); };
const send = value => process.stdout.write(JSON.stringify(value) + '${eol}');

record({
  type: 'launch',
  pid: process.pid,
  args: process.argv.slice(2),
  cwd: process.cwd(),
  home: process.env.HOME,
  codexHome: process.env.CODEX_HOME,
  envKeys: Object.keys(process.env).sort(),
});

${options.onStartup ?? ''}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  record({ type: 'message', message });
  if (message.method === 'initialize') {
    ${options.onInitialize ?? defaultInit}
  } else if (message.method === 'account/rateLimits/read') {
    ${options.beforeRateLimits ?? ''}
    ${options.onRateLimits ?? defaultRateLimits}
  }
});
${options.exitOnStdinEnd === false ? 'setInterval(() => {}, 1000);' : ''}
`;

  await writeFile(executable, script, 'utf8');
  await chmod(executable, 0o755);

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codexHome,
    CAPTURE_FILE: captureFile,
  };

  return { root, home, codexHome, cwd, executable, captureFile, env };
}

async function readCaptured(captureFile: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(captureFile, 'utf8');
  return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

function expectReaped(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow();
}

describe.skipIf(process.platform === 'win32')('readCodexQuota', () => {
  it('uses initialized stdio protocol, reads account-only rate limits, and reaps child cleanly', async () => {
    const f = await createFakeCodexFixture({
      beforeRateLimits: `send({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: {} } });`,
    });

    const quota = await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    });

    expect(quota).toEqual([
      {
        scope: 'account',
        window: '5h',
        remainingPercent: 75,
        resetAt: '2026-01-01T00:00:00.000Z',
      },
      {
        scope: 'account',
        window: 'weekly',
        remainingPercent: 40,
        resetAt: '2026-01-08T00:00:00.000Z',
      },
    ]);

    const entries = await readCaptured(f.captureFile);
    const launch = entries[0]!;
    const messages = entries.slice(1).map(entry => entry.message as Record<string, unknown>);

    expect(launch).toMatchObject({
      type: 'launch',
      args: ['app-server', '--listen', 'stdio://'],
      cwd: f.cwd,
      home: f.home,
      codexHome: f.codexHome,
    });
    expect(messages.map(m => m.method)).toEqual([
      'initialize',
      'initialized',
      'account/rateLimits/read',
    ]);
    expect(messages[2]).toEqual({
      jsonrpc: '2.0',
      id: 2,
      method: 'account/rateLimits/read',
      params: {},
    });
    expectReaped(launch.pid as number);
  });

  it('keeps account-only quota and ignores model-specific rateLimitsByLimitId buckets', async () => {
    const reply = {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null },
        secondary: { usedPercent: 99.5, windowDurationMins: 10080, resetsAt: 1767830400 },
      },
      rateLimitsByLimitId: {
        codex_spark: {
          limitId: 'codex_spark',
          limitName: 'Codex Spark',
          normalModelSlug: 'gpt-5.3-codex-spark',
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1767225600 },
          secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1767830400 },
        },
      },
    };
    const f = await createFakeCodexFixture({
      onRateLimits: `send({ jsonrpc: '2.0', id: 2, result: ${JSON.stringify(reply)} });`,
    });

    const quota = await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    });

    expect(quota).toEqual([
      { scope: 'account', window: '5h', remainingPercent: 90 },
      { scope: 'account', window: 'weekly', remainingPercent: 0.5, resetAt: '2026-01-08T00:00:00.000Z' },
    ]);
  });

  it('falls back to rateLimitsByLimitId.codex when rateLimits is empty or model-scoped', async () => {
    const reply = {
      rateLimits: {
        limitId: 'codex_spark',
        normalModelSlug: 'gpt-5.3-codex-spark',
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1767225600 },
        secondary: null,
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          normalModelSlug: null,
          primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1767830400 },
          secondary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1767225600 },
        },
      },
    };
    const f = await createFakeCodexFixture({
      crlf: true,
      onRateLimits: `send({ jsonrpc: '2.0', id: 2, result: ${JSON.stringify(reply)} });`,
    });

    const quota = await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    });

    expect(quota).toEqual([
      { scope: 'account', window: '5h', remainingPercent: 100, resetAt: '2026-01-01T00:00:00.000Z' },
      { scope: 'account', window: 'weekly', remainingPercent: 0, resetAt: '2026-01-08T00:00:00.000Z' },
    ]);
  });

  it('omits unrecognized or missing window durations without fabricating 5h/weekly labels', async () => {
    const reply = {
      rateLimits: {
        limitId: 'codex',
        normalModelSlug: null,
        primary: { usedPercent: 50, windowDurationMins: 1440, resetsAt: 1767225600 },
        secondary: { usedPercent: 30, windowDurationMins: null, resetsAt: 1767830400 },
      },
    };
    const f = await createFakeCodexFixture({
      onRateLimits: `send({ jsonrpc: '2.0', id: 2, result: ${JSON.stringify(reply)} });`,
    });

    expect(await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    })).toEqual([]);
  });

  it('reaps a straggler server that ignores stdin EOF and still returns the parsed quota', async () => {
    const f = await createFakeCodexFixture({ exitOnStdinEnd: false });

    const quota = await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    });

    expect(quota).toHaveLength(2);
    const [launch] = await readCaptured(f.captureFile);
    expectReaped(launch!.pid as number);
  });

  it('returns [] for unsupported CLI exiting on app-server subcommand', async () => {
    const f = await createFakeCodexFixture({
      onStartup: `process.stderr.write("error: unrecognized subcommand 'app-server'\\n"); process.exit(2);`,
    });

    expect(await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    })).toEqual([]);
    const [launch] = await readCaptured(f.captureFile);
    expectReaped(launch!.pid as number);
  });

  it.each([
    ['method not found', `send({ jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not found' } });`],
    ['invalid params', `send({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'Invalid params' } });`],
    ['wrong id', `send({ jsonrpc: '2.0', id: 99, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } } });`],
    ['invalid json', `process.stdout.write('not-json\\n');`],
    ['invalid utf8', `process.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));`],
    ['usedPercent out of bounds', `send({ jsonrpc: '2.0', id: 2, result: { rateLimits: { primary: { usedPercent: 101, windowDurationMins: 300 } } } });`],
    ['negative usedPercent', `send({ jsonrpc: '2.0', id: 2, result: { rateLimits: { primary: { usedPercent: -1, windowDurationMins: 300 } } } });`],
    ['non-numeric resetsAt', `send({ jsonrpc: '2.0', id: 2, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 'tomorrow' } } } });`],
    ['duplicate 5h windows', `send({ jsonrpc: '2.0', id: 2, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 }, secondary: { usedPercent: 20, windowDurationMins: 300 } } } });`],
  ])('returns [] fail-closed on %s', async (_label, replyCode) => {
    const f = await createFakeCodexFixture({ onRateLimits: replyCode });

    expect(await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    })).toEqual([]);
    const [launch] = await readCaptured(f.captureFile);
    expectReaped(launch!.pid as number);
  });

  it('never answers server callback requests and cleans up the child', async () => {
    const f = await createFakeCodexFixture({
      onRateLimits: `send({ jsonrpc: '2.0', id: 'srv-1', method: 'item/permissions/requestApproval', params: {} }); setInterval(() => {}, 1000);`,
    });

    expect(await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    })).toEqual([]);

    const entries = await readCaptured(f.captureFile);
    expect(entries.slice(1).map(e => (e.message as Record<string, unknown>).method)).toEqual([
      'initialize',
      'initialized',
      'account/rateLimits/read',
    ]);
    expectReaped(entries[0]!.pid as number);
  });

  it('bounds excessive server notifications and cleans up', async () => {
    const f = await createFakeCodexFixture({
      onRateLimits: `for (let i = 0; i < 200; i++) send({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: {} }); setInterval(() => {}, 1000);`,
    });

    expect(await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    })).toEqual([]);
    const [launch] = await readCaptured(f.captureFile);
    expectReaped(launch!.pid as number);
  });

  it.each(['stdout', 'stderr'] as const)('bounds %s flood and reaps the child', async (stream) => {
    const bytes = stream === 'stdout' ? 512 * 1024 + 16 : 64 * 1024 + 16;
    const f = await createFakeCodexFixture({
      onRateLimits: `process.${stream}.write('x'.repeat(${bytes})); setInterval(() => {}, 1000);`,
    });

    expect(await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    })).toEqual([]);
    const [launch] = await readCaptured(f.captureFile);
    expectReaped(launch!.pid as number);
  });

  it('enforces timeoutMs and reaps an unresponsive server', async () => {
    const f = await createFakeCodexFixture({
      onRateLimits: `setInterval(() => {}, 1000);`,
    });

    expect(await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 1_500,
    })).toEqual([]);
    const entries = await readCaptured(f.captureFile);
    expect(entries[0]?.type).toBe('launch');
    expectReaped(entries[0]!.pid as number);
  }, 10_000);

  it('aborts an active probe via AbortSignal and reaps the child', async () => {
    const f = await createFakeCodexFixture({
      onRateLimits: `setInterval(() => {}, 1000);`,
    });
    const controller = new AbortController();

    const pending = readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      signal: controller.signal,
      timeoutMs: 10_000,
    });

    await vi.waitFor(async () => {
      const entries = await readCaptured(f.captureFile);
      expect(entries.some(e => (e.message as Record<string, unknown> | undefined)?.method === 'account/rateLimits/read')).toBe(true);
    }, { timeout: 4_000, interval: 25 });

    controller.abort();
    expect(await pending).toEqual([]);
    const [launch] = await readCaptured(f.captureFile);
    expectReaped(launch!.pid as number);
  }, 10_000);

  it('returns [] without spawning for invalid or already-aborted inputs and missing binaries', async () => {
    const f = await createFakeCodexFixture();
    const aborted = new AbortController();
    aborted.abort();

    expect(await readCodexQuota({ executable: f.executable, env: f.env, cwd: f.cwd, signal: aborted.signal, timeoutMs: 5_000 })).toEqual([]);
    expect(await readCodexQuota({ executable: '', env: f.env, cwd: f.cwd, timeoutMs: 5_000 })).toEqual([]);
    expect(await readCodexQuota({ executable: f.executable, env: f.env, cwd: 'relative/path', timeoutMs: 5_000 })).toEqual([]);
    expect(await readCodexQuota({ executable: f.executable, env: f.env, cwd: f.cwd, timeoutMs: 0 })).toEqual([]);
    expect(await readCodexQuota({ executable: path.join(f.root, 'missing-codex'), env: f.env, cwd: f.cwd, timeoutMs: 5_000 })).toEqual([]);
    await expect(readFile(f.captureFile, 'utf8')).rejects.toThrow();
  });

  it('executes without a shell even when executable name contains shell metacharacters', async () => {
    const f = await createFakeCodexFixture({ executableName: 'fake codex $(echo pwn)' });

    const quota = await readCodexQuota({
      executable: f.executable,
      env: f.env,
      cwd: f.cwd,
      timeoutMs: 5_000,
    });

    expect(quota).toHaveLength(2);
    const [launch] = await readCaptured(f.captureFile);
    expectReaped(launch!.pid as number);
  });
});
