import { chmod, mkdir, mkdtemp, realpath, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as executableDiscovery from '../src/executableDiscovery.js';
import { ObserveTeams } from '../src/observeTeam.js';
import { observeTeamAdapters } from '../src/observeTeamAdapters.js';
import { ObserveTeamCli, ObserveTeamCliError } from '../src/observeTeamCli.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'extalia-observe-team-test-'): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function writeFakeCli(binDir: string, name: string, jsBody: string): Promise<string> {
  const filePath = path.join(binDir, name);
  const script = !process.execPath.includes(' ')
    ? `#!${process.execPath}\n${jsBody}\n`
    : (() => {
      throw new Error('Unexpected space in node executable path.');
    })();
  await writeFile(filePath, script, 'utf8');
  await chmod(filePath, 0o755);
  return filePath;
}

async function createIsolatedFixture() {
  const root = await makeTempDir();
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const scratchBase = path.join(root, 'scratch');
  const codexHome = path.join(home, '.codex');
  const agyHome = path.join(home, '.gemini', 'antigravity-cli');
  const stateDir = path.join(root, 'state');

  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(scratchBase, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
    mkdir(agyHome, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
  ]);

  const checkExecutable = (file: string) =>
    file.startsWith(root + path.sep) ? executableDiscovery.isExecutableFile(file) : Promise.resolve(false);

  return { root, home, bin, scratchBase, codexHome, agyHome, stateDir, checkExecutable };
}

const recordInvocation = `
function recordInvocation(file, record) {
  fs.writeFileSync(file, JSON.stringify(record));
  if (!state.replies) return state.reply;
  const log = file + '.jsonl';
  const index = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').length : 0;
  fs.appendFileSync(log, JSON.stringify(record) + '\\n');
  return state.replies[index];
}
`;

function fakeCodexScript(stateFile: string, recordFile: string): string {
  return `
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
${recordInvocation}

if (args[0] === 'login' && args[1] === 'status') {
  if (state.loginStderr) process.stderr.write(state.loginStderr);
  if (state.loggedIn === false) {
    process.stdout.write(state.loginText ?? 'Not logged in\\n');
    process.exit(1);
  }
  process.stdout.write((state.loginText ?? 'Logged in using ChatGPT') + '\\n');
  process.exit(0);
}

if (args[0] === 'debug' && args[1] === 'models') {
  process.stderr.write('WARNING: isolated test warning\\n');
  if (state.modelsExitCode && state.modelsExitCode !== 0) {
    process.stderr.write(state.modelsError ?? 'failed to fetch models\\n');
    process.exit(state.modelsExitCode);
  }
  process.stdout.write(JSON.stringify(state.catalog ?? { models: [] }));
  process.exit(0);
}

if (args[0] === 'app-server' && state.rates) {
  require('node:readline').createInterface({input: process.stdin}).on('line', line => {
    const { method, id } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: { userAgent: 'fixture' } }));
    if (method === 'account/rateLimits/read') console.log(JSON.stringify({ id, result: { rateLimits: state.rates } }));
  });
  return;
}
if (args[0] === 'exec') {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { stdin += chunk; });
  process.stdin.on('end', () => {
    const record = {
      args,
      cwd: process.cwd(),
      cwdEntries: fs.readdirSync(process.cwd()),
      stdin,
      envKeys: Object.keys(process.env).sort(),
      env: {
        HOME: process.env.HOME,
        CODEX_HOME: process.env.CODEX_HOME,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        AGY_HOME: process.env.AGY_HOME,
        CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
        MCP_SERVER_URL: process.env.MCP_SERVER_URL,
      },
    };
    const reply = recordInvocation(${JSON.stringify(recordFile)}, record);

    if (state.hangMs) {
      setTimeout(() => { process.exit(0); }, state.hangMs);
      return;
    }
    if (state.floodBytes) {
      const chunk = 'x'.repeat(1024);
      let written = 0;
      const push = () => {
        while (written < state.floodBytes) {
          written += chunk.length;
          if (!process.stdout.write(chunk)) return;
        }
        process.exit(0);
      };
      process.stdout.on('drain', push);
      push();
      return;
    }
    if (state.execEmpty) {
      process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
      process.exit(0);
    }
    if (state.execError) {
      process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: state.execError } }) + '\\n');
      process.exit(1);
    }
    process.stderr.write('WARNING: non-fatal stderr warning\\n');
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't-1' }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'item.completed',
      item: { id: 'm-1', type: 'agent_message', phase: 'final_answer', text: reply ?? ('codex-reply:' + stdin.trim()) },
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    process.exit(0);
  });
  return;
}

process.stderr.write('unexpected args: ' + args.join(' ') + '\\n');
process.exit(2);
`;
}

