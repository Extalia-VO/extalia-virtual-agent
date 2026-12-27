import type { ManagedDispatchIntent } from '@extalia/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { ManagedDispatchLedger } from '../src/managedDispatchLedger.js';
import { useTempDirs } from './helpers.js';

const temp = useTempDirs();
const opened = new Set<ManagedDispatchLedger>();
afterEach(() => { for (const l of opened) l.close(); opened.clear(); });
const openLedger = async (dir: string) => { const l = await ManagedDispatchLedger.open(dir); opened.add(l); return l; };
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const makeIntent = (overrides: Partial<ManagedDispatchIntent> = {}): ManagedDispatchIntent => ({
  schemaVersion: 1, operation: 'sendPrompt', profileId: randomUUID(), workspaceId: randomUUID(),
  missionId: randomUUID(), taskId: randomUUID(), attemptId: randomUUID(), runtimeInstanceId: randomUUID(),
  sessionId: randomUUID(), turnId: randomUUID(), grantId: randomUUID(), idempotencyKey: randomUUID(),
  leaseGeneration: 1, workerId: 'codex', payloadDigest: digest('prompt-body'), ...overrides,
});
const nextGen = (b: ManagedDispatchIntent, leaseGeneration: number, o: Partial<ManagedDispatchIntent> = {}) =>
  makeIntent({ profileId: b.profileId, workspaceId: b.workspaceId, missionId: b.missionId, taskId: b.taskId, runtimeInstanceId: b.runtimeInstanceId, sessionId: b.sessionId, leaseGeneration, ...o });

