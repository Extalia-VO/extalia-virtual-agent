import { codexUserInputEvidence, type CodexUserInputEvidence } from './codexUserInput.js';
import {
  EFFORTS, PORTABLE_SESSION_FORMAT, decodePortableSession, literalProjectPath, safeLabel, safeText, stopReasonOf,
  type Effort, type ImportMode, type MessageRole, type PortableSession,
} from '@extalia/core';
import { MAX_STEP_ATTACHMENTS, StepList, codexEventAttachments, explicitToolFailure, extractWrittenFiles, imageAttachment, outputText, promptAttachments, statedSuccess, stepOutput, stepTime, toolHints, toolResultAttachments, toolImageOutputText, type StepAttachment, type TranscriptContext, type TranscriptStatus, type TranscriptStep } from './steps.js';

/**
 * Parsers for native agent histories. Input is untrusted data: parsers have no
 * file access or side effects (local media is read only through the caller's
 * `ParseContext.readMedia`), never execute anything, drop reasoning fields,
 * mask credentials, and produce validated Extalia portable sessions.
 */
export type NativeSourceId = 'codex' | 'claude-code' | 'hermes' | 'gemini-cli' | 'antigravity';

export interface ParseContext {
  sourceId: NativeSourceId;
  /** Hermes profile; named profiles get their own session identities. */
  profile?: string;
  nativeSessionId?: string;
  projectPath?: string;
  title?: string;
  /** A title the user gave the session in its app (Claude Code `/rename`, Codex thread name); preferred over every other title. */
  customTitle?: string;
  exportedAt?: string;
  importMode?: ImportMode;
  /** Host-bound live observation may represent a real empty Hermes session without inventing a message. */
  allowEmptySession?: boolean;
  /**
   * Base64 contents of a local media file a transcript refers to by path (Antigravity `media[].uri`),
   * or `undefined` when it cannot or may not be read. Without it such images are listed by name only.
   */
  readMedia?: (path: string) => string | undefined;
}

export interface NativeParseResult {
  /** Observed Claude goal receipt. Null means an explicit clear, absence means unknown. */
  claudeGoal?: { objective: string; status: 'active' | 'complete' | 'blocked'; truncated?: boolean; instanceId?: string } | null;
  /** Journal evidence only. Never import queued work into a conversation or replay it. */
  claudeQueue?: { id: string; text: string; nonTextItems: number; truncated?: boolean }[];
  userInput?: CodexUserInputEvidence;
  session?: PortableSession;
  /** The lead agent's context in use and compactions, when the transcript reports usage (v0.0.48). */
  context?: TranscriptContext;
  /** Structured activity in source order, for live observation; present with `session`. */
  steps?: TranscriptStep[];
  /** The lead agent's latest model, when the transcript states one. */
  model?: string;
  /** Timestamp of the source context that states the latest model, before any reply. */
  modelAt?: string;
  /** Explicit source setting only; never inferred from reasoning or prompt text. */
  effort?: Effort;
  /** Latest source effort context, including contexts with unknown or invalid effort. */
  effortAt?: string;
  /** Antigravity background task ids (`task-N`) still running at the end of the transcript. */
  runningTaskIds?: string[];
  /** Tool call ids for Antigravity background tasks still running at the end of the transcript. */
  runningTaskCallIds?: string[];
  diagnostics: string[];
}

/** A token count the source states (a non-negative safe integer); anything else is not a count. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * A Claude Code request's prompt size: uncached input plus cache reads and cache writes (the three are
 * reported apart). Undefined when the row reports no input, or only zeros as synthetic error rows do.
 */
function claudePromptTokens(usage: unknown): number | undefined {
  const record = obj(usage);
  if (tokenCount(record.input_tokens) === undefined) return undefined;
  const total = (tokenCount(record.input_tokens) ?? 0) + (tokenCount(record.cache_read_input_tokens) ?? 0) + (tokenCount(record.cache_creation_input_tokens) ?? 0);
  return total > 0 ? total : undefined;
}

/** How a Codex thread was spawned by another thread (Codex multi-agent `thread_spawn`). */
export interface CodexThreadSpawn {
  parentThreadId: string;
  depth?: number;
  nickname?: string;
  role?: string;
  /** Task path such as `/root/task_slug`. */
  path?: string;
}

type RecordValue = Record<string, unknown>;
type Draft = { role: MessageRole; content: string; at?: unknown };

export const MAX_PARSER_INPUT = 16 * 1024 * 1024;
const MAX_RECORDS = 50_000;
const MAX_MESSAGES = 10_000;
const MESSAGE_LIMIT = 50_000;
const PROVIDERS: Record<NativeSourceId, string | undefined> = { codex: 'openai', 'claude-code': 'anthropic', hermes: undefined, 'gemini-cli': 'google', antigravity: 'google' };

const obj = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const secretKey = /^(apikey|secret|password|passwd|token|credentials|authorization|bearer|privatekey|accesstoken|refreshtoken|clientsecret)$/;
const thoughtKey = /^(thinking|thoughts|reasoning|reasoningcontent|reasoningdetails|signature|thoughtsignature|encryptedcontent)$/;

/** FNV-1a, 64 bit: a stable, dependency-free id for workspace hints (not a security hash). */
export function stableHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index++) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

function baseName(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

/** Strip credential and reasoning fields from tool data, including nested arguments. */
function inert(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[nested data omitted]';
  if (typeof value === 'string') return safeText(value, MESSAGE_LIMIT);
  if (Array.isArray(value)) return value.slice(0, 1000).map(item => inert(item, depth + 1));
  if (value && typeof value === 'object' && (obj(value).thought === true || /thinking|reasoning/.test(str(obj(value).type)))) return '[omitted]';
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(obj(value)).slice(0, 1000).map(([key, nested]) => {
      const normalized = key.replace(/[_-]/g, '').toLowerCase();
      return [key, secretKey.test(normalized) ? '[redacted]' : thoughtKey.test(normalized) ? '[omitted]' : inert(nested, depth + 1)];
    }));
  }
  return value;
}

function jsonData(value: unknown): string {
  if (typeof value === 'string') { try { return JSON.stringify(inert(JSON.parse(value))); } catch { return safeText(value, MESSAGE_LIMIT); } }
  return JSON.stringify(inert(value)) ?? '';
}

/** The `attachments` field of a prompt step, when the prompt has any. */
const files = (attached: StepAttachment[]): { attachments?: StepAttachment[] } => attached.length ? { attachments: attached } : {};

function partsText(value: unknown): string {
  if (typeof value === 'string') return value;
  const parts = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
  return parts.map(part => {
    if (typeof part === 'string') return part;
    const piece = obj(part);
    if (piece.thought === true || /thinking|reasoning/.test(str(piece.type))) return '';
    return !piece.type || ['text', 'input_text', 'output_text'].includes(str(piece.type)) ? str(piece.text) : '';
  }).filter(Boolean).join('\n');
}

export function toEpochMs(value: unknown): number | undefined {
  const result = typeof value === 'number' ? (Math.abs(value) < 1e12 ? value * 1000 : value) : typeof value === 'string' && value ? Date.parse(value) : NaN;
  return Number.isFinite(result) && Math.abs(result) <= 8.64e15 ? result : undefined;
}

function records(text: string, diagnostics: string[]): RecordValue[] | undefined {
  if (text.length > MAX_PARSER_INPUT) { diagnostics.push('The history file exceeds the 16 MiB parser limit.'); return undefined; }
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  if (lines.length > MAX_RECORDS) { diagnostics.push('The history file has too many records.'); return undefined; }
  const result: RecordValue[] = [];
  let bad = 0;
  for (const line of lines) {
    try { const row = obj(JSON.parse(line)); if (Object.keys(row).length) result.push(row); else bad++; } catch { bad++; }
  }
  if (bad) diagnostics.push(`${bad} malformed records were skipped.`);
  return result;
}

/**
 * Context an agent app injects as a user-role message (instructions, environment,
 * command wrappers, inter-agent mail). Such messages never become a title.
 */
