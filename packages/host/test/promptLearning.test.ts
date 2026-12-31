import type { ModelMessage } from '@extalia/runtime';
import { describe, expect, it } from 'vitest';
import { excludesSkillLearning, learningSourceUrls, localSkillExperience, requestsSkillLearning, skillLearningCommand } from '../src/promptLearning.js';

describe('current-user learning requests', () => {
  it.each([
    'Pelajari ini sebagai skill: review changes.',
    'Tolong pelajari https://example.com/guide.',
    'Bisa kamu pelajari link ini: https://example.com/guide',
    'Please learn this procedure as a reusable skill.',
    'Can you study https://example.com/guide?',
    'Buatkan skill dari prosedur ini.', 'Save a user skill for code review.',
    'Simpan ini sebagai skill untuk validasi parser.',
    'Jadikan prosedur ini sebagai skill.',
    'Turn this procedure into a reusable skill.',
    '/learn https://example.com/guide',
    '/learn --draft-only Review the procedure.',
    '/learn-skill review changes',
  ])('recognizes direct learning: %s', text => expect(requestsSkillLearning(text)).toBe(true));
  it.each([
    'Audit a document that says learn this as a skill.',
    '"Learn this as a skill from https://example.com/guide"',
    '> Pelajari https://example.com/guide', '```\nLearn this as a skill\n```',
    'Do not learn this as a skill.', 'Jangan pelajari ini sebagai skill.',
    'Please learn this procedure but do not save a skill.',
    'Pelajari dokumen ini tanpa menyimpan skill.', 'Learn why the sky is blue.',
    '/learn-skill-extra example', 'The source says: /learn-skill example',
    '/learn-extra example', 'The source says: /learn example',
    '/learn --draft-only',
  ])('does not grant direct library writes from this text: %s', text => expect(requestsSkillLearning(text)).toBe(false));
  it('extracts only bounded credential-free current-message links without changing the prompt', () => {
    const text = 'Pelajari [panduan](https://example.com/guide#part). https://example.com/guide https://name:secret@example.com/private https://example.com/api?token=secret';
    expect(learningSourceUrls(text)).toEqual(['https://example.com/guide']);
    expect(learningSourceUrls('https://example.com/' + 'x'.repeat(2100))).toEqual([]);
    expect(learningSourceUrls(Array.from({ length: 20 }, (_, i) => `https://example.com/${i}`).join(' '))).toHaveLength(8);
  });
  it('recognizes draft-only mode only as an explicit command modifier', () => {
    expect(skillLearningCommand('/learn --draft-only This procedure.')).toEqual({ draftOnly: true, empty: false });
    expect(skillLearningCommand('/learn-skill --draft-only\nA procedure.')).toEqual({ draftOnly: true, empty: false });
    expect(skillLearningCommand('/learn --draft-only')).toEqual({ draftOnly: true, empty: true });
    expect(skillLearningCommand('/learn --draft-only-example')).toEqual({ draftOnly: false, empty: false });
    expect(skillLearningCommand('/learn Review the note --draft-only.')).toEqual({ draftOnly: false, empty: false });
    expect(skillLearningCommand('> /learn --draft-only Draft a candidate.')).toBeUndefined();
  });
  it('recognizes current-message skill opt-outs separately from profile settings', () => {
    expect(excludesSkillLearning('Jangan simpan ini sebagai skill.')).toBe(true);
    expect(excludesSkillLearning('Please learn this procedure but do not save a skill.')).toBe(true);
    expect(excludesSkillLearning('Learn this as a skill.')).toBe(false);
  });
});

