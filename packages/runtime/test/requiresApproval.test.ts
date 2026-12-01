import type { EventBody } from '@extalia/protocol';
import { describe, expect, it, vi } from 'vitest';
import { runTurn, type AnyTool, type ModelProvider, type ModelRequest, type ModelResult, type ToolAccess } from '../src/index.js';

function scripted(steps: ModelResult[]): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    api: 'openai-chat',
    requests,
    listModels: async () => [],
    async complete(request) {
      requests.push({ ...request, messages: [...request.messages] });
      const step = steps.shift();
      if (!step) throw new Error('no more steps');
      return step;
    },
  };
}

const call = (id: string, input: Record<string, unknown>): ModelResult => ({ text: '', toolCalls: [{ id, name: 'run_command', input }], stop: 'tool_use' });
const done: ModelResult = { text: 'Done.', toolCalls: [], stop: 'end' };

function commandTool(ran: string[]): AnyTool {
  return {
    name: 'run_command', description: 'Run a command', access: 'execute', kind: 'command',
    parameters: { type: 'object', properties: { command: { type: 'string' }, network: { type: 'boolean' } }, required: ['command'] },
    describe: input => ({ label: `Running ${String(input.command)}` }),
    requiresApproval: input => input.network === true,
    run: async input => { ran.push(String(input.command)); return { ok: true, output: 'ran' }; },
  };
}

function run(steps: ModelResult[], approve: () => 'once' | 'session' | 'reject') {
  const ran: string[] = [];
  const events: EventBody[] = [];
  const sessionGrants = new Set<ToolAccess>();
  const requestApproval = vi.fn(async () => approve());
  let n = 0;
  const result = runTurn({
    provider: scripted(steps), system: 'sys', history: [], prompt: 'Go', tools: [commandTool(ran)],
    permissions: { fileWrite: 'allow', commands: 'allow' }, sessionGrants,
    emit: body => events.push(body), requestApproval, signal: new AbortController().signal, newId: () => `id${n++}`,
  });
  return { ran, events, sessionGrants, requestApproval, result };
}

describe('tool calls that always need their own approval', () => {
  it('runs an ordinary command without asking when the workspace allows commands', async () => {
    const h = run([call('c1', { command: 'pnpm test' }), done], () => 'once');
    await h.result;
    expect(h.requestApproval).not.toHaveBeenCalled();
    expect(h.ran).toEqual(['pnpm test']);
  });

  it('asks for every network command even when commands are allowed', async () => {
    const h = run([call('c1', { command: 'pnpm install', network: true }), call('c2', { command: 'pnpm install', network: true }), done], () => 'once');
    await h.result;
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
    expect(h.ran).toEqual(['pnpm install', 'pnpm install']);
    expect(h.events.filter(event => event.type === 'approval.requested')).toHaveLength(2);
  });

  it('never turns "allow for this session" into a session grant for a network command', async () => {
    const h = run([call('c1', { command: 'pnpm install', network: true }), call('c2', { command: 'pnpm install', network: true }), done], () => 'session');
    await h.result;
    expect(h.requestApproval).toHaveBeenCalledTimes(2);
    expect(h.sessionGrants.size).toBe(0);
  });

  it('does not run a network command the user declined', async () => {
    const h = run([call('c1', { command: 'pnpm install', network: true }), done], () => 'reject');
    await h.result;
    expect(h.ran).toEqual([]);
  });
});
