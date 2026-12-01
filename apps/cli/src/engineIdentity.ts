import {
  normalizeCommitWorkspaceEngineSwitchInput,
  normalizeVerifyWorkspaceEngineGenerationInput,
  normalizeWorkspaceEngineSwitchPreviewInput,
  resolveDataDirectory,
  type CommitWorkspaceEngineSwitchInput,
  type EngineKind,
  type EngineIdentityHostMethod,
  type WorkspaceEngineGenerationVerification,
  type WorkspaceEngineIdentity,
  type WorkspaceEngineOverview,
  type WorkspaceEngineSwitchPreview,
  type WorkspaceEngineSwitchReceipt,
} from '@extalia/platform';
import { createAgentHost } from '@extalia/host';
import path from 'node:path';
import { TOKEN_HEADER } from './bridge/server';
import type { CliHost } from './cli';

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;

export const ENGINE_USAGE = `Usage: extalia engine <action> [options]

Actions:
  status [--workspace <id>] [--url <loopback> --token <tok>] [--data-dir <dir>] [--json]
  preview-switch --workspace <id> --target <engine> [--url <loopback> --token <tok>] [--data-dir <dir>] [--json]
  switch --workspace <id> --target <engine> --generation <n> --digest <sha256> --actor <name> --reason <text> [--key <switchKey>] [--url <loopback> --token <tok>] [--data-dir <dir>] [--json]
  verify --workspace <id> --generation <n> [--profile <id>] [--url <loopback> --token <tok>] [--data-dir <dir>] [--json]`;

export type EngineCliHost = CliHost & {
  fetch?: typeof fetch;
  dataDirectory?: string;
  createAgentHost?: typeof createAgentHost;
};

type BridgeConnection = {
  origin?: string;
  token?: string;
  dataDir?: string;
};

type ParsedEngineArgs =
  | { action: 'help' }
  | ({
    action: 'status';
    workspaceId?: string;
    json: boolean;
  } & BridgeConnection)
  | ({
    action: 'preview-switch';
    workspaceId: string;
    targetEngineId: EngineKind;
    json: boolean;
  } & BridgeConnection)
  | ({
    action: 'switch';
    input: CommitWorkspaceEngineSwitchInput;
    json: boolean;
  } & BridgeConnection)
  | ({
    action: 'verify';
    workspaceId: string;
    generation: number;
    profileId?: string;
    json: boolean;
  } & BridgeConnection);

/**
 * Validate a Bridge base URL for engine identity RPC calls.
 * Fail-closed: accepts only `http:` URLs targeting `127.0.0.1`, `localhost`, or `[::1]`
 * without credentials, control characters, query parameters, hash fragments, or non-root paths.
 */
export function parseLoopbackEngineBridgeUrl(raw: string): URL | undefined {
  if (CONTROL_CHAR_PATTERN.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:') return undefined;
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return undefined;
  return parsed;
}

function splitFlag(arg: string): { flag: string; hasEquals: boolean; inlineValue?: string } {
  const equals = arg.indexOf('=');
  if (equals > 0) {
    return { flag: arg.slice(0, equals), hasEquals: true, inlineValue: arg.slice(equals + 1) };
  }
  return { flag: arg, hasEquals: false };
}

function readSingleValue(
  args: readonly string[],
  index: number,
  flag: string,
  hasEquals: boolean,
  inlineValue: string | undefined,
  seen: Set<string>,
): { value: string; nextIndex: number } | { error: string } {
  if (seen.has(flag)) return { error: `Duplicate option: ${flag}` };
  seen.add(flag);
  if (hasEquals) return { value: inlineValue ?? '', nextIndex: index };
  if (index + 1 >= args.length) return { error: `Missing value for ${flag}` };
  return { value: args[index + 1] as string, nextIndex: index + 1 };
}

function parseActionFlags(
  action: string,
  rest: readonly string[],
  valueFlags: readonly string[],
): { help: true } | { values: Map<string, string>; json: boolean } | { error: string } {
  const allowedValueFlags = new Set(valueFlags);
  const values = new Map<string, string>();
  const seen = new Set<string>();
  let json = false;

  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] as string;
    const { flag, hasEquals, inlineValue } = splitFlag(arg);
    if ((flag === '--help' || flag === '-h') && !hasEquals) return { help: true };
    if (flag === '--json' && !hasEquals) {
      if (json) return { error: 'Duplicate option: --json' };
      json = true;
      continue;
    }
    if (allowedValueFlags.has(flag)) {
      const read = readSingleValue(rest, index, flag, hasEquals, inlineValue, seen);
      if ('error' in read) return { error: read.error };
      values.set(flag, read.value);
      index = read.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) return { error: `Unknown option for engine ${action}: ${arg}` };
    return { error: `Unexpected argument for engine ${action}: ${arg}` };
  }

  return { values, json };
}