const INJECTED_CONTEXT = /^\s*(?:<environment_context>|<user_instructions>|<permissions instructions>|<recommended_plugins>|<external_codex_[a-z_]*>|<INSTRUCTIONS>|# AGENTS\.md instructions\b|<agent-message\b|<system-reminder>|<command-(?:name|message|args)>|<local-command-|<task-notification>|<user-prompt-submit-hook>|Caveat: )/;

/** True for injected context rather than something the user typed. */
export function isInjectedContext(text: string): boolean {
  return INJECTED_CONTEXT.test(text);
}

function finish(context: ParseContext, id: unknown, drafts: Draft[], diagnostics: string[], metadata: { path?: unknown; title?: unknown; customTitle?: unknown; start?: unknown; parser: string; model?: string; modelAt?: string; effort?: Effort; effortAt?: string; context?: TranscriptContext; empty?: true; runningTaskIds?: string[]; runningTaskCallIds?: string[] }, steps?: StepList): NativeParseResult {
  const nativeId = (str(id) || context.nativeSessionId || '').trim();
  if (!nativeId) return { diagnostics: [...diagnostics, 'The session identity is missing.'] };
  const readable = drafts.filter(message => message.content.trim());
  if (!readable.length && !metadata.empty) return { diagnostics: [...diagnostics, 'No supported conversation messages were found.'] };
  if (readable.length > MAX_MESSAGES || readable.reduce((size, row) => size + row.content.length, 0) > MAX_PARSER_INPUT) return { diagnostics: [...diagnostics, 'The conversation exceeds the import size limit.'] };

  const validDates = readable.map(message => toEpochMs(message.at)).filter((value): value is number => value !== undefined);
  const start = toEpochMs(metadata.start) ?? validDates[0] ?? toEpochMs(context.exportedAt) ?? 0;
  let previous = Math.min(start, validDates[0] ?? start), adjusted = false, clipped = false;
  const messages = readable.map((message, index) => {
    const original = toEpochMs(message.at), current = Math.max(previous, original ?? previous);
    if (original === undefined || current !== original) adjusted = true;
    previous = current;
    if (message.content.length > MESSAGE_LIMIT) clipped = true;
    return { index, role: message.role, content: safeText(message.content, MESSAGE_LIMIT), createdAt: new Date(current).toISOString() };
  });
  if (adjusted) diagnostics.push('Missing or out-of-order timestamps were normalized in source order.');
  if (clipped) diagnostics.push('Long messages were clipped to 50,000 characters.');

  const profile = context.profile || 'default';
  const sourceSessionId = context.sourceId === 'hermes' && profile !== 'default' ? `profile:${encodeURIComponent(profile)}:${nativeId}` : nativeId;
  const reportedProject = context.projectPath || str(metadata.path);
  // A filesystem path is an identity, not a display label. Trimming, redacting
  // or clipping it can turn a sibling directory into an authorized project.
  const projectLocation = literalProjectPath(reportedProject);
  if (reportedProject && !projectLocation) diagnostics.push('The project folder could not be preserved as a literal safe path and was omitted.');
  const firstUser = messages.find(message => message.role === 'user' && !isInjectedContext(message.content) && safeLabel(message.content, 160))?.content;
  const exportedAt = new Date(toEpochMs(context.exportedAt) ?? Date.now()).toISOString();
  const provider = PROVIDERS[context.sourceId];
  const session: PortableSession = {
    format: PORTABLE_SESSION_FORMAT,
    title: safeLabel(context.customTitle || str(metadata.customTitle) || context.title || str(metadata.title) || firstUser || `${context.sourceId} conversation`, 160) || `${context.sourceId} conversation`,
    importMode: context.importMode ?? 'imported',
    provenance: {
      sourceId: context.sourceId,
      sourceSessionId: safeLabel(sourceSessionId, 200),
      exportedAt,
      ...(provider ? { providerId: provider } : {}),
      originVersion: `native/${metadata.parser}/v1${context.sourceId === 'hermes' ? `;profile=${safeLabel(profile, 40)}` : ''}`.slice(0, 64),
    },
    ...(projectLocation ? { workspace: { slug: `w-${stableHash(projectLocation)}`, name: safeLabel(baseName(projectLocation), 120) || 'Project', projectLocation } } : {}),
    messages,
    startedAt: new Date(Math.min(start, messages[0] ? Date.parse(messages[0].createdAt) : start)).toISOString(),
    lastMessageAt: messages.at(-1)?.createdAt ?? new Date(start).toISOString(),
  };
  const decoded = decodePortableSession(session);
  return decoded.ok ? { session: decoded.value, ...(steps ? { steps: steps.steps } : {}), ...(metadata.model ? { model: metadata.model } : {}), ...(metadata.modelAt ? { modelAt: metadata.modelAt } : {}), ...(metadata.effort ? { effort: metadata.effort } : {}), ...(metadata.effortAt ? { effortAt: metadata.effortAt } : {}), ...(metadata.context ? { context: metadata.context } : {}), ...(metadata.runningTaskIds?.length ? { runningTaskIds: metadata.runningTaskIds } : {}), ...(metadata.runningTaskCallIds?.length ? { runningTaskCallIds: metadata.runningTaskCallIds } : {}), diagnostics } : { diagnostics: [...diagnostics, `The conversation failed validation: ${decoded.errors.join(' ')}`] };
}

/** Context Codex injects as user-role messages; it is not something the user typed (bug 7). */
const CODEX_INJECTED = /^\s*(?:<environment_context>|<user_instructions>|<permissions instructions>|<recommended_plugins>|<external_codex_[a-z_]*>|<INSTRUCTIONS>|# AGENTS\.md instructions\b)/;
const CODEX_FINAL_EVENTS = new Set(['task_complete', 'turn_complete']);
/** v0.0.38: Codex `event_msg` types that state a status: a started task, approval and input requests, errors. */
const CODEX_STATUS_EVENTS: Readonly<Record<string, TranscriptStatus>> = {
  task_started: 'thinking', turn_started: 'thinking',
  exec_approval_request: 'approval', apply_patch_approval_request: 'approval', request_permissions: 'approval',
  request_user_input: 'input', elicitation_request: 'input',
  error: 'error',
};

/**
 * The `thread_spawn` origin of a Codex rollout's `session_meta` payload: the
 * thread that spawned it, depth, nickname and role. Undefined for threads the
 * user started.
 */
export function codexThreadSpawn(sessionMeta: unknown): CodexThreadSpawn | undefined {
  const meta = obj(sessionMeta), spawn = obj(obj(obj(meta.source).subagent).thread_spawn);
  const parentThreadId = str(spawn.parent_thread_id) || (str(meta.thread_source) === 'subagent' || Object.keys(spawn).length ? str(meta.parent_thread_id) : '');
  if (!parentThreadId.trim()) return undefined;
  const nickname = safeLabel(str(spawn.agent_nickname) || str(meta.agent_nickname), 120);
  const role = safeLabel(str(spawn.agent_role) || str(meta.agent_role), 120);
  const path = safeLabel(str(spawn.agent_path) || str(meta.agent_path), 200);
  const depth = typeof spawn.depth === 'number' && Number.isInteger(spawn.depth) && spawn.depth > 0 ? spawn.depth : undefined;
  return { parentThreadId: safeLabel(parentThreadId, 200), ...(depth ? { depth } : {}), ...(nickname ? { nickname } : {}), ...(role ? { role } : {}), ...(path ? { path } : {}) };
}

/** One dated native folder record; callers select the latest visible metadata, never conversation or tool text. */
export function codexTurnWorkingDirectory(value: unknown): { cwd: string; at: string } | undefined {
  const row = obj(value);
  if (row.type !== 'turn_context') return undefined;
  const at = stepTime(row.timestamp), cwd = literalProjectPath(obj(row.payload).cwd);
  if (!at || !cwd || !/^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(cwd)) return undefined;
  return { cwd, at };
}

/** Codex rollout JSONL: response items plus event mirrors that are paired so prompts are not duplicated. */
export function parseCodex(text: string, context: ParseContext): NativeParseResult {
  const diagnostics: string[] = [], rows = records(text, diagnostics);
  if (!rows) return { diagnostics };
  const meta = obj(rows.find(row => row.type === 'session_meta')?.payload);
  if (!Object.keys(meta).length) return { diagnostics: [...diagnostics, 'Unsupported Codex rollout: session_meta is missing.'] };
  type Mirror = { index: number; at?: number; turn: string };
  const events = new Map<string, Mirror[]>(), matched = new Set<number>();
  for (const [index, row] of rows.entries()) {
    const payload = obj(row.payload);
    if (row.type !== 'event_msg' || !['user_message', 'agent_message'].includes(str(payload.type)) || (payload.type === 'user_message' && CODEX_INJECTED.test(str(payload.message)))) continue;
    const key = JSON.stringify([payload.type === 'user_message' ? 'user' : 'assistant', str(payload.message)]);
    const candidates = events.get(key) ?? [];
    candidates.push({ index, at: toEpochMs(row.timestamp), turn: str(payload.turn_id) || str(row.turn_id) });
    events.set(key, candidates);
  }
  // Pair only nearby mirrors one-to-one, so identical prompts from older turns stay visible.
  for (const [index, row] of rows.entries()) {
    const payload = obj(row.payload);
    if (row.type !== 'response_item' || payload.type !== 'message' || !['user', 'assistant'].includes(str(payload.role)) || payload.channel === 'analysis') continue;
    const content = partsText(payload.content);
    if (!content || (payload.role === 'user' && CODEX_INJECTED.test(content))) continue;
    const candidates = events.get(JSON.stringify([payload.role, content]));
    if (!candidates?.length) continue;
    const at = toEpochMs(row.timestamp), turn = str(payload.turn_id) || str(row.turn_id);
    let low = 0, high = candidates.length;
    while (low < high) { const mid = (low + high) >>> 1; if (candidates[mid]!.index < index) low = mid + 1; else high = mid; }
    let best: Mirror | undefined, bestScore = Infinity;
    // Bounded even when a transcript repeats the same text thousands of times.
    for (let offset = Math.max(0, low - 64); offset < Math.min(candidates.length, low + 64); offset++) {
      const candidate = candidates[offset]!;
      if (matched.has(candidate.index) || (turn && candidate.turn && turn !== candidate.turn)) continue;
      const sameTurn = Boolean(turn) && turn === candidate.turn;
      const gap = at !== undefined && candidate.at !== undefined ? Math.abs(at - candidate.at) : undefined;
      const adjacency = Math.abs(index - candidate.index);
      if (!sameTurn && (gap === undefined ? adjacency > 8 : gap > 2000)) continue;
      const score = (gap ?? 0) + adjacency / (MAX_RECORDS + 1);
      if (score < bestScore) { best = candidate; bestScore = score; }
    }
    if (best) matched.add(best.index);
  }
  const drafts: Draft[] = [], steps = new StepList();
  const viewImages = new Map<string, { tool: string; path: string }>();
  let model: string | undefined, modelAt: string | undefined, effort: Effort | undefined, effortAt: string | undefined;
  let workingDirectory: ReturnType<typeof codexTurnWorkingDirectory>;
  // v0.0.48: context in use is the latest request's input (`last_token_usage`); the thread total is not context.
  let usedTokens: number | undefined, windowTokens: number | undefined, compactedRows = 0, compactedEvents = 0;
  for (const [index, row] of rows.entries()) {
    const payload = obj(row.payload), pos = `L${index}`, at = stepTime(row.timestamp);
    const base = { pos, ...(at ? { at } : {}) };
    if (row.type === 'turn_context') {
      const directory = codexTurnWorkingDirectory(row);
      if (directory && (!workingDirectory || directory.at >= workingDirectory.at)) workingDirectory = directory;
      // A new context replaces effort even when the source omits it. Once dated
      // evidence exists, untimed contexts cannot erase its freshness watermark.
      // Bodies and reasoning are never consulted.
      if (!effortAt || (at !== undefined && at >= effortAt)) {
        const statedModel = safeLabel(str(payload.model), 120);
        if (statedModel) { model = statedModel; modelAt = at; }
        const setting = payload.effort ?? payload.reasoning_effort ?? obj(obj(payload.collaboration_mode).settings).reasoning_effort;
        effort = (EFFORTS as readonly unknown[]).includes(setting) ? setting as Effort : undefined;
        effortAt = at;
      }
    }
    if (row.type === 'event_msg' && payload.type === 'token_count') {
      // Rate-limit-only reports carry no `info`; they keep the last reading.
      const info = obj(payload.info);
      usedTokens = tokenCount(obj(info.last_token_usage).input_tokens) ?? usedTokens;
      const window = tokenCount(info.model_context_window);
      if (window) windowTokens = window;
    }
    if (row.type === 'compacted') compactedRows++;
    else if (row.type === 'event_msg' && payload.type === 'context_compacted') compactedEvents++;
    if (row.type === 'response_item') {
      if (payload.type === 'message' && ['user', 'assistant'].includes(str(payload.role)) && payload.channel !== 'analysis') {
        const content = partsText(payload.content);
        if (payload.role === 'user' && CODEX_INJECTED.test(content)) continue;
        drafts.push({ role: payload.role as MessageRole, content, at: row.timestamp });
        steps.push(payload.role === 'user' ? { ...base, type: 'prompt', text: content, ...files(promptAttachments(payload.content)) }
          : { ...base, type: 'reply', text: content, ...(payload.phase === 'final_answer' ? { final: true } : {}), ...(model ? { model } : {}) });
      } else if (['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call'].includes(str(payload.type))) {
        const tool = str(payload.name) || (payload.type === 'local_shell_call' ? 'local_shell' : payload.type === 'web_search_call' ? 'web_search' : 'tool');
        const input = payload.type === 'local_shell_call' ? obj(payload.action) : payload.type === 'web_search_call' ? { query: obj(payload.action).query } : payload.arguments ?? payload.input;
        drafts.push({ role: 'tool', content: `Tool call ${safeLabel(tool, 120)}${payload.call_id ? ` (${safeLabel(payload.call_id, 120)})` : ''}\n${jsonData(input)}`, at: row.timestamp });
        const callId = str(payload.call_id) || str(payload.id) || undefined;
        let imagePath: string | undefined;
        if (callId && /^(?:functions\.)?view_image$/.test(tool)) {
          let argumentsValue = input;
          if (typeof argumentsValue === 'string') { try { argumentsValue = JSON.parse(argumentsValue); } catch { argumentsValue = undefined; } }
          const selected = obj(argumentsValue).path;
          if (typeof selected === 'string' && selected.length > 0 && selected.length <= 4096 && !/[\0\r\n]/.test(selected)) {
            imagePath = selected; viewImages.set(callId, { tool, path: selected });
          } else viewImages.delete(callId);
        } else if (callId) viewImages.delete(callId);
        const candidateFiles = extractWrittenFiles(tool, input, undefined, workingDirectory?.cwd || str(meta.cwd) || context.projectPath);
        steps.push({ ...base, type: 'tool.call', tool, ...(callId ? { callId } : {}), ...toolHints(tool, input), ...(candidateFiles.length ? { files: candidateFiles } : {}), ...(imagePath ? { imagePath } : {}) });
        // Built-in calls without a separate output record report their status inline.
        if (payload.type === 'web_search_call' && ['completed', 'failed'].includes(str(payload.status))) steps.push({ ...base, pos: `${pos}.result`, type: 'tool.result', tool, ...(callId ? { callId } : {}), ok: payload.status === 'completed' });
      } else if (payload.type === 'reasoning') {
        // v0.0.38: the model reasons (its text and encrypted content are never kept).
        steps.push({ ...base, type: 'status', status: 'thinking' });
      } else if (['function_call_output', 'custom_tool_call_output'].includes(str(payload.type))) {
        const attached = toolResultAttachments(payload.output);
        const visibleOutput = attached.length ? toolImageOutputText(payload.output) : outputText(payload.output);
        const output = stepOutput(visibleOutput), status = statedSuccess(payload.output);
        const failureText = toolImageOutputText(payload.output) || visibleOutput;
        const cancelledView = viewImages.has(str(payload.call_id)) && typeof failureText === 'string'
          && /^\s*(?:tool(?: execution)? (?:was )?)?(?:aborted|cancelled|canceled|interrupted)\b/i.test(failureText);
        const failed = payload.is_error === true || payload.isError === true || statedSuccess(payload) === false || status === false || cancelledView || explicitToolFailure(failureText);
        const callId = str(payload.call_id), matchedView = viewImages.get(callId);
        const viewed = matchedView && (!payload.name || payload.name === matchedView.tool) ? matchedView : undefined;
        viewImages.delete(callId);
        if (!failed && viewed && !attached.length) attached.push({ name: viewed.path.split(/[\\/]/).pop() || 'image', kind: 'image', size: 0 });
        drafts.push({ role: 'tool', content: `Tool result${callId ? ` (${safeLabel(callId, 120)})` : ''}\n${attached.length ? visibleOutput : jsonData(payload.output)}`, at: row.timestamp });
        const writesConfirmed = !failed && (status === true || /^\s*Success\. (?:Updated|Added|Deleted)/i.test(typeof visibleOutput === 'string' ? visibleOutput : ''));
        steps.push({ ...base, type: 'tool.result', ...(callId ? { callId } : {}), ...(viewed ? { tool: viewed.tool } : {}),
          ok: !failed && (status ?? true), writesConfirmed, ...(output ? { output } : {}),
          ...(!failed && attached.length ? { attachments: attached.slice(0, MAX_STEP_ATTACHMENTS) } : {}),
          ...(!failed && viewed && !attached.some(file => file.data || file.size > 0) ? { imagePath: viewed.path } : {}) });
      }
    } else if (row.type === 'event_msg' && ['user_message', 'agent_message'].includes(str(payload.type)) && !matched.has(index)) {
      if (payload.type === 'user_message' && CODEX_INJECTED.test(str(payload.message))) continue;
      drafts.push({ role: payload.type === 'user_message' ? 'user' : 'assistant', content: str(payload.message), at: row.timestamp });
      steps.push(payload.type === 'user_message' ? { ...base, type: 'prompt', text: str(payload.message), ...files(codexEventAttachments(payload)) } : { ...base, type: 'reply', text: str(payload.message), ...(model ? { model } : {}) });
    } else if (row.type === 'event_msg' && (CODEX_FINAL_EVENTS.has(str(payload.type)) || payload.type === 'turn_aborted')) {
      steps.push({ ...base, type: 'turn.end', reason: payload.type === 'turn_aborted' ? 'interrupted' : 'completed' });
    } else {
      // v0.0.38: states Codex records without a message or tool call.
      const status = row.type === 'compacted' || (row.type === 'event_msg' && payload.type === 'context_compacted') ? 'compacting'
          : row.type === 'event_msg' ? CODEX_STATUS_EVENTS[str(payload.type)] : undefined;
      // v0.0.43: an error event says why the turn stopped (usage limit, rate limit, sign-in, …) in its message and `codex_error_info`.
      const reason = status === 'error' ? stopReasonOf(payload.message, payload.codex_error_info) : undefined;
      if (status) steps.push({ ...base, type: 'status', status, ...(reason ? { reason } : {}) });
    }
  }
  const contextUsage = usedTokens !== undefined ? { usedTokens, ...(windowTokens ? { windowTokens } : {}), compactions: Math.max(compactedRows, compactedEvents) } : undefined;
  return { ...finish(workingDirectory ? { ...context, projectPath: workingDirectory.cwd } : context, meta.id, drafts, diagnostics, { path: meta.cwd, start: meta.timestamp, parser: 'codex-rollout', ...(model ? { model } : {}), ...(modelAt ? { modelAt } : {}), ...(effort ? { effort } : {}), ...(effortAt ? { effortAt } : {}), ...(contextUsage ? { context: contextUsage } : {}) }, steps), userInput: codexUserInputEvidence(rows) };
}

/** Claude Code UI echoes of local commands (`/model`, `/clear`, …) written as user rows. */
const CLAUDE_ECHO = /^\s*(?:<local-command-(?:stdout|stderr|caveat)>|Caveat: )/;

/**
 * Claude Code: the first message uuid in a transcript's head (`text` is its first bytes). A continued conversation
 * is a new file that starts with copies of the earlier rows, so the two files share this anchor. Undefined when no
 * row with a uuid is readable there.
 */
export function claudeAnchor(text: string): string | undefined {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: RecordValue;
    try { row = obj(JSON.parse(line)); } catch { continue; }
    const uuid = str(row.uuid).trim();
    if (uuid && uuid.length <= 200) return uuid;
  }
  return undefined;
}

function claudeGoalOwner(row: RecordValue, nativeId: string): boolean {
  return row.sessionId === nativeId && !row.agentId && row.isSidechain !== true
    && (row.userType === undefined || row.userType === 'external');
}

function claudeGoalBranch(rows: RecordValue[], receipts: RecordValue[], tip: RecordValue): Set<RecordValue> | undefined {
  const byId = new Map<string, RecordValue>(), children = new Map<string, RecordValue[]>();
  const conflictingParents = new Set<string>();
  for (const row of rows) {
    const id = str(row.uuid), parent = str(row.parentUuid);
    if (id) {
      const prior = byId.get(id);
      if (prior && prior.parentUuid !== row.parentUuid) conflictingParents.add(id);
      byId.set(id, row);
    }
    if (parent) {
      const siblings = children.get(parent) ?? [];
      siblings.push(row);
      children.set(parent, siblings);
    }
  }
  // Evaluations can arrive after the last conversational row. Include its tail
  // only when the receipts in that tail all belong to one line of descent.
  const descendants = new Set<RecordValue>(), pending = [tip];
  while (pending.length) {
    const row = pending.pop()!;
    if (descendants.has(row)) continue;
    descendants.add(row);
    for (const child of children.get(str(row.uuid)) ?? []) pending.push(child);
  }
  const path = new Set<RecordValue>();
  let row: RecordValue | undefined = tip;
  for (const receipt of receipts) if (descendants.has(receipt)) row = receipt;
  while (row && !path.has(row)) {
    if (conflictingParents.has(str(row.uuid))) return;
    path.add(row);
    row = byId.get(str(row.parentUuid));
  }
  if (row || !path.has(tip) || receipts.some(receipt => descendants.has(receipt) && !path.has(receipt))) return;
  return path;
}

// Claude writes both manual clearance and successful evaluation as met=true.
// Only the manual command is a sentinel, and only an active sentinel starts an instance.
function claudeGoal(rows: RecordValue[], nativeId: string, selected: RecordValue[], hasBranch: boolean): NativeParseResult['claudeGoal'] {
  const owned = rows.filter(row => claudeGoalOwner(row, nativeId));
  const receipts = owned.filter(row => row.type === 'attachment' && obj(row.attachment).type === 'goal_status');
  if (!receipts.length) return;
  let tip: RecordValue | undefined;
  for (const row of selected) if (claudeGoalOwner(row, nativeId)) tip = row;
  if (!tip) return;
  const branch = claudeGoalBranch(owned, receipts, tip);
  if (!branch) return;
  const linkedReceipts = receipts.some(row => !!str(row.parentUuid));
  const ids = new Map<string, number>();
  for (const row of owned) {
    const id = str(row.uuid).toLowerCase();
    if (id) ids.set(id, (ids.get(id) ?? 0) + 1);
  }
  let goal: NonNullable<NativeParseResult['claudeGoal']> | undefined, condition: string | undefined;
  for (let i = receipts.length - 1; i >= 0; i--) {
    const row = receipts[i]!;
    if (!branch.has(row)) {
      const parent = str(row.parentUuid).toLowerCase();
      if (parent && ids.has(parent)) continue;
      // A dangling receipt can break the chain. Legacy journals without
      // parent links still report status in journal order.
      if (hasBranch || linkedReceipts || row.parentUuid != null) break;
    }
    const receipt = obj(row.attachment);
    const id = str(row.uuid), duplicate = (ids.get(id.toLowerCase()) ?? 0) > 1;
    if (typeof receipt.met !== 'boolean' || typeof receipt.condition !== 'string' || !receipt.condition.trim()
      || receipt.condition.includes('\0') || (receipt.sentinel !== undefined && typeof receipt.sentinel !== 'boolean')
      || (receipt.failed !== undefined && typeof receipt.failed !== 'boolean')
      || (receipt.failed && (receipt.met || receipt.sentinel)) || duplicate) break;
    const cleared = receipt.met && receipt.sentinel;
    if (!goal) {
      if (cleared) return null;
      condition = receipt.condition;
      const objective = safeText(condition, 16_000);
      if (!objective.trim()) return;
      goal = { objective, status: receipt.failed ? 'blocked' : receipt.met ? 'complete' : 'active',
        ...(objective !== condition ? { truncated: true } : {}) };
    }
    if (cleared || receipt.condition !== condition) break;
    if (receipt.sentinel) {
      if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(id)) goal.instanceId = id;
      break;
    }
  }
  return goal;
}

