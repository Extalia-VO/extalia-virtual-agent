/** Durable node:sqlite ledger for managed worker dispatch intents (no raw prompt content). */
import { parseManagedDispatchIntent, type ManagedDispatchIntent } from '@extalia/protocol';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataLayout, ensurePrivateDirectory, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from './paths.js';

export type ManagedDispatchReceipt = 'unknown' | 'accepted' | 'rejected';
export type ManagedDispatchReservation = 'reserved' | ManagedDispatchReceipt;
export type ManagedDispatchOutcome = 'accepted' | 'rejected';

interface DispatchRow {
  idempotency_key: string; schema_version: number; operation: string; profile_id: string;
  workspace_id: string; mission_id: string; task_id: string; attempt_id: string;
  runtime_instance_id: string; session_id: string; turn_id: string; grant_id: string;
  lease_generation: number; worker_id: string; payload_digest: string; state: string;
}

const SCHEMA: readonly string[] = [
  `CREATE TABLE managed_dispatches (
    idempotency_key TEXT PRIMARY KEY NOT NULL, schema_version INTEGER NOT NULL CHECK (schema_version = 1),
    operation TEXT NOT NULL CHECK (operation = 'sendPrompt'), profile_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, mission_id TEXT NOT NULL, task_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL UNIQUE, runtime_instance_id TEXT NOT NULL, session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL UNIQUE, grant_id TEXT NOT NULL UNIQUE,
    lease_generation INTEGER NOT NULL CHECK (lease_generation >= 1),
    worker_id TEXT NOT NULL CHECK (worker_id IN ('codex', 'claude-code', 'opencode', 'kiro', 'google')),
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    state TEXT NOT NULL CHECK (state IN ('unknown', 'accepted', 'rejected')),
    UNIQUE (profile_id, workspace_id, mission_id, task_id, lease_generation)
  ) STRICT`,
  `CREATE UNIQUE INDEX managed_dispatches_one_unknown_per_task ON managed_dispatches(profile_id, workspace_id, mission_id, task_id) WHERE state = 'unknown'`,
  `CREATE TRIGGER managed_dispatches_immutable_terminal BEFORE UPDATE ON managed_dispatches
    WHEN OLD.state != 'unknown' OR NEW.state = 'unknown' OR NEW.idempotency_key != OLD.idempotency_key
      OR NEW.schema_version != OLD.schema_version OR NEW.operation != OLD.operation OR NEW.profile_id != OLD.profile_id
      OR NEW.workspace_id != OLD.workspace_id OR NEW.mission_id != OLD.mission_id OR NEW.task_id != OLD.task_id
      OR NEW.attempt_id != OLD.attempt_id OR NEW.runtime_instance_id != OLD.runtime_instance_id OR NEW.session_id != OLD.session_id
      OR NEW.turn_id != OLD.turn_id OR NEW.grant_id != OLD.grant_id OR NEW.lease_generation != OLD.lease_generation
      OR NEW.worker_id != OLD.worker_id OR NEW.payload_digest != OLD.payload_digest
    BEGIN SELECT RAISE(ABORT, 'Managed dispatch terminal state is immutable.'); END`,
  `CREATE TRIGGER managed_dispatches_no_delete BEFORE DELETE ON managed_dispatches
    BEGIN SELECT RAISE(ABORT, 'Managed dispatch records cannot be deleted.'); END`,
];

