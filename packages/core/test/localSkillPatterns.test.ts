import type { ActivityKind, BodyOf, EventBody, ExtaliaEvent } from '@extalia/protocol';
import { describe, expect, it } from 'vitest';
import { localSkillPatterns } from '../src/index.js';

const source = { runtime: 'extalia-native', adapter: 'extalia-native', channel: 'stream' } as const;
const prompt: EventBody = { type: 'prompt.submitted', text: 'Private prompt content', via: 'extalia' };
const completed: EventBody = { type: 'turn.completed', summary: 'Private response content' };
const noise: EventBody = { type: 'model.delta', text: 'Private model content' };

function log(sessionId: string) {
  let seq = 0;
  const events: ExtaliaEvent[] = [];
  function add(body: EventBody, overrides: Partial<ExtaliaEvent> = {}) {
    const event: ExtaliaEvent = {
      v: 'extalia.v0', id: `${sessionId}-${++seq}`, at: '2026-01-01T00:00:00Z', seq,
      sessionId, source, agentId: 'primary', body, ...overrides,
    };
    events.push(event);
    return event;
  }
  return { sessionId, events, add, turn: (...bodies: EventBody[]) => [prompt, ...bodies, completed].map(body => add(body)) };
}

const toolKinds = new Map<string, ActivityKind>([
  ['list_files', 'read'], ['search_files', 'search'], ['read_file', 'read'],
  ['write_file', 'edit'], ['edit_file', 'edit'], ['run_command', 'command'], ['automatic_learning', 'delegate'],
]);

function tool(tool: string, toolCallId = tool, ok = true): [BodyOf<'tool.started'>, BodyOf<'tool.completed'>] {
  const kind = toolKinds.get(tool) ?? 'tool';
  return [
    { type: 'tool.started', tool, toolCallId, kind, label: 'Private call', target: 'private-file.md' },
    { type: 'tool.completed', tool, toolCallId, kind, label: 'Private result', ok, output: 'Private tool output' },
  ];
}

const inspect = tool('read_file');
const change = tool('edit_file');
const command = tool('run_command');

function pattern(steps: string[], turns = 1, sessions = 1, errorTurns = 0, commandAfterChangeTurns = 0) {
  return { steps, turns, sessions, errorTurns, commandAfterChangeTurns };
}

