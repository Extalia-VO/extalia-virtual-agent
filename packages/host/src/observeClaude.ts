import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TeamRuntime, TeamTarget } from '@extalia/platform';
import { isQuotaExhaustion, ObserveTeamCliError } from './observeTeamCli.js';
import { findExecutable } from './executableDiscovery.js';

const CATALOG_REQUEST = '{"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}}\n';
const ISOLATED_FLAGS = ['--safe-mode', '-p', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence'];
const MAX_BYTES = 1024 * 1024, DISCOVER_TIMEOUT_MS = 30_000, ASK_TIMEOUT_MS = 120_000, MAX_PROMPT_LENGTH = 256_000;
const ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'TMPDIR', 'TMP', 'TEMP', 'USER', 'LOGNAME', 'USERNAME', 'SHELL', 'COMSPEC', 'SYSTEMROOT',
  'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'LANG', 'LC_ALL', 'TERM', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS', 'CLAUDE_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'CLOUD_ML_REGION',
]);

interface ProbeResult { executable: string; runtime: TeamRuntime; aliases: Map<string, string>; }

function buildEnv(source: NodeJS.ProcessEnv, homeDirectory: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    const upper = key.toUpperCase();
    if (typeof value === 'string' && (ENV_KEYS.has(upper) || upper.startsWith('ANTHROPIC_') || upper.startsWith('CLAUDE_CODE_'))) {
      out[key] = value;
    }
  }
  out.HOME = homeDirectory;
  out.USERPROFILE = homeDirectory;
  return out;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value ?? null;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = stable((value as Record<string, unknown>)[key]);
  return out;
}
function parseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}
function withTempDir<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(path.join(tmpdir(), 'extalia-claude-'));
  return fn(cwd).finally(() => rmSync(cwd, { recursive: true, force: true }));
}
function runCli(
  executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  options: { stdin?: string; signal?: AbortSignal; timeoutMs: number },
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error('Claude consultation aborted')); return; }
    const child = spawn(executable, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0, settled = false, closing = false, failure: Error | undefined, killTimer: NodeJS.Timeout | undefined;
    const finish = (err?: Error, value?: { code: number | null; stdout: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err); else resolve(value!);
    };
    const terminate = (reason: string) => {
      if (settled) return;
      failure ??= new Error(reason);
      if (closing) return;
      closing = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      killTimer = setTimeout(() => { if (!settled) child.kill('SIGKILL'); }, 2000);
      killTimer.unref?.();
    };
    const onAbort = () => terminate('Claude consultation aborted');
    const timer = setTimeout(() => terminate('Claude consultation timed out'), options.timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) { terminate('Claude output exceeded limit'); return; }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) terminate('Claude output exceeded limit');
    });
    child.stdin.on('error', () => { /* Ignore EPIPE if CLI exits early. */ });
    child.on('error', () => finish(failure ?? new Error('Claude CLI failed to start')));
    child.on('close', code => finish(failure, { code, stdout: Buffer.concat(chunks).toString('utf8') }));
    child.stdin.end(options.stdin ?? '');
  });
}
function parseCatalog(stdout: string): { models: [string, string][]; account: unknown } | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const msg = line.trim() ? parseJson(line) : undefined;
    if (msg?.type !== 'control_response') continue;
    const env = msg.response && typeof msg.response === 'object' ? msg.response as Record<string, unknown> : undefined;
    const reqId = env?.request_id ?? msg.request_id;
    const payload = env && env.subtype !== 'error' && (reqId === undefined || reqId === 'catalog')
      && env.response && typeof env.response === 'object' ? env.response as Record<string, unknown> : undefined;
    if (!payload || !Array.isArray(payload.models)) continue;
    const models: [string, string][] = [];
    const seen = new Set<string>();
    for (const item of payload.models) {
      if (!item || typeof item !== 'object') continue;
      const alias = typeof item.value === 'string' ? item.value.trim() : '';
      if (!alias || alias.toLowerCase() === 'default' || alias.startsWith('-') || /[\s\p{Cc}]/u.test(alias)) continue;
      const rawName = typeof item.displayName === 'string' ? item.displayName.trim() : '';
      const label = rawName && !rawName.includes(`(${alias})`) ? `${rawName} (${alias})` : rawName || alias;
      if (!seen.has(label)) { seen.add(label); models.push([label, alias]); }
    }
    return { models, account: payload.account ?? null };
  }
  return undefined;
}
/** A local provider may be stalled even when the CLI can print its cached catalog. */
export async function localClaudeResponds(base: string | null): Promise<boolean> {
  if (!base) return true;
  try {
    const url = new URL(base);
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return true;
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return false;
    const response = await fetch(new URL('/v1/models', url.origin), {
      method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    // A protected endpoint can require authentication or reject HEAD.
    return response.ok || [401, 403, 404, 405].includes(response.status);
  } catch { return false; }
}

export class ObserveClaude {
  constructor(private readonly options: { env: NodeJS.ProcessEnv; homeDirectory: string }) {}
  private fingerprint(parts: unknown[]): string {
    return 'claude-' + createHash('sha256').update(JSON.stringify(stable(parts))).digest('hex');
  }
  private childEnv(): NodeJS.ProcessEnv {
    return buildEnv(this.options.env, this.options.homeDirectory);
  }
  private async probe(signal?: AbortSignal): Promise<ProbeResult | undefined> {
    const env = this.childEnv();
    const override = this.options.env.EXTALIA_CLAUDE_BIN;
    const executable = await findExecutable('claude', {
      env, platform: process.platform, homeDirectory: this.options.homeDirectory,
      ...(override !== undefined ? { override } : {}),
    });
    if (!executable) return undefined;
    let installation = executable;
    try { installation = realpathSync(executable); } catch { /* Keep discovered path. */ }
    const envProvider = env.CLAUDE_CODE_USE_BEDROCK ? 'bedrock'
      : env.CLAUDE_CODE_USE_VERTEX ? 'vertex'
      : env.CLAUDE_CODE_USE_FOUNDRY ? 'foundry' : null;
    const baseUrl = env.ANTHROPIC_BASE_URL ?? null;
    return withTempDir(async cwd => {
      const authRun = await runCli(executable, ['auth', 'status', '--json'], cwd, env, { signal, timeoutMs: DISCOVER_TIMEOUT_MS });
      const auth = parseJson(authRun.stdout);
      const authMethod = auth?.authMethod ?? auth?.method ?? null;
      const provider = auth?.apiProvider ?? auth?.provider ?? envProvider;
      const resolvedBaseUrl = auth?.baseUrl ?? baseUrl;
      const unavailable = (issue: TeamRuntime['issue']): ProbeResult => ({
        executable, aliases: new Map(),
        runtime: { id: this.fingerprint(['claude', installation, null, authMethod, provider, resolvedBaseUrl, []]), name: 'Claude Code', models: [], issue },
      });
      if (authRun.code !== 0 || auth?.loggedIn !== true) return unavailable(auth?.loggedIn === false ? 'login' : 'unavailable');
      if (!await localClaudeResponds(baseUrl)) return unavailable('unavailable');
      const catalogRun = await runCli(
        executable, [...ISOLATED_FLAGS, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        cwd, env, { stdin: CATALOG_REQUEST, signal, timeoutMs: DISCOVER_TIMEOUT_MS },
      );
      const catalog = catalogRun.code === 0 ? parseCatalog(catalogRun.stdout) : undefined;
      if (!catalog || !catalog.models.length) return unavailable('unavailable');
      const sorted = [...catalog.models].sort(([a], [b]) => a.localeCompare(b));
      return {
        executable, aliases: new Map(sorted),
        runtime: {
          id: this.fingerprint(['claude', installation, catalog.account, authMethod, provider, resolvedBaseUrl, sorted,
            env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_DEFAULT_HAIKU_MODEL, env.ANTHROPIC_DEFAULT_OPUS_MODEL]),
          name: 'Claude Code', models: sorted.map(([label]) => label),
        },
      };
    });
  }
  async discover(): Promise<TeamRuntime[]> {
    try { const result = await this.probe(); return result ? [result.runtime] : []; }
    catch { return []; }
  }
  async ask(target: TeamTarget, prompt: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new Error('Claude consultation aborted');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) throw new Error('Invalid Claude prompt');
    const probe = await this.probe(signal);
    const alias = probe && !probe.runtime.issue && probe.runtime.id === target?.id ? probe.aliases.get(target.model) : undefined;
    if (!probe || !alias) throw new Error('Claude target unavailable');
    return withTempDir(async cwd => {
      const res = await runCli(
        probe.executable, [...ISOLATED_FLAGS, '--model', alias, '--output-format', 'json'],
        cwd, this.childEnv(), { stdin: prompt, signal, timeoutMs: ASK_TIMEOUT_MS },
      );
      const payload = parseJson(res.stdout);
      if (payload?.is_error === true && typeof payload.result === 'string' && isQuotaExhaustion(payload.result))
        throw new ObserveTeamCliError('limit', 'Claude quota exhausted.', true);
      if (res.code !== 0) throw new Error('Claude consultation failed');
      if (!payload || payload.is_error === true || typeof payload.result !== 'string') throw new Error('Invalid Claude response');
      return payload.result;
    });
  }
}