/** Replay only a complete, session-bound Claude queue journal. A missing payload stays opaque. */
function claudeQueue(rows: RecordValue[], nativeId: string): NativeParseResult['claudeQueue'] {
  const pending: { id: string; content?: string }[] = [];
  // Claude can flush a later enqueue to disk before its initial enqueue/dequeue.
  // Use source time when complete; keep original positions for equal timestamps and IDs.
  const journal = rows.flatMap((row, index) => row.type === 'queue-operation' && row.sessionId === nativeId
    && row.isSidechain !== true && !row.agentId ? [{ row, index, at: toEpochMs(row.timestamp) }] : []);
  if (!journal.length) return;
  if (journal.every(entry => entry.at !== undefined)) journal.sort((a, b) => a.at! - b.at! || a.index - b.index);
  else if (journal.some(entry => entry.at !== undefined)) return;
  for (const { row, index } of journal) {
    const content = typeof row.content === 'string' ? row.content : undefined;
    switch (row.operation) {
      case 'enqueue':
        if (pending.length >= 50) return;
        pending.push({ id: `event-${index}`, content });
        break;
      case 'dequeue': case 'remove': {
        // Ambiguous removals cannot be assigned to an arbitrary waiting prompt.
        if (row.operation === 'remove' && content === undefined && pending.length > 1) return;
        const position = content === undefined ? 0 : pending.findIndex(item => item.content === content);
        if (position < 0 || !pending.length) return;
        pending.splice(position, 1);
        break;
      }
      case 'clear': case 'popAll': pending.length = 0; break;
      default: return;
    }
  }
  return pending.map(({ id, content }) => {
    const text = safeText(content, 4000);
    return { id, text, nonTextItems: 0, ...(text !== content && content !== undefined ? { truncated: true } : {}) };
  });
}

