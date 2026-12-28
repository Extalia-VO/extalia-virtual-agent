import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { applyTeamFiles, readTeamFiles, undoTeamFiles, type EditContext } from '../src/observeEdits.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'team-commit-'));
  roots.push(root);
  const projectLocation = path.join(root, 'demo');
  const stateDirectory = path.join(root, 'state');
  mkdirSync(projectLocation);
  mkdirSync(stateDirectory);
  const ctx: EditContext = {
    dataRoot: stateDirectory, stateDirectory, runId: 'example', workspaceId: 'demo', guard() {},
    workspaces: [{ id: 'demo', name: 'Demo', profileId: 'default', projectLocation, createdAt: '', updatedAt: '' }],
  };
  const file = (name: string) => path.join(projectLocation, name);
  writeFileSync(file('a.js'), '\ufeff// old');
  writeFileSync(file('b.js'), '// stable');
  return { ctx, file };
}

it('restores the exact original bytes including a UTF-8 marker', async () => {
  const { ctx, file } = fixture();
  const original = await readTeamFiles(ctx, ['a.js']);
  const receipt = await applyTeamFiles(ctx, original, [{ path: 'a.js', content: '// changed' }]);
  await undoTeamFiles(ctx, receipt);
  expect(readFileSync(file('a.js'), 'utf8')).toBe('\ufeff// old');
});

it('preserves a concurrent edit made after validation and rolls back earlier writes', async () => {
  const { ctx, file } = fixture();
  const original = await readTeamFiles(ctx, ['a.js', 'b.js']);
  let changed = false;
  ctx.guard = () => {
    if (!changed && readFileSync(file('a.js'), 'utf8') === '// first') {
      changed = true;
      writeFileSync(file('b.js'), '// user change');
    }
  };
  await expect(applyTeamFiles(ctx, original, [{ path: 'a.js', content: '// first' }, { path: 'b.js', content: '// second' }])).rejects.toThrow();
  expect(readFileSync(file('b.js'), 'utf8')).toBe('// user change');
  expect(readFileSync(file('a.js'), 'utf8')).toBe('\ufeff// old');
});
