import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, stat, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCodexQuota } from './observeCodexQuota.js';
import type { TeamQuotaWindow, TeamRuntime, TeamRun, TeamTarget } from '@extalia/platform';
import { environmentValue, findExecutable } from './executableDiscovery.js';
import { executableLaunchPlan } from './npmCommand.js';

export type ObserveTeamCliErrorCode = NonNullable<TeamRun['error']>;

export class ObserveTeamCliError extends Error {
  readonly code: ObserveTeamCliErrorCode;
  constructor(code: ObserveTeamCliErrorCode, message: string, readonly quotaExhausted = false) {
    super(message);
    this.name = 'ObserveTeamCliError';
    this.code = code;
  }
}

export interface ObserveTeamCliOptions {
  env: NodeJS.ProcessEnv;
  homeDirectory: string;
  platform?: string;
  checkExecutable?(file: string): Promise<boolean>;
  discoverTimeoutMs?: number;
  askTimeoutMs?: number;
  maxOutputBytes?: number;
  scratchBaseDirectory?: string;
}

type SupportedRuntimeKind = 'codex' | 'antigravity';
type UnsupportedRuntimeKind = 'claude' | 'kiro' | 'hermes' | 'openclaw' | 'gemini';
type RuntimeKind = SupportedRuntimeKind | UnsupportedRuntimeKind;

interface DiscoveredRuntime {
  kind: RuntimeKind;
  executable: string;
  runtime: TeamRuntime;
}

interface SubprocessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputLimitExceeded: boolean;
  spawnError?: string;
}

const DEFAULT_DISCOVER_TIMEOUT_MS = 15_000;
const DEFAULT_ASK_TIMEOUT_MS = 120_000;
const DEFAULT_DISCOVER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_ASK_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_PROMPT_BYTES = 512 * 1024;
const KILL_GRACE_MS = 500;

const OPAQUE_ID_RE = /^rt_[0-9a-f]{24}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/;
const SECRET_KEY_RE = /(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credential|cookie|authorization|bearer)/i;
const AUTH_ERROR_RE = /\b(?:not logged in|logged out|unauthenticated|unauthorized|login required|sign in|please log in|authentication required|auth required|no credentials|invalid credentials|agy login|codex login)\b/i;
const QUOTA_ERROR_RE = /\b(?:quota exceeded|quota exhausted|out of quota|no quota|insufficient quota|credits? exhausted|rate limit|usage limit|limit reached)\b/i;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

const NON_MODEL_TOKENS = new Set([
  'model', 'models', 'name', 'id', 'slug', 'status', 'quota', 'default', 'available',
  'unavailable', 'disabled', 'none', 'error', 'warning', 'usage', 'help', 'description',
  'provider', 'tier', 'label', 'type', 'version', 'alias', 'effort', 'efforts', 'plan',
  'current', 'active', 'selected', 'configured', 'supported', 'no', 'the', 'run',
]);

const AGY_DENY_PERMISSIONS = [
  'read_file(*)',
  'write_file(*)',
  'command(*)',
  'unsandboxed(*)',
  'read_url(*)',
  'execute_url(*)',
  'mcp(*)',
] as const;

const COMMON_ENV_KEYS = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'USER', 'LOGNAME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS', 'APPDATA', 'LOCALAPPDATA',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
] as const;

const CODEX_ENV_KEYS = [
  'CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
] as const;

const AGY_ENV_KEYS = [
  'AGY_HOME', 'ANTIGRAVITY_HOME',
  'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION',
  'GCLOUD_PROJECT', 'CLOUDSDK_CONFIG', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
] as const;

const UNSUPPORTED_RUNTIMES: ReadonlyArray<{
  kind: UnsupportedRuntimeKind;
  name: string;
  commands: readonly string[];
  overrideKey: string;
  homeEnvKey: string;
}> = [
  { kind: 'claude', name: 'Claude', commands: ['claude'], overrideKey: 'EXTALIA_CLAUDE_BIN', homeEnvKey: 'CLAUDE_CONFIG_DIR' },
  { kind: 'kiro', name: 'Kiro', commands: ['kiro-cli', 'kiro'], overrideKey: 'EXTALIA_KIRO_BIN', homeEnvKey: 'KIRO_HOME' },
  { kind: 'hermes', name: 'Hermes', commands: ['hermes'], overrideKey: 'EXTALIA_HERMES_BIN', homeEnvKey: 'HERMES_HOME' },
  { kind: 'openclaw', name: 'OpenClaw', commands: ['openclaw'], overrideKey: 'EXTALIA_OPENCLAW_BIN', homeEnvKey: 'OPENCLAW_HOME' },
  { kind: 'gemini', name: 'Gemini', commands: ['gemini'], overrideKey: 'EXTALIA_GEMINI_BIN', homeEnvKey: 'GEMINI_CLI_HOME' },
];

