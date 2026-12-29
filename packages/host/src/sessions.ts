import { randomBytes } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentTeam, MemberGender, SessionOperatingProfile } from '@extalia/core';
import type { SessionContextUsage, SessionOptions, SessionWorkspaceFileScope } from '@extalia/platform';
import { parseEventLines, type ExtaliaEvent } from '@extalia/protocol';
import { appendLine, CorruptFileError, isNotFound, readJson, writeJsonAtomic } from './jsonStore.js';
import { PRIVATE_FILE_MODE } from './paths.js';

export interface SessionRecord {
  /** Set only at creation by the host-owned Discord connector. */
  discordOrigin?: boolean;
  telegramOrigin?: boolean;
  operatingProfile?: SessionOperatingProfile;
  id: string;
  /** Owning workspace id, or `null` for an unassigned Extalia Native session. */
  workspaceId: string | null;
  /** Client UUID and normalized digest recorded at creation for idempotent retries. */
  createRequestId?: string;
  createFingerprint?: string;
  /** Latest accepted prompt UUID and digest for idempotent retry deduplication. */
  lastAcceptedRequestId?: string;
  lastAcceptedRequestFingerprint?: string;
  /** Active registered working folder override; history roots are recorded separately. */
  projectLocation?: string;
  connectionId: string;
  title: string;
  createdAt: string;
  lastActiveAt: string;
  /** Set when the session continues a conversation from another agent or the library. */
  continuedFrom?: { sourceId: string; title: string };
  /** Set for Hermes Agent sessions (then `connectionId` is empty); `sessionId` is Hermes' own, for resuming. */
  runtime?: { id: 'hermes'; profile: string; sessionId?: string };
  /** Model and effort override for the session's turns (validated by the service; invalid stored fields are ignored on use). */
  options?: SessionOptions;
  /** Subagent team of an Extalia Native session (validated by the service; an invalid stored team is ignored on use). */
  team?: AgentTeam;
  /** The lead agent's full name, unique in the Office; assigned at creation (older sessions on first load) and kept. */
  agentName?: string;
  agentGender?: MemberGender;
  /** The lead's context in use after its latest turn (v0.0.48); an invalid stored record is ignored on read. */
  context?: SessionContextUsage;
  /** The host has prepared reviewed handover context; unrelated sessions do not load the continuity archive. */
  continuity?: boolean;
  /** Host-owned snapshot of workspace folder/cross-access grants used by model history. */
  workspaceBoundary?: string;
  /** Explicit user review allowing this conversation's context under these exact grants. */
  reviewedContextBoundary?: string;
  workspaceFileScopes?: SessionWorkspaceFileScope[];
  /** Project root of the most recent history segment, before a folder setting changes. */
  workspaceFileRoot?: string;
}

export type SessionPatch = Partial<Omit<SessionRecord, 'id'>>;

export interface SessionUpdateOptions {
  /** Compare the persisted team inside the update transaction; an absent team is a valid expectation. */
  expectedTeam?: AgentTeam;
  /** Move admission compares the complete reviewed record atomically. */
  expectedRecord?: SessionRecord;
  /** Reject configuration saves validated before a concurrent workspace move. */
  expectedWorkspaceId?: string | null;
}

export class SessionTeamConflictError extends Error {
  constructor() {
    super('Team settings changed. Keep the newer user settings and retry after this turn.');
    this.name = 'SessionTeamConflictError';
  }
}

function checkExpectedTeam(record: SessionRecord, options: SessionUpdateOptions | undefined): void {
  if (options?.expectedRecord !== undefined && !isDeepStrictEqual(record, options.expectedRecord)) throw new Error('Session settings changed. Review the workspace destination again.');
  if (options?.expectedWorkspaceId !== undefined && record.workspaceId !== options.expectedWorkspaceId) throw new Error('The session moved to another workspace. Refresh before saving settings.');
  // An empty options object historically compares against an absent team.
  if (options !== undefined && (!('expectedRecord' in options) && !('expectedWorkspaceId' in options) || 'expectedTeam' in options)
    && !isDeepStrictEqual(record.team, options.expectedTeam)) throw new SessionTeamConflictError();
}

export const SESSION_ID_PATTERN = /^s_[a-z0-9]{6,40}$/;

/** `s_` + time + randomness in base36: sortable by creation and safe in file names. */
export function newSessionId(now = Date.now()): string {
  const random = BigInt(`0x${randomBytes(8).toString('hex')}`).toString(36).padStart(13, '0');
  return `s_${now.toString(36)}${random}`;
}

export function checkSessionId(id: string): string {
  if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) throw new Error('Invalid session id.');
  return id;
}

function isRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  const origin = record.continuedFrom as Record<string, unknown> | undefined;
  const runtime = record.runtime as Record<string, unknown> | undefined;
  const validWorkspace = record.workspaceId === null
    ? record.projectLocation === undefined && runtime === undefined
    : typeof record.workspaceId === 'string' && record.workspaceId.length > 0;
  return typeof record.id === 'string' && SESSION_ID_PATTERN.test(record.id)
    && (record.telegramOrigin === undefined || typeof record.telegramOrigin === 'boolean')
    && !(record.telegramOrigin && record.discordOrigin)
    && validWorkspace && (record.discordOrigin === undefined || typeof record.discordOrigin === 'boolean')
    && ['connectionId', 'title', 'createdAt', 'lastActiveAt'].every(key => typeof record[key] === 'string')
    && (origin === undefined || (Boolean(origin) && typeof origin === 'object' && typeof origin.sourceId === 'string' && typeof origin.title === 'string'))
    && (runtime === undefined || (Boolean(runtime) && typeof runtime === 'object' && runtime.id === 'hermes' && typeof runtime.profile === 'string'
      && (runtime.sessionId === undefined || typeof runtime.sessionId === 'string')))
    && (record.options === undefined || (Boolean(record.options) && typeof record.options === 'object' && !Array.isArray(record.options)))
    && (record.team === undefined || (Boolean(record.team) && typeof record.team === 'object' && !Array.isArray(record.team)))
    && (record.agentName === undefined || typeof record.agentName === 'string')
    && (record.agentGender === undefined || typeof record.agentGender === 'string')
    && (record.createRequestId === undefined || typeof record.createRequestId === 'string')
    && (record.createFingerprint === undefined || typeof record.createFingerprint === 'string')
    && (record.lastAcceptedRequestId === undefined || typeof record.lastAcceptedRequestId === 'string')
    && (record.lastAcceptedRequestFingerprint === undefined || typeof record.lastAcceptedRequestFingerprint === 'string');
}

/** What the host needs from a session store; saved and unsaved sessions share it. */
export interface SessionStorage {
  list(): Promise<SessionRecord[]>;
  get(id: string): Promise<SessionRecord | undefined>;
  create(record: SessionRecord): Promise<SessionRecord>;
  update(id: string, patch: SessionPatch, options?: SessionUpdateOptions): Promise<SessionRecord>;
  remove(id: string): Promise<void>;
  appendEvent(id: string, event: ExtaliaEvent): Promise<void>;
  readEvents(id: string): Promise<ExtaliaEvent[]>;
  readMessages(id: string): Promise<unknown[]>;
  writeMessages(id: string, messages: readonly unknown[]): Promise<void>;
}

/**
 * Session index plus per-session files:
 * `index.json` (records), `<id>.events.jsonl` (Extalia Protocol events) and
 * `<id>.messages.json` (the model history the service keeps; opaque here).
 */
export class SessionStore implements SessionStorage {
  private readonly indexFile: string;
  private readonly preUnassignedBackupFile: string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(readonly directory: string) {
    this.indexFile = path.join(directory, 'index.json');
    this.preUnassignedBackupFile = path.join(directory, 'index.pre-unassigned.json');
  }

