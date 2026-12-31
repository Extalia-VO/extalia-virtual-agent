import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { claudeMessageId } from './observedClaudeQueueOwner.js';

const TAIL_BYTES = 512 * 1024;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function sameVersion(a: BigIntStats, b: BigIntStats) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function stamp(file: string) {
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || realpathSync.native(file) !== file) throw new Error('Transcript path is not a canonical regular file.');
  return info;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function humanPrompt(row: Record<string, unknown>, threadId: string, project: string, text: string) {
  const message = record(row.message);
  const content = message?.content;
  const origin = record(row.origin);
  if (row.type !== 'user' || message?.role !== 'user' || row.sessionId !== threadId || row.cwd !== project
    || row.isMeta || row.isCompactSummary || row.isSidechain || row.agentId != null || row.parent_tool_use_id != null || row.toolUseResult != null
    || (row.origin === undefined ? row.userType !== 'external' : origin?.kind !== 'human')
    || (row.userType !== undefined && row.userType !== 'external')) return false;
  if (typeof content === 'string') return content === text;
  if (!Array.isArray(content) || content.length !== 1) return false;
  const block = record(content[0]);
  return block?.type === 'text' && block.text === text;
}

/** Read only a stable, authorized recent journal window. Return no transcript content. */
export function readClaudeTeamEvidence(file: string, threadId: string, messageId: string, text: string,
  authorizeProject: () => string | undefined): boolean {
  if (!path.isAbsolute(file) || !claudeMessageId(threadId) || !claudeMessageId(messageId)
    || typeof text !== 'string' || !text.trim() || text.length > 8000 || Buffer.byteLength(text) > 16 * 1024) return false;
  let fd: number | undefined;
  try {
    const before = stamp(file);
    const project = authorizeProject();
    if (!project || !path.isAbsolute(project) || before.size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
    fd = openSync(file, READ_FLAGS);
    if (!sameVersion(before, fstatSync(fd, { bigint: true })) || !sameVersion(before, stamp(file))) return false;

    const size = Number(before.size);
    const bytes = Buffer.allocUnsafe(Math.min(size, TAIL_BYTES));
    const offset = size - bytes.length;
    if (!bytes.length || readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length || bytes.at(-1) !== 10) return false;
    const start = offset ? bytes.indexOf(10) + 1 : 0;
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start)).split('\n');
    let matched = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      const row = record(JSON.parse(line));
      if (!row) return false;
      if (row.uuid !== messageId) continue;
      if (matched || !humanPrompt(row, threadId, project, text)) return false;
      matched = true;
    }
    return matched && sameVersion(before, fstatSync(fd, { bigint: true })) && sameVersion(before, stamp(file));
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}