function createAbortError(): Error {
  const error = new Error('Consultation aborted.');
  error.name = 'AbortError';
  return error;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function opaqueRuntimeId(kind: RuntimeKind, parts: readonly string[]): string {
  return `rt_${sha256Hex(JSON.stringify(['observe-team-cli-v1', kind, ...parts])).slice(0, 24)}`;
}

function isValidModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value || value.trim() !== value || value.length > 200) return false;
  if (value.startsWith('-') || /[\s\p{Cc}]/u.test(value)) return false;
  return MODEL_ID_RE.test(value);
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function normalizeTextForFingerprint(text: string): string {
  return stripAnsi(text).replace(/\s+/g, ' ').trim();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim().replace(/%$/, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function sanitizeEnv(
  source: NodeJS.ProcessEnv,
  homeDirectory: string,
  platform: string,
  extraKeys: readonly string[],
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    HOME: homeDirectory,
    USERPROFILE: homeDirectory,
  };
  for (const key of [...COMMON_ENV_KEYS, ...extraKeys]) {
    const value = environmentValue(source, key, platform);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function terminateChild(child: ReturnType<typeof spawn>, platform: string): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === 'win32') {
    try { child.kill(); } catch { /* already gone */ }
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      }).on('error', () => {});
    } catch { /* best effort */ }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }, KILL_GRACE_MS);
  forceTimer.unref();
}

async function canonicalExecutablePath(executable: string): Promise<string> {
  try {
    return await realpath(executable);
  } catch {
    return path.resolve(executable);
  }
}

async function withScratchDir<T>(baseDir: string, fn: (scratchDir: string) => Promise<T>): Promise<T> {
  const scratchDir = await mkdtemp(path.join(baseDir, 'extalia-observe-team-'));
  try {
    return await fn(scratchDir);
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runSubprocess(options: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  homeDirectory: string;
  platform: string;
  stdin?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}): Promise<SubprocessResult> {
  if (options.signal?.aborted) throw createAbortError();
  const plan = await executableLaunchPlan(options.executable, options.args, {
    platform: options.platform,
    env: options.env,
    homeDirectory: options.homeDirectory,
  });

  return await new Promise<SubprocessResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const child = spawn(plan.command, plan.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let aborted = false;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finish = (result: SubprocessResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(createAbortError());
        return;
      }
      resolve(result);
    };

    const stop = () => {
      terminateChild(child, options.platform);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    };

    const onAbort = () => {
      aborted = true;
      stop();
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    timer.unref();

    const handleChunk = (target: Buffer[], isStdout: boolean) => (chunk: Buffer) => {
      if (outputLimitExceeded || timedOut || aborted) return;
      const nextTotal = stdoutBytes + stderrBytes + chunk.length;
      if (nextTotal > options.maxOutputBytes) {
        outputLimitExceeded = true;
        stop();
        return;
      }
      if (isStdout) stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      target.push(chunk);
    };

    child.stdout?.on('data', handleChunk(stdoutChunks, true));
    child.stderr?.on('data', handleChunk(stderrChunks, false));

    child.on('error', (error) => {
      finish({
        code: null,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        outputLimitExceeded,
        spawnError: error.message,
      });
    });

    child.on('close', (code, signal) => {
      finish({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        outputLimitExceeded,
      });
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.stdin, 'utf8');
    }
  });
}

async function readCodexAccountFingerprint(codexHome: string, env: NodeJS.ProcessEnv, platform: string): Promise<string> {
  const components: string[] = [];
  const baseUrl = environmentValue(env, 'OPENAI_BASE_URL', platform)?.trim();
  if (baseUrl) components.push(`base:${baseUrl}`);
  const envKey = environmentValue(env, 'CODEX_API_KEY', platform)?.trim()
    || environmentValue(env, 'OPENAI_API_KEY', platform)?.trim();
  if (envKey) components.push(`envkey:${sha256Hex(`codex-env-key:${envKey}`)}`);

  try {
    // File replacement or refresh invalidates consent without reading credentials.
    const info = await stat(path.join(codexHome, 'auth.json'));
    components.push(String(info.ino), String(info.mtimeMs), String(info.size));
  } catch {
    // auth.json is optional; login status remains authoritative.
  }

  return sha256Hex(JSON.stringify(components));
}

function parseCodexModelsCatalog(stdout: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(asRecord(parsed)?.models)
      ? (asRecord(parsed)!.models as unknown[])
      : undefined;
  if (!rawList) return undefined;

  const entries: Array<{ id: string; priority: number; index: number }> = [];
  rawList.forEach((item, index) => {
    if (typeof item === 'string') {
      if (isValidModelId(item)) entries.push({ id: item, priority: Number.MAX_SAFE_INTEGER, index });
      return;
    }
    const record = asRecord(item);
    if (!record) return;
    if (record.disabled === true || record.hidden === true) return;
    const visibility = asString(record.visibility)?.toLowerCase();
    if (visibility === 'hide' || visibility === 'hidden' || visibility === 'none') return;
    const id = asString(record.slug) ?? asString(record.id) ?? asString(record.model);
    if (!isValidModelId(id)) return;
    const priority = typeof record.priority === 'number' && Number.isFinite(record.priority)
      ? record.priority
      : Number.MAX_SAFE_INTEGER;
    entries.push({ id, priority, index });
  });

  entries.sort((a, b) => a.priority - b.priority || a.index - b.index);
  const models: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push(entry.id);
  }
  return models;
}

interface AgyUsageAnalysis {
  quota?: TeamQuotaWindow[];
  native?: boolean;
  issue?: 'login' | 'quota' | 'unavailable';
  accountFingerprint: string;
  exhaustedModels: Set<string>;
  availableModels: Set<string>;
  allModelsExhausted: boolean;
}

