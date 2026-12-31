import type { ToolResultEntry } from '@extalia/runtime';

const changes = new Set(['edit_file', 'write_file', 'apply_patch']);
const reads = new Set(['read_file', 'search_files', 'list_files']);
const limit = 10;

function excerpt(entry: ToolResultEntry): ToolResultEntry {
  const { content } = entry;
  // Legacy command cuts can be 1,999 or 2,000 units at a surrogate boundary.
  const size = entry.name === 'run_command' ? 1_998 : 2_000;
  if (content.length <= size) return entry;
  // A head cut can end on "exit code 0" printed by the command itself.
  // Preserve only the actual host footer, never an arbitrary tail of a log.
  const footer = entry.name === 'run_command' && content.endsWith('\nexit code 0') ? '\nexit code 0' : '';
  const suffix = '\n[truncated]' + footer;
  const head = content.slice(0, size - suffix.length).replace(/[\uD800-\uDBFF]$/u, '');
  return { ...entry, content: head + suffix };
}

/** Only the already admitted, successful results of this Native lead turn. */
export function localLearningEvidence(entries: readonly ToolResultEntry[]): ToolResultEntry[] {
  const usable = entries.filter(item => !item.isError && item.content.trim());
  const selected = new Set<number>();
  const seen = new Set<string>();
  function take(index: number, anchor = false) {
    if (index < 0 || selected.size >= limit || selected.has(index)) return;
    const item = usable[index]!;
    const key = JSON.stringify([item.name, item.content]);
    if (!anchor && seen.has(key)) return;
    seen.add(key);
    selected.add(index);
  }
  function last(matches: (item: ToolResultEntry, index: number) => boolean) {
    for (let index = usable.length - 1; index >= 0; index--) if (matches(usable[index]!, index)) return index;
    return -1;
  }
  const lastEdit = last(item => changes.has(item.name));
  const command = last(item => item.name === 'run_command');
  take(lastEdit, true);
  take(command, true);
  const settled = last((item, index) => index > lastEdit && item.name === 'run_command' && item.content.endsWith('\nexit code 0'));
  take(settled, true);
  if (lastEdit >= 0) {
    take(last((item, index) => index < lastEdit && reads.has(item.name)));
    // Even identical command output before and after an edit represents two different observations.
    if (command > lastEdit) take(last((item, index) => index < lastEdit && item.name === 'run_command'), true);
  }
  take(last(item => item.name === 'skill_source_read'));
  for (let index = usable.length - 1; index >= 0 && selected.size < limit; index--) take(index);
  return [...selected].sort((a, b) => a - b).map(index => excerpt(usable[index]!));
}