/** Claude Code project transcript JSONL; resumed files with branches import the latest branch. */
export function parseClaude(text: string, context: ParseContext): NativeParseResult {
  const diagnostics: string[] = [], rows = records(text, diagnostics);
  if (!rows) return { diagnostics };
  const conversational = rows.filter(row => ['user', 'assistant'].includes(str(row.type)) && Object.keys(obj(row.message)).length);
  const nativeId = context.nativeSessionId || str(conversational.at(-1)?.sessionId);
  if (!nativeId || !conversational.length) return { diagnostics: [...diagnostics, 'Unsupported Claude Code transcript: no conversation identity or messages.'] };
  const selected = conversational.filter(row => !row.sessionId || row.sessionId === nativeId);
  const byId = new Map(rows.filter(row => str(row.uuid)).map(row => [str(row.uuid), row]));
  const childCount = new Map<string, number>();
  for (const row of selected) if (str(row.parentUuid)) childCount.set(str(row.parentUuid), (childCount.get(str(row.parentUuid)) ?? 0) + 1);
  let branch: Set<string> | undefined;
  if ([...childCount.values()].some(count => count > 1) && selected.every(row => str(row.uuid))) {
    branch = new Set();
    let row = selected.at(-1);
    while (row && str(row.uuid) && !branch.has(str(row.uuid))) { branch.add(str(row.uuid)); row = byId.get(str(row.parentUuid)); }
    diagnostics.push('Imported the latest conversation branch.');
  }
  const seen = new Set<string>(), drafts: Draft[] = [], steps = new StepList(), chosen = new Set(selected);
  // The lead's model; a transcript of only sub-agent rows (a subagent file) reports the sub-agent's.
  let customTitle = '', leadModel: string | undefined, leadIsLead = false;
  let usedTokens: number | undefined, compactions = 0;
  for (const row of rows) if (row.type === 'custom-title' && (!row.sessionId || row.sessionId === nativeId) && str(row.customTitle).trim()) customTitle = str(row.customTitle);
  for (const [index, row] of rows.entries()) {
    const pos = `L${index}`, at = stepTime(row.timestamp), base = { pos, ...(at ? { at } : {}), ...(row.isSidechain === true && str(row.agentId) ? { agentId: safeLabel(row.agentId, 120) } : {}) };
    if (!chosen.has(row)) {
      // Claude Code records the end of a turn as a system row in recent versions.
      if (row.type === 'system' && row.subtype === 'turn_duration' && (!row.sessionId || row.sessionId === nativeId)) steps.push({ ...base, type: 'turn.end', reason: 'completed' });
      // v0.0.38: a compaction boundary. `/compact` typed by the user is a finished command; an automatic one happens mid-turn.
      else if (row.type === 'system' && row.subtype === 'compact_boundary' && (!row.sessionId || row.sessionId === nativeId)) {
        compactions++;
        steps.push(str(obj(row.compactMetadata).trigger) === 'manual' ? { ...base, type: 'turn.end', reason: 'completed' } : { ...base, type: 'status', status: 'compacting' });
      }
      continue;
    }
    const uuid = str(row.uuid);
    if (uuid && (seen.has(uuid) || (branch && !branch.has(uuid)) || byId.get(uuid) !== row)) continue;
    if (uuid) seen.add(uuid);
    const message = obj(row.message), role: MessageRole = row.type === 'user' ? 'user' : 'assistant';
    // A failed request's synthetic reply does not finish the turn: its error step right after closes it as failed.
    const final = row.isApiErrorMessage !== true && ['end_turn', 'stop_sequence', 'max_tokens'].includes(str(message.stop_reason));
    const model = str(message.model) && !str(message.model).startsWith('<') ? safeLabel(message.model, 120) : undefined;
    if (model && (row.isSidechain !== true || !leadIsLead)) { leadModel = model; leadIsLead = row.isSidechain !== true; }
    // v0.0.48: the lead's latest request states the context in use (sub-agent rows are their own contexts).
    if (role === 'assistant' && row.isSidechain !== true) usedTokens = claudePromptTokens(message.usage) ?? usedTokens;
    const said = (text: string, sub: string) => {
      if (role === 'assistant') { steps.push({ ...base, pos: `${pos}${sub}`, type: 'reply', text, ...(final ? { final } : {}), ...(model ? { model } : {}) }); return; }
      // Meta rows, the compaction summary and local command echoes are not prompts the user typed.
      if (row.isMeta === true || row.isCompactSummary === true || CLAUDE_ECHO.test(text)) return;
      if (/^\s*\[Request interrupted by user/.test(text)) steps.push({ ...base, pos: `${pos}${sub}`, type: 'turn.end', reason: 'interrupted' });
      else steps.push({ ...base, pos: `${pos}${sub}`, type: 'prompt', text });
    };
    const firstStep = steps.steps.length;
    if (typeof message.content === 'string') { drafts.push({ role, content: message.content, at: row.timestamp }); said(message.content, ''); }
    else for (const [k, raw] of list(message.content).entries()) {
      const block = obj(raw);
      if (block.type === 'text') { drafts.push({ role, content: str(block.text), at: row.timestamp }); said(str(block.text), `.${k}`); }
      // v0.0.38: the model reasons (the reasoning text itself is never kept).
      else if (role === 'assistant' && (block.type === 'thinking' || block.type === 'redacted_thinking')) steps.push({ ...base, pos: `${pos}.${k}`, type: 'status', status: 'thinking' });
      else if (block.type === 'tool_use') {
        drafts.push({ role: 'tool', content: `Tool call ${safeLabel(block.name, 120)} (${safeLabel(block.id, 120)})\n${jsonData(block.input)}`, at: row.timestamp });
        const tool = str(block.name) || 'tool';
        const files = extractWrittenFiles(tool, block.input, undefined, str(row.cwd) || context.projectPath);
        steps.push({ ...base, pos: `${pos}.${k}`, type: 'tool.call', tool, ...(str(block.id) ? { callId: str(block.id) } : {}), ...toolHints(tool, block.input), ...(files.length ? { files } : {}) });
      } else if (block.type === 'tool_result') {
        const content = typeof block.content === 'string' ? block.content : partsText(block.content);
        drafts.push({ role: 'tool', content: `Tool result (${safeLabel(block.tool_use_id, 120)})\n${content}`, at: row.timestamp });
        const output = stepOutput(content);
        const status = statedSuccess(block.content), failed = block.is_error === true || status === false || explicitToolFailure(content);
        steps.push({ ...base, pos: `${pos}.${k}`, type: 'tool.result', ...(str(block.tool_use_id) ? { callId: str(block.tool_use_id) } : {}), ok: status ?? !failed, writesConfirmed: !failed, ...(output ? { output } : {}) });
      }
    }
    // Images and documents the user attached are blocks of the same row: they belong to its prompt.
    if (role === 'user' && row.isMeta !== true && row.isCompactSummary !== true) {
      const attached = promptAttachments(message.content);
      if (attached.length) {
        const prompt = steps.steps.slice(firstStep).reverse().find((step): step is Extract<TranscriptStep, { type: 'prompt' }> => step.type === 'prompt');
        if (prompt) prompt.attachments = attached;
        else steps.push({ ...base, pos: `${pos}.files`, type: 'prompt', text: '', attachments: attached });
      }
    }
    // v0.0.38: Claude Code writes a failed model request as a synthetic assistant row.
    // v0.0.43: its text and `error` code say why (session or usage limit, credit, sign-in, overload, …).
    if (role === 'assistant' && row.isApiErrorMessage === true) {
      const reason = stopReasonOf(typeof message.content === 'string' ? message.content : partsText(message.content), row.error);
      steps.push({ ...base, pos: `${pos}.error`, type: 'status', status: 'error', ...(reason ? { reason } : {}) });
    }
  }
  const contextUsage = usedTokens !== undefined ? { usedTokens, compactions } : undefined;
  const result = finish(context, nativeId, drafts, diagnostics, { path: selected[0]?.cwd, start: selected[0]?.timestamp, customTitle, parser: 'claude-jsonl', ...(leadModel ? { model: leadModel } : {}), ...(contextUsage ? { context: contextUsage } : {}) }, steps);
  if (result.session && !diagnostics.some(line => /invalid|malformed|skipped/i.test(line))) {
    const pending = claudeQueue(rows, nativeId);
    if (pending) result.claudeQueue = pending;
    const goal = claudeGoal(rows, nativeId, selected, branch !== undefined);
    if (goal !== undefined) result.claudeGoal = goal;
  }
  return result;
}

/** Gemini CLI recordings: legacy ConversationRecord JSON and the JSONL format with patches and rewinds. */
function geminiConversation(text: string, diagnostics: string[]): RecordValue | undefined {
  if (text.length > MAX_PARSER_INPUT) { diagnostics.push('The history file exceeds the 16 MiB parser limit.'); return undefined; }
  try { const record = obj(JSON.parse(text)); if (str(record.sessionId) && str(record.projectHash) && Array.isArray(record.messages)) return record; } catch { /* JSONL */ }
  const rows = records(text, diagnostics);
  if (!rows) return undefined;
  let metadata: RecordValue = {};
  const messages = new Map<string, RecordValue>();
  const add = (values: unknown) => { for (const raw of list(values)) { const row = obj(raw); if (str(row.id)) messages.set(str(row.id), row); } };
  const patch = (value: unknown) => {
    const update = obj(value), original = messages.get(str(update.id));
    if (!original) return;
    if (update.content !== undefined) original.content = update.content;
    for (const raw of list(update.toolCalls)) {
      const toolPatch = obj(raw), call = list(original.toolCalls).map(obj).find(tool => tool.id === toolPatch.id);
      if (call && toolPatch.result !== undefined) call.result = toolPatch.result;
    }
  };
  for (const row of rows) {
    if (typeof row.$rewindTo === 'string') {
      const keys = [...messages.keys()], index = keys.indexOf(row.$rewindTo);
      for (const id of index < 0 ? keys : keys.slice(index)) messages.delete(id);
    } else if (row.$patch) {
      const update = obj(row.$patch);
      patch(update);
      list(update.updates).forEach(patch);
      for (const id of list(update.removeIds)) messages.delete(str(id));
      if (Array.isArray(update.orderIds)) {
        const reordered = new Map<string, RecordValue>(), order = update.orderIds.filter((id): id is string => typeof id === 'string');
        for (const [id, message] of messages) if (!order.includes(id)) reordered.set(id, message);
        for (const id of order) { const message = messages.get(id); if (message) reordered.set(id, message); }
        messages.clear();
        for (const [id, message] of reordered) messages.set(id, message);
      }
    } else if (row.$set) {
      const update = obj(row.$set);
      for (const key of ['sessionId', 'projectHash', 'startTime', 'lastUpdated', 'summary', 'directories']) if (update[key] !== undefined) metadata[key] = update[key];
      if (Array.isArray(update.messages)) { messages.clear(); add(update.messages); }
    } else if (str(row.sessionId) && str(row.projectHash)) { metadata = { ...metadata, ...row }; add(row.messages); }
    else if (str(row.id) && str(row.type)) messages.set(str(row.id), row);
  }
  return str(metadata.sessionId) && str(metadata.projectHash) ? { ...metadata, messages: [...messages.values()] } : undefined;
}

export function parseGemini(text: string, context: ParseContext): NativeParseResult {
  const diagnostics: string[] = [], record = geminiConversation(text, diagnostics);
  if (!record) return { diagnostics: [...diagnostics, 'Unsupported Gemini recording or missing conversation metadata.'] };
  const drafts: Draft[] = [], steps = new StepList();
  let model: string | undefined;
  for (const [index, raw] of list(record.messages).entries()) {
    const message = obj(raw);
    if (message.type === 'error') {
      const at = stepTime(message.timestamp), reason = stopReasonOf(partsText(message.content));
      steps.push({ pos: `G:${str(message.id) || index}`, ...(at ? { at } : {}), type: 'status', status: 'error', ...(reason ? { reason } : {}) });
      continue;
    }
    if (!['user', 'gemini'].includes(str(message.type))) continue;
    const content = partsText(message.content), pos = `G:${str(message.id) || index}`, at = stepTime(message.timestamp);
    const calls = list(message.toolCalls).map(obj).filter(call => str(call.name));
    drafts.push({ role: message.type === 'user' ? 'user' : 'assistant', content, at: message.timestamp });
    if (message.type === 'gemini' && str(message.model)) model = safeLabel(message.model, 120);
    // v0.0.38: reasoning before a reply (its text is never kept).
    if (message.type === 'gemini' && list(message.thoughts).length) steps.push({ pos: `${pos}:t`, ...(at ? { at } : {}), type: 'status', status: 'thinking' });
    steps.push(message.type === 'user' ? { pos, ...(at ? { at } : {}), type: 'prompt', text: content, ...files(promptAttachments(message.content)) }
      : { pos, ...(at ? { at } : {}), type: 'reply', text: content, ...(calls.length ? {} : { final: true }), ...(str(message.model) ? { model: safeLabel(message.model, 120) } : {}) });
    for (const [k, call] of calls.entries()) {
      const callAt = stepTime(call.timestamp) ?? at, base = { ...(callAt ? { at: callAt } : {}), ...(str(call.id) ? { callId: str(call.id) } : {}) };
      drafts.push({ role: 'tool', content: `Tool call ${safeLabel(call.name, 120)} (${safeLabel(call.id, 120)})\n${jsonData(call.args)}`, at: call.timestamp ?? message.timestamp });
      const tool = str(call.name), candidateFiles = extractWrittenFiles(tool, call.args, undefined, context.projectPath);
      steps.push({ ...base, pos: `${pos}:c${k}`, type: 'tool.call', tool, ...toolHints(tool, call.args), ...(candidateFiles.length ? { files: candidateFiles } : {}) });
      if (call.result !== undefined && call.result !== null) {
        drafts.push({ role: 'tool', content: `Tool result (${safeLabel(call.id, 120)})\n${jsonData(call.result)}`, at: call.timestamp ?? message.timestamp });
        const response = obj(obj(obj(list(call.result)[0]).functionResponse).response);
        const output = stepOutput(str(call.resultDisplay) || response.output || response.error);
        const files = extractWrittenFiles(tool, call.args, obj(list(call.result)[0]).functionResponse, context.projectPath);
        const resultStatus = statedSuccess(call.result) ?? statedSuccess(obj(list(call.result)[0]).functionResponse);
        const knownStatus = ['success', 'succeeded', 'completed'].includes(str(call.status).toLowerCase());
        const failed = resultStatus === false || ['error', 'cancelled', 'failed', 'failure'].includes(str(call.status).toLowerCase());
        const resultOk = failed ? false : resultStatus ?? true;
        steps.push({ ...base, pos: `${pos}:r${k}`, type: 'tool.result', tool, ok: resultOk, writesConfirmed: !failed && (resultStatus === true || knownStatus), ...(output ? { output } : {}), ...(files.length ? { files } : {}) });
      }
    }
  }
  return finish(context, record.sessionId, drafts, diagnostics, { start: record.startTime, title: record.summary, parser: 'gemini-recording', ...(model ? { model } : {}) }, steps);
}

/** Hermes Agent state.db rows (sessions + messages), read by the host with a read-only connection. */
export function parseHermes(sessionRow: unknown, messages: unknown[], context: ParseContext): NativeParseResult {
  const diagnostics: string[] = [], session = obj(sessionRow), drafts: Draft[] = [], steps = new StepList();
  const toolsByCall = new Map<string, string>();
  const sessionId = session.id ?? session.session_id;
  if (!str(sessionId) || !Array.isArray(messages)) return { diagnostics: ['Unsupported Hermes conversation.'] };
  if (messages.length > MAX_MESSAGES) return { diagnostics: ['The Hermes conversation exceeds the import message limit.'] };
  for (const [index, raw] of messages.entries()) {
    const message = obj(raw);
    if (message.active === 0 || message.active === false || (message.session_id && message.session_id !== sessionId) || !['user', 'assistant', 'tool'].includes(str(message.role))) continue;
    let content = message.content;
    // Hermes marks structured content with this prefix; ordinary JSON-looking prose stays prose.
    if (typeof content === 'string' && content.startsWith('\u0000json:')) {
      try { content = JSON.parse(content.slice('\u0000json:'.length)); } catch { diagnostics.push('Malformed multimodal content was skipped.'); content = ''; }
    }
    const text = typeof content === 'string' ? content : partsText(content);
    drafts.push({ role: message.role as MessageRole, content: text, at: message.timestamp });
    let calls: unknown = message.tool_calls;
    if (typeof calls === 'string') { try { calls = JSON.parse(calls); } catch { diagnostics.push('Malformed tool metadata was skipped.'); calls = []; } }
    const pos = `H:${typeof message.id === 'number' || typeof message.id === 'string' ? String(message.id) : `i${index}`}`, at = stepTime(message.timestamp);
    const base = { ...(at ? { at } : {}) };
    const named = list(calls).map(obj).filter(call => str(obj(call.function).name || call.name));
    if (message.role === 'user') steps.push({ ...base, pos, type: 'prompt', text, ...files(promptAttachments(content)) });
    else if (message.role === 'assistant') steps.push({ ...base, pos, type: 'reply', text, ...(named.length ? {} : { final: true }) });
    else {
      const output = stepOutput(text);
      const callId = str(message.tool_call_id), tool = str(message.tool_name) || toolsByCall.get(callId) || '';
      const files = extractWrittenFiles(tool, undefined, content, str(session.cwd ?? session.git_repo_root ?? session.project_path) || context.projectPath);
      const status = statedSuccess(content), failed = status === false || explicitToolFailure(text), ok = failed ? false : status ?? true;
      steps.push({ ...base, pos, type: 'tool.result', ...(callId ? { callId } : {}), ...(tool ? { tool } : {}), ok, writesConfirmed: !failed && (status === true || files.length > 0), ...(output ? { output } : {}), ...(files.length ? { files } : {}) });
    }
    if (message.role === 'assistant') for (const [k, call] of named.entries()) {
      const fn = obj(call.function), name = str(fn.name || call.name);
      if (str(call.id)) toolsByCall.set(str(call.id), name);
      drafts.push({ role: 'tool', content: `Tool call ${safeLabel(name, 120)} (${safeLabel(call.id, 120)})\n${jsonData(fn.arguments ?? call.arguments)}`, at: message.timestamp });
      const input = fn.arguments ?? call.arguments, candidateFiles = extractWrittenFiles(name, input, undefined, str(session.git_repo_root ?? session.cwd ?? session.project_path) || context.projectPath);
      steps.push({ ...base, pos: `${pos}:c${k}`, type: 'tool.call', tool: name, ...(str(call.id) ? { callId: str(call.id) } : {}), ...toolHints(name, input), ...(candidateFiles.length ? { files: candidateFiles } : {}) });
    }
  }
  return finish(context, sessionId, drafts, diagnostics, { path: session.git_repo_root || session.cwd || session.project_path, title: session.title, start: session.started_at ?? session.created_at, parser: 'hermes-sqlite',
    ...(messages.length === 0 && context.sourceId === 'hermes' && context.importMode === 'linked' && context.allowEmptySession === true ? { empty: true } : {}) }, steps);
}

/** Extract the user's request text from Antigravity `<USER_REQUEST>…</USER_REQUEST>` wrappers. */
function antigravityUserText(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (match) return match[1]!.trim();
  return raw.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>/gi, '').trim();
}