function extractNonSecretAccountFields(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return undefined;
  const record = asRecord(value);
  if (!record) return undefined;

  const identityKeys = new Set([
    'account', 'accountid', 'account_id', 'email', 'user', 'userid', 'user_id',
    'username', 'plan', 'plantype', 'plan_type', 'tier', 'organization', 'org',
    'orgid', 'org_id', 'workspace', 'workspaceid', 'workspace_id', 'project',
    'projectid', 'project_id', 'profile', 'subscription', 'tenant', 'tenantid', 'tenant_id',
  ]);

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (SECRET_KEY_RE.test(key)) continue;
    const lower = key.toLowerCase();
    const raw = record[key];
    if (identityKeys.has(lower)) {
      const cleaned = extractNonSecretAccountFields(raw, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    } else if (depth === 0 && (lower === 'meta' || lower === 'identity' || lower === 'auth' || lower === 'session')) {
      const nested = extractNonSecretAccountFields(raw, depth + 1);
      if (nested && typeof nested === 'object' && Object.keys(nested as Record<string, unknown>).length > 0) {
        out[key] = nested;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function evaluateQuotaRecord(record: Record<string, unknown>): 'exhausted' | 'available' | 'unknown' {
  if (record.exhausted === true || record.quotaExceeded === true || record.quota_exceeded === true) return 'exhausted';
  if (record.hasQuota === false || record.has_quota === false || record.available === false || record.disabled === true) return 'exhausted';

  const nestedQuota = asRecord(record.quotaInfo) ?? asRecord(record.quota_info) ?? asRecord(record.quota);
  if (nestedQuota) {
    const nested = evaluateQuotaRecord(nestedQuota);
    if (nested !== 'unknown') return nested;
  }

  for (const key of ['remainingFraction', 'remaining_fraction', 'remainingPercent', 'remaining_percent', 'remaining', 'remainingCredits', 'remaining_credits']) {
    const num = asNumber(record[key]);
    if (num !== undefined) return num <= 0 ? 'exhausted' : 'available';
  }
  for (const key of ['usedPercent', 'used_percent', 'percentUsed', 'percent_used']) {
    const num = asNumber(record[key]);
    if (num !== undefined) return num >= 100 ? 'exhausted' : 'available';
  }
  const used = asNumber(record.used);
  const limit = asNumber(record.limit);
  if (used !== undefined && limit !== undefined && limit > 0) {
    return used >= limit ? 'exhausted' : 'available';
  }
  return 'unknown';
}

function analyzeAgyUsage(result: SubprocessResult): AgyUsageAnalysis {
  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.spawnError || result.timedOut || result.outputLimitExceeded) {
    return { issue: 'unavailable', accountFingerprint: 'unavailable', exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    if (AUTH_ERROR_RE.test(combined)) {
      return { issue: 'login', accountFingerprint: 'logged-out', exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: false };
    }
    if (isQuotaExhaustion(combined)) {
      return { issue: 'quota', accountFingerprint: 'quota-error', exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: true };
    }
    return { issue: 'unavailable', accountFingerprint: 'invalid-json', exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: false };
  }

  const root = asRecord(parsed);
  const accountFields = extractNonSecretAccountFields(parsed);
  const accountFingerprint = accountFields !== undefined ? sha256Hex(JSON.stringify(accountFields)) : 'anonymous';

  if (result.code !== 0) {
    const errorText = `${asString(root?.error) ?? asString(asRecord(root?.error)?.message) ?? ''}\n${combined}`;
    if (AUTH_ERROR_RE.test(errorText)) {
      return { issue: 'login', accountFingerprint, exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: false };
    }
    if (isQuotaExhaustion(errorText)) {
      return { issue: 'quota', accountFingerprint, exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: true };
    }
    return { issue: 'unavailable', accountFingerprint, exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: false };
  }

  if (!root) {
    return { issue: 'unavailable', accountFingerprint, exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: false };
  }

  if (
    root.authenticated === false || root.loggedIn === false || root.logged_in === false
    || asString(root.status)?.toLowerCase() === 'unauthenticated'
    || AUTH_ERROR_RE.test(asString(root.error) ?? asString(asRecord(root.error)?.message) ?? '')
  ) {
    return { issue: 'login', accountFingerprint, exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: false };
  }

  // Native agy usage separates Gemini and third-party models into independent windows.
  const groups = asRecord(asRecord(root.command)?.data)?.groups;
  if (root.command !== undefined || root.status === 'SUCCESS') {
    const exhaustedModels = new Set<string>();
    const availableModels = new Set<string>();
    if (root.status !== 'SUCCESS' || !Array.isArray(groups))
      return { issue: 'unavailable', accountFingerprint, exhaustedModels, availableModels, allModelsExhausted: false };
    const quota: TeamQuotaWindow[] = [];
    for (const group of groups) {
      const buckets = asRecord(group)?.buckets;
      if (!Array.isArray(buckets)) continue;
      for (const item of buckets) {
        const bucket = asRecord(item);
        const match = asString(bucket?.id)?.match(/^(gemini|3p)-(weekly|5h)$/);
        const remaining = bucket?.remaining_fraction;
        if (!match || typeof remaining !== 'number' || remaining < 0 || remaining > 1) continue;
        const reset = typeof bucket?.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
        quota.push({
          scope: match[1] === 'gemini' ? 'gemini' : '3p',
          window: match[2] === '5h' ? '5h' : 'weekly',
          remainingPercent: remaining * 100,
          ...(Number.isFinite(reset) ? { resetAt: new Date(reset).toISOString() } : {}),
        });
        (remaining === 0 ? exhaustedModels : availableModels).add(match[1]!);
      }
    }
    return { accountFingerprint, exhaustedModels, availableModels, allModelsExhausted: false, native: true, quota };
  }
  const topQuota = evaluateQuotaRecord(root);
  if (topQuota === 'exhausted') {
    return { issue: 'quota', accountFingerprint, exhaustedModels: new Set(), availableModels: new Set(), allModelsExhausted: true };
  }

  const exhaustedModels = new Set<string>();
  const availableModels = new Set<string>();
  let checkedBuckets = 0;
  let exhaustedBuckets = 0;

  const inspectEntry = (entry: unknown, fallbackId?: string) => {
    const rec = asRecord(entry);
    if (!rec) return;
    const status = evaluateQuotaRecord(rec);
    if (status === 'unknown') return;
    checkedBuckets += 1;
    const modelId = asString(rec.modelId) ?? asString(rec.model_id) ?? asString(rec.model) ?? asString(rec.id) ?? asString(rec.slug) ?? fallbackId;
    if (status === 'exhausted') {
      exhaustedBuckets += 1;
      if (isValidModelId(modelId)) exhaustedModels.add(modelId);
    } else if (isValidModelId(modelId)) {
      availableModels.add(modelId);
    }
  };

  for (const collectionKey of ['models', 'quotas', 'buckets', 'limits', 'clientModelConfigs', 'modelQuotas', 'model_quotas', 'items']) {
    const collection = root[collectionKey];
    if (Array.isArray(collection)) {
      for (const item of collection) inspectEntry(item);
    } else {
      const recordMap = asRecord(collection);
      if (recordMap) {
        for (const [key, value] of Object.entries(recordMap)) inspectEntry(value, key);
      }
    }
  }

  const allModelsExhausted = checkedBuckets > 0 && exhaustedBuckets === checkedBuckets;
  return {
    ...(allModelsExhausted ? { issue: 'quota' as const } : {}),
    accountFingerprint,
    exhaustedModels,
    availableModels,
    allModelsExhausted,
  };
}

function parseAgyModelsOutput(stdout: string): string[] | undefined {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) return undefined;

  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      const list = Array.isArray(parsed)
        ? parsed
        : (asRecord(parsed)?.models ?? asRecord(parsed)?.clientModelConfigs ?? asRecord(parsed)?.data);
      if (!Array.isArray(list)) return undefined;
      const models: string[] = [];
      const seen = new Set<string>();
      for (const item of list) {
        if (typeof item === 'string') {
          if (isValidModelId(item) && !seen.has(item)) {
            seen.add(item);
            models.push(item);
          }
          continue;
        }
        const rec = asRecord(item);
        if (!rec || rec.disabled === true || rec.hidden === true || rec.available === false) continue;
        const visibility = asString(rec.visibility)?.toLowerCase();
        if (visibility === 'hide' || visibility === 'hidden' || visibility === 'none') continue;
        const id = asString(rec.id) ?? asString(rec.modelId) ?? asString(rec.model_id) ?? asString(rec.slug) ?? asString(rec.model) ?? asString(rec.name);
        if (isValidModelId(id) && !seen.has(id)) {
          seen.add(id);
          models.push(id);
        }
      }
      return models;
    } catch {
      return undefined;
    }
  }

  const models: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-=─━│|+]+$/.test(line)) continue;
    if (/\((?:disabled|unavailable)\)/i.test(line)) continue;
    const stripped = line.replace(/^[*\-•>✓✔●○\s]+/, '').trim();
    if (!stripped) continue;
    if (/^(?:model|models|id|name|available|usage|note|warning|error)\b[:\s]/i.test(stripped)) continue;
    const token = stripped.split(/\s+/)[0]?.replace(/,$/, '') ?? '';
    if (!isValidModelId(token)) continue;
    const lower = token.toLowerCase();
    if (NON_MODEL_TOKENS.has(lower)) continue;
    if (!/[A-Za-z]/.test(token)) continue;
    const singleToken = stripped === token;
    if (!singleToken && !/[-._:/0-9]/.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    models.push(token);
  }
  return models;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block) parts.push(block);
      continue;
    }
    const rec = asRecord(block);
    if (!rec) continue;
    const type = asString(rec.type);
    if (type === 'text' || type === 'output_text' || type === 'text_delta' || type === undefined) {
      if (typeof rec.text === 'string' && rec.text) parts.push(rec.text);
    }
  }
  return parts.join('');
}

