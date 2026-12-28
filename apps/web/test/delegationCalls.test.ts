import { describe, expect, it } from 'vitest';
import type { ToolItem, WorkerItem } from '../src/chat/transcript';
import { delegationCalls } from '../src/observe/delegationCalls';

const tool = (name: string): ToolItem => ({
  kind: 'tool', tool: name, activity: 'delegate', id: 'event', callId: 'call', label: 'Review', status: 'ok', files: [],
});

describe('external delegation requests', () => {
  it.each([
    ['mcp__antigravity_agents__start_antigravity_task', 'Antigravity'],
    ['mcp__antigravity-agents__delegate_antigravity_code', 'Antigravity'],
    ['mcp__codex__codex', 'Codex'],
    ['mcp__claude_code__claude_code', 'Claude Code'],
    ['mcp__gemini_cli__gemini', 'Gemini CLI'],
  ])('projects the exact connector %s as a call', (name, target) => {
    expect(delegationCalls([tool(name)])).toEqual([{ id: 'event', target, status: 'ok' }]);
  });
  it('ignores free text, status checks and invocations already attached to a worker', () => {
    const call = tool('mcp__codex__codex');
    const worker: WorkerItem = { kind: 'worker', id: 'spawn', subagentId: 'child', state: 'working', status: 'running', toolCalls: 0, callId: 'call' };
    expect(delegationCalls([call, worker])).toEqual([]);
    expect(delegationCalls([{ ...tool('shell'), label: call.tool, output: call.tool }, tool('mcp__antigravity_agents__check_antigravity_task')])).toEqual([]);
  });
});
