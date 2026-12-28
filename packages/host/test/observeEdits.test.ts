import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, link, lstat, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Workspace } from '@extalia/core';
import { describe, expect, it, vi } from 'vitest';
import { applyTeamFiles, readTeamFiles, undoTeamFiles, type EditContext } from '../src/observeEdits.js';
import { useTempDirs } from './helpers.js';

const temporary = useTempDirs();
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function makeWorkspace(
  id: string,
  projectLocation: string,
  extra?: Partial<Workspace>,
): Workspace {
  return {
    id,
    projectLocation,
    profileId: 'profile',
    name: id,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

async function setup() {
  const base = await realpath(await temporary('observe-edits-'));
  const primary = path.join(base, 'primary');
  const additional = path.join(base, 'additional');
  const other = path.join(base, 'other');
  const dataRoot = path.join(base, 'data');
  const stateDirectory = path.join(dataRoot, 'state');
  await Promise.all([primary, additional, other, dataRoot, stateDirectory].map(dir => mkdir(dir, { recursive: true })));
  await mkdir(path.join(primary, 'src'));
  await writeFile(path.join(primary, 'src/app.ts'), 'export const value = 1;\n', 'utf8');
  await writeFile(path.join(primary, 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  await chmod(path.join(primary, 'run.sh'), 0o755);
  await writeFile(path.join(additional, 'extra.ts'), 'extra\n', 'utf8');
  await writeFile(path.join(other, 'other.ts'), 'other\n', 'utf8');

  const workspaces: Workspace[] = [
    makeWorkspace('own', primary, { additionalProjectLocations: [additional], crossWorkspaceAccess: 'read-write' }),
    makeWorkspace('other', other, { crossWorkspaceAccess: 'read-write' }),
  ];
  const makeCtx = (overrides: Partial<EditContext> = {}): EditContext => ({
    workspaceId: 'own',
    workspaces,
    dataRoot,
    stateDirectory,
    runId: 'run-1',
    guard: vi.fn(),
    ...overrides,
  });
  return { base, primary, additional, other, dataRoot, stateDirectory, workspaces, makeCtx };
}

describe('observeEdits safe project edits', () => {
  it('reads, applies atomically with mode preservation and private backup, and undoes cleanly', async () => {
    const { primary, stateDirectory, makeCtx } = await setup();
    const ctx = makeCtx();

    const original = await readTeamFiles(ctx, ['src/app.ts', 'run.sh', 'src/new.ts']);
    expect(original).toEqual([
      { path: 'src/app.ts', content: 'export const value = 1;\n' },
      { path: 'run.sh', content: '#!/bin/sh\necho hi\n' },
      { path: 'src/new.ts', content: null },
    ]);

    const receipts = await applyTeamFiles(ctx, original, [
      { path: 'run.sh', content: '#!/bin/sh\necho updated\n' },
      { path: 'src/new.ts', content: 'export const created = true;\n' },
    ]);

    expect(receipts).toEqual([
      {
        path: 'run.sh',
        created: false,
        beforeHash: sha256('#!/bin/sh\necho hi\n'),
        afterHash: sha256('#!/bin/sh\necho updated\n'),
      },
      {
        path: 'src/new.ts',
        created: true,
        beforeHash: null,
        afterHash: sha256('export const created = true;\n'),
      },
    ]);

    expect(await readFile(path.join(primary, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho updated\n');
    expect(await readFile(path.join(primary, 'src/new.ts'), 'utf8')).toBe('export const created = true;\n');
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('export const value = 1;\n');
    expect((await lstat(path.join(primary, 'src/new.ts'))).nlink).toBe(1);
    if (process.platform !== 'win32') {
      expect((await stat(path.join(primary, 'run.sh'))).mode & 0o777).toBe(0o755);
      const backupDir = path.join(stateDirectory, 'observe-team-backups');
      expect((await stat(backupDir)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(backupDir, 'run-1.json'))).mode & 0o777).toBe(0o600);
    }
    expect((await readdir(path.join(primary, 'src'))).sort()).toEqual(['app.ts', 'new.ts']);

    await undoTeamFiles(ctx, receipts);
    expect(await readFile(path.join(primary, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho hi\n');
    if (process.platform !== 'win32') expect((await stat(path.join(primary, 'run.sh'))).mode & 0o777).toBe(0o755);
    await expect(lstat(path.join(primary, 'src/new.ts'))).rejects.toThrow();
    await expect(undoTeamFiles(ctx, receipts)).rejects.toThrow();
  });

  it('enforces 1-6 file count, 48 KiB UTF-8 total limit, no duplicates, and approved-set membership', async () => {
    const { primary, makeCtx } = await setup();
    const ctx = makeCtx();

    await expect(readTeamFiles(ctx, [])).rejects.toThrow();
    await expect(readTeamFiles(ctx, ['1.ts', '2.ts', '3.ts', '4.ts', '5.ts', '6.ts', '7.ts'])).rejects.toThrow();
    await expect(readTeamFiles(ctx, ['src/app.ts', 'src/app.ts'])).rejects.toThrow();

    const exact48k = 'a'.repeat(48 * 1024);
    await writeFile(path.join(primary, 'exact.txt'), exact48k, 'utf8');
    const readExact = await readTeamFiles(ctx, ['exact.txt']);
    expect(readExact[0]?.content?.length).toBe(48 * 1024);

    // Multi-byte UTF-8 character pushes byte length to 48 KiB + 1.
    const overMultiByte = 'a'.repeat(48 * 1024 - 1) + 'é';
    await writeFile(path.join(primary, 'over.txt'), overMultiByte, 'utf8');
    await expect(readTeamFiles(ctx, ['over.txt'])).rejects.toThrow(/48 KiB/);

    const original = await readTeamFiles(ctx, ['src/app.ts']);
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/app.ts', content: overMultiByte }])).rejects.toThrow(/48 KiB/);
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/other.ts', content: 'x' }])).rejects.toThrow(/approved/);
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/app.ts', content: null as unknown as string }])).rejects.toThrow();
  });

  it('rejects traversal, absolute, hidden, .git, credentials, binary, missing parents, and non-regular files', async () => {
    const { primary, makeCtx } = await setup();
    const ctx = makeCtx();

    await mkdir(path.join(primary, '.git'));
    await writeFile(path.join(primary, '.git/config'), 'x');
    await writeFile(path.join(primary, '.env'), 'SECRET=1');
    await writeFile(path.join(primary, 'id_rsa'), 'key');
    await writeFile(path.join(primary, 'cert.pem'), 'pem');
    await writeFile(path.join(primary, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(path.join(primary, 'bad-utf8.txt'), Buffer.from([0xff, 0xfe, 0xfd]));

    for (const badPath of [
      '../other/other.ts',
      'src/../src/app.ts',
      './src/app.ts',
      'src\\app.ts',
      path.join(primary, 'src/app.ts'),
      '/etc/passwd',
      'C:/secret.txt',
      'src/a:stream',
      'src/CON.txt',
      '.env',
      '.git/config',
      'src/.hidden.ts',
      'id_rsa',
      'cert.pem',
      'missing-dir/file.ts',
      'src',
      'bin.dat',
      'bad-utf8.txt',
    ]) {
      await expect(readTeamFiles(ctx, [badPath]), `expected reject for ${badPath}`).rejects.toThrow();
    }

    const original = await readTeamFiles(ctx, ['src/app.ts']);
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/app.ts', content: 'a\0b' }])).rejects.toThrow(/Binary/);
  });

  it('rejects symlinks (internal, external, parent, broken) and hardlinks', async () => {
    const { primary, other, makeCtx } = await setup();
    const ctx = makeCtx();

    await symlink(path.join(primary, 'src/app.ts'), path.join(primary, 'internal-link.ts'));
    await symlink(path.join(other, 'other.ts'), path.join(primary, 'external-link.ts'));
    await symlink(path.join(primary, 'does-not-exist.ts'), path.join(primary, 'broken-link.ts'));
    await symlink(path.join(primary, 'src'), path.join(primary, 'dir-link'), process.platform === 'win32' ? 'junction' : 'dir');
    await link(path.join(primary, 'src/app.ts'), path.join(primary, 'hardlink.ts'));

    for (const bad of ['internal-link.ts', 'external-link.ts', 'broken-link.ts', 'dir-link/app.ts', 'dir-link/new.ts', 'hardlink.ts']) {
      await expect(readTeamFiles(ctx, [bad]), `expected reject for ${bad}`).rejects.toThrow();
    }
  });

  it('enforces primary workspace isolation, nested policy, protected app data, and safe runId', async () => {
    const { primary, dataRoot, stateDirectory, workspaces, makeCtx } = await setup();
    const nestedReadOnly = path.join(primary, 'readonly-sub');
    await mkdir(nestedReadOnly);
    await writeFile(path.join(nestedReadOnly, 'a.ts'), 'ro\n');

    const withNested = makeCtx({
      workspaces: [...workspaces, makeWorkspace('nested', nestedReadOnly, { crossWorkspaceAccess: 'read-only' })],
    });
    await expect(readTeamFiles(withNested, ['readonly-sub/a.ts'])).rejects.toThrow();

    const insideData = path.join(dataRoot, 'ws');
    await mkdir(insideData);
    await writeFile(path.join(insideData, 'a.ts'), 'x\n');
    const dataWsCtx = makeCtx({
      workspaces: [makeWorkspace('own', insideData)],
    });
    await expect(readTeamFiles(dataWsCtx, ['a.ts'])).rejects.toThrow();

    const stateInWorkspace = makeCtx({ stateDirectory: path.join(primary, 'state-inside') });
    await expect(readTeamFiles(stateInWorkspace, ['src/app.ts'])).rejects.toThrow();

    const badRunId = makeCtx({ runId: '../escape' });
    await expect(readTeamFiles(badRunId, ['src/app.ts'])).rejects.toThrow();

    // Even if stateDirectory does not exist yet, reading works and apply creates private backup dir.
    const freshState = path.join(dataRoot, 'new-state');
    const freshCtx = makeCtx({ stateDirectory: freshState, runId: 'run-fresh' });
    const original = await readTeamFiles(freshCtx, ['src/app.ts']);
    const receipts = await applyTeamFiles(freshCtx, original, [{ path: 'src/app.ts', content: 'fresh\n' }]);
    expect(receipts).toHaveLength(1);
    expect(await readFile(path.join(freshState, 'observe-team-backups/run-fresh.json'), 'utf8')).toContain('run-fresh');
    // Reusing the same runId refuses to overwrite an existing backup.
    const nextOriginal = await readTeamFiles(freshCtx, ['src/app.ts']);
    await expect(applyTeamFiles(freshCtx, nextOriginal, [{ path: 'src/app.ts', content: 'again\n' }])).rejects.toThrow();
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('fresh\n');
    // Keep unused stateDirectory referenced cleanly.
    expect(stateDirectory).toBeTruthy();
  });

  it('refuses concurrent edits, clobbering new files, and stale grants via guard()', async () => {
    const { primary, stateDirectory, makeCtx } = await setup();
    let granted = true;
    const ctx = makeCtx({
      guard: () => { if (!granted) throw new Error('grant revoked'); },
    });

    const original = await readTeamFiles(ctx, ['src/app.ts', 'src/new.ts']);

    // Stale grant stops mutation before writing workspace or backup.
    granted = false;
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/app.ts', content: 'changed\n' }])).rejects.toThrow('grant revoked');
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('export const value = 1;\n');
    await expect(lstat(path.join(stateDirectory, 'observe-team-backups/run-1.json'))).rejects.toThrow();

    // Concurrent edit to existing file is refused without clobbering.
    granted = true;
    await writeFile(path.join(primary, 'src/app.ts'), 'concurrent edit\n', 'utf8');
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/app.ts', content: 'stale edit\n' }])).rejects.toThrow(/concurrently/);
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('concurrent edit\n');

    // Concurrent creation of new file is refused without clobbering.
    await writeFile(path.join(primary, 'src/new.ts'), 'appeared\n', 'utf8');
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/new.ts', content: 'clobber\n' }])).rejects.toThrow(/already exists/);
    expect(await readFile(path.join(primary, 'src/new.ts'), 'utf8')).toBe('appeared\n');
  });

  it('rolls back earlier file mutations and removes backup when a later file write fails', async () => {
    const { primary, stateDirectory, makeCtx } = await setup();
    const lockedDir = path.join(primary, 'locked');
    await mkdir(lockedDir);
    await writeFile(path.join(lockedDir, 'second.ts'), 'before-second\n', 'utf8');
    const ctx = makeCtx({ runId: 'run-rollback', guard() {
      if (existsSync(path.join(primary, 'src/created.ts'))) throw new Error('Later write revoked');
    } });

    const original = await readTeamFiles(ctx, ['src/app.ts', 'src/created.ts', 'locked/second.ts']);
    await expect(applyTeamFiles(ctx, original, [
        { path: 'src/app.ts', content: 'after-first\n' },
        { path: 'src/created.ts', content: 'created\n' },
        { path: 'locked/second.ts', content: 'after-second\n' },
    ])).rejects.toThrow('Later write revoked');

    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('export const value = 1;\n');
    await expect(lstat(path.join(primary, 'src/created.ts'))).rejects.toThrow();
    expect(await readFile(path.join(lockedDir, 'second.ts'), 'utf8')).toBe('before-second\n');
    await expect(lstat(path.join(stateDirectory, 'observe-team-backups/run-rollback.json'))).rejects.toThrow();
  });

  it('refuses undo when current hashes drift, guard fails, or backup is tampered/mismatched', async () => {
    const { primary, stateDirectory, makeCtx } = await setup();
    let granted = true;
    const ctx = makeCtx({ runId: 'run-undo-guard', guard: () => { if (!granted) throw new Error('stale undo'); } });

    const original = await readTeamFiles(ctx, ['src/app.ts', 'src/new.ts']);
    const receipts = await applyTeamFiles(ctx, original, [
      { path: 'src/app.ts', content: 'edited\n' },
      { path: 'src/new.ts', content: 'created\n' },
    ]);

    // Stale guard refuses undo.
    granted = false;
    await expect(undoTeamFiles(ctx, receipts)).rejects.toThrow('stale undo');
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('edited\n');
    granted = true;

    // Hash drift on existing or newly created file refuses undo for ALL files.
    await writeFile(path.join(primary, 'src/new.ts'), 'modified created\n', 'utf8');
    await expect(undoTeamFiles(ctx, receipts)).rejects.toThrow(/changed after edit/);
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('edited\n');
    await writeFile(path.join(primary, 'src/new.ts'), 'created\n', 'utf8');

    await writeFile(path.join(primary, 'src/app.ts'), 'user edited later\n', 'utf8');
    await expect(undoTeamFiles(ctx, receipts)).rejects.toThrow(/changed after edit/);
    expect(await readFile(path.join(primary, 'src/new.ts'), 'utf8')).toBe('created\n');

    // Restore expected post-edit content, then check mismatched receipt & tampered/symlinked backup.
    await writeFile(path.join(primary, 'src/app.ts'), 'edited\n', 'utf8');
    await expect(undoTeamFiles(ctx, [receipts[0]!])).rejects.toThrow(/match/);
    const backupPath = path.join(stateDirectory, 'observe-team-backups/run-undo-guard.json');
    const backupJson = JSON.parse(await readFile(backupPath, 'utf8'));
    backupJson.entries[0].content = 'tampered original\n';
    await writeFile(backupPath, JSON.stringify(backupJson), { mode: 0o600 });
    await expect(undoTeamFiles(ctx, receipts)).rejects.toThrow(/integrity/);
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('edited\n');
    expect(await readFile(path.join(primary, 'src/new.ts'), 'utf8')).toBe('created\n');

    // Symlinked backup dir is refused before write or read.
    const symlinkState = path.join(stateDirectory, 'symlink-state');
    await mkdir(symlinkState);
    await symlink(path.join(stateDirectory, 'observe-team-backups'), path.join(symlinkState, 'observe-team-backups'), process.platform === 'win32' ? 'junction' : 'dir');
    const symCtx = makeCtx({ stateDirectory: symlinkState, runId: 'run-sym' });
    const origSym = await readTeamFiles(symCtx, ['src/app.ts']);
    await expect(applyTeamFiles(symCtx, origSym, [{ path: 'src/app.ts', content: 'x\n' }])).rejects.toThrow(/Backup directory/);
  });

  it('cleans up backup if guard throws between backup write and file mutation', async () => {
    const { primary, stateDirectory, makeCtx } = await setup();
    let calls = 0;
    const ctx = makeCtx({
      runId: 'run-mid-guard',
      guard: () => { if (++calls === 2) throw new Error('revoked after backup'); },
    });
    const original = await readTeamFiles(makeCtx(), ['src/app.ts']);
    await expect(applyTeamFiles(ctx, original, [{ path: 'src/app.ts', content: 'should not write\n' }])).rejects.toThrow('revoked after backup');
    expect(await readFile(path.join(primary, 'src/app.ts'), 'utf8')).toBe('export const value = 1;\n');
    await expect(lstat(path.join(stateDirectory, 'observe-team-backups/run-mid-guard.json'))).rejects.toThrow();
  });
});
