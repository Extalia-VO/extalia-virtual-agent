import { renameSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readClaudeTeamEvidence } from '../src/claudeTeamEvidence.js';
import { NativeImportService } from '../src/nativeImport.js';
import { Observations } from '../src/observations.js';
import { useTempDirs } from './helpers.js';

const temp = useTempDirs();
const threadId = '765a4130-0cb2-4d1c-a6c3-4dce7c760a70';
const messageId = '4c09c6b4-76e1-41e0-8417-688aafae22cd';
const earlierId = 'a28318a8-f0a9-4c4a-bfcb-767a0e8c830a';
const text = 'Review the current work.\nCheck the saved queue.';
const at = '2026-10-09T00:00:00.000Z';
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const prompt = (cwd: string) => ({ type: 'user', uuid: messageId, sessionId: threadId, cwd, timestamp: at,
  isSidechain: false, userType: 'external', origin: { kind: 'human' }, message: { role: 'user', content: text } });

describe('evidence for one Claude Team transfer', () => {
  it('accepts exact strings and one text block, including beyond the bounded prefix', async () => {
    const folder = await realpath(await temp()), file = path.join(folder, 'thread.jsonl');
    const row = prompt(folder);
    await writeFile(file, line(row));
    expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => folder)).toBe(true);
    const prefix = line({ type: 'assistant', payload: 'a'.repeat(550_000) });
    await writeFile(file, prefix + line({ ...row, message: { role: 'user', content: [{ type: 'text', text }] } }));
    expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => folder)).toBe(true);
    await writeFile(file, line(row) + prefix);
    expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => folder)).toBe(false);
  });

  it.each([
    { type: 'queue-operation', operation: 'enqueue', content: text },
    { sessionId: earlierId },
    { uuid: earlierId },
    { cwd: '/other-project' },
    { isMeta: true },
    { isCompactSummary: true },
    { isSidechain: true },
    { agentId: 'worker' },
    { origin: { kind: 'agent' } },
    { userType: 'internal' },
    { parent_tool_use_id: 'tool' },
    { toolUseResult: { text } },
    { message: { role: 'assistant', content: text } },
    { message: { role: 'user', content: `${text}\nAnother prompt` } },
    { message: { role: 'user', content: [{ type: 'tool_result', text }] } },
    { message: { role: 'user', content: [{ type: 'text', text }, { type: 'image', id: 'photo' }] } },
  ])('rejects incompatible evidence %#', async patch => {
    const folder = await realpath(await temp()), file = path.join(folder, 'thread.jsonl');
    await writeFile(file, line({ ...prompt(folder), ...patch }));
    expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => folder)).toBe(false);
  });

  it('rejects duplicate IDs, malformed journals and unfinished writes', async () => {
    const folder = await realpath(await temp()), file = path.join(folder, 'thread.jsonl');
    const candidate = line(prompt(folder));
    for (const bad of [candidate + candidate, '{broken}\n' + candidate, candidate.trimEnd()]) {
      await writeFile(file, bad);
      expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => folder)).toBe(false);
    }
  });

  it('rejects symlinks, revoked authority, and a transcript swapped or extended during inspection', async () => {
    const folder = await realpath(await temp()), file = path.join(folder, 'thread.jsonl');
    await writeFile(file, line(prompt(folder)));
    const link = path.join(folder, 'alias.jsonl'), check = vi.fn(() => folder);
    await symlink(file, link);
    expect(readClaudeTeamEvidence(link, threadId, messageId, text, check)).toBe(false);
    expect(check).not.toHaveBeenCalled();
    expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => undefined)).toBe(false);
    expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => {
      renameSync(file, path.join(folder, 'archive.jsonl'));
      writeFileSync(file, line(prompt(folder)));
      return folder;
    })).toBe(false);
    expect(readClaudeTeamEvidence(file, threadId, messageId, text, () => {
      writeFileSync(file, line({ type: 'metadata' }), { flag: 'a' });
      return folder;
    })).toBe(false);
  });
});

it('only examines the currently watched bound Claude project when content is enabled', async () => {
  const root = await realpath(await temp());
  const folder = path.join(root, '.claude', 'projects', 'example');
  const project = path.join(root, 'project');
  await mkdir(project);
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, `${threadId}.jsonl`);
  await writeFile(file, line({ ...prompt(project), uuid: earlierId, message: { role: 'user', content: 'Initial prompt.' } }));
  const source = await NativeImportService.create({ homeDirectory: root, env: {} });
  const observer = await Observations.create(path.join(root, 'state'), source, () => undefined, 60_000);
  try {
    const scan = source.scan(['claude-code']);
    await observer.observe(scan.scanId, [scan.sessions[0]!.id]);
    const id = observer.summaries()[0]!.id;
    expect(observer.claudeTeamEvidence(id, threadId, messageId, text)).toBe(false);
    await appendFile(file, line(prompt(project)));
    expect(observer.claudeTeamEvidence(id, threadId, messageId, text)).toBe(true);
    expect(observer.claudeTeamEvidence(id, earlierId, messageId, text)).toBe(false);
    await observer.setWatching(id, false);
    expect(observer.claudeTeamEvidence(id, threadId, messageId, text)).toBe(false);
    await observer.setWatching(id, true);
    await observer.setPrivacy({ labelsOnly: true });
    expect(observer.claudeTeamEvidence(id, threadId, messageId, text)).toBe(false);
  } finally { await observer.close(); }
});