function parseCodexExecJsonl(stdout: string): { text?: string; errorMessage?: string } {
  const finalMessages: string[] = [];
  const agentMessages: string[] = [];
  let fallbackLastMessage: string | undefined;
  let errorMessage: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let event: Record<string, unknown> | undefined;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!event) continue;

    const type = asString(event.type);
    if (type === 'error' || type === 'turn.failed') {
      const errObj = asRecord(event.error);
      errorMessage = asString(errObj?.message) ?? asString(event.message) ?? 'Codex consultation failed.';
      continue;
    }
    if (type === 'item.completed') {
      const item = asRecord(event.item);
      if (!item) continue;
      const itemType = asString(item.type);
      const isAssistantMessage = itemType === 'agent_message'
        || (itemType === 'message' && asString(item.role) === 'assistant');
      if (!isAssistantMessage) continue;
      const text = (typeof item.text === 'string' ? item.text : undefined)
        ?? (typeof item.message === 'string' ? item.message : undefined)
        ?? extractTextFromContent(item.content);
      if (text && text.trim()) {
        if (asString(item.phase) === 'final_answer') finalMessages.push(text.trim());
        agentMessages.push(text.trim());
      }
      continue;
    }
    if (type === 'agent_message') {
      const text = asString(event.message) ?? asString(event.text);
      if (text) agentMessages.push(text);
      continue;
    }
    if (type === 'task_complete' || type === 'turn.completed') {
      const last = asString(event.last_agent_message) ?? asString(event.result);
      if (last) fallbackLastMessage = last;
    }
  }

  if (errorMessage) return { errorMessage };
  const chosen = finalMessages.length > 0 ? finalMessages : agentMessages;
  if (chosen.length > 0) return { text: chosen.join('\n\n') };
  if (fallbackLastMessage) return { text: fallbackLastMessage };
  return {};
}

