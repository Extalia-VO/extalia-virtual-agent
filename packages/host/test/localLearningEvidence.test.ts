import { expect, it } from 'vitest';
import { localLearningEvidence } from '../src/localLearningEvidence.js';

const item = (id: string, name: string, content = id) => ({ name, content, toolCallId: id, isError: false });

it('retains the ordered edit and both command positions despite trailing read noise', () => {
  const evidence = localLearningEvidence([
    item('source', 'read_file'), item('pre', 'run_command', 'result\nexit code 0'), item('change', 'edit_file'),
    item('post', 'run_command', 'result\nexit code 0'), { ...item('failed', 'write_file'), isError: true },
    ...Array.from({ length: 24 }, (_, i) => item('read' + i, 'read_file')), item('repeat', 'read_file', 'read23'),
  ]);
  expect(evidence.map(entry => entry.toolCallId)).toEqual(['source', 'pre', 'change', 'post', 'read18', 'read19', 'read20', 'read21', 'read22', 'repeat']);
});

it('keeps a settled footer within the limit but never fabricates one from a cut or a failed result', () => {
  const [settled, truncated] = localLearningEvidence([
    item('a', 'run_command', 'a'.repeat(2345) + '\nexit code 0'),
    item('b', 'run_command', 'b'.repeat(1988) + '\nexit code 0\n' + 'c'.repeat(2000) + '\n[truncated 80 characters]'),
    { ...item('failed', 'run_command', 'sensitive'), isError: true }, item('empty', 'read_file', '  '),
  ]);
  expect(settled!.content).toHaveLength(1998);
  expect(settled!.content.endsWith('[truncated]\nexit code 0')).toBe(true);
  expect(truncated!.content.endsWith('[truncated]')).toBe(true);
  expect(localLearningEvidence([item('a', 'read_file', '  '), { ...item('b', 'edit_file'), isError: true }])).toEqual([]);
});

it('retains an actual post-edit receipt even when a later command lacks a complete footer', () => {
  const evidence = localLearningEvidence([
    item('work', 'write_file'), item('receipt', 'run_command', 'ok\nexit code 0'),
    item('partial', 'run_command', 'omitted\n[truncated]'), ...Array.from({ length: 20 }, (_, i) => item(String(i), 'read_file')),
  ]);
  expect(evidence.slice(0, 3).map(entry => entry.toolCallId)).toEqual(['work', 'receipt', 'partial']);
});