/**
 * Files the user attached to an Antigravity prompt: `media: [{ mime_type, uri }]`, where `uri` is a local
 * file (`brain/<id>/.user_uploaded/…`). Images get their contents through `readMedia`; others are named only.
 */
function antigravityMedia(media: unknown, readMedia: ParseContext['readMedia']): StepAttachment[] {
  const out: StepAttachment[] = [];
  for (const raw of list(media)) {
    if (out.length >= MAX_STEP_ATTACHMENTS) break;
    const item = obj(raw), uri = str(item.uri ?? item.path), mimeType = str(item.mime_type ?? item.mimeType).toLowerCase();
    if (!uri) continue;
    const name = safeLabel(uri.split(/[\\/]/).pop() ?? '', 200) || `file-${out.length + 1}`;
    if (mimeType.startsWith('image/')) {
      let base64: string | undefined;
      try { base64 = readMedia?.(uri); } catch { base64 = undefined; }
      out.push(imageAttachment({ name, mimeType, ...(base64 ? { base64 } : {}) }, out.length));
    } else out.push({ name, kind: mimeType.startsWith('text/') ? 'text' : 'file', size: 0, ...(mimeType ? { mimeType } : {}) });
  }
  return out;
}

/** Extract model name from Antigravity `<USER_SETTINGS_CHANGE>` blocks when present. */
function antigravityModelFromSettings(raw: string): string | undefined {
  const match = /Model Selection:\s*(?:changed from .*? to |set to )([^\r\n<]+)/i.exec(raw);
  const name = match?.[1]?.trim();
  return name && !/^(?:none|auto)$/i.test(name) ? safeLabel(name, 120) : undefined;
}