function fakeAgyScript(stateFile: string, recordFile: string): string {
  return `
const fs = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
${recordInvocation}

if (args[0] === 'usage' && args[1] === '--json') {
  if (state.usageExitCode && state.usageExitCode !== 0) {
    process.stderr.write(state.usageStderr ?? '');
    if (state.usageStdout !== undefined) process.stdout.write(state.usageStdout);
    process.exit(state.usageExitCode);
  }
  process.stdout.write(JSON.stringify(state.usage ?? { account: { email: 'alice@example.com', plan: 'pro' }, remainingFraction: 0.8 }));
  process.exit(0);
}

if (args[0] === 'models') {
  if (state.modelsExitCode && state.modelsExitCode !== 0) {
    process.stderr.write(state.modelsStderr ?? 'models failed\\n');
    process.exit(state.modelsExitCode);
  }
  const output = state.modelsOutput ?? 'MODEL               LABEL\\n* gemini-4-neon     Gemini 4 Neon (default)\\n  gemini-4-carbon   Gemini 4 Carbon\\n';
  process.stdout.write(typeof output === 'string' ? output : JSON.stringify(output));
  process.exit(0);
}

if (args.includes('--input-format')) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { stdin += chunk; });
  process.stdin.on('end', () => {
    const record = {
      args,
      cwd: process.cwd(),
      cwdEntries: fs.readdirSync(process.cwd()),
      stdin,
      envKeys: Object.keys(process.env).sort(),
      env: {
        HOME: process.env.HOME,
        AGY_HOME: process.env.AGY_HOME,
        GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        CODEX_HOME: process.env.CODEX_HOME,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        MCP_SERVER_URL: process.env.MCP_SERVER_URL,
      },
    };
    const reply = recordInvocation(${JSON.stringify(recordFile)}, record);

    if (state.hangMs) {
      setTimeout(() => { process.exit(0); }, state.hangMs);
      return;
    }
    if (state.floodBytes) {
      const chunk = 'y'.repeat(1024);
      let written = 0;
      const push = () => {
        while (written < state.floodBytes) {
          written += chunk.length;
          if (!process.stdout.write(chunk)) return;
        }
        process.exit(0);
      };
      process.stdout.on('drain', push);
      push();
      return;
    }

    let promptText = '';
    try {
      const msg = JSON.parse(stdin.trim());
      promptText = msg?.message?.content ?? '';
    } catch {}

    process.stdout.write(JSON.stringify({ event: 'init', init: { model: state.actualModel ?? args[args.indexOf('--model') + 1] } }) + '\\n');
    process.stdout.write(JSON.stringify({ event: 'result', result: {
      status: state.error ? 'ERROR' : 'SUCCESS', error: state.error, response: reply ?? ('agy-reply:' + promptText),
    } }) + '\\n');
    process.exit(0);
  });
  return;
}

process.stderr.write('unexpected args: ' + args.join(' ') + '\\n');
process.exit(2);
`;
}

