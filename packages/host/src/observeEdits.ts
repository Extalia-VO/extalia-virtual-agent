import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Workspace } from '@extalia/core';
import type { TeamEditReceipt } from '@extalia/platform';
import { errorCode, isNotFound } from './jsonStore.js';
import { ensurePrivateDirectory, PRIVATE_FILE_MODE } from './paths.js';
import { createWorkspaceAccess } from './workspaceAccess.js';
import { isWithin, realTarget, resolveInside, WorkspacePathError } from './workspaceFs.js';

export interface EditContext {
  workspaceId: string;
  workspaces: readonly Workspace[];
  dataRoot: string;
  stateDirectory: string;
  runId: string;
  guard: () => void;
}

const MAX_FILES = 6;
const MAX_TOTAL_BYTES = 48 * 1024;
const MAX_BACKUP_BYTES = 384 * 1024;
const BACKUP_DIR_NAME = 'observe-team-backups';
const RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface BackupEntry extends TeamEditReceipt { content: string | null; mode: number | null; }
interface BackupRecord { version: 1; runId: string; workspaceId: string; workspaceRoot: string; entries: BackupEntry[]; }
interface CurrentFile { content: string; buf: Buffer; mode: number; }
interface ApplyStep extends TeamEditReceipt {
  absolute: string; beforeBuf: Buffer | null; beforeContent: string | null; beforeMode: number | null; afterBuf: Buffer;
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const pathKey = (value: string) => (process.platform === 'linux' ? value : value.toLowerCase());
const tmpPath = (target: string) => `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
function fail(message: string): never { throw new WorkspacePathError(message); }

function decodeUtf8(buf: Buffer): string {
  if (buf.includes(0)) fail('Binary files are not permitted.');
  try { return utf8.decode(buf); } catch { fail('Only valid UTF-8 text files are permitted.'); }
}

function checkRelativePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 260 || raw !== raw.trim()) fail('Path must be a non-empty relative path.');
  if (/[\p{Cc}:\\]/u.test(raw) || /^[a-zA-Z]:/.test(raw) || path.isAbsolute(raw)) fail(`"${raw}" must be a safe relative path.`);
  if (raw.split('/').some(part => !part || part.startsWith('.') || /[ .]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))) fail(`"${raw}" must not contain traversal or hidden segments.`);
  return raw;
}

function checkCount(length: number): void {
  if (length < 1 || length > MAX_FILES) fail(`Team edits require between 1 and ${MAX_FILES} files.`);
}

function checkAbsolute(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !path.isAbsolute(value)) fail(`${label} must be an absolute local path.`);
  return path.resolve(value);
}

function checkText(content: unknown, filePath: string): Buffer {
  if (typeof content !== 'string') fail(`Edit content for "${filePath}" must be text.`);
  if (content.includes('\0')) fail(`Binary content is not permitted for "${filePath}".`);
  return Buffer.from(content, 'utf8');
}

async function checkParentChain(primary: string, rel: string): Promise<void> {
  let current = primary;
  for (const part of rel.split('/').slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(err => (isNotFound(err) ? fail(`Parent directory for "${rel}" does not exist.`) : Promise.reject(err)));
    if (info.isSymbolicLink() || !info.isDirectory()) fail(`Parent directory for "${rel}" must be a real directory.`);
  }
  if (await realpath(current) !== current) fail(`Parent directory for "${rel}" resolves through a symbolic link.`);
}

async function readRegularUtf8(absolute: string, maxBytes: number): Promise<CurrentFile | null> {
  const info = await lstat(absolute).catch(err => (isNotFound(err) ? null : Promise.reject(err)));
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) fail('Only regular non-hard-linked files are permitted.');
  if (info.size > maxBytes) fail('Files exceed the 48 KiB team edit limit.');
  const handle = await open(absolute, constants.O_RDONLY | NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink > 1) fail('Only regular non-hard-linked files are permitted.');
    if (opened.size > maxBytes) fail('Files exceed the 48 KiB team edit limit.');
    const buf = await handle.readFile();
    if (buf.byteLength > maxBytes) fail('Files exceed the 48 KiB team edit limit.');
    return { content: decodeUtf8(buf), buf, mode: opened.mode & 0o777 };
  } finally { await handle.close(); }
}

async function writeExclusive(file: string, data: Buffer | string, mode: number, strictMode: boolean): Promise<void> {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode);
  let ok = false;
  try {
    await handle.writeFile(data);
    if (strictMode && process.platform !== 'win32') await handle.chmod(mode);
    await handle.sync();
    ok = true;
  } finally {
    await handle.close();
    if (!ok) await rm(file, { force: true }).catch(() => {});
  }
}

async function atomicReplace(target: string, data: Buffer | string, mode: number, verify?: () => Promise<void>): Promise<void> {
  const tmp = tmpPath(target);
  await writeExclusive(tmp, data, mode, true);
  try { await verify?.(); await rename(tmp, target); } catch (error) { await rm(tmp, { force: true }).catch(() => {}); throw error; }
}

async function atomicCreate(target: string, data: Buffer | string, mode: number, strictMode: boolean, verify?: () => Promise<void>): Promise<void> {
  const tmp = tmpPath(target);
  await writeExclusive(tmp, data, mode, strictMode);
  try {
    await verify?.();
    await link(tmp, target).catch(async error => {
      const code = errorCode(error);
      if (code !== 'EPERM' && code !== 'EXDEV' && code !== 'ENOTSUP' && code !== 'ENOSYS') throw error;
      await writeExclusive(target, data, mode, strictMode);
    });
  } finally { await rm(tmp, { force: true }).catch(() => {}); }
}

async function createScope(ctx: EditContext) {
  if (!ctx || typeof ctx !== 'object' || typeof ctx.guard !== 'function') fail('Invalid edit context.');
  const dataRoot = checkAbsolute(ctx.dataRoot, 'dataRoot');
  const stateDirectory = checkAbsolute(ctx.stateDirectory, 'stateDirectory');
  if (typeof ctx.runId !== 'string' || !RUN_ID_RE.test(ctx.runId)) fail('Invalid team edit run identifier.');
  const matching = ctx.workspaces.filter(w => w.id === ctx.workspaceId);
  const projectLocation = matching.length === 1 ? matching[0]?.projectLocation : undefined;
  if (!projectLocation?.trim() || !path.isAbsolute(projectLocation) || projectLocation.includes('\0')) fail('The primary workspace folder is not available.');

  const protectedLexical = [dataRoot, stateDirectory];
  const existingProtected: string[] = [];
  const protectedCanonical: string[] = [];
  for (const lexical of protectedLexical) {
    try {
      protectedCanonical.push(await realpath(lexical));
      if (!existingProtected.includes(lexical)) existingProtected.push(lexical);
    } catch (error) {
      if (!isNotFound(error)) fail('A protected host folder is not available.');
      protectedCanonical.push(await realTarget(lexical, 'protected folder'));
    }
  }
  const access = await createWorkspaceAccess({ workspaceId: ctx.workspaceId, workspaces: ctx.workspaces, protectedRoots: existingProtected });
  const primary = await realpath(path.resolve(projectLocation));
  const primaryFolder = access.folders().find(f => f.workspaceId === ctx.workspaceId && f.primary && f.access === 'read-write');
  if (!primaryFolder || primaryFolder.path !== primary) fail('Primary workspace write access is not available.');
  if (isWithin(primary, protectedCanonical[1]!) || isWithin(primary, stateDirectory)) fail('State directory must not be inside the workspace.');

  const resolveFile = async (rawPath: string) => {
    const rel = checkRelativePath(rawPath);
    const viaAccess = await access.resolve(rel, 'write');
    const viaInside = await resolveInside(primary, rel, 'write');
    if (viaAccess.relative !== rel || viaInside.relative !== rel || viaAccess.absolute !== viaInside.absolute) fail(`"${rel}" must stay directly inside the primary workspace.`);
    if (protectedCanonical.some((p, i) => isWithin(p, viaAccess.absolute) || isWithin(protectedLexical[i]!, viaAccess.absolute))) fail(`"${rel}" is inside protected host data.`);
    await checkParentChain(primary, rel);
    const expected = path.join(primary, ...rel.split('/'));
    if (viaAccess.absolute !== expected) fail(`"${rel}" must not resolve through symbolic links.`);
    return { path: rel, absolute: expected };
  };
  return { primary, stateDirectory, runId: ctx.runId, resolveFile };
}

async function resolveBackupFile(stateDirectory: string, runId: string, createDir: boolean): Promise<string> {
  const backupDir = path.join(stateDirectory, BACKUP_DIR_NAME);
  for (const dir of [stateDirectory, backupDir]) {
    const existing = await lstat(dir).catch(err => (isNotFound(err) ? null : Promise.reject(err)));
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) fail('Backup directory is invalid.');
  }
  if (createDir) await ensurePrivateDirectory(backupDir);
  for (const dir of [stateDirectory, backupDir]) {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) fail('Backup directory is invalid.');
  }
  const realDir = await realpath(backupDir);
  const file = path.join(realDir, `${runId}.json`);
  if (!isWithin(realDir, file) || path.dirname(file) !== realDir) fail('Invalid backup path.');
  return file;
}

export async function readTeamFiles(ctx: EditContext, paths: string[]): Promise<Array<{ path: string; content: string | null }>> {
  if (!Array.isArray(paths)) fail('File paths must be an array.');
  checkCount(paths.length);
  const scope = await createScope(ctx);
  ctx.guard();
  const seen = new Set<string>();
  const results: Array<{ path: string; content: string | null }> = [];
  let totalBytes = 0;
  for (const raw of paths) {
    const resolved = await scope.resolveFile(raw);
    const key = pathKey(resolved.absolute);
    if (seen.has(key)) fail(`Duplicate file path "${resolved.path}".`);
    seen.add(key);
    const current = await readRegularUtf8(resolved.absolute, MAX_TOTAL_BYTES - totalBytes);
    if (current) totalBytes += current.buf.byteLength;
    results.push({ path: resolved.path, content: current ? current.content : null });
  }
  ctx.guard();
  return results;
}

export async function applyTeamFiles(
  ctx: EditContext,
  original: Array<{ path: string; content: string | null }>,
  edits: Array<{ path: string; content: string }>,
): Promise<TeamEditReceipt[]> {
  if (!Array.isArray(original) || !Array.isArray(edits)) fail('Original files and edits must be arrays.');
  checkCount(original.length);
  checkCount(edits.length);
  const scope = await createScope(ctx);

  const baseline = new Map<string, string | null>();
  const baselineKeys = new Set<string>();
  let originalBytes = 0;
  for (const item of original) {
    const rel = checkRelativePath(item?.path);
    if (baselineKeys.has(pathKey(rel))) fail(`Duplicate approved path "${rel}".`);
    baselineKeys.add(pathKey(rel));
    if (item.content !== null && (originalBytes += checkText(item.content, rel).byteLength) > MAX_TOTAL_BYTES) fail('Approved files exceed the 48 KiB limit.');
    baseline.set(rel, item.content);
  }

  const editSeen = new Set<string>();
  let editBytes = 0, currentBytes = 0;
  const plan: ApplyStep[] = [];
  for (const item of edits) {
    const rel = checkRelativePath(item?.path);
    if (!baseline.has(rel)) fail(`"${rel}" is not in the approved edit set.`);
    const resolved = await scope.resolveFile(rel);
    if (editSeen.has(pathKey(resolved.absolute))) fail(`Duplicate edit path "${rel}".`);
    editSeen.add(pathKey(resolved.absolute));
    const afterBuf = checkText(item.content, rel);
    if ((editBytes += afterBuf.byteLength) > MAX_TOTAL_BYTES) fail('Edits exceed the 48 KiB limit.');
    const expected = baseline.get(rel)!;
    const current = await readRegularUtf8(resolved.absolute, MAX_TOTAL_BYTES - currentBytes);
    if (expected === null) {
      if (current !== null) fail(`"${rel}" already exists and will not be overwritten.`);
      plan.push({ ...resolved, created: true, beforeBuf: null, beforeContent: null, beforeHash: null, beforeMode: null, afterBuf, afterHash: sha256(afterBuf) });
    } else {
      if (!current || current.content !== expected) fail(`"${rel}" changed concurrently; refusing to overwrite.`);
      currentBytes += current.buf.byteLength;
      plan.push({ ...resolved, created: false, beforeBuf: current.buf, beforeContent: current.content, beforeHash: sha256(current.buf), beforeMode: current.mode, afterBuf, afterHash: sha256(afterBuf) });
    }
  }

  const backup: BackupRecord = {
    version: 1, runId: scope.runId, workspaceId: ctx.workspaceId, workspaceRoot: scope.primary,
    entries: plan.map(s => ({ path: s.path, created: s.created, beforeHash: s.beforeHash, afterHash: s.afterHash, content: s.beforeContent, mode: s.beforeMode })),
  };
  ctx.guard();
  const backupFile = await resolveBackupFile(scope.stateDirectory, scope.runId, true);
  await atomicCreate(backupFile, JSON.stringify(backup), PRIVATE_FILE_MODE, true);
  const applied: ApplyStep[] = [];
  let incomplete = false;
  try {
    ctx.guard();
    for (const step of plan) {
      ctx.guard();
      const verify = async () => {
        const resolved = await scope.resolveFile(step.path);
        const now = await readRegularUtf8(resolved.absolute, MAX_TOTAL_BYTES);
        if (resolved.absolute !== step.absolute || (now ? sha256(now.buf) : null) !== step.beforeHash)
          fail('File changed during review.');
        ctx.guard();
      };
      if (step.created) await atomicCreate(step.absolute, step.afterBuf, PRIVATE_FILE_MODE, false, verify);
      else await atomicReplace(step.absolute, step.afterBuf, step.beforeMode!, verify);
      applied.push(step);
    }
    ctx.guard();
  } catch (error) {
    for (const step of applied.reverse()) {
      try {
        const resolved = await scope.resolveFile(step.path);
        const now = await readRegularUtf8(resolved.absolute, MAX_TOTAL_BYTES);
        if (resolved.absolute !== step.absolute || !now || sha256(now.buf) !== step.afterHash) {
          incomplete = true;
          continue;
        }
        if (step.created) await unlink(step.absolute);
        else await atomicReplace(step.absolute, step.beforeBuf!, step.beforeMode!);
      } catch { incomplete = true; }
    }
    if (!incomplete) await rm(backupFile, { force: true }).catch(() => {});
    throw error;
  }
  return plan.map(({ path: p, created, beforeHash, afterHash }) => ({ path: p, created, beforeHash, afterHash }));
}

export async function undoTeamFiles(ctx: EditContext, changes: TeamEditReceipt[]): Promise<void> {
  if (!Array.isArray(changes)) fail('Edit receipts must be an array.');
  checkCount(changes.length);
  const scope = await createScope(ctx);
  const backupFile = await resolveBackupFile(scope.stateDirectory, scope.runId, false).catch(() => fail('Edit backup is not available.'));
  const rawBackup = await readRegularUtf8(backupFile, MAX_BACKUP_BYTES);
  if (!rawBackup) fail('Edit backup is not available.');
  let record: BackupRecord;
  try { record = JSON.parse(rawBackup.content) as BackupRecord; } catch { fail('Edit backup is corrupt.'); }
  if (!record || typeof record !== 'object' || record.version !== 1 || record.runId !== scope.runId || record.workspaceId !== ctx.workspaceId
    || record.workspaceRoot !== scope.primary || !Array.isArray(record.entries) || record.entries.length !== changes.length) fail('Edit backup does not match this run.');

  const entryMap = new Map<string, BackupEntry>();
  let backupBytes = 0;
  for (const entry of record.entries) {
    const rel = checkRelativePath(entry?.path);
    if (entryMap.has(rel) || typeof entry.created !== 'boolean' || !SHA256_RE.test(entry.afterHash)) fail('Edit backup entry is invalid.');
    if (entry.created) {
      if (entry.beforeHash !== null || entry.content !== null || entry.mode !== null) fail('Edit backup entry for created file is invalid.');
    } else {
      if (typeof entry.content !== 'string' || entry.content.includes('\0') || typeof entry.beforeHash !== 'string'
        || !SHA256_RE.test(entry.beforeHash) || typeof entry.mode !== 'number' || !Number.isInteger(entry.mode) || (entry.mode & ~0o777) !== 0) fail('Edit backup entry for modified file is invalid.');
      const buf = Buffer.from(entry.content, 'utf8');
      if ((backupBytes += buf.byteLength) > MAX_TOTAL_BYTES || sha256(buf) !== entry.beforeHash) fail('Edit backup content failed integrity verification.');
    }
    entryMap.set(rel, entry);
  }

  const seen = new Set<string>();
  const plan: Array<{ absolute: string; entry: BackupEntry; currentBuf: Buffer; currentMode: number }> = [];
  let currentBytes = 0;
  for (const change of changes) {
    const rel = checkRelativePath(change?.path);
    const resolved = await scope.resolveFile(rel);
    if (seen.has(pathKey(resolved.absolute))) fail(`Duplicate receipt path "${rel}".`);
    seen.add(pathKey(resolved.absolute));
    const entry = entryMap.get(rel);
    if (!entry || entry.created !== change.created || entry.beforeHash !== change.beforeHash || entry.afterHash !== change.afterHash) fail(`Receipt for "${rel}" does not match backup.`);
    const current = await readRegularUtf8(resolved.absolute, MAX_TOTAL_BYTES - currentBytes);
    if (!current || sha256(current.buf) !== change.afterHash) fail(`"${rel}" changed after edit; refusing to undo.`);
    currentBytes += current.buf.byteLength;
    plan.push({ absolute: resolved.absolute, entry, currentBuf: current.buf, currentMode: current.mode });
  }

  ctx.guard();
  const undone: typeof plan = [];
  try {
    for (const step of plan) {
      const verify = async () => {
        const resolved = await scope.resolveFile(step.entry.path);
        const now = await readRegularUtf8(resolved.absolute, MAX_TOTAL_BYTES);
        if (resolved.absolute !== step.absolute || !now || sha256(now.buf) !== step.entry.afterHash)
          fail('File changed during undo.');
        ctx.guard();
      };
      if (step.entry.created) { await verify(); await unlink(step.absolute); }
      else await atomicReplace(step.absolute, Buffer.from(step.entry.content!, 'utf8'), step.entry.mode!, verify);
      undone.push(step);
    }
  } catch (error) {
    for (const step of undone.reverse()) {
      const resolved = await scope.resolveFile(step.entry.path).catch(() => null);
      if (!resolved || resolved.absolute !== step.absolute) continue;
      const now = await readRegularUtf8(resolved.absolute, MAX_TOTAL_BYTES).catch(() => undefined);
      if (now === undefined || (now ? sha256(now.buf) : null) !== step.entry.beforeHash) continue;
      await (step.entry.created ? atomicCreate(step.absolute, step.currentBuf, step.currentMode, true) : atomicReplace(step.absolute, step.currentBuf, step.currentMode)).catch(() => {});
    }
    throw error;
  }
  await rm(backupFile, { force: true }).catch(() => {});
}