const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim();
const EXPECTED_SCHEMA = new Set(SCHEMA.map(normalizeSql));
const sameIntent = (a: ManagedDispatchIntent, b: ManagedDispatchIntent): boolean => JSON.stringify(a) === JSON.stringify(b);
function parseIntent(raw: unknown): ManagedDispatchIntent {
  const parsed = parseManagedDispatchIntent(raw);
  if (!parsed.ok) throw new Error(`Invalid managed dispatch intent: ${parsed.errors[0] ?? 'malformed.'}`);
  return parsed.value;
}
function decodeRow(row: DispatchRow): { intent: ManagedDispatchIntent; state: ManagedDispatchReceipt } {
  if (row.state !== 'unknown' && row.state !== 'accepted' && row.state !== 'rejected') throw new Error('Corrupted managed dispatch state.');
  const parsed = parseManagedDispatchIntent({
    schemaVersion: row.schema_version, operation: row.operation, profileId: row.profile_id, workspaceId: row.workspace_id,
    missionId: row.mission_id, taskId: row.task_id, attemptId: row.attempt_id, runtimeInstanceId: row.runtime_instance_id,
    sessionId: row.session_id, turnId: row.turn_id, grantId: row.grant_id, idempotencyKey: row.idempotency_key,
    leaseGeneration: row.lease_generation, workerId: row.worker_id, payloadDigest: row.payload_digest,
  });
  if (!parsed.ok) throw new Error('Corrupted managed dispatch record.');
  return { intent: parsed.value, state: row.state };
}
function assertRegularPath(target: string, kind: 'dir' | 'file'): void {
  try {
    const info = lstatSync(target);
    if (info.isSymbolicLink() || (kind === 'dir' ? !info.isDirectory() : !info.isFile())) throw new Error(`Invalid managed dispatch ${kind} path.`);
    if (process.getuid && info.uid !== process.getuid()) throw new Error('Unexpected managed dispatch storage owner.');
    if (kind === 'file') {
      if (info.nlink !== 1) throw new Error('Managed dispatch file must not be shared.');
      if (process.platform !== 'win32' && (info.mode & 0o777) !== PRIVATE_FILE_MODE) {
        const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const current = fstatSync(fd);
          if (current.ino !== info.ino || current.dev !== info.dev || current.nlink !== 1) throw new Error('Managed dispatch file changed.');
          fchmodSync(fd, PRIVATE_FILE_MODE);
        } finally { closeSync(fd); }
      }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
const assertPrivateFiles = (file: string): void => {
  for (const candidate of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) assertRegularPath(candidate, 'file');
};

export class ManagedDispatchLedger {
  private closed = false;
  private readonly db: DatabaseSync;
  private readonly file: string;
  private readonly identity: { dev: number; ino: number };

  private constructor(db: DatabaseSync, file: string, identity: { dev: number; ino: number }) {
    this.db = db;
    this.file = file;
    this.identity = identity;
  }

  static async open(dataDirectory: string): Promise<ManagedDispatchLedger> {
    if (typeof dataDirectory !== 'string' || !dataDirectory.trim() || dataDirectory.includes('\0') || !path.isAbsolute(dataDirectory)) {
      throw new Error('Invalid managed dispatch data directory.');
    }
    const layout = dataLayout(dataDirectory);
    if (layout.root === path.parse(layout.root).root) throw new Error('Invalid managed dispatch data directory.');
    assertRegularPath(layout.root, 'dir');
    mkdirSync(layout.root, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    assertRegularPath(layout.state, 'dir');
    await ensurePrivateDirectory(layout.state);
    assertRegularPath(layout.root, 'dir'); assertRegularPath(layout.state, 'dir');
    const file = path.join(layout.state, 'managed-dispatch.sqlite');
    let db: DatabaseSync | undefined;
    try {
      assertPrivateFiles(file);
      let created = false;
      try {
        const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), PRIVATE_FILE_MODE);
        closeSync(fd);
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      assertPrivateFiles(file);
      const identity = lstatSync(file);
      // Only the creator may bootstrap. A concurrent opener can retry after initialization.
      if (!created && identity.size === 0) throw new Error('Empty or uninitialized managed dispatch ledger.');
      db = new DatabaseSync(file);
      const ledger = new ManagedDispatchLedger(db, file, identity);
      ledger.initialize(created);
      return ledger;
    } catch (error) { try { db?.close(); } catch { /* Preserve failure. */ } throw error; }
  }
  close(): void { if (!this.closed) { this.closed = true; this.db.close(); } }
  reserve(raw: ManagedDispatchIntent): ManagedDispatchReservation {
    const intent = parseIntent(raw);
    return this.transaction(() => {
      const existing = this.readExact(intent);
      if (existing !== undefined) return existing;
      if (this.db.prepare('SELECT 1 AS found FROM managed_dispatches WHERE turn_id = ? OR attempt_id = ? OR grant_id = ? LIMIT 1')
        .get(intent.turnId, intent.attemptId, intent.grantId)) throw new Error('Managed dispatch turnId, attemptId, or grantId reuse.');
      const scope = this.db.prepare(
        `SELECT lease_generation, state FROM managed_dispatches
         WHERE profile_id = ? AND workspace_id = ? AND mission_id = ? AND task_id = ?
         ORDER BY lease_generation DESC LIMIT 1`,
      ).get(intent.profileId, intent.workspaceId, intent.missionId, intent.taskId);
      if (scope) {
        if (scope.state === 'unknown') throw new Error('Higher generation blocked until unknown settlement.');
        if (typeof scope.lease_generation !== 'number' || intent.leaseGeneration <= scope.lease_generation) {
          throw new Error('Stale or duplicate lease generation for task scope.');
        }
      }
      this.db.prepare(
        "INSERT INTO managed_dispatches (idempotency_key, schema_version, operation, profile_id, workspace_id, mission_id, task_id, attempt_id, runtime_instance_id, session_id, turn_id, grant_id, lease_generation, worker_id, payload_digest, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown')",
      ).run(
        intent.idempotencyKey, intent.schemaVersion, intent.operation, intent.profileId, intent.workspaceId,
        intent.missionId, intent.taskId, intent.attemptId, intent.runtimeInstanceId, intent.sessionId,
        intent.turnId, intent.grantId, intent.leaseGeneration, intent.workerId, intent.payloadDigest,
      );
      return 'reserved';
    });
  }

  settle(raw: ManagedDispatchIntent, outcome: ManagedDispatchOutcome): void {
    const intent = parseIntent(raw);
    if (outcome !== 'accepted' && outcome !== 'rejected') throw new Error('Invalid managed dispatch outcome.');
    this.transaction(() => {
      const state = this.readExact(intent);
      if (state === undefined) throw new Error('Cannot settle unreserved managed dispatch intent.');
      if (state !== 'unknown') throw new Error('Managed dispatch terminal state is immutable.');
      if (this.db.prepare("UPDATE managed_dispatches SET state = ? WHERE idempotency_key = ? AND state = 'unknown'")
        .run(outcome, intent.idempotencyKey).changes !== 1) throw new Error('Managed dispatch settlement failed.');
    });
  }

  lookup(raw: ManagedDispatchIntent): ManagedDispatchReceipt | undefined {
    const intent = parseIntent(raw);
    this.assertOpen();
    return this.readExact(intent);
  }
  private assertOpen(): void {
    if (this.closed) throw new Error('Managed dispatch ledger is closed.');
    const file = lstatSync(this.file);
    if (file.dev !== this.identity.dev || file.ino !== this.identity.ino || file.nlink !== 1) {
      throw new Error('Managed dispatch ledger was replaced.');
    }
  }
  private readExact(intent: ManagedDispatchIntent): ManagedDispatchReceipt | undefined {
    const row = this.db.prepare('SELECT * FROM managed_dispatches WHERE idempotency_key = ?').get(intent.idempotencyKey) as unknown as DispatchRow | undefined;
    if (!row) return undefined;
    const decoded = decodeRow(row);
    if (!sameIntent(decoded.intent, intent)) throw new Error('Managed dispatch idempotency key conflict.');
    return decoded.state;
  }
  private transaction<T>(operation: () => T): T {
    this.assertOpen(); this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.assertOpen(); assertPrivateFiles(this.file); this.db.exec('COMMIT'); return result; }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve failure. */ } throw error; }
  }

  private initialize(created: boolean): void {
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    const initialVersion = this.db.prepare('PRAGMA user_version').get()?.user_version;
    if (initialVersion !== 1 && !(created && initialVersion === 0)) throw new Error('Unsupported managed dispatch schema version.');
    if (initialVersion === 0) {
      this.transaction(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
        const objects = this.db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
        if (version === 0 && objects.length === 0) { for (const sql of SCHEMA) this.db.exec(sql); this.db.exec('PRAGMA user_version = 1'); }
        else if (version !== 1) throw new Error('Unsupported managed dispatch schema version.');
      });
    }
    const objects = this.db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
    if (objects.length !== SCHEMA.length || objects.some(row => typeof row.sql !== 'string' || !EXPECTED_SCHEMA.has(normalizeSql(row.sql)))) throw new Error('Corrupted managed dispatch schema.');
    const integrity = this.db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || Object.values(integrity[0]!)[0] !== 'ok' || this.db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Corrupted managed dispatch database.');
    // In descending order only the first row of each scope can be unresolved.
    let previousScope: string | undefined;
    const rows = this.db.prepare(`SELECT * FROM managed_dispatches
      ORDER BY profile_id, workspace_id, mission_id, task_id, lease_generation DESC`);
    for (const row of rows.iterate()) {
      const { intent, state } = decodeRow(row as unknown as DispatchRow);
      const scope = [intent.profileId, intent.workspaceId, intent.missionId, intent.taskId].join('/');
      if (scope === previousScope && state === 'unknown') throw new Error('Corrupted ledger: generation advanced while unknown.');
      previousScope = scope;
    }
    if (this.db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal' && this.db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') throw new Error('Failed to enable WAL mode.');
    this.db.exec('PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 1000;');
    assertPrivateFiles(this.file);
  }
}