/** Unwrap JSON-quoted strings in Antigravity tool call args (`"\"/path\""` -> `"/path"`). */
function unquoteArg(value: unknown): string {
  const text = str(value).trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try { const parsed = JSON.parse(text); if (typeof parsed === 'string') return parsed.trim(); } catch { /* keep raw */ }
  }
  return text;
}

/** Close an open fenced code block before an Antigravity compact-log `<truncated N bytes>` marker so following Markdown is not swallowed. */
function repairAntigravityTruncatedMarkdown(text: string): string {
  if (!text.includes('<truncated ')) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let openFence: string | undefined;
  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      if (!openFence) openFence = marker;
      else if (marker[0] === openFence[0] && marker.length >= openFence.length && /^ {0,3}(?:`{3,}|~{3,})\s*$/.test(line)) openFence = undefined;
    }
    if (openFence && /^<truncated \d+ bytes>$/.test(line.trim())) {
      out.push(openFence);
      openFence = undefined;
    }
    out.push(line);
  }
  return out.join('\n');
}

interface AntigravityRunningTask { fullId: string; shortId: string; callId: string; tool: string }

function shortAntigravityTaskId(taskId: string): string {
  const parts = taskId.trim().split('/').filter(Boolean);
  return parts.at(-1) ?? taskId.trim();
}

function findAntigravityTask(tasks: Map<string, AntigravityRunningTask>, taskId: string): AntigravityRunningTask | undefined {
  const trimmed = taskId.trim();
  const exact = tasks.get(trimmed);
  if (exact) return exact;
  const shortId = shortAntigravityTaskId(trimmed);
  for (const task of tasks.values()) {
    if (task.shortId === shortId) return task;
  }
  return undefined;
}

function parseAntigravitySystemMessages(rawContent: string): { sender?: string; body: string }[] {
  if (!/<SYSTEM_MESSAGE>/i.test(rawContent)) return [{ body: rawContent }];
  const blocks: { sender?: string; body: string }[] = [];
  const matcher = /<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/gi;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(rawContent)) !== null) {
    const inner = match[1] ?? '';
    const sender = /(?:^|\s)sender=([^\s]+)/i.exec(inner)?.[1]?.trim();
    const contentMatch = /(?:^|\s)content=([\s\S]*?)\s*$/i.exec(inner);
    blocks.push({ ...(sender ? { sender } : {}), body: unquoteArg(contentMatch ? contentMatch[1] : inner) });
  }
  return blocks;
}

/** Antigravity brain transcript JSONL (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`). */
export function parseAntigravity(text: string, context: ParseContext): NativeParseResult {
  const diagnostics: string[] = [], rows = records(text, diagnostics);
  if (!rows) return { diagnostics };
  const valid = rows.filter(row => typeof row.type === 'string' && (typeof row.step_index === 'number' || typeof row.source === 'string' || typeof row.created_at === 'string'));
  if (!valid.length) return { diagnostics: [...diagnostics, 'Unsupported Antigravity transcript: no step records were found.'] };
  const drafts: Draft[] = [], steps = new StepList();
  let model: string | undefined, projectPath = context.projectPath, startAt: unknown;
  let pendingCalls: { callId: string; tool: string }[] = [];
  const runningTasks = new Map<string, AntigravityRunningTask>();
  const settledTasks = new Set<string>();

  const settleTask = (taskId: string, finished: boolean, resultText: string, stepPos: string, rawAt: unknown, fallbackAt?: string) => {
    const task = findAntigravityTask(runningTasks, taskId);
    const shortId = task?.shortId ?? shortAntigravityTaskId(taskId);
    if (!task && (settledTasks.has(taskId.trim()) || settledTasks.has(shortId))) return;
    if (task) runningTasks.delete(task.fullId);
    for (const id of [task?.fullId, task?.shortId, taskId.trim(), shortId]) {
      if (id) settledTasks.add(id);
    }
    const callId = task?.callId ?? shortId;
    const tool = task?.tool ?? 'run_command';
    const status = statedSuccess(resultText);
    const failed = !finished || status === false || explicitToolFailure(resultText);
    const ok = failed ? false : status ?? true;
    const output = stepOutput(outputText(resultText) || resultText.trim());
    drafts.push({ role: 'tool', content: `Task result (${safeLabel(callId, 120)})\n${resultText.trim() || (finished ? 'finished' : 'canceled')}`, at: rawAt });
    steps.push({ pos: stepPos, ...(fallbackAt ? { at: fallbackAt } : {}), type: 'tool.result', callId, tool, ok, writesConfirmed: !failed, ...(output ? { output } : {}) });
  };

  for (const [index, row] of rows.entries()) {
    const stepIdx = typeof row.step_index === 'number' ? row.step_index : index;
    const pos = `A:${stepIdx}:${index}`, at = stepTime(row.created_at ?? row.timestamp);
    if (startAt === undefined && (row.created_at ?? row.timestamp)) startAt = row.created_at ?? row.timestamp;
    const base = { pos, ...(at ? { at } : {}) };
    const type = str(row.type);
    const rawContent = repairAntigravityTruncatedMarkdown(
      Array.isArray(row.content)
        ? row.content.map(item => str(item)).filter(Boolean).join('\n')
        : str(row.content),
    );
    const rowModel = safeLabel(str(row.model ?? row.modelName), 120);
    if (rowModel && !/^(?:none|auto)$/i.test(rowModel)) model = rowModel;

    if (type === 'USER_INPUT') {
      pendingCalls = [];
      const settingsModel = antigravityModelFromSettings(rawContent);
      if (settingsModel) model = settingsModel;
      const prompt = antigravityUserText(rawContent);
      const tagModel = /\[Model:\s*([^\]]+)\]/i.exec(prompt)?.[1]?.trim();
      if (tagModel && !/^(?:none|auto)$/i.test(tagModel)) model = safeLabel(tagModel, 120);
      if (isInjectedContext(prompt)) continue;
      const attached = antigravityMedia(row.media, context.readMedia);
      if (!prompt && !attached.length) continue;
      if (prompt) drafts.push({ role: 'user', content: prompt, at: row.created_at ?? row.timestamp });
      steps.push({ ...base, type: 'prompt', text: prompt, ...files(attached) });
    } else if (type === 'SYSTEM_MESSAGE') {
      const blocks = parseAntigravitySystemMessages(rawContent);
      for (const [mIdx, block] of blocks.entries()) {
        if (/Extalia Prompt/.test(block.body)) {
          if (block.body && !isInjectedContext(block.body)) {
            pendingCalls = [];
            const tagModel = /\[Model:\s*([^\]]+)\]/i.exec(block.body)?.[1]?.trim();
            if (tagModel && !/^(?:none|auto)$/i.test(tagModel)) model = safeLabel(tagModel, 120);
            drafts.push({ role: 'user', content: block.body, at: row.created_at ?? row.timestamp });
            steps.push({ ...base, ...(blocks.length > 1 ? { pos: `${pos}:m${mIdx}` } : {}), type: 'prompt', text: block.body });
          }
          continue;
        }
        const taskResult = /\bTask id ["']?([^\s"'`<>]+)["']? (finished|was cancell?ed|failed) with result:\s*([\s\S]*)/i.exec(block.body);
        if (taskResult) {
          settleTask(taskResult[1]!, taskResult[2]!.toLowerCase() === 'finished', taskResult[3] ?? '', `${pos}:m${mIdx}`, row.created_at ?? row.timestamp, at);
        } else if (/All your subagents and background tasks have been stopped/i.test(block.body)) {
          for (const [sIdx, running] of [...runningTasks.values()].entries()) {
            settleTask(running.fullId, false, 'Background tasks stopped.', `${pos}:m${mIdx}s${sIdx}`, row.created_at ?? row.timestamp, at);
          }
          runningTasks.clear();
        } else if (block.sender && /(?:^|\/)task-\d+$/i.test(block.sender) && findAntigravityTask(runningTasks, block.sender)) {
          settleTask(block.sender, true, block.body, `${pos}:m${mIdx}`, row.created_at ?? row.timestamp, at);
        }
      }
    } else if (type === 'PLANNER_RESPONSE') {
      pendingCalls = [];
      const calls = list(row.tool_calls).map(obj).filter(call => str(call.name));
      if (str(row.thinking).trim()) steps.push({ ...base, pos: `${pos}:t`, type: 'status', status: 'thinking' });
      if (rawContent.trim()) {
        drafts.push({ role: 'assistant', content: rawContent, at: row.created_at ?? row.timestamp });
        steps.push({ ...base, type: 'reply', text: rawContent, ...(calls.length || runningTasks.size ? {} : { final: true }), ...(model ? { model } : {}) });
      }
      for (const [k, call] of calls.entries()) {
        const rawTool = str(call.name).replace(/^default_api:/, '');
        let rawArgs = call.args ?? call.arguments;
        if (typeof rawArgs === 'string') {
          try { rawArgs = JSON.parse(rawArgs); } catch { /* keep string */ }
        }
        const args = obj(rawArgs), callId = str(call.id) || (k === 0 ? `step-${stepIdx}` : `step-${stepIdx}-${k + 1}`);
        if (!projectPath) {
          const cwd = unquoteArg(args.Cwd ?? args.cwd ?? args.DirectoryPath ?? args.SearchPath);
          if (/^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) projectPath = cwd;
          else {
            const fileTarget = unquoteArg(args.AbsolutePath ?? args.TargetFile ?? args.Path ?? args.file_path ?? args.filePath ?? args.path);
            const dirMatch = /^(\/projects\/[^/]+|\/Users\/[^/]+\/[^/]+)/.exec(fileTarget);
            if (dirMatch) projectPath = dirMatch[1]!;
          }
        }
        drafts.push({ role: 'tool', content: `Tool call ${safeLabel(rawTool, 120)} (${safeLabel(callId, 120)})\n${jsonData(args)}`, at: row.created_at ?? row.timestamp });
        const candidateFiles = extractWrittenFiles(rawTool, args, undefined, projectPath || context.projectPath);
        steps.push({ ...base, pos: `${pos}:c${k}`, type: 'tool.call', tool: rawTool, callId, ...toolHints(rawTool, args), ...(candidateFiles.length ? { files: candidateFiles } : {}) });
        pendingCalls.push({ callId, tool: rawTool });
      }
      if (row.status === 'ERROR') {
        const reason = stopReasonOf(rawContent, row.error);
        steps.push({ ...base, pos: `${pos}:err`, type: 'status', status: 'error', ...(reason ? { reason } : {}) });
      }
    } else if ((type === 'GENERIC' || type === 'TOOL_RESPONSE') && pendingCalls.length) {
      const items = Array.isArray(row.content) ? row.content.map(item => str(item)) : [rawContent];
      for (const [rIdx, itemText] of items.entries()) {
        const call = pendingCalls.shift();
        if (!call) break;
        const bgTaskMatch = /Tool is running as a background task with task id:\s*([^\s"'`<>]+)/i.exec(itemText);
        if ((bgTaskMatch || (row.status === 'RUNNING' && items.length === 1)) && call.tool !== 'schedule' && call.tool !== 'invoke_subagent') {
          const taskId = bgTaskMatch?.[1] || `pending:${call.callId}`;
          const shortId = shortAntigravityTaskId(taskId);
          settledTasks.delete(taskId);
          settledTasks.delete(shortId);
          runningTasks.set(taskId, { fullId: taskId, shortId, callId: call.callId, tool: call.tool });
          drafts.push({ role: 'tool', content: `Tool result (${safeLabel(call.callId, 120)})\n${itemText}`, at: row.created_at ?? row.timestamp });
          continue;
        }
        const status = statedSuccess(itemText), failed = row.status === 'ERROR' || status === false || explicitToolFailure(itemText), ok = failed ? false : status ?? true;
        drafts.push({ role: 'tool', content: `Tool result (${safeLabel(call.callId, 120)})\n${itemText}`, at: row.created_at ?? row.timestamp });
        const output = stepOutput(outputText(itemText));
        steps.push({ ...base, pos: `${pos}:r${rIdx}`, type: 'tool.result', callId: call.callId, tool: call.tool, ok, writesConfirmed: !failed, ...(output ? { output } : {}) });
        if (call.tool === 'manage_task') {
          const cancelMatch = /Task\s+["']?([^\s"'`<>]+)["']?\s+cancell?ed\b/i.exec(itemText);
          const canceled = cancelMatch?.[1] ? findAntigravityTask(runningTasks, cancelMatch[1]) : undefined;
          if (canceled) settleTask(canceled.fullId, false, `Canceled background task (${canceled.shortId}).`, `${pos}:bg${rIdx}`, row.created_at ?? row.timestamp, at);
        }
      }
    }
  }
  const sessionId = context.nativeSessionId || str(rows[0]?.conversation_id ?? rows[0]?.session_id) || 'antigravity-session';
  const runningTaskIds = [...new Set([...runningTasks.values()].map(task => task.shortId).filter(id => /^task-\d+$/.test(id)))];
  const runningTaskCallIds = [...new Set([...runningTasks.values()].map(task => task.callId).filter(Boolean))];
  return finish(context, sessionId, drafts, diagnostics, { path: projectPath, start: startAt, parser: 'antigravity-jsonl', ...(model ? { model } : {}), ...(runningTaskIds.length ? { runningTaskIds } : {}), ...(runningTaskCallIds.length ? { runningTaskCallIds } : {}) }, steps);
}

/** A child conversation spawned by Antigravity `swarm(action: 'add')` or `invoke_subagent`. */
export interface AntigravitySubagentSpawn {
  subagentId: string;
  label?: string;
  role?: string;
  model?: string;
  at?: string;
}

const ANTIGRAVITY_SUBAGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MAX_JSON_EXTRACT_BYTES = 512 * 1024;
const MAX_JSON_EXTRACT_VALUES = 64;
const MAX_JSON_EXTRACT_ATTEMPTS = 64;

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function cleanAntigravityModel(value: unknown): string | undefined {
  const cleaned = unquoteArg(value);
  return cleaned && !/^(?:none|auto)$/i.test(cleaned) ? safeLabel(cleaned, 120) || undefined : undefined;
}

function extractAntigravityArgs(rawArgs: unknown): RecordValue {
  if (typeof rawArgs === 'string') {
    try { return obj(JSON.parse(rawArgs)); } catch { return {}; }
  }
  return obj(rawArgs);
}

function argText(args: RecordValue, ...keys: string[]): string {
  for (const key of keys) {
    const value = unquoteArg(args[key]);
    if (value) return value;
  }
  return '';
}

/** Scan a bounded string for balanced JSON objects or arrays, tolerating leading `Created At:` / `Completed At:` lines. */
function scanJsonValuesFromText(rawText: string): unknown[] {
  const text = rawText.length > MAX_JSON_EXTRACT_BYTES ? rawText.slice(0, MAX_JSON_EXTRACT_BYTES) : rawText;
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return [parsed];
    } catch { /* fall through to balanced scan */ }
  }
  // Fast path: strip leading metadata lines (e.g. `Created At: ...`, `Completed At: ...`) before a JSON body.
  const firstJsonLine = text.search(/(?:^|\r?\n)[ \t]*[[{]/);
  if (firstJsonLine >= 0) {
    const startOffset = text[firstJsonLine] === '\r' || text[firstJsonLine] === '\n' ? firstJsonLine + 1 : firstJsonLine;
    const candidate = text.slice(startOffset).trim();
    if (candidate.startsWith('{') || candidate.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object') return [parsed];
      } catch { /* fall through to balanced scan */ }
    }
  }
  const results: unknown[] = [];
  let cursor = 0;
  let attempts = 0;
  while (cursor < text.length && results.length < MAX_JSON_EXTRACT_VALUES && attempts < MAX_JSON_EXTRACT_ATTEMPTS) {
    let start = -1;
    for (let i = cursor; i < text.length; i++) {
      if (text[i] === '{' || text[i] === '[') { start = i; break; }
    }
    if (start < 0) break;
    attempts++;
    const stack: string[] = [text[start] === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    let end = -1;
    let mismatch = false;
    for (let i = start + 1; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') {
        if (stack.at(-1) !== ch) { mismatch = true; break; }
        stack.pop();
        if (stack.length === 0) { end = i; break; }
      }
    }
    if (!mismatch && end > start) {
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        if (parsed && typeof parsed === 'object') {
          results.push(parsed);
          cursor = end + 1;
          continue;
        }
      } catch { /* not valid JSON; try next opening token */ }
    }
    cursor = start + 1;
  }
  return results;
}

