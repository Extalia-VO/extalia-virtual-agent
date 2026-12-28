import { spawn } from 'node:child_process';
import path from 'node:path';
import type { TeamQuotaWindow } from '@extalia/platform';
import { executableLaunchPlan } from './npmCommand.js';

const MAX_PATH_LENGTH = 4096;
const MAX_TIMEOUT_MS = 60_000;
const MAX_FRAME_BYTES = 512 * 1024;
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_NOTIFICATIONS = 128;
const KILL_GRACE_MS = 250;
const ABORT_KILL_GRACE_MS = 150;
const REAP_TIMEOUT_MS = 2_000;
const WINDOW_MINS_5H = 300;
const WINDOW_MINS_WEEKLY = 10_080;
const MAX_DATE_MS = 8.64e15;

type ObjectValue = Record<string, unknown>;

export interface ReadCodexQuotaInput {
  executable: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

function asObject(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as ObjectValue
    : undefined;
}

function isBoundedString(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !value.includes('\0');
}

function parseWindow(raw: unknown): TeamQuotaWindow | null | undefined {
  if (raw === null || raw === undefined) return null;
  const record = asObject(raw);
  if (!record) return undefined;

  const usedPercent = record.usedPercent;
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) {
    return undefined;
  }

  const duration = record.windowDurationMins;
  if (duration !== undefined && duration !== null && (typeof duration !== 'number' || !Number.isFinite(duration))) {
    return undefined;
  }

  const window: TeamQuotaWindow['window'] | undefined =
    duration === WINDOW_MINS_5H ? '5h'
      : duration === WINDOW_MINS_WEEKLY ? 'weekly'
        : undefined;
  if (!window) return null;

  let resetAt: string | undefined;
  if (record.resetsAt !== undefined && record.resetsAt !== null) {
    if (typeof record.resetsAt !== 'number' || !Number.isFinite(record.resetsAt)) {
      return undefined;
    }
    if (record.resetsAt > 0) {
      const ms = record.resetsAt * 1000;
      if (Math.abs(ms) <= MAX_DATE_MS) {
        const date = new Date(ms);
        if (!Number.isNaN(date.getTime())) resetAt = date.toISOString();
      }
    }
  }

  const remainingPercent = Number((100 - usedPercent).toFixed(6));
  return {
    scope: 'account',
    window,
    remainingPercent,
    ...(resetAt ? { resetAt } : {}),
  };
}

function isAccountSnapshot(snapshot: ObjectValue): boolean {
  if (snapshot.normalModelSlug !== undefined && snapshot.normalModelSlug !== null) return false;
  if (snapshot.limitId !== undefined && snapshot.limitId !== null && snapshot.limitId !== 'codex') return false;
  return true;
}

function parseSnapshot(snapshot: ObjectValue): TeamQuotaWindow[] | undefined {
  if (!isAccountSnapshot(snapshot)) return [];

  const primary = parseWindow(snapshot.primary);
  if (primary === undefined) return undefined;
  const secondary = parseWindow(snapshot.secondary);
  if (secondary === undefined) return undefined;

  const byWindow = new Map<TeamQuotaWindow['window'], TeamQuotaWindow>();
  for (const item of [primary, secondary]) {
    if (!item) continue;
    if (byWindow.has(item.window)) return undefined;
    byWindow.set(item.window, item);
  }

  const windows: TeamQuotaWindow[] = [];
  const fiveHour = byWindow.get('5h');
  if (fiveHour) windows.push(fiveHour);
  const weekly = byWindow.get('weekly');
  if (weekly) windows.push(weekly);
  return windows;
}

function parseCodexRateLimitsResponse(raw: unknown): TeamQuotaWindow[] | undefined {
  const response = asObject(raw);
  if (!response) return undefined;

  if (response.rateLimits !== undefined && response.rateLimits !== null) {
    const snapshot = asObject(response.rateLimits);
    if (!snapshot) return undefined;
    const parsed = parseSnapshot(snapshot);
    if (parsed === undefined) return undefined;
    if (parsed.length > 0) return parsed;
  }

  if (response.rateLimitsByLimitId !== undefined && response.rateLimitsByLimitId !== null) {
    const byLimitId = asObject(response.rateLimitsByLimitId);
    if (!byLimitId) return undefined;
    const codexSnapshot = asObject(byLimitId.codex);
    if (codexSnapshot) {
      return parseSnapshot(codexSnapshot);
    }
  }

  return [];
}

function terminateProcess(child: ReturnType<typeof spawn>, force: boolean): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') child.kill();
    else child.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // Process already exited.
  }
}

/**
 * Isolated, read-only Codex CLI `app-server` stdio probe for account-level rate limits.
 * Performs only `initialize` -> `initialized` -> `account/rateLimits/read`, never issues
 * model requests, uses only the caller-supplied environment and working directory,
 * and returns `[]` when unsupported or unknown.
 */
