import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { redact, safeLabel, safeText } from '@extalia/core';
import type { ActivityKind, RiskLevel } from '@extalia/protocol';
import type { CommandSettlementStatus, ToolDefinition, ToolOutcome, ToolRunContext } from '@extalia/runtime';
import type { CommandSandboxExecutor } from './commandSandbox.js';
import { integer, text } from './shared.js';

export interface CommandToolOptions {
  /** Refuse commands until a verified workspace-isolated executor is available. */
  filesystemBoundary?: 'required';
  /** Verified OS command sandbox executor; used when `filesystemBoundary === 'required'`. */
  sandbox?: CommandSandboxExecutor;
  /** Extalia data directory to shield from sandboxed commands. */
  dataDirectory?: string;
  /** Home directory whose sensitive entries are shielded from sandboxed commands. */
  homeDirectory?: string;
  /** Environment the command inherits before credentials are removed. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Time between SIGTERM and SIGKILL when a command is stopped. Defaults to 2000 ms. */
  killGraceMs?: number;
  /** Minimum time between streamed `command.output` events per command. Defaults to 200 ms. */
  outputIntervalMs?: number;
  /** Optional hook called immediately after the child process spawns with a PID. */
  onChildSpawned?: (info: { pid?: number; processGroupId?: number }) => void;
  /** True when the executor can open the network for one exact-approved command (`networkOnRequest`). */
  networkOnRequest?: boolean;
}

type CommandSettings = Required<Pick<CommandToolOptions, 'env' | 'killGraceMs' | 'outputIntervalMs'>>
  & Pick<CommandToolOptions, 'sandbox' | 'dataDirectory' | 'homeDirectory' | 'onChildSpawned' | 'networkOnRequest'>;

type CommandInput = { command: string; timeout_seconds?: number; network?: boolean };
type Stream = 'stdout' | 'stderr';

export const TIMEOUT_EXIT_CODE = 124;
export const CANCELLED_EXIT_CODE = 130;
export const WORKSPACE_COMMAND_UNAVAILABLE = 'Native commands are unavailable because no verified workspace-isolated command executor is available. Use file tools inside the allowed folders.';
const HEAD_CHARACTERS = 5_000;
const TAIL_CHARACTERS = 25_000;
const EVENT_TEXT_LIMIT = 20_000;
const LONG_LINE = 8_192;

const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
const CREDENTIAL_PREFIXES = ['ANTHROPIC_', 'OPENAI_', 'EXTALIA_', 'AWS_', 'GITHUB_', 'GH_'];
const NETWORK_UNAVAILABLE = 'Network access is not available for commands in this workspace. Run the command without network, or verify the OS sandbox supports per-command network first.';
/** Model-supplied boolean: providers do not always honor the schema, so truthy strings are accepted too. */
const wantsNetwork = (value: unknown): boolean => value === true || value === 'true';

/**
 * The parent environment without anything that looks like a credential: names
 * such as `*_TOKEN` or `OPENAI_*`, and values that contain a credential (for
 * example a database URL with a password).
 */
export function commandEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (CREDENTIAL_NAME.test(name) || CREDENTIAL_PREFIXES.some(prefix => upper.startsWith(prefix))) continue;
    if (redact(value) !== value) continue;
    result[name] = value;
  }
  return result;
}

const TEST_COMMAND = /\b(?:test|tests|pytest|vitest|jest|mocha|check|typecheck|lint|eslint|tsc)\b/i;

/** Strip ANSI/VT escape sequences and resolve bare CR redraws so LLM tool summaries stay clean plain text. */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[()#][0-~]|[@-Z\\-_])|\u009b[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const STRAY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function stripAnsiOnly(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, '').replace(STRAY_CONTROL_RE, '');
}

export function stripAnsiSequences(value: string): string {
  const stripped = stripAnsiOnly(value);
  if (!stripped.includes('\r')) return stripped;
  const endsWithNewline = /\r?\n$/.test(stripped);
  const lines = stripped.replace(/\r\n/g, '\n').split('\n').map(line => {
    if (!line.includes('\r')) return line;
    return line.split('\r').filter(part => part.length > 0).at(-1) ?? '';
  });
  const joined = lines.join('\n');
  return endsWithNewline && !joined.endsWith('\n') ? `${joined}\n` : joined;
}