  /** Run one task at a time per key, so read-modify-write cycles and appends never interleave. */
  private serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(key) ?? Promise.resolve()).then(task);
    const tail = result.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return result;
  }

  private async readIndex(): Promise<SessionRecord[]> {
    const data = await readJson<unknown>(this.indexFile, []);
    if (!Array.isArray(data)) throw new CorruptFileError(this.indexFile, 'expected a list of sessions');
    return data.filter(isRecord);
  }

  private file(id: string, suffix: 'events.jsonl' | 'messages.json'): string {
    return path.join(this.directory, `${checkSessionId(id)}.${suffix}`);
  }

  /** Most recently active first. */
  async list(): Promise<SessionRecord[]> {
    await this.queues.get('index');
    const records = await this.readIndex();
    return records.sort((a, b) => (a.lastActiveAt < b.lastActiveAt ? 1 : a.lastActiveAt > b.lastActiveAt ? -1 : 0));
  }

  async get(id: string): Promise<SessionRecord | undefined> {
    checkSessionId(id);
    return (await this.list()).find(record => record.id === id);
  }

  create(record: SessionRecord): Promise<SessionRecord> {
    checkSessionId(record.id);
    if (!isRecord(record)) return Promise.reject(new Error('A session record needs workspaceId, connectionId, title, createdAt and lastActiveAt.'));
    return this.serialize('index', async () => {
      const records = await this.readIndex();
      if (records.some(item => item.id === record.id)) throw new Error(`Session ${record.id} already exists.`);
      if (record.workspaceId === null && records.length > 0) {
        const hasBackup = await lstat(this.preUnassignedBackupFile).then(() => true, error => {
          if (isNotFound(error)) return false;
          throw error;
        });
        if (!hasBackup) await writeJsonAtomic(this.preUnassignedBackupFile, records, { mode: PRIVATE_FILE_MODE });
      }
      const created = { ...record };
      await writeJsonAtomic(this.indexFile, [...records, created]);
      return created;
    });
  }

  update(id: string, patch: SessionPatch, options?: SessionUpdateOptions): Promise<SessionRecord> {
    checkSessionId(id);
    return this.serialize('index', async () => {
      const records = await this.readIndex();
      const index = records.findIndex(item => item.id === id);
      if (index === -1) throw new Error(`Session ${id} does not exist.`);
      checkExpectedTeam(records[index]!, options);
      const updated = { ...records[index]!, ...patch, id };
      if (!isRecord(updated)) throw new Error('The session update has invalid fields.');
      records[index] = updated;
      await writeJsonAtomic(this.indexFile, records);
      return updated;
    });
  }

  /** Remove a session and its event and message files. Removing an unknown session does nothing. */
  remove(id: string): Promise<void> {
    checkSessionId(id);
    return this.serialize('index', async () => {
      const records = await this.readIndex();
      if (records.some(item => item.id === id)) await writeJsonAtomic(this.indexFile, records.filter(item => item.id !== id));
      await this.serialize(id, async () => {
        await rm(this.file(id, 'events.jsonl'), { force: true });
        await rm(this.file(id, 'messages.json'), { force: true });
      });
    });
  }

  appendEvent(id: string, event: ExtaliaEvent): Promise<void> {
    const file = this.file(id, 'events.jsonl');
    return this.serialize(id, () => appendLine(file, JSON.stringify(event)));
  }

  /** Valid events in file order. Lines that are not valid protocol events (for example a torn last line) are skipped. */
  async readEvents(id: string): Promise<ExtaliaEvent[]> {
    const file = this.file(id, 'events.jsonl');
    await this.queues.get(id);
    let content: string;
    try { content = await readFile(file, 'utf8'); }
    catch (error) { if (isNotFound(error)) return []; throw error; }
    return parseEventLines(content).flatMap(entry => (entry.result.ok ? [entry.result.event] : []));
  }

  async readMessages(id: string): Promise<unknown[]> {
    const file = this.file(id, 'messages.json');
    await this.queues.get(id);
    const data = await readJson<unknown>(file, []);
    if (!Array.isArray(data)) throw new CorruptFileError(file, 'expected a list of messages');
    return data;
  }

  writeMessages(id: string, messages: readonly unknown[]): Promise<void> {
    const file = this.file(id, 'messages.json');
    return this.serialize(id, () => writeJsonAtomic(file, messages));
  }
}

/** Events kept per unsaved session; the oldest are dropped first, the session start is kept. */
export const TRANSIENT_EVENT_LIMIT = 4000;

/**
 * Sessions that are never written to disk (connections with history off).
 * They last until the host stops.
 */
export class MemorySessionStore implements SessionStorage {
  private readonly sessions = new Map<string, { record: SessionRecord; events: ExtaliaEvent[]; messages: unknown[] }>();

  has(id: string): boolean { return this.sessions.has(id); }

  private entry(id: string) {
    const entry = this.sessions.get(checkSessionId(id));
    if (!entry) throw new Error(`Session ${id} does not exist.`);
    return entry;
  }

  async list(): Promise<SessionRecord[]> {
    return [...this.sessions.values()].map(entry => ({ ...entry.record })).sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  async get(id: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(checkSessionId(id));
    return entry && { ...entry.record };
  }

  async create(record: SessionRecord): Promise<SessionRecord> {
    checkSessionId(record.id);
    if (!isRecord(record)) throw new Error('A session record needs workspaceId, connectionId, title, createdAt and lastActiveAt.');
    if (this.sessions.has(record.id)) throw new Error(`Session ${record.id} already exists.`);
    this.sessions.set(record.id, { record: { ...record }, events: [], messages: [] });
    return { ...record };
  }

  async update(id: string, patch: SessionPatch, options?: SessionUpdateOptions): Promise<SessionRecord> {
    const entry = this.entry(id);
    checkExpectedTeam(entry.record, options);
    const updated = { ...entry.record, ...patch, id: entry.record.id };
    if (!isRecord(updated)) throw new Error('The session update has invalid fields.');
    entry.record = updated;
    return { ...updated };
  }

  async remove(id: string): Promise<void> { this.sessions.delete(checkSessionId(id)); }

  async appendEvent(id: string, event: ExtaliaEvent): Promise<void> {
    const { events } = this.entry(id);
    events.push(event);
    if (events.length > TRANSIENT_EVENT_LIMIT) events.splice(1, events.length - TRANSIENT_EVENT_LIMIT);
  }

  async readEvents(id: string): Promise<ExtaliaEvent[]> { return [...this.entry(id).events]; }

  async readMessages(id: string): Promise<unknown[]> { return structuredClone(this.entry(id).messages); }

  async writeMessages(id: string, messages: readonly unknown[]): Promise<void> { this.entry(id).messages = structuredClone([...messages]); }
}