export async function readCodexQuota(input: ReadCodexQuotaInput): Promise<TeamQuotaWindow[]> {
  if (
    !input
    || !isBoundedString(input.executable, MAX_PATH_LENGTH)
    || !isBoundedString(input.cwd, MAX_PATH_LENGTH)
    || !path.isAbsolute(input.cwd)
    || !asObject(input.env)
    || typeof input.timeoutMs !== 'number'
    || !Number.isFinite(input.timeoutMs)
    || input.timeoutMs < 1
    || input.signal?.aborted
  ) {
    return [];
  }

  const timeoutMs = Math.min(Math.floor(input.timeoutMs), MAX_TIMEOUT_MS);
  let launch;
  try {
    launch = await executableLaunchPlan(
      input.executable,
      ['app-server', '--listen', 'stdio://'],
      { env: input.env },
    );
  } catch {
    return [];
  }

  if (input.signal?.aborted) return [];

  return await new Promise<TeamQuotaWindow[]>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(launch.command, launch.args, {
        cwd: input.cwd,
        env: { ...input.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch {
      resolve([]);
      return;
    }

    let frame: Buffer = Buffer.alloc(0);
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let notifications = 0;
    let phase: 'initialize' | 'rateLimits' = 'initialize';
    let stopping = false;
    let settled = false;
    let failed = false;
    let killedByWatchdog = false;
    let windows: TeamQuotaWindow[] = [];
    let killTimer: NodeJS.Timeout | undefined;
    let reapTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(reapTimer);
      input.signal?.removeEventListener('abort', onAbort);
    };

    const finish = (unconfirmed = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(unconfirmed || failed ? [] : windows);
    };

    const stop = (isFailure: boolean) => {
      if (settled) return;
      if (isFailure) {
        failed = true;
        windows = [];
      }
      if (stopping) return;
      stopping = true;
      frame = Buffer.alloc(0);
      try { child.stdin?.end(); } catch { /* already closed */ }

      if (isFailure) {
        killedByWatchdog = true;
        terminateProcess(child, false);
        killTimer = setTimeout(() => {
          terminateProcess(child, true);
        }, ABORT_KILL_GRACE_MS);
      } else {
        // End of stdin is sufficient for conforming stdio servers; a bounded watchdog owns stragglers.
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            killedByWatchdog = true;
            terminateProcess(child, true);
          }
        }, KILL_GRACE_MS);
      }

      reapTimer = setTimeout(() => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(true);
      }, REAP_TIMEOUT_MS);
    };

    const onAbort = () => stop(true);
    const timeoutTimer = setTimeout(() => stop(true), timeoutMs);

    const write = (message: ObjectValue) => {
      if (stopping || settled || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
          if (error && !stopping) stop(true);
        });
      } catch {
        if (!stopping) stop(true);
      }
    };

    const receive = (line: Buffer) => {
      const normalized = line.length > 0 && line[line.length - 1] === 13 ? line.subarray(0, -1) : line;
      if (normalized.length === 0) return;

      let message: ObjectValue | undefined;
      try {
        message = asObject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(normalized)));
      } catch {
        stop(true);
        return;
      }
      if (!message) {
        stop(true);
        return;
      }

      if (typeof message.method === 'string') {
        // Never answer server callbacks/requests (approvals, auth, elicitation, etc.).
        if (message.id !== undefined || ++notifications > MAX_NOTIFICATIONS) {
          stop(true);
        }
        return;
      }

      const expectedId = phase === 'initialize' ? 1 : 2;
      if (message.id !== expectedId) {
        stop(true);
        return;
      }

      if (message.error !== undefined) {
        stop(true);
        return;
      }

      if (phase === 'initialize') {
        if (!asObject(message.result)) {
          stop(true);
          return;
        }
        phase = 'rateLimits';
        write({ jsonrpc: '2.0', method: 'initialized' });
        write({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
        return;
      }

      const parsed = parseCodexRateLimitsResponse(message.result);
      if (parsed === undefined) {
        stop(true);
        return;
      }
      windows = parsed;
      stop(false);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stopping || settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        stop(true);
        return;
      }
      frame = Buffer.concat([frame, chunk]);
      while (!stopping && !settled) {
        const newlineIndex = frame.indexOf(10);
        if (newlineIndex < 0) {
          if (frame.length > MAX_FRAME_BYTES) stop(true);
          break;
        }
        if (newlineIndex > MAX_FRAME_BYTES) {
          stop(true);
          break;
        }
        const line = frame.subarray(0, newlineIndex);
        frame = frame.subarray(newlineIndex + 1);
        if (line.length > 0) receive(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stopping || settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_STDERR_BYTES) stop(true);
    });

    child.stdin?.on('error', () => {
      if (!stopping) stop(true);
    });
    child.stdout?.on('error', () => stop(true));
    child.stderr?.on('error', () => stop(true));
    child.once('error', () => {
      failed = true;
      windows = [];
      if (child.pid === undefined) finish();
      else stop(true);
    });
    child.once('close', (code, signal) => {
      if (!stopping || (code !== 0 && signal !== 'SIGKILL' && !killedByWatchdog)) {
        failed = true;
        windows = [];
      }
      finish();
    });

    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) {
      stop(true);
      return;
    }

    write({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'extalia_quota_observer', version: '1' },
      },
    });
  });
}