/**
 * Safely extract parsed JSON objects/arrays from Antigravity tool responses, including strings
 * prefixed with `Created At:` / `Completed At:` lines and wrapped `{ output | content | result }` envelopes.
 */
export function extractAntigravityJsonValues(raw: unknown): unknown[] {
  const results: unknown[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 3 || value === null || value === undefined || results.length >= MAX_JSON_EXTRACT_VALUES) return;
    if (typeof value === 'string') {
      for (const parsed of scanJsonValuesFromText(value)) {
        if (results.length < MAX_JSON_EXTRACT_VALUES) results.push(parsed);
      }
      return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    results.push(value);
    if (Array.isArray(value)) {
      for (const item of value.slice(0, MAX_JSON_EXTRACT_VALUES)) {
        if (typeof item === 'string') visit(item, depth + 1);
      }
      return;
    }
    const record = value as RecordValue;
    for (const key of ['output', 'content', 'result', 'llmContent', 'returnDisplay', 'response']) {
      if (record[key] !== undefined && record[key] !== value) visit(record[key], depth + 1);
    }
  };
  visit(raw, 0);
  return results;
}

function collectTextFragments(raw: unknown, depth = 0, seen = new Set<object>()): string[] {
  if (depth > 3 || raw === null || raw === undefined) return [];
  if (typeof raw === 'string') return [raw];
  if (typeof raw !== 'object') return [];
  if (seen.has(raw)) return [];
  seen.add(raw);
  if (Array.isArray(raw)) return raw.slice(0, 64).flatMap(item => collectTextFragments(item, depth + 1, seen));
  const record = raw as RecordValue;
  const out: string[] = [];
  for (const key of ['output', 'content', 'result', 'llmContent', 'returnDisplay', 'response', 'message']) {
    if (record[key] !== undefined) out.push(...collectTextFragments(record[key], depth + 1, seen));
  }
  return out;
}