function parseAgyStreamJson(stdout: string, model: string): { text?: string; errorMessage?: string } {
  let active: string | undefined;
  let text: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let frame;
    try { frame = asRecord(JSON.parse(line)); } catch { return {}; }
    if (frame?.event === 'init') {
      active = asString(asRecord(frame.init)?.model);
      if (active !== model) return { errorMessage: 'Unexpected model' };
    }
    if (frame?.event === 'error')
      return { errorMessage: asString(asRecord(frame.error)?.message) ?? asString(frame.error) ?? 'Request failed' };
    if (frame?.event === 'result') {
      const result = asRecord(frame.result);
      if (active !== model) return { errorMessage: 'Unexpected model' };
      if (result?.status !== 'SUCCESS') return { errorMessage: asString(asRecord(result?.error)?.message)
        ?? asString(result?.error) ?? asString(result?.message) ?? 'Invalid result' };
      text = asString(result.response);
    }
  }
  return { text };
}

// Use only provider errors, never a model's response or echoed task text.
export function isQuotaExhaustion(message: string): boolean {
  return !AUTH_ERROR_RE.test(message) && /\b(?:quota[_ ](?:exhausted|exceeded)|insufficient[_ ]quota|out of quota|no quota remaining|credits? exhausted|(?:hit (?:your |the )?|reached (?:your |the )?)(?:(?:weekly |5[- ]hour |claude )(?:usage )?|usage )limit|usage[_ ]limit[_ ](?:reached|exceeded)|no remaining quota)\b/i.test(message);
}

function classifyFailureMessage(combined: string): ObserveTeamCliErrorCode {
  if (AUTH_ERROR_RE.test(combined)) return 'permission';
  if (QUOTA_ERROR_RE.test(combined)) return 'limit';
  return 'runtime';
}

export class ObserveTeamCli {
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDirectory: string;
  private readonly platform: string;
  private readonly checkExecutable?: (file: string) => Promise<boolean>;
  private readonly discoverTimeoutMs: number;
  private readonly askTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly discoveryLimit: number;
  private readonly scratchBaseDirectory: string;
  // A failed optional probe must not erase a confirmed active cooldown.
  private codexCooldown?: { id: string; windows: TeamQuotaWindow[] };
  private readonly kindHintById = new Map<string, RuntimeKind>();

  constructor(options: ObserveTeamCliOptions) {
    this.env = { ...options.env };
    this.homeDirectory = options.homeDirectory;
    this.platform = options.platform ?? process.platform;
    this.checkExecutable = options.checkExecutable;
    this.discoverTimeoutMs = options.discoverTimeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS;
    this.askTimeoutMs = options.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
    this.discoveryLimit = options.maxOutputBytes ?? DEFAULT_DISCOVER_MAX_OUTPUT_BYTES;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_ASK_MAX_OUTPUT_BYTES;
    this.scratchBaseDirectory = options.scratchBaseDirectory ?? os.tmpdir();
  }

  async discover(): Promise<TeamRuntime[]> {
    const discovered = await this.discoverDetailed();
    return discovered.map(item => item.runtime);
  }

  async ask(target: TeamTarget, prompt: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw createAbortError();
    if (!target || typeof target.id !== 'string' || !OPAQUE_ID_RE.test(target.id)) {
      throw new ObserveTeamCliError('runtime', 'Selected consultation target is invalid.');
    }
    if (!isValidModelId(target.model)) {
      throw new ObserveTeamCliError('runtime', 'Selected consultation model is invalid.');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new ObserveTeamCliError('runtime', 'Consultation prompt cannot be empty.');
    }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
      throw new ObserveTeamCliError('limit', 'Consultation prompt exceeds the maximum allowed size.');
    }

    // Always recheck live target availability, fingerprint, auth/quota, and model catalog before dispatch.
    const matched = await this.recheckTarget(target.id, signal);
    if (signal.aborted) throw createAbortError();
    if (!matched) {
      throw new ObserveTeamCliError('runtime', 'Selected consultation runtime is no longer available or its account/installation changed.');
    }
    if (matched.kind !== 'codex' && matched.kind !== 'antigravity') {
      throw new ObserveTeamCliError('permission', 'Selected runtime does not support safe consultation.');
    }
    if (matched.runtime.issue === 'login' || matched.runtime.issue === 'unsupported') {
      throw new ObserveTeamCliError('permission', `Selected runtime is not ready (${matched.runtime.issue}).`);
    }
    if (matched.runtime.issue === 'quota' || matched.runtime.pausedModels?.includes(target.model)) {
      throw new ObserveTeamCliError('limit', 'Selected runtime has no remaining quota.', true);
    }
    if (matched.runtime.issue) {
      throw new ObserveTeamCliError('runtime', `Selected runtime is unavailable (${matched.runtime.issue}).`);
    }
    if (!matched.runtime.models.includes(target.model)) {
      throw new ObserveTeamCliError('runtime', 'Selected model is not present in the runtime catalog.');
    }