/** `test` for test, lint and type-check commands; `command` otherwise. */
export function commandKind(command: string): ActivityKind {
  return TEST_COMMAND.test(command) ? 'test' : 'command';
}

const HIGH_RISK: readonly RegExp[] = [
  /\brm\s+(?:-[a-z]*(?:r[a-z]*f|f[a-z]*r)|(?:-[a-z]+\s+)*--recursive)\b/i,
  /\brm\s+-r\s+-f\b|\brm\s+-f\s+-r\b/i,
  /\bsudo\b/,
  /\bgit\s+push\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/,
  /\bmkfs(?:\.\w+)?\b/,
  /\bdd\s+if=/,
  /\bch(?:mod|own)\s+-R\b/,
  /\b(?:shutdown|reboot)\b/,
];

export function commandRisk(command: string): RiskLevel {
  return HIGH_RISK.some(pattern => pattern.test(command)) ? 'high' : 'medium';
}

/** Splits a byte stream on newline or carriage-return boundaries so credentials stay intact while `\r` progress streams live. */
class LineBuffer {
  private readonly decoder = new StringDecoder('utf8');
  private partial = '';

  push(chunk: Buffer): string {
    const value = this.partial + this.decoder.write(chunk);
    const cut = Math.max(value.lastIndexOf('\n'), value.lastIndexOf('\r')) + 1;
    if (!cut && value.length < LONG_LINE) { this.partial = value; return ''; }
    const end = cut || value.length;
    this.partial = value.slice(end);
    return value.slice(0, end);
  }

  end(): string {
    const rest = this.partial + this.decoder.end();
    this.partial = '';
    return rest;
  }
}

/** Keeps the first and last part of the combined output while resolving bare `\r` progress redraws per line. */
class OutputCapture {
  private head = '';
  private tail = '';
  private omitted = 0;
  private activeLine = '';
  private crPending = false;

  private appendCommitted(value: string): void {
    if (!value) return;
    if (this.head.length < HEAD_CHARACTERS) {
      const take = HEAD_CHARACTERS - this.head.length;
      this.head += value.slice(0, take);
      value = value.slice(take);
    }
    if (!value) return;
    this.tail += value;
    if (this.tail.length > TAIL_CHARACTERS * 2) this.trim();
  }

  add(value: string): void {
    if (!value) return;
    for (const part of value.split(/(\r|\n)/)) {
      if (part === '\n') {
        this.appendCommitted(`${this.activeLine}\n`);
        this.activeLine = '';
        this.crPending = false;
      } else if (part === '\r') {
        this.crPending = true;
      } else if (part) {
        if (this.crPending) {
          this.activeLine = '';
          this.crPending = false;
        }
        this.activeLine += part;
        if (this.activeLine.length > LONG_LINE) {
          const overflow = this.activeLine.length - LONG_LINE;
          this.appendCommitted(this.activeLine.slice(0, overflow));
          this.activeLine = this.activeLine.slice(overflow);
        }
      }
    }
  }

  private trim(): void {
    if (this.tail.length <= TAIL_CHARACTERS) return;
    this.omitted += this.tail.length - TAIL_CHARACTERS;
    this.tail = this.tail.slice(-TAIL_CHARACTERS);
  }

  result(): string {
    this.trim();
    const body = this.omitted
      ? `${this.head}\n… [${this.omitted} characters of output omitted] …\n${this.tail}`
      : this.head + this.tail;
    return `${body}${this.activeLine}`;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* the group already exited */ }
}

/** Stop the command and everything it started. */
function terminate(child: ChildProcess, graceMs: number): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    return;
  }
  signalGroup(pid, 'SIGTERM');
  setTimeout(() => signalGroup(pid, 'SIGKILL'), graceMs).unref();
}

function firstLine(command: string): string {
  const line = command.trim().split(/\r?\n/)[0] ?? '';
  return command.trim().includes('\n') ? `${line} …` : line;
}

