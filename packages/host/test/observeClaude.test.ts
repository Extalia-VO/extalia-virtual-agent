import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as executableDiscovery from '../src/executableDiscovery.js';
import { ObserveClaude, localClaudeResponds } from '../src/observeClaude.js';

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

interface FakeState {
  auth?: unknown;
  authCode?: number;
  models?: { value: string; displayName?: string }[];
  account?: unknown;
  catalogMode?: 'ok' | 'error' | 'empty';
  askResponse?: unknown;
  askCode?: number;
  delayMs?: number;
  hugeOutput?: boolean;
  hugeStderr?: boolean;
  ignoreTerm?: boolean;
}

function createFakeEnv(state: FakeState, binName = 'bin') {
  const root = mkdtempSync(path.join(tmpdir(), 'observe-claude-test-'));
  roots.push(root);
  const bin = path.join(root, binName);
  const home = path.join(root, 'home');
  const stateFile = path.join(root, 'state.json');
  const logFile = path.join(root, 'calls.jsonl');
  const scriptPath = path.join(bin, 'claude');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state));
  writeFileSync(logFile, '');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args, stdin, cwd: process.cwd(),
  env: {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    UNRELATED_SECRET: process.env.UNRELATED_SECRET,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  },
}) + '\\n');
if (state.ignoreTerm) process.on('SIGTERM', () => {});
if (args[0] === 'auth' && args[1] === 'status') {
  if (state.auth !== undefined) process.stdout.write(typeof state.auth === 'string' ? state.auth : JSON.stringify(state.auth));
  process.exit(state.authCode ?? 0);
}
if (args.includes('stream-json')) {
  if (state.catalogMode === 'error') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'catalog' } }) + '\\n');
    process.exit(0);
  }
  const models = state.catalogMode === 'empty' ? [] : (state.models ?? [
    { value: 'default', displayName: 'Default' },
    { value: 'opus', displayName: 'Opus 5.5' },
    { value: 'sonnet', displayName: 'Sonnet 4.5 (sonnet)' },
  ]);
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'catalog', response: { models, account: state.account ?? { email: 'user@example.com', organization: 'secret-org' } } },
  }) + '\\n');
  process.exit(0);
}
const finish = () => {
  if (state.hugeOutput) { process.stdout.write('x'.repeat(2 * 1024 * 1024)); process.exit(0); }
  if (state.hugeStderr) { process.stderr.write('e'.repeat(2 * 1024 * 1024)); process.exit(0); }
  const out = state.askResponse ?? { type: 'result', result: 'ok-reply', is_error: false };
  process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));
  process.exit(state.askCode ?? 0);
};
if (state.delayMs) setTimeout(finish, state.delayMs); else finish();
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}`,
    EXTALIA_CLAUDE_BIN: scriptPath,
  };
  const update = (next: FakeState) => writeFileSync(stateFile, JSON.stringify(next));
  const calls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line =>
    JSON.parse(line) as { args: string[]; stdin: string; cwd: string; env: Record<string, string | undefined> });
  return { root, bin, home, env, update, calls };
}

const EXPECTED_ISOLATED = [
  '--safe-mode', '-p', '--tools', '',
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence',
];

describe('ObserveClaude', () => {
  it('returns empty list when claude executable is absent or override is invalid', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'observe-claude-none-'));
    roots.push(empty);
    const invalid = new ObserveClaude({ env: { PATH: empty, EXTALIA_CLAUDE_BIN: path.join(empty, 'missing-claude') }, homeDirectory: empty });
    expect(await invalid.discover()).toEqual([]);
    const spy = vi.spyOn(executableDiscovery, 'findExecutable').mockResolvedValueOnce(undefined);
    try {
      const adapter = new ObserveClaude({ env: { PATH: empty }, homeDirectory: empty });
      expect(await adapter.discover()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
  it('propagates a failed probe separately from CLI absence', async () => {
    const spy = vi.spyOn(executableDiscovery, 'findExecutable')
      .mockRejectedValueOnce(new Error('Temporary discovery failure')).mockResolvedValueOnce(undefined);
    try {
      const adapter = new ObserveClaude({ env: {}, homeDirectory: '' });
      await expect(adapter.discover()).rejects.toThrow('Temporary discovery failure');
      await expect(adapter.discover()).resolves.toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe.skipIf(process.platform === 'win32')('ObserveClaude fake CLI (POSIX)', () => {

  it('reports login issue when loggedIn is false', async () => {
    const fake = createFakeEnv({ auth: { loggedIn: false, authMethod: 'oauth' } });
    const adapter = new ObserveClaude({ env: fake.env, homeDirectory: fake.home });
    const runtimes = await adapter.discover();
    expect(runtimes).toHaveLength(1);
    expect(runtimes[0]?.issue).toBe('login');
    expect(runtimes[0]?.models).toEqual([]);
    expect(fake.calls()).toHaveLength(1);
  });

  it('reports unavailable on non-zero auth status, malformed auth status, or failed catalog', async () => {
    const fake = createFakeEnv({ auth: { loggedIn: true }, authCode: 1 });
    const adapter = new ObserveClaude({ env: fake.env, homeDirectory: fake.home });
    expect((await adapter.discover())[0]?.issue).toBe('unavailable');
    expect(fake.calls()).toHaveLength(1);
    fake.update({ auth: 'not-json' });
    expect((await adapter.discover())[0]?.issue).toBe('unavailable');
    fake.update({ auth: { loggedIn: true }, catalogMode: 'error' });
    expect((await adapter.discover())[0]?.issue).toBe('unavailable');
    fake.update({ auth: { loggedIn: true }, catalogMode: 'empty' });
    expect((await adapter.discover())[0]?.issue).toBe('unavailable');
  });

  it('overrides HOME and USERPROFILE and allowlists child environment keys', async () => {
    const fake = createFakeEnv({ auth: { loggedIn: true } });
    const adapter = new ObserveClaude({
      env: {
        ...fake.env,
        HOME: '/wrong/home',
        USERPROFILE: '/wrong/profile',
        NODE_OPTIONS: '--require /tmp/evil.js',
        UNRELATED_SECRET: 'do-not-leak',
        CLAUDE_CONFIG_DIR: path.join(fake.home, '.claude'),
        ANTHROPIC_BASE_URL: 'https://proxy.example.com',
      },
      homeDirectory: fake.home,
    });
    const [runtime] = await adapter.discover();
    expect(runtime?.issue).toBeUndefined();
    for (const call of fake.calls()) {
      expect(call.env.HOME).toBe(fake.home);
      expect(call.env.USERPROFILE).toBe(fake.home);
      expect(call.env.NODE_OPTIONS).toBeUndefined();
      expect(call.env.UNRELATED_SECRET).toBeUndefined();
      expect(call.env.CLAUDE_CONFIG_DIR).toBe(path.join(fake.home, '.claude'));
      expect(call.env.ANTHROPIC_BASE_URL).toBe('https://proxy.example.com');
    }
  });

  it('discovers models excluding default, hides account, and uses isolated single-line init', async () => {
    const fake = createFakeEnv({
      auth: { loggedIn: true, authMethod: 'oauth', apiProvider: 'firstParty', baseUrl: 'https://api.example.com' },
      account: { email: 'private@example.com', organization: 'PrivateOrg' },
    });
    const adapter = new ObserveClaude({ env: fake.env, homeDirectory: fake.home });
    const [runtime] = await adapter.discover();
    expect(runtime).toBeDefined();
    expect(runtime!.issue).toBeUndefined();
    expect(runtime!.id).toMatch(/^claude-[0-9a-f]{64}$/);
    expect(runtime!.models).toEqual(['Opus 5.5 (opus)', 'Sonnet 4.5 (sonnet)']);
    const serialized = JSON.stringify(runtime);
    expect(serialized).not.toContain('private@example.com');
    expect(serialized).not.toContain('PrivateOrg');
    expect(serialized).not.toContain('api.example.com');
    expect(serialized).not.toContain('firstParty');
    expect(serialized).not.toContain('oauth');
    const [, initCall] = fake.calls();
    expect(initCall!.cwd).not.toBe(fake.home);
    expect(initCall!.cwd).not.toBe(process.cwd());
    expect(initCall!.stdin).toBe('{"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}}\n');
    for (const flag of EXPECTED_ISOLATED) expect(initCall!.args).toContain(flag);
    expect(initCall!.args).toContain('--verbose');
    expect(initCall!.args).toContain('--input-format');
    expect(initCall!.args).toContain('--output-format');
  });

  it('changes fingerprint when installation, account, authMethod, provider, baseUrl, or alias mapping changes', async () => {
    const baseAuth = { loggedIn: true, authMethod: 'oauth', apiProvider: 'firstParty', baseUrl: 'https://a.example.com' };
    const fake = createFakeEnv({ auth: baseAuth, account: { id: 'acct-1' } });
    const adapter = new ObserveClaude({ env: fake.env, homeDirectory: fake.home });
    const baseId = (await adapter.discover())[0]!.id;

    fake.update({ auth: baseAuth, account: { id: 'acct-2' } });
    expect((await adapter.discover())[0]!.id).not.toBe(baseId);

    fake.update({ auth: { ...baseAuth, authMethod: 'apiKey' }, account: { id: 'acct-1' } });
    expect((await adapter.discover())[0]!.id).not.toBe(baseId);

    fake.update({ auth: { ...baseAuth, apiProvider: 'bedrock' }, account: { id: 'acct-1' } });
    expect((await adapter.discover())[0]!.id).not.toBe(baseId);

    fake.update({ auth: { ...baseAuth, baseUrl: 'https://b.example.com' }, account: { id: 'acct-1' } });
    expect((await adapter.discover())[0]!.id).not.toBe(baseId);

    fake.update({ auth: baseAuth, account: { id: 'acct-1' }, models: [{ value: 'opus-alt', displayName: 'Opus 5.5' }] });
    expect((await adapter.discover())[0]!.id).not.toBe(baseId);

    const otherFake = createFakeEnv({ auth: baseAuth, account: { id: 'acct-1' } }, 'other-bin');
    const otherAdapter = new ObserveClaude({ env: otherFake.env, homeDirectory: otherFake.home });
    expect((await otherAdapter.discover())[0]!.id).not.toBe(baseId);
  });

  it('asks with isolated flags, resolves label to alias, and returns result only', async () => {
    const fake = createFakeEnv({
      auth: { loggedIn: true },
      askResponse: { type: 'result', result: 'final answer', extra: 'secret', is_error: false },
    });
    const adapter = new ObserveClaude({ env: fake.env, homeDirectory: fake.home });
    const [runtime] = await adapter.discover();
    const reply = await adapter.ask({ id: runtime!.id, model: 'Opus 5.5 (opus)' }, 'hello world', new AbortController().signal);
    expect(reply).toBe('final answer');
    const askCall = fake.calls().at(-1)!;
    for (const flag of EXPECTED_ISOLATED) expect(askCall.args).toContain(flag);
    const modelIdx = askCall.args.indexOf('--model');
    expect(askCall.args[modelIdx + 1]).toBe('opus');
    const fmtIdx = askCall.args.indexOf('--output-format');
    expect(askCall.args[fmtIdx + 1]).toBe('json');
    expect(askCall.stdin).toBe('hello world');
  });

  it('rejects revoked or unknown targets before running inference', async () => {
    const fake = createFakeEnv({ auth: { loggedIn: true }, account: { id: 'acct-1' } });
    const adapter = new ObserveClaude({ env: fake.env, homeDirectory: fake.home });
    const [runtime] = await adapter.discover();
    const signal = new AbortController().signal;

    await expect(adapter.ask({ id: 'claude-wrong', model: 'Opus 5.5 (opus)' }, 'hi', signal)).rejects.toThrow();
    await expect(adapter.ask({ id: runtime!.id, model: 'Unknown (fake)' }, 'hi', signal)).rejects.toThrow();

    fake.update({ auth: { loggedIn: true }, account: { id: 'acct-2' } });
    await expect(adapter.ask({ id: runtime!.id, model: 'Opus 5.5 (opus)' }, 'hi', signal)).rejects.toThrow();
    expect(fake.calls().filter(c => c.args.includes('--model'))).toHaveLength(0);
  });

  it('rejects invalid responses, non-zero exit, abort, and oversized output', async () => {
    const fake = createFakeEnv({ auth: { loggedIn: true }, askResponse: { type: 'result', result: 'boom', is_error: true } });
    const adapter = new ObserveClaude({ env: fake.env, homeDirectory: fake.home });
    const [runtime] = await adapter.discover();
    const target = { id: runtime!.id, model: 'Opus 5.5 (opus)' };
    const signal = new AbortController().signal;

    await expect(adapter.ask(target, 'hi', signal)).rejects.toThrow();
    fake.update({ auth: { loggedIn: true }, askCode: 1, askResponse: { is_error: true, result: "You've hit your weekly limit" } });
    await expect(adapter.ask(target, 'hi', signal)).rejects.toMatchObject({ code: 'limit', quotaExhausted: true });
    fake.update({ auth: { loggedIn: true }, askCode: 1, askResponse: { result: 'fail' } });
    await expect(adapter.ask(target, 'hi', signal)).rejects.toThrow();
    fake.update({ auth: { loggedIn: true }, askResponse: 'not-json' });
    await expect(adapter.ask(target, 'hi', signal)).rejects.toThrow();
    fake.update({ auth: { loggedIn: true }, hugeOutput: true });
    await expect(adapter.ask(target, 'hi', signal)).rejects.toThrow();
    fake.update({ auth: { loggedIn: true }, hugeStderr: true });
    await expect(adapter.ask(target, 'hi', signal)).rejects.toThrow();

    fake.update({ auth: { loggedIn: true }, delayMs: 5000, ignoreTerm: true });
    const controller = new AbortController();
    const pending = adapter.ask(target, 'hi', controller.signal);
    setTimeout(() => controller.abort(), 150);
    await expect(pending).rejects.toThrow(/aborted/i);
  }, 10_000);
});

it('never sends credentials or follows redirects to check a local Claude endpoint', async () => {
  const head = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  try {
    expect(await localClaudeResponds('https://example.com')).toBe(true);
    expect(head).not.toHaveBeenCalled();
    expect(await localClaudeResponds('http://localhost:9000')).toBe(false);
    expect(await localClaudeResponds('http://localhost:9000')).toBe(true);
    expect(head.mock.calls[0]?.[1]).toEqual({ method: 'HEAD', redirect: 'error', signal: expect.any(AbortSignal) });
  } finally { head.mockRestore(); }
});
