import { sourceLabel } from '@extalia/core';
import type { ToolItem, TranscriptItem } from '../chat/transcript';

// A connector invocation proves a request, not a running worker. Never inspect
// prompts, arguments, shell commands or output to infer an agent identity.
const targets = new Map([
  ['antigravity_agents__start_antigravity_task', 'antigravity'],
  ['antigravity_agents__delegate_antigravity_code', 'antigravity'],
  ['antigravity_agents__consult_antigravity', 'antigravity'],
  ['codex__codex', 'codex'],
  ['codex__codex_reply', 'codex'],
  ['claude_code__claude_code', 'claude-code'],
  ['claude__claude', 'claude-code'],
  ['gemini_cli__gemini', 'gemini-cli'],
]);

export function delegationCalls(items: readonly TranscriptItem[]) {
  const result: { id: string; target: string; status: ToolItem['status'] }[] = [];
  const confirmed = new Set(items.flatMap(item => item.kind === 'worker' && item.callId ? [item.callId] : []));
  for (const item of items) {
    if (item.kind !== 'tool' || (item.callId && confirmed.has(item.callId))) continue;
    const target = targets.get(item.tool.replace(/^mcp__/, '').replaceAll('-', '_'));
    if (target) result.push({ id: item.id, target: sourceLabel(target), status: item.status });
  }
  return result;
}