function resolveBridgeConnection(
  rawUrl: string | undefined,
  rawToken: string | undefined,
  rawDataDir: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): BridgeConnection | { error: string } {
  if (rawUrl !== undefined && CONTROL_CHAR_PATTERN.test(rawUrl)) {
    return { error: '--url contains disallowed control characters.' };
  }
  if (rawToken !== undefined && CONTROL_CHAR_PATTERN.test(rawToken)) {
    return { error: '--token contains disallowed control characters.' };
  }
  if (rawDataDir !== undefined && CONTROL_CHAR_PATTERN.test(rawDataDir)) {
    return { error: '--data-dir contains disallowed control characters.' };
  }

  const envUrl = env.EXTALIA_BRIDGE_URL?.trim();
  const effectiveUrl = rawUrl !== undefined ? rawUrl : envUrl || undefined;
  const envToken = env.EXTALIA_BRIDGE_TOKEN?.trim();
  const effectiveToken = rawToken !== undefined ? rawToken : envToken || undefined;

  if (rawDataDir !== undefined && !rawDataDir.trim()) {
    return { error: '--data-dir must not be empty.' };
  }
  if (rawToken !== undefined && !rawToken.trim()) {
    return { error: '--token must not be empty.' };
  }
  if (rawToken !== undefined && effectiveUrl === undefined) {
    return { error: '--token requires --url or EXTALIA_BRIDGE_URL.' };
  }
  if (effectiveUrl !== undefined) {
    if (rawDataDir !== undefined) {
      return { error: '--url and --data-dir cannot be used together.' };
    }
    const parsed = parseLoopbackEngineBridgeUrl(effectiveUrl);
    if (!parsed) {
      return {
        error: '--url must be a loopback http://127.0.0.1:<port>, http://localhost:<port>, or http://[::1]:<port> URL.',
      };
    }
    if (!effectiveToken?.trim() || CONTROL_CHAR_PATTERN.test(effectiveToken)) {
      return { error: '--token is required and must be valid when using --url or EXTALIA_BRIDGE_URL.' };
    }
    return { origin: parsed.origin, token: effectiveToken };
  }

  return rawDataDir !== undefined ? { dataDir: rawDataDir.trim() } : {};
}

function requireFlagsPresent(values: Map<string, string>, flags: readonly string[]): string | undefined {
  for (const flag of flags) {
    if (values.get(flag) === undefined) {
      return `Missing required option ${flag}.\n\n${ENGINE_USAGE}`;
    }
  }
  return undefined;
}

function parseIntegerFlag(raw: string, flag: string): number | { error: string } {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { error: `${flag} must be a positive integer.` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    return { error: `${flag} must be a positive integer.` };
  }
  return value;
}

function validateWorkspaceId(raw: string): string | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160 || trimmed !== raw || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return { error: 'Invalid workspace id.' };
  }
  return trimmed;
}

function parseEngineArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): ParsedEngineArgs | string {
  const [subcommand, ...rest] = argv;
  if (subcommand === undefined) return ENGINE_USAGE;
  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { action: 'help' };
  }

  const commonFlags = ['--url', '--token', '--data-dir'] as const;

  if (subcommand === 'status') {
    const parsed = parseActionFlags(subcommand, rest, ['--workspace', ...commonFlags]);
    if ('error' in parsed) return parsed.error;
    if ('help' in parsed) return { action: 'help' };

    const rawWorkspace = parsed.values.get('--workspace');
    let workspaceId: string | undefined;
    if (rawWorkspace !== undefined) {
      const checked = validateWorkspaceId(rawWorkspace);
      if (typeof checked !== 'string') return checked.error;
      workspaceId = checked;
    }

    const connection = resolveBridgeConnection(
      parsed.values.get('--url'),
      parsed.values.get('--token'),
      parsed.values.get('--data-dir'),
      env,
    );
    if ('error' in connection) return connection.error;

    return {
      action: 'status',
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      json: parsed.json,
      ...connection,
    };
  }

  if (subcommand === 'preview-switch') {
    const parsed = parseActionFlags(subcommand, rest, ['--workspace', '--target', ...commonFlags]);
    if ('error' in parsed) return parsed.error;
    if ('help' in parsed) return { action: 'help' };

    const missing = requireFlagsPresent(parsed.values, ['--workspace', '--target']);
    if (missing) return missing;

    let normalized: { workspaceId: string; targetEngineId: EngineKind };
    try {
      normalized = normalizeWorkspaceEngineSwitchPreviewInput({
        workspaceId: parsed.values.get('--workspace'),
        targetEngineId: parsed.values.get('--target'),
      });
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid engine preview-switch arguments.';
    }

    const connection = resolveBridgeConnection(
      parsed.values.get('--url'),
      parsed.values.get('--token'),
      parsed.values.get('--data-dir'),
      env,
    );
    if ('error' in connection) return connection.error;

    return {
      action: 'preview-switch',
      workspaceId: normalized.workspaceId,
      targetEngineId: normalized.targetEngineId,
      json: parsed.json,
      ...connection,
    };
  }

  if (subcommand === 'switch') {
    const parsed = parseActionFlags(subcommand, rest, [
      '--workspace',
      '--target',
      '--generation',
      '--digest',
      '--actor',
      '--reason',
      '--key',
      ...commonFlags,
    ]);
    if ('error' in parsed) return parsed.error;
    if ('help' in parsed) return { action: 'help' };

    const missing = requireFlagsPresent(parsed.values, [
      '--workspace',
      '--target',
      '--generation',
      '--digest',
      '--actor',
      '--reason',
    ]);
    if (missing) return missing;

    const rawGeneration = parsed.values.get('--generation') as string;
    if (CONTROL_CHAR_PATTERN.test(rawGeneration)) {
      return '--generation contains disallowed control characters.';
    }
    const generation = parseIntegerFlag(rawGeneration, '--generation');
    if (typeof generation !== 'number') return generation.error;

    const rawKey = parsed.values.get('--key');
    let input: CommitWorkspaceEngineSwitchInput;
    try {
      input = normalizeCommitWorkspaceEngineSwitchInput({
        workspaceId: parsed.values.get('--workspace'),
        targetEngineId: parsed.values.get('--target'),
        expectedGeneration: generation,
        expectedStateDigest: parsed.values.get('--digest'),
        actor: parsed.values.get('--actor'),
        reason: parsed.values.get('--reason'),
        ...(rawKey !== undefined ? { switchKey: rawKey } : {}),
      });
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid engine switch arguments.';
    }

    const connection = resolveBridgeConnection(
      parsed.values.get('--url'),
      parsed.values.get('--token'),
      parsed.values.get('--data-dir'),
      env,
    );
    if ('error' in connection) return connection.error;

    return {
      action: 'switch',
      input,
      json: parsed.json,
      ...connection,
    };
  }

  if (subcommand === 'verify') {
    const parsed = parseActionFlags(subcommand, rest, ['--workspace', '--generation', '--profile', ...commonFlags]);
    if ('error' in parsed) return parsed.error;
    if ('help' in parsed) return { action: 'help' };

    const missing = requireFlagsPresent(parsed.values, ['--workspace', '--generation']);
    if (missing) return missing;

    const rawGeneration = parsed.values.get('--generation') as string;
    if (CONTROL_CHAR_PATTERN.test(rawGeneration)) {
      return '--generation contains disallowed control characters.';
    }
    const generation = parseIntegerFlag(rawGeneration, '--generation');
    if (typeof generation !== 'number') return generation.error;

    const rawProfile = parsed.values.get('--profile');
    let normalized: { workspaceId: string; generation: number; profileId?: string };
    try {
      normalized = normalizeVerifyWorkspaceEngineGenerationInput({
        workspaceId: parsed.values.get('--workspace'),
        generation,
        ...(rawProfile !== undefined ? { profileId: rawProfile } : {}),
      });
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid engine verify arguments.';
    }

    const connection = resolveBridgeConnection(
      parsed.values.get('--url'),
      parsed.values.get('--token'),
      parsed.values.get('--data-dir'),
      env,
    );
    if ('error' in connection) return connection.error;

    return {
      action: 'verify',
      workspaceId: normalized.workspaceId,
      generation: normalized.generation,
      ...(normalized.profileId !== undefined ? { profileId: normalized.profileId } : {}),
      json: parsed.json,
      ...connection,
    };
  }

  return `Unknown action: ${subcommand}\n\n${ENGINE_USAGE}`;
}