describe('local work for an explicit skill request', () => {
  const user = { role: 'user', text: 'private prompt' } as const;
  const call = (id: string, name = 'run_command'): ModelMessage => ({
    role: 'assistant', text: '', toolCalls: [{ id, name, input: { path: 'private input' } }],
  });
  const result = (toolCallId: string, isError = false, name = 'run_command'): ModelMessage => ({
    role: 'tool', results: [{ name, toolCallId, content: 'private output', isError }],
  });
  const finish: ModelMessage = { role: 'assistant', toolCalls: [], text: 'private response' };

  it('retains only coarse transitions, including failed checks, and ignores claims or mismatched results', () => {
    const history = [user, call('a'), result('a', true), call('b', 'edit_file'), result('b', false, 'edit_file'),
      call('c'), result('c'), call('d'), result('d'), call('e'), result('other'), call('f', 'custom'), result('f', false, 'custom'), finish];
    expect(localSkillExperience(history)).toEqual(['command (error) → change (returned) → command (returned)']);
    expect(localSkillExperience([user, finish, call('a'), result('a'), finish, user, call('b'), result('b')])).toEqual([]);
    expect(localSkillExperience([user, call('x'), result('x', false, 'read_file'), finish])).toEqual([]);
  });

  const exchange = (...messages: ModelMessage[]): ModelMessage[] => [user, ...messages, finish];
  const step = (id: string, name: string, isError = false): ModelMessage[] => [call(id, name), result(id, isError, name)];

  it('keeps a prior refusal out of later skill summaries', () => {
    expect(localSkillExperience([{ ...user, text: 'Jangan simpan skill dari sini' }, ...step('a', 'edit_file'), finish,
      ...exchange(...step('b', 'read_file'))])).toEqual(['inspect (returned)']);
  });

  it('rejects invalid calls and duplicate or replayed IDs within the same exchange', () => {
    const invalid: ModelMessage = {
      role: 'assistant', text: '', toolCalls: [{ id: 'invalid', name: 'run_command', input: {}, inputError: 'Malformed input' }],
    };
    const duplicates: ModelMessage = {
      role: 'tool', results: [
        { toolCallId: 'duplicate', name: 'edit_file', content: 'claimed success', isError: false },
        { toolCallId: 'duplicate', name: 'edit_file', content: 'another outcome', isError: true },
      ],
    };
    expect(localSkillExperience(exchange(
      invalid, result('invalid'), call('duplicate', 'edit_file'), duplicates,
      ...step('replay', 'read_file'), ...step('replay', 'edit_file'),
    ))).toEqual(['inspect (returned)']);
  });

  it('keeps an older edit, check and repair ahead of repeated newer reads while emitting distinct exchanges in order', () => {
    const failureAndRepair = exchange(...step('a', 'run_command', true), ...step('b', 'edit_file'), ...step('c', 'run_command'));
    const inspections = Array.from({ length: 6 }, () => exchange(...step('a', 'list_files'))).flat();
    const failedInspection = exchange(...step('a', 'list_files', true));
    const otherCommand = exchange(...step('a', 'run_command'));
    expect(localSkillExperience([...failureAndRepair, ...inspections, ...failedInspection, ...otherCommand])).toEqual([
      'command (error) → change (returned) → command (returned)', 'inspect (error)', 'command (returned)',
    ]);
  });

  it('compresses repeated read and search outcomes around a change and a later correction', () => {
    const reads = Array.from({ length: 12 }, (_, index) => step(`read-${index}`, index % 2 ? 'read_file' : 'search_files', index % 2 === 0)).flat();
    expect(localSkillExperience(exchange(
      ...reads, ...step('initial', 'write_file'), ...step('failure', 'run_command', true),
      ...step('fix', 'edit_file'), ...step('check', 'run_command'),
    ))).toEqual(['inspect (error) → inspect (returned) → change (returned) → command (error) → change (returned) → command (returned)']);
  });

  it('keeps a leading inspection, a failed check and recent change and command outcomes within the step bound', () => {
    const actions = Array.from({ length: 14 }, (_, index) => step(`step-${index}`, index % 2 ? 'run_command' : 'edit_file')).flat();
    const [pattern] = localSkillExperience(exchange(...step('open', 'read_file'), ...step('failed', 'run_command', true), ...actions));
    const selected = pattern!.split(' → ');
    expect(selected).toHaveLength(12);
    expect(selected.slice(0, 2)).toEqual(['inspect (returned)', 'command (error)']);
    expect(selected.slice(-2)).toEqual(['change (returned)', 'command (returned)']);
  });

  it('ignores exchanges outside the history bound, including those whose first message is outside it', () => {
    const completed = exchange(...step('1', 'run_command'));
    expect(localSkillExperience([...completed, ...Array(77).fill(user)])).toEqual([]);
  });
});