describe.skipIf(process.platform === 'win32')('ObserveTeamCli', () => {
  it.each(['Codex', 'Antigravity'] as const)('runs an isolated delegation and review with %s as supervisor', async supervisorName => {
    const f = await createIsolatedFixture();
    const workspaceId = 'delegation-fixture';
    const codexState = path.join(f.stateDir, 'codex.json');
    const agyState = path.join(f.stateDir, 'agy.json');
    const codexCalls = path.join(f.stateDir, 'codex-call.json');
    const agyCalls = path.join(f.stateDir, 'agy-call.json');
    const task = 'Verify the supplied example';
    const goal = 'Review the delegation fixture';
    const evidence = 'The example matches';
    const review = 'Reviewed the worker evidence';
    const supervisorReplies = [
      JSON.stringify({ action: 'delegate', index: 0, text: task }),
      JSON.stringify({ action: 'final', text: review }),
    ];
    const workerReplies = [JSON.stringify({ action: 'result', text: evidence })];
    const codexLeads = supervisorName === 'Codex';
    await Promise.all([
      writeFakeCli(f.bin, 'codex', fakeCodexScript(codexState, codexCalls)),
      writeFakeCli(f.bin, 'agy', fakeAgyScript(agyState, agyCalls)),
      writeFile(codexState, JSON.stringify({
        catalog: { models: ['gpt-6-sol', 'gpt-5.4'].map(slug => ({ slug, visibility: 'list' })) },
        replies: codexLeads ? supervisorReplies : workerReplies,
      })),
      writeFile(agyState, JSON.stringify({
        modelsOutput: 'MODEL                   LABEL\n* gemini-4-neon-medium  Gemini 4 Neon Medium (default)\n  gemini-4-carbon       Gemini 4 Carbon\n',
        replies: codexLeads ? workerReplies : supervisorReplies,
      })),
    ]);

    const findExecutable = executableDiscovery.findExecutable;
    const isolateExecutables = vi.spyOn(executableDiscovery, 'findExecutable').mockImplementation((command, options) =>
      findExecutable(command, { ...options, includeFallbacks: false, check: f.checkExecutable }));
    const host = new ObserveTeams(f.stateDir, id => id === workspaceId ? f.root : undefined, observeTeamAdapters({
      env: { PATH: f.bin, CODEX_HOME: f.codexHome, AGY_HOME: f.agyHome },
      homeDirectory: f.home,
    }));
    try {
      const read = () => host.request({ action: 'read', workspaceId });
      const initial = await read();
      expect(initial.runtimes.map(runtime => runtime.name).sort()).toEqual(['Antigravity', 'Codex']);
      const codex = initial.runtimes.find(runtime => runtime.name === 'Codex')!;
      const agy = initial.runtimes.find(runtime => runtime.name === 'Antigravity')!;
      expect(codex.models).toEqual(expect.arrayContaining(['gpt-6-sol', 'gpt-5.4']));
      expect(agy.models).toEqual(expect.arrayContaining(['gemini-4-neon', 'gemini-4-carbon']));
      const codexTarget = { id: codex.id, model: 'gpt-6-sol' };
      const agyTarget = { id: agy.id, model: 'gemini-4-neon' };
      const supervisor = codexLeads ? codexTarget : agyTarget;
      const worker = codexLeads ? agyTarget : codexTarget;
      const workerName = codexLeads ? 'Antigravity' : 'Codex';
      const saved = await host.request({ action: 'save', workspaceId, revision: initial.revision, policy: { supervisor, workers: [worker] } });
      await host.request({ action: 'start', workspaceId, revision: saved.revision, goal });
      await vi.waitFor(async () => expect((await read()).runs[0]?.status).not.toBe('running'), { timeout: 12_000 });
      expect((await read()).runs[0]).toMatchObject({
        status: 'completed',
        steps: [
          { ...supervisor, role: 'supervisor', text: task },
          { ...worker, role: 'worker', text: evidence },
          { ...supervisor, role: 'supervisor', text: review },
        ],
      });

      const calls = async (file: string) => (await readFile(file + '.jsonl', 'utf8')).trim().split('\n')
        .map(line => JSON.parse(line) as { args: string[]; stdin: string; cwd: string });
      const [codexInvocations, agyInvocations] = await Promise.all([calls(codexCalls), calls(agyCalls)]);
      expect(codexInvocations).toHaveLength(codexLeads ? 2 : 1);
      expect(agyInvocations).toHaveLength(codexLeads ? 1 : 2);
      expect(new Set([...codexInvocations, ...agyInvocations].map(call => call.cwd)).size).toBe(3);
      for (const { args } of codexInvocations) expect(args[args.indexOf('--model') + 1]).toBe('gpt-6-sol');
      for (const { args } of agyInvocations) expect(args[args.indexOf('--model') + 1]).toBe('gemini-4-neon-medium');
      const codexPrompts = codexInvocations.map(call => call.stdin);
      const agyPrompts = agyInvocations.map(call => JSON.parse(call.stdin).message.content as string);
      const [assignment, assessment] = codexLeads ? codexPrompts : agyPrompts;
      const [workerPrompt] = codexLeads ? agyPrompts : codexPrompts;
      const context = (prompt: string) => JSON.parse(prompt.trim().split('\n').at(-1)!);
      expect(context(assignment!)).toMatchObject({ goal, workers: [{ index: 0, name: workerName, model: worker.model }] });
      expect(context(workerPrompt!)).toEqual({ task });
      expect(context(assessment!)).toMatchObject({ goal, history: [{ index: 0, task, result: evidence }] });
    } finally {
      host.close();
      isolateExecutables.mockRestore();
    }
  }, 20_000);

  it('rechecks Codex weekly and five-hour limits before executing and restores availability', async () => {
    const f = await createIsolatedFixture();
    const state = path.join(f.stateDir, 'account.json');
    const record = path.join(f.stateDir, 'exec.json');
    await writeFakeCli(f.bin, 'codex', fakeCodexScript(state, record));
    const write = (primary: number, secondary: number) => writeFile(state, JSON.stringify({
      catalog: { models: [{ slug: 'gpt-6-sol', visibility: 'list' }] },
      rates: { primary: { usedPercent: primary, windowDurationMins: 300 },
        secondary: { usedPercent: secondary, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
    }));
    const cli = new ObserveTeamCli({ env: { PATH: f.bin }, homeDirectory: f.home, checkExecutable: f.checkExecutable });
    await write(40, 83);
    const [runtime] = await cli.discover();
    expect(runtime?.quota).toEqual(expect.arrayContaining([
      expect.objectContaining({ window: '5h', remainingPercent: 60 }),
      expect.objectContaining({ window: 'weekly', remainingPercent: 17 }),
    ]));
    const target = { id: runtime!.id, model: 'gpt-6-sol' };
    await write(100, 80);
    await expect(cli.ask(target, 'review', new AbortController().signal)).rejects.toMatchObject({ code: 'limit' });
    await write(5, 100);
    expect((await cli.discover())[0]).toMatchObject({ issue: 'quota', models: [] });
    await writeFile(state, JSON.stringify({ catalog: { models: [{ slug: 'gpt-6-sol', visibility: 'list' }] } }));
    expect((await cli.discover())[0]).toMatchObject({ issue: 'quota', models: [] });
    await expect(readFile(record)).rejects.toMatchObject({ code: 'ENOENT' });
    await write(5, 0);
    expect((await cli.discover())[0]).toMatchObject({ id: target.id, models: [target.model] });
  });

  it('checks both native quota windows and rejects a substituted model', async () => {
    const f = await createIsolatedFixture();
    const state = path.join(f.stateDir, 'native.json');
    await writeFakeCli(f.bin, 'agy', fakeAgyScript(state, path.join(f.stateDir, 'call.json')));
    const usage = { status: 'SUCCESS', command: { data: { groups: [{ buckets: [
      { id: 'gemini-weekly', remaining_fraction: 0.7, reset_time: '2027-01-01T01:00:00Z' }, { id: 'gemini-5h', remaining_fraction: 0 },
      { id: '3p-5h', remaining_fraction: 0.5 }, { id: '3p-weekly', remaining_fraction: 0.6 },
    ] }] } } };
    await writeFile(state, JSON.stringify({ usage, modelsOutput: 'gemini-neon-high\tNeon\nclaude-sonnet-medium\tSonnet', actualModel: 'unapproved' }));
    const cli = new ObserveTeamCli({ env: { PATH: f.bin }, homeDirectory: f.home, checkExecutable: f.checkExecutable });
    const [runtime] = await cli.discover();
    expect(runtime?.models).toEqual(['claude-sonnet-medium']);
    expect(runtime?.pausedModels).toEqual(['gemini-neon-high']);
    expect(runtime?.quota).toEqual([
      { scope: 'gemini', window: 'weekly', remainingPercent: 70, resetAt: '2027-01-01T01:00:00.000Z' },
      { scope: 'gemini', window: '5h', remainingPercent: 0 },
      { scope: '3p', window: '5h', remainingPercent: 50 },
      { scope: '3p', window: 'weekly', remainingPercent: 60 },
    ]);
    await expect(cli.ask({ id: runtime!.id, model: 'gemini-neon-high' }, 'review', new AbortController().signal))
      .rejects.toMatchObject({ code: 'limit' });
    usage.command.data.groups[0]!.buckets[0]!.remaining_fraction = 0;
    usage.command.data.groups[0]!.buckets[1]!.remaining_fraction = 1;
    await writeFile(state, JSON.stringify({ usage, modelsOutput: 'gemini-neon-high\tNeon\nclaude-sonnet-medium\tSonnet', actualModel: 'unapproved' }));
    expect((await cli.discover())[0]?.models).toEqual(['claude-sonnet-medium']);
    await expect(cli.ask({ id: runtime!.id, model: runtime!.models[0]! }, 'review', new AbortController().signal)).rejects.toThrow();
    await writeFile(state, JSON.stringify({ usage, modelsOutput: 'gemini-neon-high\tNeon\nclaude-sonnet-medium\tSonnet', error: { message: 'Quota exhausted' } }));
    await expect(cli.ask({ id: runtime!.id, model: runtime!.models[0]! }, 'review', new AbortController().signal))
      .rejects.toMatchObject({ code: 'limit', quotaExhausted: true });
  });
  it('returns empty runtimes when nothing is installed and only lists detected unsupported CLIs without executing them', async () => {
    const f = await createIsolatedFixture();
    const emptyCli = new ObserveTeamCli({
      env: { PATH: f.bin },
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
    });
    expect(await emptyCli.discover()).toEqual([]);

    const markerFile = path.join(f.stateDir, 'unsupported-ran');
    const trapScript = `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran'); process.exit(99);`;
    await writeFakeCli(f.bin, 'claude', trapScript);
    await writeFakeCli(f.bin, 'kiro-cli', trapScript);
    await writeFakeCli(f.bin, 'openclaw', trapScript);

    const runtimes = await emptyCli.discover();
    expect(runtimes.map(r => ({ name: r.name, models: r.models, issue: r.issue }))).toEqual([
      { name: 'Claude', models: [], issue: 'unsupported' },
      { name: 'Kiro', models: [], issue: 'unsupported' },
      { name: 'OpenClaw', models: [], issue: 'unsupported' },
    ]);
    for (const runtime of runtimes) {
      expect(runtime.id).toMatch(/^rt_[0-9a-f]{24}$/);
      expect(runtime.id).not.toContain(f.home);
      expect(runtime.id).not.toContain(f.bin);
    }

    await expect(readFile(markerFile, 'utf8')).rejects.toThrow();

    // Also verifies hermes & gemini when installed in ~/.local/bin fallback.
    const localBin = path.join(f.home, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await writeFakeCli(localBin, 'hermes', trapScript);
    await writeFakeCli(localBin, 'gemini', trapScript);

    const expanded = await emptyCli.discover();
    expect(expanded.map(r => r.name)).toEqual(['Claude', 'Kiro', 'Hermes', 'OpenClaw', 'Gemini']);
    expect(expanded.every(r => r.issue === 'unsupported' && r.models.length === 0)).toBe(true);
    await expect(readFile(markerFile, 'utf8')).rejects.toThrow();
  });

  it('discovers Codex and Antigravity catalogs, produces opaque stable IDs sensitive to install/account changes, and never leaks secrets', async () => {
    const f = await createIsolatedFixture();
    const codexState = path.join(f.stateDir, 'codex.json');
    const codexRecord = path.join(f.stateDir, 'codex-exec.json');
    const agyState = path.join(f.stateDir, 'agy.json');
    const agyRecord = path.join(f.stateDir, 'agy-exec.json');

    await writeFakeCli(f.bin, 'codex', fakeCodexScript(codexState, codexRecord));
    await writeFakeCli(f.bin, 'agy', fakeAgyScript(agyState, agyRecord));

    await writeFile(path.join(f.codexHome, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        account_id: 'acct-alpha',
        access_token: 'secret-access-token-value', // extalia-allow-secret
      },
    }));

    await writeFile(codexState, JSON.stringify({
      loggedIn: true,
      loginText: 'Logged in using ChatGPT',
      catalog: {
        models: [
          { slug: 'gpt-6-sol', visibility: 'list', priority: 2 },
          { slug: 'gpt-6-hidden', visibility: 'hide', priority: 0 },
          { slug: 'gpt-6-disabled', visibility: 'list', disabled: true, priority: 0 },
          { slug: 'gpt-6-astra', visibility: 'list', priority: 1 },
        ],
      },
    }));

    await writeFile(agyState, JSON.stringify({
      usage: {
        account: { email: 'alice@example.com', plan: 'pro' },
        access_token: 'secret-agy-token-value', // extalia-allow-secret
        models: [
          { modelId: 'gemini-4-neon', remainingFraction: 0.75 },
          { modelId: 'gemini-4-depleted', remainingFraction: 0 },
          { modelId: 'gemini-4-carbon', remainingFraction: 0.5 },
        ],
      },
      modelsOutput: '\x1b[1mMODEL              LABEL\x1b[0m\n* gemini-4-neon    Gemini 4 Neon (default)\n  gemini-4-depleted  Gemini 4 Depleted\n  gemini-4-carbon  Gemini 4 Carbon\n  gemini-4-off     Gemini 4 Off (disabled)\n',
    }));

    const cli = new ObserveTeamCli({
      env: { PATH: f.bin, CODEX_HOME: f.codexHome, AGY_HOME: f.agyHome },
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
    });

    const first = await cli.discover();
    const second = await cli.discover();
    expect(first).toEqual(second);

    const codex = first.find(r => r.name === 'Codex')!;
    const agy = first.find(r => r.name === 'Antigravity')!;
    expect(codex.models).toEqual(['gpt-6-astra', 'gpt-6-sol']);
    expect(codex.issue).toBeUndefined();
    expect(agy.models).toEqual(['gemini-4-neon', 'gemini-4-carbon']);
    expect(agy.issue).toBeUndefined();

    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('acct-alpha');
    expect(serialized).not.toContain('secret-access-token-value');
    expect(serialized).not.toContain('secret-agy-token-value');
    expect(serialized).not.toContain(f.home);
    expect(serialized).not.toContain(f.bin);

    // Account change alters Codex and Antigravity opaque IDs.
    await writeFile(path.join(f.codexHome, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { account_id: 'acct-beta' },
    }));
    await writeFile(agyState, JSON.stringify({
      usage: { account: { email: 'bob@example.com', plan: 'pro' }, remainingFraction: 0.9 },
      modelsOutput: 'gemini-4-neon\ngemini-4-carbon\n',
    }));

    const afterAccountChange = await cli.discover();
    expect(afterAccountChange.find(r => r.name === 'Codex')!.id).not.toBe(codex.id);
    expect(afterAccountChange.find(r => r.name === 'Antigravity')!.id).not.toBe(agy.id);

    // Installation path change alters opaque ID even with same account.
    const altBin = path.join(f.root, 'alt-bin');
    await mkdir(altBin, { recursive: true });
    await writeFakeCli(altBin, 'codex', fakeCodexScript(codexState, codexRecord));
    const movedCli = new ObserveTeamCli({
      env: { PATH: altBin, CODEX_HOME: f.codexHome },
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
    });
    const moved = await movedCli.discover();
    expect(moved.find(r => r.name === 'Codex')!.id).not.toBe(afterAccountChange.find(r => r.name === 'Codex')!.id);
  });

  it('reports login, quota, and unavailable issues cleanly', async () => {
    const f = await createIsolatedFixture();
    const codexState = path.join(f.stateDir, 'codex.json');
    const codexRecord = path.join(f.stateDir, 'codex-exec.json');
    const agyState = path.join(f.stateDir, 'agy.json');
    const agyRecord = path.join(f.stateDir, 'agy-exec.json');

    await writeFakeCli(f.bin, 'codex', fakeCodexScript(codexState, codexRecord));
    await writeFakeCli(f.bin, 'agy', fakeAgyScript(agyState, agyRecord));

    await writeFile(codexState, JSON.stringify({ loggedIn: false, loginText: 'Not logged in' }));
    await writeFile(agyState, JSON.stringify({
      usage: { account: { email: 'alice@example.com' }, remainingFraction: 0 },
      modelsOutput: 'gemini-4-neon\n',
    }));

    const cli = new ObserveTeamCli({
      env: { PATH: f.bin, CODEX_HOME: f.codexHome, AGY_HOME: f.agyHome },
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
    });

    const first = await cli.discover();
    expect(first.find(r => r.name === 'Codex')).toMatchObject({ models: [], issue: 'login' });
    expect(first.find(r => r.name === 'Antigravity')).toMatchObject({ models: [], issue: 'quota' });

    await writeFile(codexState, JSON.stringify({ loggedIn: true, modelsExitCode: 1, modelsError: 'catalog unreachable' }));
    await writeFile(agyState, JSON.stringify({ usageExitCode: 1, usageStderr: 'Not logged in. Run agy login.' }));

    const second = await cli.discover();
    expect(second.find(r => r.name === 'Codex')).toMatchObject({ models: [], issue: 'unavailable' });
    expect(second.find(r => r.name === 'Antigravity')).toMatchObject({ models: [], issue: 'login' });
  });

  it('executes safe bidirectional Codex <-> Antigravity consultations with isolated scratch cwd, stdin, strict flags, and zero env bleed', async () => {
    const f = await createIsolatedFixture();
    const codexState = path.join(f.stateDir, 'codex.json');
    const codexRecordFile = path.join(f.stateDir, 'codex-exec.json');
    const agyState = path.join(f.stateDir, 'agy.json');
    const agyRecordFile = path.join(f.stateDir, 'agy-exec.json');

    await writeFakeCli(f.bin, 'codex', fakeCodexScript(codexState, codexRecordFile));
    await writeFakeCli(f.bin, 'agy', fakeAgyScript(agyState, agyRecordFile));

    await writeFile(codexState, JSON.stringify({
      loggedIn: true,
      catalog: { models: [{ slug: 'gpt-6-astra', visibility: 'list', priority: 1 }] },
    }));
    await writeFile(agyState, JSON.stringify({
      usage: { account: { email: 'alice@example.com' }, remainingFraction: 0.9 },
      modelsOutput: 'gemini-4-neon\n',
    }));

    const sharedEnv: NodeJS.ProcessEnv = {
      PATH: f.bin,
      CODEX_HOME: f.codexHome,
      AGY_HOME: f.agyHome,
      OPENAI_API_KEY: 'test-openai-key', // extalia-allow-secret
      ANTHROPIC_API_KEY: 'test-anthropic-key', // extalia-allow-secret
      GEMINI_API_KEY: 'test-gemini-key', // extalia-allow-secret
      GOOGLE_CLOUD_PROJECT: 'example-project',
      CODEX_THREAD_ID: 'parent-thread-should-not-bleed',
      MCP_SERVER_URL: 'http://127.0.0.1:9999/mcp',
    };

    const cli = new ObserveTeamCli({
      env: sharedEnv,
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
    });

    const runtimes = await cli.discover();
    const codex = runtimes.find(r => r.name === 'Codex')!;
    const agy = runtimes.find(r => r.name === 'Antigravity')!;

    // Direction 1: Consult Antigravity (e.g., Codex supervisor -> Antigravity worker)
    const shellMetaPrompt = 'Review $(echo injected) --dangerously-skip-permissions `id`';
    const agyAnswer = await cli.ask(
      { id: agy.id, model: 'gemini-4-neon' },
      shellMetaPrompt,
      new AbortController().signal,
    );
    expect(agyAnswer).toBe(`agy-reply:${shellMetaPrompt}`);

    const agyRecord = JSON.parse(await readFile(agyRecordFile, 'utf8'));
    expect(agyRecord.args).not.toContain('--dangerously-skip-permissions');
    expect(agyRecord.args).toContain('--sandbox');
    expect(agyRecord.args).toContain('--mode');
    expect(agyRecord.args[agyRecord.args.indexOf('--mode') + 1]).toBe('plan');
    expect(agyRecord.args).toContain('--disable-slash-commands');
    expect(agyRecord.args).toContain('--input-format');
    expect(agyRecord.args[agyRecord.args.indexOf('--input-format') + 1]).toBe('stream-json');
    expect(agyRecord.args).toContain('--output-format');
    expect(agyRecord.args[agyRecord.args.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(agyRecord.args[agyRecord.args.indexOf('--model') + 1]).toBe('gemini-4-neon');
    expect(agyRecord.args.join(' ')).not.toContain('injected');

    const settingsRaw = agyRecord.args[agyRecord.args.indexOf('--settings') + 1];
    expect(JSON.parse(settingsRaw)).toEqual({
      permissions: {
        deny: [
          'read_file(*)',
          'write_file(*)',
          'command(*)',
          'unsandboxed(*)',
          'read_url(*)',
          'execute_url(*)',
          'mcp(*)',
        ],
      },
    });
    expect(JSON.parse(agyRecord.stdin.trim())).toEqual({
      event: 'user',
      message: { content: shellMetaPrompt },
    });
    expect(agyRecord.cwdEntries).toEqual([]);
    expect(agyRecord.cwd).not.toBe(process.cwd());
    expect(agyRecord.env.AGY_HOME).toBe(f.agyHome);
    expect(agyRecord.env.GOOGLE_CLOUD_PROJECT).toBe('example-project');
    expect(agyRecord.env.OPENAI_API_KEY).toBeUndefined();
    expect(agyRecord.env.CODEX_HOME).toBeUndefined();
    expect(agyRecord.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(agyRecord.env.MCP_SERVER_URL).toBeUndefined();

    // Direction 2: Consult Codex from a fresh ObserveTeamCli instance using persisted opaque ID
    const freshCli = new ObserveTeamCli({
      env: sharedEnv,
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
    });
    const codexAnswer = await freshCli.ask(
      { id: codex.id, model: 'gpt-6-astra' },
      `Summarize: ${agyAnswer}`,
      new AbortController().signal,
    );
    expect(codexAnswer).toBe(`codex-reply:Summarize: ${agyAnswer}`);

    const codexRecord = JSON.parse(await readFile(codexRecordFile, 'utf8'));
    expect(codexRecord.args[0]).toBe('exec');
    expect(codexRecord.args[codexRecord.args.indexOf('--model') + 1]).toBe('gpt-6-astra');
    expect(codexRecord.args[codexRecord.args.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(codexRecord.args).toContain('--ephemeral');
    expect(codexRecord.args).toContain('--skip-git-repo-check');
    expect(codexRecord.args).toContain('--ignore-user-config');
    expect(codexRecord.args).toContain('--ignore-rules');
    expect(codexRecord.args[codexRecord.args.indexOf('--web-search') + 1]).toBe('disabled');
    expect(codexRecord.args).toContain('--no-read-memories');
    expect(codexRecord.args).toContain('--no-subagents');
    expect(codexRecord.args).toContain('shell_tool');
    expect(codexRecord.args).toContain('mcp_servers={}');
    expect(codexRecord.args).toContain('approval_policy="never"');
    expect(codexRecord.args).toContain('--json');
    expect(codexRecord.args.at(-1)).toBe('-');
    expect(codexRecord.args[codexRecord.args.indexOf('--cd') + 1]).toBe(codexRecord.cwd);
    expect(codexRecord.cwdEntries).toEqual([]);
    expect(codexRecord.cwd).not.toBe(process.cwd());
    expect(codexRecord.stdin).toBe(`Summarize: ${agyAnswer}`);
    expect(codexRecord.env.CODEX_HOME).toBe(f.codexHome);
    expect(codexRecord.env.OPENAI_API_KEY).toBe('test-openai-key');
    expect(codexRecord.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(codexRecord.env.GEMINI_API_KEY).toBeUndefined();
    expect(codexRecord.env.AGY_HOME).toBeUndefined();
    expect(codexRecord.env.CODEX_THREAD_ID).toBeUndefined();
    expect(codexRecord.env.MCP_SERVER_URL).toBeUndefined();

    // Scratch directories are cleaned up after both consultations.
    expect(await readdir(f.scratchBase)).toEqual([]);
  });

  it('rechecks target before dispatch and refuses stale account, missing model, logged-out, quota-exhausted, or unsupported targets', async () => {
    const f = await createIsolatedFixture();
    const codexState = path.join(f.stateDir, 'codex.json');
    const codexRecordFile = path.join(f.stateDir, 'codex-exec.json');
    const agyState = path.join(f.stateDir, 'agy.json');
    const agyRecordFile = path.join(f.stateDir, 'agy-exec.json');

    await writeFakeCli(f.bin, 'codex', fakeCodexScript(codexState, codexRecordFile));
    await writeFakeCli(f.bin, 'agy', fakeAgyScript(agyState, agyRecordFile));
    await writeFakeCli(f.bin, 'claude', 'process.exit(99);');

    await writeFile(codexState, JSON.stringify({
      loggedIn: true,
      catalog: { models: [{ slug: 'gpt-6-astra', visibility: 'list', priority: 1 }] },
    }));
    await writeFile(agyState, JSON.stringify({
      usage: { account: { email: 'alice@example.com' }, remainingFraction: 0.5 },
      modelsOutput: 'gemini-4-neon\n',
    }));

    const cli = new ObserveTeamCli({
      env: { PATH: f.bin, CODEX_HOME: f.codexHome, AGY_HOME: f.agyHome },
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
    });

    const initial = await cli.discover();
    const codex = initial.find(r => r.name === 'Codex')!;
    const agy = initial.find(r => r.name === 'Antigravity')!;
    const claude = initial.find(r => r.name === 'Claude')!;
    const signal = new AbortController().signal;

    // Unsupported CLI refused
    await expect(cli.ask({ id: claude.id, model: 'claude-sonnet' }, 'hi', signal)).rejects.toMatchObject({ code: 'permission' });

    // Invalid flag-like model refused
    await expect(cli.ask({ id: codex.id, model: '--dangerously-bypass' }, 'hi', signal)).rejects.toMatchObject({ code: 'runtime' });

    // Model removed before dispatch -> refused without invoking exec
    await writeFile(codexState, JSON.stringify({
      loggedIn: true,
      catalog: { models: [{ slug: 'gpt-6-other', visibility: 'list', priority: 1 }] },
    }));
    await expect(cli.ask({ id: codex.id, model: 'gpt-6-astra' }, 'hi', signal)).rejects.toMatchObject({ code: 'runtime' });
    await expect(readFile(codexRecordFile, 'utf8')).rejects.toThrow();

    // Account changes invalidate the selection before inference.
    await writeFile(agyState, JSON.stringify({
      usage: { account: { email: 'bob@example.com' }, remainingFraction: 0.5 },
      modelsOutput: 'gemini-4-neon\n',
    }));
    await expect(cli.ask({ id: agy.id, model: 'gemini-4-neon' }, 'hi', signal)).rejects.toMatchObject({ code: 'runtime' });
    await expect(readFile(agyRecordFile, 'utf8')).rejects.toThrow();

    // Quota exhausted before dispatch -> refused with limit code
    const updatedAgy = (await cli.discover()).find(r => r.name === 'Antigravity')!;
    await writeFile(agyState, JSON.stringify({
      usage: { account: { email: 'bob@example.com' }, remainingFraction: 0 },
      modelsOutput: 'gemini-4-neon\n',
    }));
    await expect(cli.ask({ id: updatedAgy.id, model: 'gemini-4-neon' }, 'hi', signal)).rejects.toMatchObject({ code: 'limit' });
    await expect(readFile(agyRecordFile, 'utf8')).rejects.toThrow();
  });

  it('enforces abort, timeout, bounded output, and empty-response errors while cleaning up scratch directories', async () => {
    const f = await createIsolatedFixture();
    const codexState = path.join(f.stateDir, 'codex.json');
    const codexRecordFile = path.join(f.stateDir, 'codex-exec.json');
    await writeFakeCli(f.bin, 'codex', fakeCodexScript(codexState, codexRecordFile));

    const cli = new ObserveTeamCli({
      env: { PATH: f.bin, CODEX_HOME: f.codexHome },
      homeDirectory: f.home,
      checkExecutable: f.checkExecutable,
      scratchBaseDirectory: f.scratchBase,
      askTimeoutMs: 250,
      maxOutputBytes: 4096,
    });

    await writeFile(codexState, JSON.stringify({
      loggedIn: true,
      catalog: { models: [{ slug: 'gpt-6-astra', visibility: 'list', priority: 1 }] },
      hangMs: 10_000,
    }));
    const codex = (await cli.discover()).find(r => r.name === 'Codex')!;

    // Pre-aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(cli.ask({ id: codex.id, model: 'gpt-6-astra' }, 'hi', preAborted.signal)).rejects.toMatchObject({ name: 'AbortError' });

    // Mid-flight abort
    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(), 80);
    await expect(cli.ask({ id: codex.id, model: 'gpt-6-astra' }, 'hi', midAbort.signal)).rejects.toMatchObject({ name: 'AbortError' });

    // Timeout
    await expect(cli.ask({ id: codex.id, model: 'gpt-6-astra' }, 'hi', new AbortController().signal)).rejects.toMatchObject({
      name: 'ObserveTeamCliError',
      code: 'limit', quotaExhausted: false,
    });

    for (const [execError, quotaExhausted] of [
      ["You've hit your usage limit. Try again later.", true],
      ['rate limit: too many requests', false],
      ['context limit reached', false],
    ] as const) {
      await writeFile(codexState, JSON.stringify({
        loggedIn: true, catalog: { models: [{ slug: 'gpt-6-astra', visibility: 'list' }] }, execError,
      }));
      await expect(cli.ask({ id: codex.id, model: 'gpt-6-astra' }, 'hi', new AbortController().signal))
        .rejects.toMatchObject({ quotaExhausted });
    }

    // Bounded output exceeded
    await writeFile(codexState, JSON.stringify({
      loggedIn: true,
      catalog: { models: [{ slug: 'gpt-6-astra', visibility: 'list', priority: 1 }] },
      floodBytes: 64 * 1024,
    }));
    await expect(cli.ask({ id: codex.id, model: 'gpt-6-astra' }, 'hi', new AbortController().signal)).rejects.toThrow(ObserveTeamCliError);

    // Empty response
    await writeFile(codexState, JSON.stringify({
      loggedIn: true,
      catalog: { models: [{ slug: 'gpt-6-astra', visibility: 'list', priority: 1 }] },
      execEmpty: true,
    }));
    await expect(cli.ask({ id: codex.id, model: 'gpt-6-astra' }, 'hi', new AbortController().signal)).rejects.toMatchObject({
      code: 'response',
    });

    expect(await readdir(f.scratchBase)).toEqual([]);
  });
});