    if (matched.kind === 'codex') {
      return await this.askCodex(matched.executable, target.model, prompt, signal);
    }
    return await this.askAntigravity(matched.executable, target.model, prompt, signal);
  }

  private async findBinary(commands: readonly string[], overrideKeys: readonly string[]): Promise<string | undefined> {
    let override: string | undefined;
    for (const key of overrideKeys) {
      const value = environmentValue(this.env, key, this.platform);
      if (value !== undefined) {
        override = value;
        break;
      }
    }
    for (const command of commands) {
      const found = await findExecutable(command, {
        env: this.env,
        platform: this.platform,
        homeDirectory: this.homeDirectory,
        ...(this.checkExecutable ? { check: this.checkExecutable } : {}),
        ...(override !== undefined ? { override } : {}),
      });
      if (found) return found;
    }
    return undefined;
  }

  private rememberHint(entry: DiscoveredRuntime | undefined): void {
    if (entry) this.kindHintById.set(entry.runtime.id, entry.kind);
  }

  private async recheckTarget(targetId: string, signal: AbortSignal): Promise<DiscoveredRuntime | undefined> {
    const hint = this.kindHintById.get(targetId);
    if (hint === 'codex') {
      const fresh = await this.discoverCodex(signal);
      this.rememberHint(fresh);
      if (fresh?.runtime.id === targetId) return fresh;
    } else if (hint === 'antigravity') {
      const fresh = await this.discoverAntigravity(signal);
      this.rememberHint(fresh);
      if (fresh?.runtime.id === targetId) return fresh;
    } else if (hint) {
      const def = UNSUPPORTED_RUNTIMES.find(entry => entry.kind === hint);
      if (def) {
        const fresh = await this.discoverUnsupported(def);
        this.rememberHint(fresh);
        if (fresh?.runtime.id === targetId) return fresh;
      }
    }

    const current = await this.discoverDetailed(signal);
    return current.find(entry => entry.runtime.id === targetId);
  }

  private async discoverDetailed(signal?: AbortSignal): Promise<DiscoveredRuntime[]> {
    const [codex, antigravity, ...others] = await Promise.all([
      this.discoverCodex(signal),
      this.discoverAntigravity(signal),
      ...UNSUPPORTED_RUNTIMES.map(entry => this.discoverUnsupported(entry)),
    ]);
    const list = [codex, antigravity, ...others].filter((entry): entry is DiscoveredRuntime => entry !== undefined);
    for (const entry of list) this.rememberHint(entry);
    return list;
  }

  private async discoverCodex(signal?: AbortSignal): Promise<DiscoveredRuntime | undefined> {
    const executable = await this.findBinary(['codex'], ['EXTALIA_CODEX_BIN']);
    if (!executable) return undefined;

    const canonical = await canonicalExecutablePath(executable);
    const codexHome = environmentValue(this.env, 'CODEX_HOME', this.platform)?.trim()
      || path.join(this.homeDirectory, '.codex');
    const codexEnv = sanitizeEnv(this.env, this.homeDirectory, this.platform, CODEX_ENV_KEYS);
    const accountHash = await readCodexAccountFingerprint(codexHome, this.env, this.platform);

    return await withScratchDir(this.scratchBaseDirectory, async (scratchDir) => {
      const loginResult = await runSubprocess({
        executable,
        args: ['login', 'status'],
        cwd: scratchDir,
        env: codexEnv,
        homeDirectory: this.homeDirectory,
        platform: this.platform,
        timeoutMs: this.discoverTimeoutMs,
        maxOutputBytes: this.discoveryLimit,
        signal,
      });

      const statusText = normalizeTextForFingerprint(loginResult.stdout);
      const combinedLogin = `${loginResult.stdout}\n${loginResult.stderr}`;
      const id = opaqueRuntimeId('codex', [canonical, path.resolve(codexHome), accountHash, statusText]);

      if (loginResult.spawnError || loginResult.timedOut || loginResult.outputLimitExceeded || loginResult.signal) {
        return { kind: 'codex', executable, runtime: { id, name: 'Codex', models: [], issue: 'unavailable' } };
      }
      if (AUTH_ERROR_RE.test(combinedLogin) || loginResult.code !== 0) {
        const issue: TeamRuntime['issue'] = AUTH_ERROR_RE.test(combinedLogin) || loginResult.code === 1
          ? 'login'
          : 'unavailable';
        return { kind: 'codex', executable, runtime: { id, name: 'Codex', models: [], issue } };
      }

      const modelsResult = await runSubprocess({
        executable,
        args: ['debug', 'models'],
        cwd: scratchDir,
        env: codexEnv,
        homeDirectory: this.homeDirectory,
        platform: this.platform,
        timeoutMs: this.discoverTimeoutMs,
        maxOutputBytes: this.discoveryLimit,
        signal,
      });

      if (
        modelsResult.spawnError || modelsResult.timedOut || modelsResult.outputLimitExceeded
        || modelsResult.signal || modelsResult.code !== 0
      ) {
        const combined = `${modelsResult.stdout}\n${modelsResult.stderr}`;
        const issue: TeamRuntime['issue'] = AUTH_ERROR_RE.test(combined)
          ? 'login'
          : isQuotaExhaustion(combined)
            ? 'quota'
            : 'unavailable';
        return { kind: 'codex', executable, runtime: { id, name: 'Codex', models: [], issue } };
      }

      const models = parseCodexModelsCatalog(modelsResult.stdout);
      if (!models || models.length === 0) {
        return { kind: 'codex', executable, runtime: { id, name: 'Codex', models: [], issue: 'unavailable' } };
      }

      const quota = await readCodexQuota({ executable, env: codexEnv, cwd: scratchDir, signal, timeoutMs: this.discoverTimeoutMs });
      const previous = this.codexCooldown;
      if (previous?.id === id) for (const window of previous.windows) {
        if (window.resetAt && Date.parse(window.resetAt) > Date.now() && !quota.some(q => q.window === window.window))
          quota.push(window);
      }
      const empty = quota.filter(q => q.remainingPercent === 0);
      const paused = empty.length > 0;
      this.codexCooldown = paused ? { id, windows: empty } : undefined;
      return { kind: 'codex', executable, runtime: {
        id, name: 'Codex', models: paused ? [] : models, ...(quota.length ? { quota } : {}),
        ...(paused ? { issue: 'quota' as const } : {}),
      } };
    });
  }

  private async discoverAntigravity(signal?: AbortSignal): Promise<DiscoveredRuntime | undefined> {
    const executable = await this.findBinary(['agy'], ['EXTALIA_AGY_BIN', 'EXTALIA_ANTIGRAVITY_BIN']);
    if (!executable) return undefined;

    const canonical = await canonicalExecutablePath(executable);
    const agyHome = environmentValue(this.env, 'AGY_HOME', this.platform)?.trim()
      || environmentValue(this.env, 'ANTIGRAVITY_HOME', this.platform)?.trim()
      || path.join(this.homeDirectory, '.gemini', 'antigravity-cli');
    const projectHint = environmentValue(this.env, 'GOOGLE_CLOUD_PROJECT', this.platform)?.trim()
      || environmentValue(this.env, 'GCLOUD_PROJECT', this.platform)?.trim()
      || '';
    const agyEnv = sanitizeEnv(this.env, this.homeDirectory, this.platform, AGY_ENV_KEYS);

    return await withScratchDir(this.scratchBaseDirectory, async (scratchDir) => {
      const usageResult = await runSubprocess({
        executable,
        args: ['usage', '--json'],
        cwd: scratchDir,
        env: agyEnv,
        homeDirectory: this.homeDirectory,
        platform: this.platform,
        timeoutMs: this.discoverTimeoutMs,
        maxOutputBytes: this.discoveryLimit,
        signal,
      });

      const usage = analyzeAgyUsage(usageResult);
      const id = opaqueRuntimeId('antigravity', [canonical, path.resolve(agyHome), projectHint, usage.accountFingerprint]);

      if (usage.issue) {
        return { kind: 'antigravity', executable, runtime: { id, name: 'Antigravity', models: [], issue: usage.issue } };
      }

      const modelsResult = await runSubprocess({
        executable,
        args: ['models'],
        cwd: scratchDir,
        env: agyEnv,
        homeDirectory: this.homeDirectory,
        platform: this.platform,
        timeoutMs: this.discoverTimeoutMs,
        maxOutputBytes: this.discoveryLimit,
        signal,
      });

      const combinedModels = `${modelsResult.stdout}\n${modelsResult.stderr}`;
      if (
        modelsResult.spawnError || modelsResult.timedOut || modelsResult.outputLimitExceeded
        || modelsResult.signal || modelsResult.code !== 0
      ) {
        const issue: TeamRuntime['issue'] = AUTH_ERROR_RE.test(combinedModels)
          ? 'login'
          : isQuotaExhaustion(combinedModels)
            ? 'quota'
            : 'unavailable';
        return { kind: 'antigravity', executable, runtime: { id, name: 'Antigravity', models: [], issue } };
      }
      if (AUTH_ERROR_RE.test(combinedModels)) {
        return { kind: 'antigravity', executable, runtime: { id, name: 'Antigravity', models: [], issue: 'login' } };
      }

      const rawModels = parseAgyModelsOutput(modelsResult.stdout);
      if (!rawModels || rawModels.length === 0) {
        return { kind: 'antigravity', executable, runtime: { id, name: 'Antigravity', models: [], issue: 'unavailable' } };
      }

      const usableModels = rawModels.filter(model => {
        const bucket = model.startsWith('gemini-') ? 'gemini' : '3p';
        return usage.native ? usage.availableModels.has(bucket) && !usage.exhaustedModels.has(bucket) : !usage.exhaustedModels.has(model);
      });
      const pausedModels = rawModels.filter(model => usage.exhaustedModels.has(
        usage.native ? (model.startsWith('gemini-') ? 'gemini' : '3p') : model,
      ));
      return { kind: 'antigravity', executable, runtime: {
        id, name: 'Antigravity', models: usableModels,
        ...(usage.quota?.length ? { quota: usage.quota } : {}),
        ...(pausedModels.length ? { pausedModels } : {}),
        ...(!usableModels.length ? { issue: pausedModels.length === rawModels.length ? 'quota' as const : 'unavailable' as const } : {}),
      } };
    });
  }

  private async discoverUnsupported(entry: (typeof UNSUPPORTED_RUNTIMES)[number]): Promise<DiscoveredRuntime | undefined> {
    const executable = await this.findBinary(entry.commands, [entry.overrideKey]);
    if (!executable) return undefined;
    const canonical = await canonicalExecutablePath(executable);
    const homeHint = environmentValue(this.env, entry.homeEnvKey, this.platform)?.trim() || this.homeDirectory;
    const id = opaqueRuntimeId(entry.kind, [canonical, path.resolve(homeHint)]);
    return {
      kind: entry.kind,
      executable,
      runtime: { id, name: entry.name, models: [], issue: 'unsupported' },
    };
  }

  private async askCodex(executable: string, model: string, prompt: string, signal: AbortSignal): Promise<string> {
    const codexEnv = sanitizeEnv(this.env, this.homeDirectory, this.platform, CODEX_ENV_KEYS);
    return await withScratchDir(this.scratchBaseDirectory, async (scratchDir) => {
      const args = [
        'exec',
        '--model', model,
        '--sandbox', 'read-only',
        '--ephemeral',
        '--skip-git-repo-check',
        '--cd', scratchDir,
        '--ignore-user-config',
        '--ignore-rules',
        '--web-search', 'disabled',
        '--no-read-memories',
        '--no-subagents',
        '--disable', 'shell_tool',
        '--disable', 'unified_exec',
        '--disable', 'apps',
        '--disable', 'plugins',
        '--disable', 'hooks',
        '--disable', 'browser_use',
        '--disable', 'computer_use',
        '--disable', 'multi_agent',
        '-c', 'mcp_servers={}',
        '-c', 'approval_policy="never"',
        '--color', 'never',
        '--json',
        '-',
      ];

      const result = await runSubprocess({
        executable,
        args,
        cwd: scratchDir,
        env: codexEnv,
        homeDirectory: this.homeDirectory,
        platform: this.platform,
        stdin: prompt,
        timeoutMs: this.askTimeoutMs,
        maxOutputBytes: this.maxOutputBytes,
        signal,
      });

      if (result.timedOut) {
        throw new ObserveTeamCliError('limit', 'Codex consultation timed out.');
      }
      if (result.outputLimitExceeded) {
        throw new ObserveTeamCliError('limit', 'Codex consultation output exceeded the allowed limit.');
      }
      if (result.spawnError) {
        throw new ObserveTeamCliError('runtime', 'Failed to launch Codex CLI.');
      }

      const parsed = parseCodexExecJsonl(result.stdout);
      if (result.code !== 0 || result.signal || parsed.errorMessage) {
        const failureCode = classifyFailureMessage(`${parsed.errorMessage ?? ''}\n${result.stderr}\n${result.stdout}`);
        const exhausted = !result.signal && failureCode !== 'permission'
          && isQuotaExhaustion(parsed.errorMessage || result.stderr);
        throw new ObserveTeamCliError(exhausted ? 'limit' : failureCode, 'Codex consultation failed.', exhausted);
      }
      if (!parsed.text) {
        throw new ObserveTeamCliError('response', 'Codex consultation returned no response text.');
      }
      return parsed.text;
    });
  }

  private async askAntigravity(executable: string, model: string, prompt: string, signal: AbortSignal): Promise<string> {
    const agyEnv = sanitizeEnv(this.env, this.homeDirectory, this.platform, AGY_ENV_KEYS);
    const settingsJson = JSON.stringify({
      permissions: {
        deny: [...AGY_DENY_PERMISSIONS],
      },
    });
    const streamInput = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';

    return await withScratchDir(this.scratchBaseDirectory, async (scratchDir) => {
      const args = [
        '--sandbox',
        '--mode', 'plan',
        '--disable-slash-commands',
        '--settings', settingsJson,
        '--model', model,
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
      ];

      const result = await runSubprocess({
        executable,
        args,
        cwd: scratchDir,
        env: agyEnv,
        homeDirectory: this.homeDirectory,
        platform: this.platform,
        stdin: streamInput,
        timeoutMs: this.askTimeoutMs,
        maxOutputBytes: this.maxOutputBytes,
        signal,
      });

      if (result.timedOut) {
        throw new ObserveTeamCliError('limit', 'Antigravity consultation timed out.');
      }
      if (result.outputLimitExceeded) {
        throw new ObserveTeamCliError('limit', 'Antigravity consultation output exceeded the allowed limit.');
      }
      if (result.spawnError) {
        throw new ObserveTeamCliError('runtime', 'Failed to launch Antigravity CLI.');
      }

      const parsed = parseAgyStreamJson(result.stdout, model);
      if (result.code !== 0 || result.signal || parsed.errorMessage) {
        const failureCode = classifyFailureMessage(`${parsed.errorMessage ?? ''}\n${result.stderr}\n${result.stdout}`);
        const exhausted = !result.signal && failureCode !== 'permission'
          && isQuotaExhaustion(parsed.errorMessage || result.stderr);
        throw new ObserveTeamCliError(exhausted ? 'limit' : failureCode, 'Antigravity consultation failed.', exhausted);
      }
      if (!parsed.text) {
        throw new ObserveTeamCliError('response', 'Antigravity consultation returned no response text.');
      }
      return parsed.text;
    });
  }
}