async function callBridgeRpc<T>(
  origin: string,
  token: string,
  method: EngineIdentityHostMethod,
  args: unknown[],
  fetchImpl: typeof fetch,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`${origin}/api/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        [TOKEN_HEADER]: token,
      },
      body: JSON.stringify({ method, args }),
    });
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : String(error);
    throw new Error(`Could not reach Bridge at ${origin}: ${detail}`, { cause: error });
  }

  const parsed = (await response.json().catch(() => undefined)) as { result?: T; error?: unknown } | undefined;
  if (!response.ok) {
    const message = parsed && typeof parsed === 'object' && typeof parsed.error === 'string'
      ? parsed.error
      : `Bridge request failed with HTTP ${response.status}.`;
    throw new Error(message);
  }
  if (!parsed || typeof parsed !== 'object' || !('result' in parsed) || parsed.result === undefined || parsed.result === null) {
    throw new Error(`Bridge returned an invalid response for ${method}.`);
  }
  return parsed.result;
}

function resolveEngineDataDirectory(host: EngineCliHost, explicitDataDir?: string): string {
  if (explicitDataDir) return path.resolve(explicitDataDir);
  if (host.dataDirectory) return path.resolve(host.dataDirectory);
  return resolveDataDirectory({
    platform: host.platform,
    env: host.env,
    homeDirectory: host.homeDirectory,
  });
}

async function withLocalAgentHost<T>(
  host: EngineCliHost,
  explicitDataDir: string | undefined,
  action: (api: Awaited<ReturnType<typeof createAgentHost>>['host']) => Promise<T>,
): Promise<T> {
  const dataDirectory = resolveEngineDataDirectory(host, explicitDataDir);
  const makeHost = host.createAgentHost ?? createAgentHost;
  const runtime = await makeHost({
    kind: 'bridge',
    version: host.version,
    dataDirectory,
    homeDirectory: host.homeDirectory,
    env: host.env,
    ...(host.fetch ? { fetch: host.fetch } : {}),
  });
  try {
    return await action(runtime.host);
  } finally {
    await runtime.close();
  }
}

async function invokeEngineMethod<T>(
  host: EngineCliHost,
  connection: BridgeConnection,
  method: EngineIdentityHostMethod,
  args: unknown[],
): Promise<T> {
  if (connection.origin && connection.token) {
    return callBridgeRpc<T>(
      connection.origin,
      connection.token,
      method,
      args,
      host.fetch ?? globalThis.fetch,
    );
  }
  return withLocalAgentHost(host, connection.dataDir, async api => {
    const fn = api[method] as ((...values: unknown[]) => Promise<T>) | undefined;
    if (typeof fn !== 'function') {
      throw new Error(`This host does not support ${method}.`);
    }
    return fn.apply(api, args);
  });
}

function formatIdentityTable(identities: readonly WorkspaceEngineIdentity[]): string[] {
  const headers = ['workspaceId', 'engineId', 'generation', 'status', 'engineInstanceId', 'stateDigest'];
  const rows = identities.map(item => [
    item.workspaceId,
    item.engineId,
    String(item.currentGeneration),
    item.status,
    item.engineInstanceId,
    item.stateDigest,
  ]);
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map(row => (row[column] ?? '').length)),
  );
  const formatRow = (row: readonly string[]) =>
    row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ').trimEnd();
  return [formatRow(headers), formatRow(widths.map(w => '-'.repeat(w))), ...rows.map(formatRow)];
}

async function handleStatus(
  host: EngineCliHost,
  parsed: Extract<ParsedEngineArgs, { action: 'status' }>,
): Promise<number> {
  const overview = await invokeEngineMethod<WorkspaceEngineOverview>(
    host,
    parsed,
    'listWorkspaceEngines',
    [],
  );

  if (parsed.workspaceId !== undefined) {
    const identity = overview.identities.find(item => item.workspaceId === parsed.workspaceId);
    if (!identity) {
      host.err(`engine status: workspace not found: ${parsed.workspaceId}`);
      return 1;
    }
    const filteredOverview: WorkspaceEngineOverview = {
      ...overview,
      identities: [identity],
      recentReceipts: overview.recentReceipts.filter(receipt => receipt.workspaceId === parsed.workspaceId),
    };
    if (parsed.json) {
      host.out(JSON.stringify(filteredOverview, null, 2));
      return 0;
    }
    host.out(`Profile:          ${filteredOverview.profileId}`);
    host.out(`Workspace:        ${identity.workspaceId}${identity.workspaceName ? ` (${identity.workspaceName})` : ''}`);
    host.out(`Engine:           ${identity.engineId}`);
    host.out(`Generation:       ${identity.currentGeneration}`);
    host.out(`Status:           ${identity.status}`);
    host.out(`Instance ID:      ${identity.engineInstanceId}`);
    host.out(`State digest:     ${identity.stateDigest}`);
    host.out(`Updated at:       ${identity.updatedAt}`);
    host.out(`History records:  ${identity.history.length}`);
    for (const record of identity.history) {
      host.out(
        `  - g${record.generation} ${record.engineId} (${record.engineInstanceId}) started=${record.startedAt}${record.retiredAt ? ` retired=${record.retiredAt}` : ''}`,
      );
    }
    if (filteredOverview.recentReceipts.length > 0) {
      host.out(`Recent switch receipts (${filteredOverview.recentReceipts.length}):`);
      for (const receipt of filteredOverview.recentReceipts) {
        host.out(
          `  - ${receipt.receiptId}: ${receipt.fromEngineId} (g${receipt.previousGeneration}) -> ${receipt.toEngineId} (g${receipt.newGeneration}) at ${receipt.committedAt}`,
        );
      }
    }
    return 0;
  }

  if (parsed.json) {
    host.out(JSON.stringify(overview, null, 2));
    return 0;
  }

  host.out(`Profile: ${overview.profileId}`);
  host.out(`Available engines (${overview.availableEngines.length}):`);
  for (const engine of overview.availableEngines) {
    host.out(
      `  - ${engine.engineId}: available=${engine.available} certified=${engine.certified}${engine.reason ? ` (${engine.reason})` : ''}`,
    );
  }
  if (overview.identities.length === 0) {
    host.out('No workspace engine identities recorded.');
  } else {
    host.out(`Workspace engines (${overview.identities.length}):`);
    for (const line of formatIdentityTable(overview.identities)) {
      host.out(line);
    }
  }
  if (overview.recentReceipts.length > 0) {
    host.out(`Recent switch receipts (${overview.recentReceipts.length}):`);
    for (const receipt of overview.recentReceipts) {
      host.out(
        `  - ${receipt.receiptId} [${receipt.workspaceId}]: ${receipt.fromEngineId} (g${receipt.previousGeneration}) -> ${receipt.toEngineId} (g${receipt.newGeneration})`,
      );
    }
  }
  return 0;
}

async function handlePreviewSwitch(
  host: EngineCliHost,
  parsed: Extract<ParsedEngineArgs, { action: 'preview-switch' }>,
): Promise<number> {
  const preview = await invokeEngineMethod<WorkspaceEngineSwitchPreview>(
    host,
    parsed,
    'previewWorkspaceEngineSwitch',
    [parsed.workspaceId, parsed.targetEngineId],
  );
  if (parsed.json) {
    host.out(JSON.stringify(preview, null, 2));
    return 0;
  }

  host.out(`Workspace ${preview.workspaceId} (profile=${preview.profileId})`);
  host.out(`Current engine:  ${preview.currentEngineId} (generation=${preview.currentGeneration})`);
  host.out(`Target engine:   ${preview.targetEngineId} (nextGeneration=${preview.nextGeneration})`);
  host.out(`State digest:    ${preview.expectedStateDigest}`);
  host.out(`Can switch:      ${preview.canSwitch}`);
  host.out(`Preserved refs:  sessions=${preview.preservedSessionCount}, sourceRefs=${preview.preservedSourceRefCount}`);
  if (preview.blockers.length > 0) {
    host.out(`Blockers (${preview.blockers.length}):`);
    for (const blocker of preview.blockers) {
      host.out(`  - [${blocker.kind}]${blocker.id ? ` (${blocker.id})` : ''}: ${blocker.message}`);
    }
  }
  if (preview.warnings.length > 0) {
    host.out(`Warnings (${preview.warnings.length}):`);
    for (const warning of preview.warnings) {
      host.out(`  - ${warning}`);
    }
  }
  return 0;
}

async function handleSwitch(
  host: EngineCliHost,
  parsed: Extract<ParsedEngineArgs, { action: 'switch' }>,
): Promise<number> {
  const receipt = await invokeEngineMethod<WorkspaceEngineSwitchReceipt>(
    host,
    parsed,
    'commitWorkspaceEngineSwitch',
    [parsed.input],
  );
  if (parsed.json) {
    host.out(JSON.stringify(receipt, null, 2));
    return 0;
  }

  host.out(`Engine switch committed: ${receipt.receiptId} (switchKey=${receipt.switchKey})`);
  host.out(`Workspace:        ${receipt.workspaceId} (profile=${receipt.profileId})`);
  host.out(
    `Transition:       ${receipt.fromEngineId} (g${receipt.previousGeneration}) -> ${receipt.toEngineId} (g${receipt.newGeneration})`,
  );
  host.out(`New instance ID:  ${receipt.newEngineInstanceId}`);
  host.out(`Actor:            ${receipt.actor}`);
  host.out(`Reason:           ${receipt.reason}`);
  host.out(`Committed at:     ${receipt.committedAt}`);
  host.out(`Fenced old gen:   ${receipt.oldGenerationFenced}  Preserved source refs: ${receipt.preservedSourceRefs}`);
  return 0;
}

async function handleVerify(
  host: EngineCliHost,
  parsed: Extract<ParsedEngineArgs, { action: 'verify' }>,
): Promise<number> {
  const rpcArgs = parsed.profileId !== undefined
    ? [parsed.workspaceId, parsed.generation, parsed.profileId]
    : [parsed.workspaceId, parsed.generation];
  const result = await invokeEngineMethod<WorkspaceEngineGenerationVerification>(
    host,
    parsed,
    'verifyWorkspaceEngineGeneration',
    rpcArgs,
  );
  if (parsed.json) {
    host.out(JSON.stringify(result, null, 2));
    return result.valid ? 0 : 1;
  }

  if (result.valid) {
    host.out(
      `Engine generation verified: workspace=${result.workspaceId} profile=${result.profileId} generation=${result.checkedGeneration}`,
    );
    host.out(
      `Current engine: ${result.currentEngineId} (generation=${result.currentGeneration}, instance=${result.currentEngineInstanceId})`,
    );
    return 0;
  }

  host.err(
    `Engine generation verification failed [${result.reason ?? 'invalid'}]: workspace=${result.workspaceId} profile=${result.profileId} checkedGeneration=${result.checkedGeneration}`,
  );
  host.err(
    `Current engine: ${result.currentEngineId} (generation=${result.currentGeneration}, instance=${result.currentEngineInstanceId})`,
  );
  return 1;
}

/** Run `extalia engine <action>` and return the process exit code. */
export async function runEngineCommand(
  host: EngineCliHost,
  args: readonly string[],
): Promise<number> {
  const parsed = parseEngineArgs(args, host.env);
  if (typeof parsed === 'string') {
    host.err(`engine: ${parsed}`);
    return 2;
  }
  if (parsed.action === 'help') {
    host.out(ENGINE_USAGE);
    return 0;
  }

  try {
    if (parsed.action === 'status') return await handleStatus(host, parsed);
    if (parsed.action === 'preview-switch') return await handlePreviewSwitch(host, parsed);
    if (parsed.action === 'switch') return await handleSwitch(host, parsed);
    return await handleVerify(host, parsed);
  } catch (error) {
    host.err(`engine ${parsed.action}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
