import type { ModelMessage } from '@extalia/runtime';

export function hasLearningSourceLink(prompt: string): boolean {
  return /https?:\/\/[^\s<>"'`]+/iu.test(prompt);
}

/** A current-message refusal also suppresses the profile curator's skill output. */
export function excludesSkillLearning(prompt: string): boolean {
  const first = prompt.trim().split(/[\r\n]/u, 1)[0]!.slice(0, 1_000);
  return /(?:do\s+not|don't|never|jangan|tanpa)\s+(?:save|store|create|add|learn|simpan|menyimpan|buat|membuat|tambahkan|pelajari)[^.!?\n]{0,60}\bskills?\b/iu.test(first);
}

/** Current user-message admission metadata, never a scan of history or source files. */
export function learningSourceUrls(prompt: string): string[] {
  const urls = new Set<string>();
  for (const match of prompt.matchAll(/https?:\/\/[^\s<>"'`]+/giu)) {
    const value = match[0].replace(/[),.;!?\]}]+$/u, '');
    if (value.length > 2_048) continue;
    try {
      const url = new URL(value);
      if (url.username || url.password || url.search) continue;
      url.hash = '';
      urls.add(url.href);
      if (urls.size === 8) break;
    } catch { /* Malformed source text is not a network destination. */ }
  }
  return [...urls];
}

export function skillLearningCommand(prompt: string): { draftOnly: boolean; empty: boolean } | undefined {
  const command = /^\/learn(?:-skill)?(?=\s|$)(?:[ \t]+(--draft-only)(?=\s|$))?/u.exec(prompt);
  if (!command) return undefined;
  return { draftOnly: Boolean(command[1]), empty: !prompt.slice(command[0].length).trim() };
}

/** A direct learning request, rather than instructions quoted by a document or model. */
export function requestsSkillLearning(prompt: string): boolean {
  const first = prompt.trim().split(/[\r\n]/u, 1)[0]!.slice(0, 1_000);
  const directCommand = skillLearningCommand(first)?.empty === false;
  const prefix = '(?:(?:please|tolong|mohon|silakan|silahkan)\\s+|(?:can|could|would)\\s+you\\s+|bisa(?:kah)?(?:\\s+(?:kamu|anda))?\\s+)?';
  const directLearning = new RegExp(`^${prefix}(?:learn|study|pelajari|belajarlah)\\b`, 'iu').test(first);
  const target = '(?:this(?:\\s+(?:procedure|workflow|guide|pattern|method))?|it|ini|prosedur\\s+ini|langkah\\s+ini|cara\\s+ini)';
  const directSave = new RegExp(`^${prefix}(?:create|save|add|update|buat(?:kan)?|simpan|tambahkan|perbarui)\\s+(?:${target}\\s+(?:as|into|sebagai|menjadi)\\s+)?(?:(?:a|an|new|reusable|user|my|sebuah|satu)\\s+){0,3}skills?\\b`, 'iu').test(first)
    || new RegExp(`^${prefix}(?:turn|convert|extract|distill|jadikan|ubah)\\s+(?:${target}\\s+)?(?:into|as|to|from\\s+this|menjadi|sebagai|ke)\\s+(?:(?:a|an|new|reusable|user|my|sebuah|satu)\\s+){0,3}skills?\\b`, 'iu').test(first);
  if (!directCommand && !directSave && !directLearning) return false;
  // Respect an explicit instruction to keep the current material out of the library.
  if (excludesSkillLearning(prompt)) return false;
  return directCommand || directSave || /\bskills?\b/iu.test(first) || hasLearningSourceLink(prompt);
}

type LocalAction = 'inspect' | 'change' | 'command';
type LocalStep = `${LocalAction} (${'error' | 'returned'})`;

const localTools = new Map<string, LocalAction>([
  ['list_files', 'inspect'], ['search_files', 'inspect'], ['read_file', 'inspect'],
  ['write_file', 'change'], ['edit_file', 'change'], ['run_command', 'command'],
]);
const HISTORY_LIMIT = 80;
const STEP_LIMIT = 12;
const EXCHANGE_LIMIT = 3;

const isInspection = (step: LocalStep) => step.startsWith('inspect');

function lastActionIndex(steps: LocalStep[], action: LocalAction): number {
  return Math.max(steps.lastIndexOf(`${action} (error)`), steps.lastIndexOf(`${action} (returned)`));
}

function recordStep(steps: LocalStep[], step: LocalStep): void {
  const previous = steps.at(-1);
  if (step === previous) return;
  // Keep the latest occurrence of each outcome in an uninterrupted inspection run.
  if (previous && isInspection(step) && isInspection(previous) && steps.at(-2) === step) steps.splice(-2, 1);
  steps.push(step);
}

function selectSteps(steps: LocalStep[]): LocalStep[] {
  if (steps.length <= STEP_LIMIT) return steps;
  const latestChange = lastActionIndex(steps, 'change');
  const indices = steps.map((_, index) => index).reverse();
  const kept = new Set([
    0, latestChange,
    steps.lastIndexOf('change (returned)'),
    latestChange > 0 ? steps.lastIndexOf('command (error)', latestChange - 1) : -1,
    lastActionIndex(steps, 'command'),
  ].filter(index => index >= 0));
  // Give the remaining space to recent changes and commands before spare reads.
  for (const index of [...indices.filter(index => !isInspection(steps[index]!)), ...indices]) {
    if (kept.size === STEP_LIMIT) break;
    kept.add(index);
  }
  return steps.filter((_, index) => kept.has(index));
}

function patternPriority(steps: LocalStep[]): number {
  const change = lastActionIndex(steps, 'change');
  const command = lastActionIndex(steps, 'command');
  const returnedChange = steps.lastIndexOf('change (returned)');
  return Number(change >= 0) + Number(command >= 0) + Number(returnedChange >= 0)
    + Number(change >= 0 && change === returnedChange && command > change);
}

/**
 * Summarize only the history already admitted for this Native lead. Matched
 * tool outcomes supply fixed labels. A command result gives no evidence of
 * what it checked, and a final assistant message gives no evidence of success.
 */
export function localSkillExperience(history: readonly ModelMessage[]): string[] {
  const examples = new Map<string, { index: number; priority: number }>();
  const recent = history.slice(-HISTORY_LIMIT);
  let steps: LocalStep[] = [];
  let inTurn = false;
  const seen = new Set<string>();
  for (const [index, message] of recent.entries()) {
    if (message.role === 'user') {
      inTurn = typeof message.text === 'string' && !excludesSkillLearning(message.text);
      steps = [];
      seen.clear();
      continue;
    }
    if (!inTurn) continue;
    if (message.role === 'assistant' && Array.isArray(message.toolCalls) && !message.toolCalls.length) {
      if (steps.length && typeof message.text === 'string' && message.text.trim()) {
        const pattern = selectSteps(steps);
        examples.set(pattern.join(' → '), { index, priority: patternPriority(pattern) });
      }
      inTurn = false;
      continue;
    }
    const prior = recent[index - 1];
    if (message.role !== 'tool' || prior?.role !== 'assistant' || !Array.isArray(prior.toolCalls)
      || !Array.isArray(message.results) || message.results.length > 32 || prior.toolCalls.length > 32) continue;
    for (const result of message.results) {
      const action = localTools.get(result?.name);
      if (!action || typeof result?.toolCallId !== 'string' || !result.toolCallId || result.toolCallId.length > 256
        || typeof result.isError !== 'boolean' || seen.has(result.toolCallId)) continue;
      const calls = prior.toolCalls.filter(call => call?.id === result.toolCallId);
      if (calls.length !== 1 || calls[0]?.name !== result.name || calls[0].inputError
        || message.results.filter(other => other?.toolCallId === result.toolCallId).length !== 1) continue;
      seen.add(result.toolCallId);
      recordStep(steps, `${action} (${result.isError ? 'error' : 'returned'})`);
    }
  }
  return [...examples]
    .sort(([, a], [, b]) => b.priority - a.priority || b.index - a.index)
    .slice(0, EXCHANGE_LIMIT)
    .sort(([, a], [, b]) => a.index - b.index)
    .map(([summary]) => summary);
}