describe('ManagedDispatchLedger', () => {
  it('commits durable unknown, replays across restart, keeps terminal states immutable and storage private', async () => {
    const dir = await temp('extalia-dispatch-');
    if (process.platform !== 'win32') await chmod(dir, 0o755);
    const ledger = await openLedger(dir);
    const intent = makeIntent();
    expect(ledger.lookup(intent)).toBeUndefined();
    expect(ledger.reserve(intent)).toBe('reserved');
    expect(ledger.lookup(intent)).toBe('unknown');
    expect(ledger.reserve(Object.fromEntries(Object.entries(intent).reverse()) as unknown as ManagedDispatchIntent)).toBe('unknown');
    ledger.close(); opened.delete(ledger);

    const restarted = await openLedger(dir);
    expect([restarted.lookup(intent), restarted.reserve(intent)]).toEqual(['unknown', 'unknown']);
    restarted.settle(intent, 'accepted');
    expect([restarted.lookup(intent), restarted.reserve(intent)]).toEqual(['accepted', 'accepted']);
    expect(() => restarted.settle(intent, 'rejected')).toThrow();
    expect(() => restarted.settle(intent, 'accepted')).toThrow();
    const dbFile = path.join(dir, 'state', 'managed-dispatch.sqlite');
    if (process.platform !== 'win32') {
      expect([
        (await stat(dir)).mode & 0o777,
        (await stat(path.join(dir, 'state'))).mode & 0o777,
        (await stat(dbFile)).mode & 0o777,
      ]).toEqual([0o755, 0o700, 0o600]);
    }
    const db = new DatabaseSync(dbFile);
    try {
      expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
      expect(db.prepare('PRAGMA table_info(managed_dispatches)').all().map(c => c.name)).not.toContain('prompt');
    } finally { db.close(); }
  });

  it('rejects bad inputs, key conflicts, id reuse, stale/same generations, and higher generations while unknown', async () => {
    const dir = await temp('extalia-dispatch-');
    let ledger = await openLedger(dir);
    let getterCalled = false;
    const bad = { ...makeIntent() };
    Object.defineProperty(bad, 'workerId', { enumerable: true, get() { getterCalled = true; return 'codex'; } });
    expect(() => ledger.reserve(bad as ManagedDispatchIntent)).toThrow();
    expect(() => ledger.lookup(bad as ManagedDispatchIntent)).toThrow();
    expect(() => ledger.settle(bad as ManagedDispatchIntent, 'accepted')).toThrow();
    expect(getterCalled).toBe(false);
    expect(() => ledger.reserve({ ...makeIntent(), leaseGeneration: 0 })).toThrow();
    expect(() => ledger.settle(makeIntent(), 'unknown' as 'accepted')).toThrow();

    const gen2 = makeIntent({ leaseGeneration: 2 });
    expect(ledger.reserve(gen2)).toBe('reserved');
    const altered = { ...gen2, payloadDigest: digest('different') };
    for (const op of [() => ledger.reserve(altered), () => ledger.lookup(altered), () => ledger.settle(altered, 'rejected')]) expect(op).toThrow();
    for (const reused of [{ turnId: gen2.turnId }, { attemptId: gen2.attemptId }, { grantId: gen2.grantId }]) expect(() => ledger.reserve(makeIntent(reused))).toThrow();
    expect(() => ledger.reserve(nextGen(gen2, 3))).toThrow();
    ledger.close(); opened.delete(ledger);
    ledger = await openLedger(dir);
    expect(() => ledger.reserve(nextGen(gen2, 3))).toThrow();
    ledger.settle(gen2, 'rejected');
    for (const op of [() => ledger.settle(gen2, 'accepted'), () => ledger.reserve(nextGen(gen2, 2)), () => ledger.reserve(nextGen(gen2, 1))]) expect(op).toThrow();
    const gen3 = nextGen(gen2, 3);
    expect([ledger.reserve(gen3), ledger.reserve(gen2)]).toEqual(['reserved', 'rejected']);
    expect(ledger.reserve(makeIntent({ ...nextGen(gen2, 1), profileId: randomUUID() }))).toBe('reserved');
    ledger.close(); opened.delete(ledger);
    expect(() => ledger.lookup(gen3)).toThrow();
  });

  it('serializes concurrent connections atomically across connections and threads', async () => {
    const dir = await temp('extalia-dispatch-');
    const [a, b] = await Promise.all([openLedger(dir), openLedger(dir)]);
    const intent = makeIntent();
    expect([a.reserve(intent), b.reserve(intent)]).toEqual(['reserved', 'unknown']);
    a.settle(intent, 'accepted');
    expect([b.lookup(intent), b.reserve(intent)]).toEqual(['accepted', 'accepted']);

    const raced = nextGen(intent, 2);
    const sab = new SharedArrayBuffer(4);
    const worker = new Worker(
      `const { workerData: d } = require('node:worker_threads'); const { DatabaseSync } = require('node:sqlite');
       const db = new DatabaseSync(d.dbFile); db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
       const f = new Int32Array(d.sab); Atomics.store(f, 0, 1); Atomics.notify(f, 0, 1); const i = d.intent;
       db.prepare("INSERT INTO managed_dispatches (idempotency_key,schema_version,operation,profile_id,workspace_id,mission_id,task_id,attempt_id,runtime_instance_id,session_id,turn_id,grant_id,lease_generation,worker_id,payload_digest,state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'unknown')")
         .run(i.idempotencyKey,i.schemaVersion,i.operation,i.profileId,i.workspaceId,i.missionId,i.taskId,i.attemptId,i.runtimeInstanceId,i.sessionId,i.turnId,i.grantId,i.leaseGeneration,i.workerId,i.payloadDigest);
       const end = Date.now() + 40; while (Date.now() < end) {} db.exec('COMMIT'); db.close();`,
      { eval: true, workerData: { dbFile: path.join(dir, 'state', 'managed-dispatch.sqlite'), intent: raced, sab } },
    );
    const done = new Promise<void>((res, rej) => { worker.once('error', rej); worker.once('exit', c => c === 0 ? res() : rej(new Error(`exit ${c}`))); });
    Atomics.wait(new Int32Array(sab), 0, 0, 5000);
    expect(a.reserve(raced)).toBe('unknown');
    await done;
  });

  it('migrates a v1 ledger without treating old sends as questions or replaying uncertain sends', async () => {
    const dir = await temp('extalia-dispatch-');
    const original = await openLedger(dir);
    const accepted = makeIntent(), pending = makeIntent();
    original.reserve(accepted);
    original.settle(accepted, 'accepted');
    original.reserve(pending);
    original.close();
    // Remove only the v2 extension to recreate a populated, schema-checked v1 database.
    const file = path.join(dir, 'state', 'managed-dispatch.sqlite');
    const db = new DatabaseSync(file);
    try { db.exec('DROP TABLE managed_message_bindings; PRAGMA user_version = 1'); }
    finally { db.close(); }
    const migrated = await openLedger(dir);
    expect(migrated.reserve(accepted)).toBe('accepted');
    expect(migrated.reserve(pending)).toBe('unknown');
    const message = {
      messageId: accepted.idempotencyKey, projectId: randomUUID(), missionGeneration: 1, kind: 'question' as const,
      senderSessionId: randomUUID(), recipientSessionId: accepted.sessionId, deadlineAtMs: Date.now() + 60_000,
    };
    expect(() => migrated.lookupMessage(accepted, message)).toThrow(/binding conflict/);
    expect(() => migrated.reserve(accepted, message)).toThrow(/binding conflict/);
    migrated.close();
    expect((await openLedger(dir)).lookup(pending)).toBe('unknown');
  });

  it('does not migrate an unrecognized v1 schema', async () => {
    const dir = await temp('extalia-dispatch-');
    const file = path.join(dir, 'state', 'managed-dispatch.sqlite');
    (await openLedger(dir)).close();
    const db = new DatabaseSync(file);
    try { db.exec('DROP TABLE managed_message_bindings; DROP TRIGGER managed_dispatches_no_delete; PRAGMA user_version = 1'); }
    finally { db.close(); }
    await expect(ManagedDispatchLedger.open(dir)).rejects.toThrow(/schema/);
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
      expect(check.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'managed_message_bindings'").get()).toBeUndefined();
    } finally { check.close(); }
  });

  it('rejects bad paths, symlinks, hardlinks, non-regular files, zero-byte/corrupt DBs, and future schema versions', async () => {
    for (const badPath of ['', ':memory:', '.', 'relative/dispatch', path.parse(process.cwd()).root]) {
      await expect(ManagedDispatchLedger.open(badPath)).rejects.toThrow();
    }
    const mk = async () => { const d = await temp('extalia-dispatch-'); await mkdir(path.join(d, 'state'), { recursive: true }); return d; };
    const badDirs: string[] = [];

    if (process.platform !== 'win32') {
      const symDir = await mk();
      const symTarget = path.join(symDir, 'real.sqlite');
      await writeFile(symTarget, '');
      await chmod(symTarget, 0o644);
      await symlink(symTarget, path.join(symDir, 'state', 'managed-dispatch.sqlite'));
      await expect(ManagedDispatchLedger.open(symDir)).rejects.toThrow();
      expect((await stat(symTarget)).mode & 0o777).toBe(0o644);

      const symState = await temp('extalia-dispatch-');
      await mkdir(path.join(symState, 'target'), { recursive: true });
      await symlink(path.join(symState, 'target'), path.join(symState, 'state'));
      badDirs.push(symState);
    }

    const hardlinkDir = await mk();
    const hardlinkDb = path.join(hardlinkDir, 'state', 'managed-dispatch.sqlite');
    const initDb = new DatabaseSync(hardlinkDb); initDb.close();
    await link(hardlinkDb, path.join(hardlinkDir, 'alias.sqlite'));
    if (process.platform !== 'win32') await chmod(hardlinkDb, 0o644);
    await expect(ManagedDispatchLedger.open(hardlinkDir)).rejects.toThrow();
    if (process.platform !== 'win32') expect((await stat(hardlinkDb)).mode & 0o777).toBe(0o644);

    const zeroByte = await mk(); await writeFile(path.join(zeroByte, 'state', 'managed-dispatch.sqlite'), '');
    const dirFile = await mk(); await mkdir(path.join(dirFile, 'state', 'managed-dispatch.sqlite'));
    const corrupt = await mk(); await writeFile(path.join(corrupt, 'state', 'managed-dispatch.sqlite'), 'not-a-sqlite-database');
    const future = await mk();
    const fdb = new DatabaseSync(path.join(future, 'state', 'managed-dispatch.sqlite'));
    fdb.exec('PRAGMA user_version = 3'); fdb.close();
    badDirs.push(zeroByte, dirFile, corrupt, future);
    for (const badDir of badDirs) await expect(ManagedDispatchLedger.open(badDir)).rejects.toThrow();
  });
});