function isErrorEntry(item: RecordValue, outerStatus?: string): boolean {
  const status = str(item.status || outerStatus).trim().toLowerCase();
  if (status === 'error' || status === 'failed' || status === 'failure' || status === 'rejected') return true;
  return item.error !== undefined && item.error !== null && item.error !== false && item.error !== '';
}

/**
 * Extract spawned worker conversations from an Antigravity `swarm(action: 'add')` call + response.
 * Supports single objects and batch arrays (`workers`, `added`, `members`, `results`, `spawned`, or top-level arrays),
 * as well as leading `Created At:` / `Completed At:` response headers.
 */
export function extractAntigravitySwarmSpawns(rawArgs: unknown, response: unknown, parentSessionId?: string): AntigravitySubagentSpawn[] {
  const args = extractAntigravityArgs(rawArgs);
  const action = argText(args, 'action', 'Action').toLowerCase();
  if (action && action !== 'add') return [];

  const argsName = safeLabel(argText(args, 'name', 'Name'), 120);
  const argsModel = cleanAntigravityModel(argText(args, 'model', 'Model'));
  const spawns: AntigravitySubagentSpawn[] = [];
  const seen = new Set<string>();

  const candidates: Array<{ item: RecordValue; outerStatus: string; batchSize: number; index: number }> = [];
  for (const value of extractAntigravityJsonValues(response)) {
    if (Array.isArray(value)) {
      const items = value.map(obj).filter(item => Object.keys(item).length > 0);
      items.forEach((item, index) => candidates.push({ item, outerStatus: '', batchSize: items.length, index }));
      continue;
    }
    const record = obj(value);
    const outerStatus = str(record.status).trim().toLowerCase();
    let matchedBatch = false;
    for (const key of ['workers', 'added', 'members', 'results', 'spawned']) {
      if (Array.isArray(record[key])) {
        matchedBatch = true;
        const items = (record[key] as unknown[]).map(obj).filter(item => Object.keys(item).length > 0);
        items.forEach((item, index) => candidates.push({ item, outerStatus, batchSize: items.length, index }));
      }
    }
    if (!matchedBatch && (typeof record.conversation_id === 'string' || typeof record.conversationId === 'string')) {
      candidates.push({ item: record, outerStatus, batchSize: 1, index: 0 });
    }
  }

  for (const { item, outerStatus, batchSize, index } of candidates) {
    if (spawns.length >= 100) break;
    if (isErrorEntry(item, outerStatus)) continue;
    const itemStatus = str(item.status || outerStatus).trim().toLowerCase();
    // Without PreToolUse args we require an explicit `added` status so `swarm(action: 'status')` never fabricates spawns.
    if (!action && itemStatus !== 'added') continue;
    const childId = firstText(item.conversation_id, item.conversationId);
    if (!childId || !ANTIGRAVITY_SUBAGENT_ID.test(childId) || childId === parentSessionId || seen.has(childId)) continue;
    seen.add(childId);
    const fallbackName = argsName ? (batchSize > 1 ? `${argsName}-${index + 1}` : argsName) : '';
    const workerName = safeLabel(firstText(item.name, item.worker_name, item.workerName, item.member, fallbackName), 120);
    const model = cleanAntigravityModel(firstText(item.model_display_name, item.modelDisplayName, item.model)) ?? argsModel;
    spawns.push({
      subagentId: childId,
      ...(workerName ? { label: workerName, role: workerName } : {}),
      ...(model ? { model } : {}),
    });
  }
  return spawns;
}

/**
 * Extract spawned subagent conversations from an Antigravity `invoke_subagent` call + response.
 * Supports JSON payloads (with or without `Created At:` / `Completed At:` headers) and plain-text `conversationId: <id>` responses.
 */
export function extractAntigravityInvokeSpawns(rawArgs: unknown, response: unknown, parentSessionId?: string): AntigravitySubagentSpawn[] {
  const args = extractAntigravityArgs(rawArgs);
  const argsRole = safeLabel(argText(args, 'Role', 'role'), 120);
  const argsType = safeLabel(argText(args, 'TypeName', 'typeName', 'type_name'), 120);
  const argsModel = cleanAntigravityModel(argText(args, 'Model', 'model'));
  const argSubagents = Array.isArray(args.Subagents) ? args.Subagents.map(obj) : [];

  const spawns: AntigravitySubagentSpawn[] = [];
  const seen = new Set<string>();

  const candidates: Array<{ item: RecordValue; outerStatus: string; index: number }> = [];
  for (const value of extractAntigravityJsonValues(response)) {
    if (Array.isArray(value)) {
      value.map(obj).filter(item => Object.keys(item).length > 0).forEach((item, index) => candidates.push({ item, outerStatus: '', index }));
      continue;
    }
    const record = obj(value);
    const outerStatus = str(record.status).trim().toLowerCase();
    let matchedBatch = false;
    for (const key of ['subagents', 'Subagents', 'workers', 'results']) {
      if (Array.isArray(record[key])) {
        matchedBatch = true;
        (record[key] as unknown[]).map(obj).filter(item => Object.keys(item).length > 0).forEach((item, index) => candidates.push({ item, outerStatus, index }));
      }
    }
    if (!matchedBatch && (typeof record.conversationId === 'string' || typeof record.conversation_id === 'string')) {
      candidates.push({ item: record, outerStatus, index: 0 });
    }
  }

  for (const { item, outerStatus, index } of candidates) {
    if (spawns.length >= 100) break;
    if (isErrorEntry(item, outerStatus)) continue;
    const childId = firstText(item.conversationId, item.conversation_id);
    if (!childId || !ANTIGRAVITY_SUBAGENT_ID.test(childId) || childId === parentSessionId || seen.has(childId)) continue;
    seen.add(childId);
    const argSub = argSubagents[index] ?? {};
    const effectiveRole = argsRole || safeLabel(argText(argSub, 'Role', 'role'), 120) || safeLabel(firstText(item.Role, item.role, item.label, item.name), 120);
    const effectiveType = argsType || safeLabel(argText(argSub, 'TypeName', 'typeName', 'type_name'), 120) || safeLabel(firstText(item.TypeName, item.typeName, item.type_name), 120);
    const label = effectiveRole || effectiveType || undefined;
    const role = effectiveType || effectiveRole || undefined;
    const model = cleanAntigravityModel(firstText(item.model_display_name, item.modelDisplayName, item.model))
      ?? cleanAntigravityModel(argText(argSub, 'Model', 'model'))
      ?? argsModel;
    spawns.push({
      subagentId: childId,
      ...(label ? { label } : {}),
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
    });
  }

  if (spawns.length === 0) {
    const fragments = collectTextFragments(response);
    const pattern = /(?<![A-Za-z0-9_-])(?:conversation_id|conversationId|conversation\s+id)\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9._:-]{0,159})["']?/gi;
    for (const fragment of fragments) {
      if (explicitToolFailure(fragment)) continue;
      let match: RegExpExecArray | null;
      pattern.lastIndex = 0;
      while ((match = pattern.exec(fragment)) !== null && spawns.length < 100) {
        const childId = match[1]?.trim() ?? '';
        if (!childId || !ANTIGRAVITY_SUBAGENT_ID.test(childId) || childId === parentSessionId || seen.has(childId)) continue;
        seen.add(childId);
        const label = argsRole || argsType || undefined;
        const role = argsType || argsRole || undefined;
        spawns.push({
          subagentId: childId,
          ...(label ? { label } : {}),
          ...(role ? { role } : {}),
          ...(argsModel ? { model: argsModel } : {}),
        });
      }
    }
  }
  return spawns;
}

/**
 * Scan an Antigravity JSONL transcript for `swarm(action: 'add')` and `invoke_subagent`
 * tool calls paired with their following `GENERIC`/`TOOL_RESPONSE` rows.
 */
export function extractAntigravityTranscriptSpawns(text: string, parentSessionId?: string): AntigravitySubagentSpawn[] {
  const spawnsById = new Map<string, AntigravitySubagentSpawn>();
  const lines = text.split(/\r?\n/);
  let pendingCalls: Array<{ tool: string; args: unknown; at?: string }> = [];
  let processed = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    if (++processed > MAX_RECORDS) break;
    let row: RecordValue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      row = parsed as RecordValue;
    } catch { continue; }
    const type = str(row.type);
    const rowAt = stepTime(row.created_at ?? row.timestamp);

    if (type === 'USER_INPUT') {
      pendingCalls = [];
    } else if (type === 'SYSTEM_MESSAGE') {
      const rawContent = Array.isArray(row.content) ? row.content.map(item => str(item)).join('\n') : str(row.content);
      if (/Extalia Prompt/.test(rawContent)) pendingCalls = [];
    } else if (type === 'PLANNER_RESPONSE') {
      pendingCalls = [];
      for (const call of list(row.tool_calls).map(obj)) {
        const rawTool = str(call.name).replace(/^default_api:/, '');
        if (!rawTool) continue;
        pendingCalls.push({ tool: rawTool, args: call.args ?? call.arguments, ...(rowAt ? { at: rowAt } : {}) });
      }
    } else if ((type === 'GENERIC' || type === 'TOOL_RESPONSE') && pendingCalls.length > 0) {
      const items = Array.isArray(row.content) ? row.content.map(item => str(item)) : [str(row.content)];
      for (const itemText of items) {
        const call = pendingCalls.shift();
        if (!call) break;
        if (row.status === 'ERROR') continue;
        const extracted = call.tool === 'swarm'
          ? extractAntigravitySwarmSpawns(call.args, itemText, parentSessionId)
          : call.tool === 'invoke_subagent'
            ? extractAntigravityInvokeSpawns(call.args, itemText, parentSessionId)
            : [];
        for (const spawn of extracted) {
          const existing = spawnsById.get(spawn.subagentId);
          const at = existing?.at ?? rowAt ?? call.at;
          spawnsById.set(spawn.subagentId, {
            subagentId: spawn.subagentId,
            ...((existing?.label ?? spawn.label) ? { label: existing?.label ?? spawn.label } : {}),
            ...((existing?.role ?? spawn.role) ? { role: existing?.role ?? spawn.role } : {}),
            ...((existing?.model ?? spawn.model) ? { model: existing?.model ?? spawn.model } : {}),
            ...(at ? { at } : {}),
          });
        }
      }
    }
  }
  return [...spawnsById.values()];
}