describe('localSkillPatterns', () => {
  it('groups distinct prompts across selected sessions with no raw material or duplicate counts', () => {
    const first = log('private-session-1');
    const second = log('private-session-2');
    const replay = first.turn(...inspect, ...tool('search_files'), ...change, ...command);
    first.turn(...inspect, ...change, ...command);
    first.events.push(...replay);
    first.turn(...change, ...inspect, ...command, ...tool('edit_file', 'second-edit'));
    second.turn(...inspect, ...change, ...command);

    const patterns = localSkillPatterns([first, second, first]);
    expect(patterns).toEqual([
      pattern(['inspect', 'change', 'command'], 3, 2, 0, 3),
      pattern(['change', 'inspect', 'command', 'change']),
    ]);
    expect(JSON.stringify(patterns)).not.toMatch(/private|edit_file|run_command|read_file/i);
    expect(localSkillPatterns([second, first])).toEqual(patterns);
  });

  it('requires Native primary Extalia prompts and ignores imported events and other sessions', () => {
    const selected = log('selected');
    const foreign = log('foreign');
    const observed = { runtime: 'codex', channel: 'transcript', adapter: 'codex' } as const;
    const imported = { ...source, channel: 'import' } as const;
    selected.add(prompt, { source: imported });
    [...change, completed].forEach(body => selected.add(body));
    selected.add({ ...prompt, via: 'native' });
    [...change, completed].forEach(body => selected.add(body));
    selected.add(prompt, { agentId: 'worker' });
    [...change, completed].forEach(body => selected.add(body));
    selected.add(prompt);
    selected.events.push(...foreign.turn(...command));
    [...tool('run_command'), completed].forEach(body => selected.add(body, { source: observed }));
    selected.add(change[0]);
    selected.add(change[1]);
    selected.add(completed);

    expect(localSkillPatterns([selected])).toEqual([pattern(['change'])]);
  });

  it('excludes correlated missions, task activity and delegation', () => {
    const selected = log('selected');
    selected.add(prompt, { correlationId: 'mission' });
    [...change, completed].forEach(body => selected.add(body, { correlationId: 'mission' }));
    const rosterEntry = { type: 'subagent.spawned', subagentId: 'worker' } as const;
    selected.turn(rosterEntry, ...change);
    selected.turn(rosterEntry, ...command, { type: 'subagent.state', subagentId: 'worker', state: 'working' });
    selected.add(prompt);
    selected.add(change[0]);
    selected.add(change[1], { taskId: 'delegated' });
    selected.add(completed);
    selected.turn(...change, { type: 'task.created', title: 'Task' });
    selected.turn({ type: 'tool.started', kind: 'delegate', tool: 'delegate_task', toolCallId: 'delegate', label: 'Delegate' }, ...command);
    selected.add(prompt);
    selected.add(command[0], { agentId: 'worker' });
    selected.add(command[1], { agentId: 'worker' });
    selected.add(completed);

    expect(localSkillPatterns([selected])).toEqual([pattern(['change'])]);
  });

  it('honors refusals anywhere in a submitted prompt and in later steering', () => {
    const selected = log('selected');
    for (const text of ['Fix this.\nJangan simpan skill.', 'Please do not learn skills from this.', 'Don’t create a skill for this.']) {
      selected.add({ ...prompt, text });
      [...change, completed].forEach(body => selected.add(body));
    }
    selected.turn(...change, { type: 'user.intervention', action: 'steer', text: 'Never store this as a skill.' });
    selected.turn(...change);

    expect(localSkillPatterns([selected])).toEqual([pattern(['change'])]);
  });

  it('accepts only completed turns with matched and well-formed local tool pairs', () => {
    const selected = log('selected');
    selected.add(command[1]);
    selected.add(prompt);
    selected.add(change[0]);
    selected.add(change[1]);
    selected.add({ type: 'turn.failed', error: 'Private failure' });
    selected.add(completed);
    selected.turn(command[1], ...change);
    selected.turn(...change, command[0]);
    selected.turn(...command, change[0], tool('write_file', 'edit_file')[1]);
    const absentCallId: BodyOf<'tool.started'> = { type: 'tool.started', tool: 'run_command', kind: 'command', label: 'Command' };
    selected.turn(...change, absentCallId);
    selected.turn(...change, { ...command[0], toolCallId: 'duplicate' }, ...tool('run_command', 'duplicate'));
    selected.turn(...change, command[0], { ...command[1], ok: 'true' } as unknown as EventBody);
    selected.turn(...change, { type: 'user.intervention', action: 'cancel' });
    selected.turn(...command, { type: 'session.ended' });
    selected.add(prompt);
    selected.add(change[0]);
    selected.add(change[1]);

    expect(localSkillPatterns([selected])).toEqual([]);
  });

  it('ignores noisy actions and records errors and later successful commands as context', () => {
    const selected = log('selected');
    selected.turn(...inspect, ...tool('list_files'), ...tool('custom_tool'));
    selected.turn(...inspect, ...tool('run_command', 'bad-command', false));
    selected.turn(...tool('edit_file', 'failed', false));
    selected.turn(...change, ...tool('automatic_learning', 'background', false), ...command);
    selected.turn(...tool('read_file', 'bad-read', false), ...change, ...tool('run_command', 'bad-command', false), ...command);
    selected.turn(...change, ...command, ...tool('write_file', 'bad-write', false));
    selected.turn(...command, ...change, ...tool('custom_tool'), { type: 'command.completed', exitCode: 0 });

    expect(localSkillPatterns([selected])).toEqual([
      pattern(['change', 'command'], 3, 1, 2, 2),
      pattern(['command', 'change']),
    ]);
  });

  it('bounds events, turns, sessions and the number and size of suggestions', () => {
    const earlier = log('earlier');
    earlier.turn(...command);
    for (let index = 0; index < 4_001; index++) earlier.add(noise);
    earlier.turn(...change);
    expect(localSkillPatterns([earlier])).toEqual([pattern(['change'])]);

    const recent = log('recent');
    recent.turn(...command);
    for (let index = 0; index < 34; index++) recent.turn(...change);
    const other = log('other');
    const fourth = log('fourth');
    fourth.turn(...command);
    expect(localSkillPatterns([earlier, recent, other, fourth])).toEqual([pattern(['change'], 33, 2)]);

    const many = log('many');
    for (let length = 1; length < 15; length++) {
      const bodies = Array.from({ length }, (_, index) => tool(index % 2 ? 'run_command' : 'edit_file', `${index}`)).flat();
      many.turn(...bodies);
    }
    const suggestions = localSkillPatterns([many]);
    expect(suggestions.map(item => item.steps.length)).toEqual([12, 11, 10, 9, 8, 7]);
  });
});