async function runCommand(root: string, input: CommandInput, context: ToolRunContext, options: CommandSettings): Promise<ToolOutcome> {
  const command = text(input.command);
  if (!command.trim()) return { ok: false, output: 'The command is empty.', settlement: 'failed' };
  const timeoutSeconds = integer(input.timeout_seconds, 120, 1, 600);
  if (context.signal.aborted) return { ok: false, output: `The command was cancelled before it started.\nexit code ${CANCELLED_EXIT_CODE}`, settlement: 'cancelled' };

  const commandId = context.toolCallId;
  const started = Date.now();
  context.emit({ type: 'command.started', commandId, command: redact(command), cwd: '.' });

  const cleanEnv = commandEnvironment(options.env);
  const spawnEnv: Record<string, string> = cleanEnv.NO_COLOR !== undefined
    ? cleanEnv
    : {
        ...cleanEnv,
        TERM: cleanEnv.TERM || 'xterm-256color',
        FORCE_COLOR: cleanEnv.FORCE_COLOR ?? '1',
        CLICOLOR_FORCE: cleanEnv.CLICOLOR_FORCE ?? '1',
      };
  let child: ChildProcess;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    if (options.sandbox?.status.supported) {
      const spawned = await options.sandbox.spawn(command, {
        cwd: root,
        env: spawnEnv,
        ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}),
        ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
        ...(wantsNetwork(input.network) ? { network: true } : {}),
      });
      child = spawned.child;
      cleanup = spawned.cleanup;
    } else {
      child = spawn(command, {
        shell: true,
        cwd: root,
        // Its own process group, so a timeout or cancel can stop everything the command started.
        detached: process.platform !== 'win32',
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.emit({ type: 'command.completed', commandId, exitCode: 127, durationMs: Date.now() - started });
    return { ok: false, output: `Could not start the command: ${message}\nexit code 127`, settlement: 'failed' };
  }

  if (child.pid !== undefined) {
    try {
      options.onChildSpawned?.({
        pid: child.pid,
        ...(process.platform !== 'win32' ? { processGroupId: child.pid } : {}),
      });
    } catch {
      // Callback failures must not interrupt command execution.
    }
  }

  try {
    const capture = new OutputCapture();
    const pending: Record<Stream, string> = { stdout: '', stderr: '' };
    const buffers: Record<Stream, LineBuffer> = { stdout: new LineBuffer(), stderr: new LineBuffer() };
    let flushTimer: NodeJS.Timeout | undefined;
    let lastFlush = 0;

    const flush = () => {
      flushTimer = undefined;
      lastFlush = Date.now();
      for (const stream of ['stdout', 'stderr'] as const) {
        let value = pending[stream];
        if (!value) continue;
        pending[stream] = '';
        if (value.length > EVENT_TEXT_LIMIT) value = `… [${value.length - EVENT_TEXT_LIMIT} characters skipped]\n${value.slice(-EVENT_TEXT_LIMIT)}`;
        context.emit({ type: 'command.output', commandId, stream, text: value });
      }
    };
    const accept = (stream: Stream, raw: string) => {
      if (!raw) return;
      const clean = redact(raw);
      capture.add(stripAnsiOnly(clean));
      pending[stream] += clean;
      flushTimer ??= setTimeout(flush, Math.max(0, lastFlush + options.outputIntervalMs - Date.now()));
    };
    child.stdout?.on('data', (chunk: Buffer) => accept('stdout', buffers.stdout.push(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => accept('stderr', buffers.stderr.push(chunk)));

    let stopReason: 'timeout' | 'cancelled' | undefined;
    let reapTimedOut = false;
    let reapTimer: NodeJS.Timeout | undefined;
    const stop = (reason: 'timeout' | 'cancelled') => {
      if (stopReason) return;
      stopReason = reason;
      terminate(child, options.killGraceMs);
      // If the process cannot be reaped (for example stuck in the kernel), report anyway.
      reapTimer = setTimeout(() => { reapTimedOut = true; finish(null, null); }, options.killGraceMs + 3000);
      reapTimer.unref();
    };
    const timeout = setTimeout(() => stop('timeout'), timeoutSeconds * 1000);
    const onAbort = () => stop('cancelled');
    context.signal.addEventListener('abort', onAbort, { once: true });

    let spawnError: Error | undefined;
    let resolveDone!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => { resolveDone = resolve; });
    let finished = false;
    function finish(code: number | null, signal: NodeJS.Signals | null) {
      if (finished) return;
      finished = true;
      resolveDone({ code, signal });
    }
    child.on('error', error => { spawnError = error; finish(127, null); });
    child.on('close', (code, signal) => finish(code, signal));
    // A background process may keep the pipes open after the shell exits; do not wait for it forever.
    child.on('exit', (code, signal) => { setTimeout(() => finish(code, signal), 1000).unref(); });

    const { code, signal } = await done;
    clearTimeout(timeout);
    if (reapTimer) clearTimeout(reapTimer);
    context.signal.removeEventListener('abort', onAbort);
    child.stdout?.destroy();
    child.stderr?.destroy();
    accept('stdout', buffers.stdout.end());
    accept('stderr', buffers.stderr.end());
    if (flushTimer) clearTimeout(flushTimer);
    flush();

    const exitCode = stopReason === 'timeout' ? TIMEOUT_EXIT_CODE
      : stopReason === 'cancelled' ? CANCELLED_EXIT_CODE
      : code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1);
    context.emit({ type: 'command.completed', commandId, exitCode, durationMs: Date.now() - started });

    const settlement: CommandSettlementStatus = reapTimedOut
      ? 'unknown'
      : stopReason === 'timeout'
        ? 'timed_out'
        : stopReason === 'cancelled'
          ? 'cancelled'
          : exitCode === 0
            ? 'passed'
            : 'failed';

    const lines = [capture.result().trimEnd() || '(no output)'];
    if (spawnError) lines.push(`Could not start the command: ${spawnError.message}`);
    if (stopReason === 'timeout') lines.push(`The command timed out after ${timeoutSeconds} s and was stopped.`);
    if (stopReason === 'cancelled') lines.push('The command was cancelled.');
    if (reapTimedOut) lines.push('The command process could not be reaped before settlement; its final effect is unknown.');
    lines.push(`exit code ${exitCode}`);
    return { ok: !reapTimedOut && exitCode === 0, output: lines.join('\n'), settlement };
  } finally {
    await cleanup?.().catch(() => undefined);
  }
}

/** `run_command`: refuses when workspace isolation is required without a verified sandbox; otherwise runs inside the sandbox or legacy shell executor. */
export function createCommandTool(root: string, options: CommandToolOptions = {}): ToolDefinition<CommandInput> {
  const settings: CommandSettings = {
    env: options.env ?? process.env,
    killGraceMs: options.killGraceMs ?? 2000,
    outputIntervalMs: options.outputIntervalMs ?? 200,
    ...(options.sandbox?.status.supported ? { sandbox: options.sandbox } : {}),
    ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}),
    ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
    ...(options.onChildSpawned ? { onChildSpawned: options.onChildSpawned } : {}),
    ...(options.networkOnRequest ? { networkOnRequest: true } : {}),
  };
  const boundaryRequired = options.filesystemBoundary === 'required';
  const unavailable = boundaryRequired && !options.sandbox?.status.supported;
  return {
    name: 'run_command',
    description: unavailable ? WORKSPACE_COMMAND_UNAVAILABLE
      : 'Run a shell command in the workspace root and return its combined output and exit code. stdin is closed, so interactive programs fail; pass non-interactive flags. Credentials are not available in the environment. Commands have no network; set network to true only when the command truly needs it, and the user must approve that exact call.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command, for example "pnpm test".' },
        timeout_seconds: { type: 'integer', description: 'Stop the command after this many seconds (1-600). Defaults to 120.', minimum: 1, maximum: 600 },
        network: { type: 'boolean', description: 'Allow outbound network for this one command (for example pnpm install or git fetch). The user must approve this exact call every time; it is never remembered. Default false.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    access: 'execute',
    kind: 'command',
    precheck: unavailable ? () => WORKSPACE_COMMAND_UNAVAILABLE
      : input => wantsNetwork(input.network) && !options.networkOnRequest ? NETWORK_UNAVAILABLE : undefined,
    // Network is outside the usual file boundary, so every such call is high risk and needs its own approval.
    requiresApproval: input => wantsNetwork(input.network),
    describe: input => {
      const command = text(input.command);
      const network = wantsNetwork(input.network);
      return {
        label: unavailable ? 'Native commands unavailable' : safeLabel(`${network ? 'Network' : 'Running'} ${firstLine(command)}`, 80),
        detail: unavailable ? WORKSPACE_COMMAND_UNAVAILABLE : safeText(command, 4000),
        risk: network || commandRisk(command) === 'high' ? 'high' : 'medium',
      };
    },
    run: (input, context) => unavailable ? Promise.resolve({ ok: false, output: WORKSPACE_COMMAND_UNAVAILABLE }) : runCommand(root, input, context, settings),
  };
}
