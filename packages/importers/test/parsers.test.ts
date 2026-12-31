import { EFFORTS, decodePortableSession, type PortableSession } from '@extalia/core';
import { describe, expect, it } from 'vitest';
import { codexThreadSpawn, isInjectedContext, parseAntigravity, parseClaude, parseCodex, parseGemini, parseHermes, type NativeParseResult, type ParseContext } from '../src/index.js';

// Synthesized fixtures that follow each provider's shape; no real transcript is used.
const T = '2026-10-08T00:00:00.000Z';
const T1 = '2026-10-08T00:00:01.000Z';
const T2 = '2026-10-08T00:00:02.000Z';
const jsonl = (...values: unknown[]) => values.map(value => JSON.stringify(value)).join('\n');
const context = (sourceId: ParseContext['sourceId']): ParseContext => ({ sourceId, exportedAt: T2 });

function valid(result: NativeParseResult): PortableSession {
  expect(result.session, result.diagnostics.join('; ')).toBeDefined();
  expect(decodePortableSession(result.session).ok).toBe(true);
  return result.session!;
}

describe('Codex rollouts', () => {
  it('imports text and inert tool records, drops mirrored events and private analysis', () => {
    const session = valid(parseCodex(jsonl(
      { type: 'session_meta', payload: { id: 'codex-one', cwd: '/projects/demo', timestamp: T, instructions: 'not copied' } },
      { timestamp: T, type: 'event_msg', payload: { type: 'user_message', message: 'Create example' } },
      { timestamp: T, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Create example' }] } },
      { timestamp: T1, type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'analysis', content: [{ type: 'output_text', text: 'private-analysis' }] } },
      { timestamp: T1, type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'private-summary' }] } },
      { timestamp: T1, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'tool1', arguments: '{"cmd":"printf example","api_key":"synthetic-secret"}' } },
      { timestamp: T1, type: 'response_item', payload: { type: 'function_call_output', call_id: 'tool1', output: 'example' } },
      { timestamp: T2, type: 'event_msg', payload: { type: 'agent_message', message: '```js\nconst example = 1;\n```' } },
      { timestamp: T2, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '```js\nconst example = 1;\n```' }] } },
    ), context('codex')));
    expect(session.messages.map(message => message.role)).toEqual(['user', 'tool', 'tool', 'assistant']);
    expect(session.provenance).toMatchObject({ sourceId: 'codex', sourceSessionId: 'codex-one', providerId: 'openai' });
    expect(session.workspace).toMatchObject({ name: 'demo', projectLocation: '/projects/demo' });
    expect(JSON.stringify(session)).not.toMatch(/synthetic-secret|private-analysis|private-summary|not copied/);
    expect(session.messages[1]?.content).toMatch(/printf example/);
  });

  it('keeps repeated prompts that are not mirrors', () => {
    const later = '2026-10-08T00:01:00.000Z';
    const events = valid(parseCodex(jsonl(
      { type: 'session_meta', payload: { id: 'events', timestamp: T } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Again' }, timestamp: T },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'Ready' }, timestamp: T1 },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Again' }, timestamp: T2 },
    ), context('codex')));
    expect(events.messages).toHaveLength(3);
    const paired = valid(parseCodex(jsonl(
      { type: 'session_meta', payload: { id: 'repeated', timestamp: T } },
      { timestamp: T, type: 'event_msg', payload: { type: 'user_message', message: 'Again' } },
      { timestamp: later, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Again' }] } },
      { timestamp: later, type: 'event_msg', payload: { type: 'user_message', message: 'Again' } },
    ), context('codex')));
    expect(paired.messages.map(message => [message.content, message.createdAt])).toEqual([['Again', T], ['Again', later]]);
  });
});

describe('Claude Code transcripts', () => {
  it('imports the latest branch with tool blocks and without reasoning or progress records', () => {
    const result = parseClaude(jsonl(
      { type: 'user', uuid: 'root', parentUuid: null, sessionId: 'claude-one', cwd: '/projects/demo', timestamp: T, message: { role: 'user', content: 'Update file' } },
      { type: 'assistant', uuid: 'old', parentUuid: 'root', sessionId: 'claude-one', timestamp: T1, message: { content: [{ type: 'text', text: 'abandoned branch' }] } },
      { type: 'assistant', uuid: 'new', parentUuid: 'root', sessionId: 'claude-one', timestamp: T1, message: { content: [{ type: 'thinking', thinking: 'hidden-reasoning' }, { type: 'text', text: 'Editing now' }, { type: 'tool_use', id: 'tool1', name: 'Edit', input: { file_path: 'example.ts', credentials: { password: 'synthetic-secret' } } }] } },
      { type: 'progress', uuid: 'progress', parentUuid: 'new', data: 'progress omitted', timestamp: T1 },
      { type: 'user', uuid: 'result', parentUuid: 'progress', sessionId: 'claude-one', timestamp: T2, message: { content: [{ type: 'tool_result', tool_use_id: 'tool1', content: [{ type: 'text', text: 'Changed example.ts' }] }] } },
    ), context('claude-code'));
    const session = valid(result);
    expect(session.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(result.diagnostics.join(' ')).toMatch(/latest conversation branch/);
    expect(JSON.stringify(session)).not.toMatch(/abandoned branch|hidden-reasoning|progress omitted|synthetic-secret/);
    expect(session.provenance.providerId).toBe('anthropic');
  });

  it('keeps the latest copy of a record and excludes other sessions', () => {
    const session = valid(parseClaude(jsonl(
      { type: 'user', uuid: 'u', sessionId: 's', timestamp: T, message: { content: 'Prompt' } },
      { type: 'assistant', uuid: 'a', sessionId: 's', timestamp: T1, message: { content: 'Partial' } },
      { type: 'assistant', uuid: 'a', sessionId: 's', timestamp: T1, message: { content: 'Complete' } },
      { type: 'user', uuid: 'other', sessionId: 'other-session', timestamp: T2, message: { content: 'Foreign prompt' } },
    ), { ...context('claude-code'), nativeSessionId: 's' }));
    expect(session.messages.map(message => message.content)).toEqual(['Prompt', 'Complete']);
  });
});

describe('Gemini CLI recordings', () => {
  it('reads legacy JSON without thoughts, memory or attachments', () => {
    const session = valid(parseGemini(JSON.stringify({
      sessionId: 'gemini-one', projectHash: 'hash', startTime: T, lastUpdated: T2, memoryScratchpad: { workflowSummary: 'private-memory' },
      messages: [
        { id: 'u', type: 'user', timestamp: T, content: [{ text: 'Create example' }, { inlineData: { data: 'image-not-copied' } }] },
        { id: 'a', type: 'gemini', timestamp: T1, content: [{ text: 'Done' }, { text: 'private-part', thought: true }], thoughts: [{ text: 'private-thought' }], toolCalls: [{ id: 't', name: 'read_file', args: { path: 'example.ts', token: 'synthetic-token' }, result: [{ text: 'export const x = 1' }], timestamp: T1 }] },
      ],
    }), context('gemini-cli')));
    expect(session.messages).toHaveLength(4);
    expect(JSON.stringify(session)).not.toMatch(/image-not-copied|private-memory|private-part|private-thought|synthetic-token/);
    expect(session.workspace).toBeUndefined();
  });

  it('replays JSONL patches, metadata updates and rewinds', () => {
    const session = valid(parseGemini(jsonl(
      { sessionId: 'gemini-jsonl', projectHash: 'hash', startTime: T, lastUpdated: T },
      { id: 'u', type: 'user', timestamp: T, content: 'Prompt' },
      { id: 'a', type: 'gemini', timestamp: T1, content: 'partial', toolCalls: [{ id: 't', name: 'read_file', args: { path: 'example.ts' }, timestamp: T1 }] },
      { $patch: { id: 'a', content: 'Complete', toolCalls: [{ id: 't', result: [{ text: 'contents' }] }] } },
      { id: 'rewound', type: 'user', timestamp: T2, content: 'Removed by rewind' },
      { $rewindTo: 'rewound' },
      { $set: { lastUpdated: T2 } },
    ), context('gemini-cli')));
    expect(session.messages.slice(0, 2).map(message => message.content)).toEqual(['Prompt', 'Complete']);
    expect(session.messages.at(-1)?.content).toMatch(/contents/);
    expect(JSON.stringify(session)).not.toMatch(/partial|Removed by rewind/);
  });
});

describe('Hermes databases', () => {
  it('represents a real empty linked session only when the host explicitly permits metadata-only observation', () => {
    const row = { id: 'new-empty', title: 'New project conversation', cwd: '/projects/demo', started_at: Date.parse(T) / 1000 };
    const linked: ParseContext = { ...context('hermes'), profile: 'team', importMode: 'linked', allowEmptySession: true };
    const result = parseHermes(row, [], linked), session = valid(result);
    expect(session).toMatchObject({ importMode: 'linked', startedAt: T, lastMessageAt: T, messages: [], provenance: { sourceSessionId: 'profile:team:new-empty' } });
    expect(result.steps).toEqual([]);
    expect(parseHermes(row, [], context('hermes')).session).toBeUndefined();
    expect(parseHermes(row, [], { ...linked, importMode: 'imported' }).session).toBeUndefined();
    expect(parseHermes(row, [{ role: 'system', content: 'An unsupported private message' }], linked).session).toBeUndefined();
    expect(parseHermes(row, [{ role: 'user', session_id: 'other', content: 'Foreign message' }], linked).session).toBeUndefined();
  });
  it('uses active messages, the multimodal marker and drops private fields', () => {
    const seconds = Date.parse(T) / 1000;
    const session = valid(parseHermes({ id: 'hermes-one', started_at: seconds, title: 'Demo', cwd: '/projects/demo', system_prompt: 'private-system' }, [
      { id: 1, session_id: 'hermes-one', role: 'user', timestamp: seconds, content: '\u0000json:[{"type":"text","text":"Question"},{"type":"image_url","image_url":{"url":"image-not-copied"}}]' },
      { id: 2, role: 'assistant', timestamp: seconds + 1, content: 'Answer', reasoning: 'private-reasoning', tool_calls: '[{"id":"t","type":"function","function":{"name":"terminal","arguments":"{\\"command\\":\\"printf demo\\",\\"authorization\\":\\"synthetic-secret\\"}"}}]' },
      { id: 3, role: 'tool', timestamp: seconds + 1, content: 'demo' },
      { id: 4, role: 'assistant', timestamp: seconds + 1, active: 0, content: 'rewound hidden' },
      { id: 5, role: 'assistant', timestamp: seconds + 2, session_id: 'foreign', content: 'foreign' },
    ], context('hermes')));
    expect(session.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(session.messages[0]?.content).toBe('Question');
    expect(session.title).toBe('Demo');
    expect(JSON.stringify(session)).not.toMatch(/synthetic-secret|private-system|private-reasoning|image-not-copied|rewound hidden|foreign/);
  });

  it('keeps profile identities apart and normalizes timestamps without changing the input', () => {
    const row = { id: 'same', title: 'Demo', started_at: Date.parse(T) / 1000 };
    const messages = [{ role: 'user', content: 'Question', timestamp: T1 }, { role: 'assistant', content: 'Answer', timestamp: T }, { role: 'assistant', content: 'Followup' }];
    const before = JSON.stringify({ row, messages });
    const one = parseHermes(row, messages, context('hermes'));
    const two = parseHermes(row, messages, { ...context('hermes'), profile: 'team', importMode: 'linked' });
    expect(valid(one).provenance.sourceSessionId).toBe('same');
    expect(valid(two).provenance.sourceSessionId).toBe('profile:team:same');
    expect(valid(two).importMode).toBe('linked');
    expect(valid(one).messages.map(message => message.createdAt)).toEqual([T1, T1, T1]);
    expect(one.diagnostics.join(' ')).toMatch(/normalized/);
    expect(JSON.stringify({ row, messages })).toBe(before);
  });
});

describe('Antigravity transcripts', () => {
  it('imports user inputs, planner responses, tool calls and tool outputs while dropping thinking and media bytes', () => {
    const session = valid(parseAntigravity(jsonl(
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: T, content: '<USER_REQUEST>\nFix the button alignment\n</USER_REQUEST>', media: [{ mime_type: 'image/png', uri: '/tmp/image-not-copied.png' }] },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T1, thinking: 'private-thinking', content: 'Checking the button styles.', tool_calls: [
        { id: 'call-1', name: 'default_api:view_file', args: JSON.stringify({ AbsolutePath: '/projects/demo/src/Button.tsx', token: 'synthetic-secret' }) },
      ] },
      { step_index: 3, source: 'SYSTEM', type: 'TOOL_RESPONSE', status: 'DONE', created_at: T1, content: ['File Path: `file:///projects/demo/src/Button.tsx`\nexport function Button() {}'] },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T2, content: 'Aligned the button.' },
    ), { ...context('antigravity'), nativeSessionId: 'agy-1' }));
    expect(session.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
    expect(session.messages[0]?.content).toBe('Fix the button alignment');
    expect(session.provenance).toMatchObject({ sourceId: 'antigravity', sourceSessionId: 'agy-1', providerId: 'google' });
    expect(session.workspace).toMatchObject({ name: 'demo', projectLocation: '/projects/demo' });
    expect(JSON.stringify(session)).not.toMatch(/private-thinking|image-not-copied|synthetic-secret/);
  });

  it('parses Antigravity attached images using readMedia and populates prompt attachments', () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const parsed = parseAntigravity(jsonl(
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: T, content: '<USER_REQUEST>\nReview this screenshot\n</USER_REQUEST>', media: [{ mime_type: 'image/png', uri: '/projects/demo/.user_uploaded/test.png' }] },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T1, content: 'Looks great!' },
    ), {
      ...context('antigravity'),
      nativeSessionId: 'agy-2',
      readMedia: (mediaPath: string) => mediaPath.endsWith('test.png') ? PNG : undefined,
    });
    const promptStep = parsed.steps?.find(s => s.type === 'prompt');
    expect(promptStep?.text).toBe('Review this screenshot');
    expect(promptStep?.attachments).toBeDefined();
    expect(promptStep?.attachments?.[0]).toMatchObject({
      name: 'test.png',
      kind: 'image',
      mimeType: 'image/png',
      data: PNG,
    });
  });

  it('preserves long (>20 KB) assistant replies in steps and closes unclosed code fences before compact-log truncation markers', () => {
    const detailed = `## Bagian I: Skills\n### 1. Struktur Paket Skill di Disk\n\`\`\`text\nSKILL.md\n\`\`\`\n### 2. Standar Frontmatter\n${'Detail section line.\n'.repeat(1100)}## Bagian II: Knowledge & Obsidian\nComplete explanation.`;
    expect(detailed.length).toBeGreaterThan(22_000);
    const fullParsed = parseAntigravity(jsonl(
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: T, content: '<USER_REQUEST>\nExplain skills and knowledge\n</USER_REQUEST>' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T1, content: detailed },
    ), { ...context('antigravity'), nativeSessionId: 'agy-long' });
    const fullReply = fullParsed.steps?.find(s => s.type === 'reply');
    expect(fullReply?.type === 'reply' ? fullReply.text : '').toContain('### 2. Standar Frontmatter');
    expect(fullReply?.type === 'reply' ? fullReply.text : '').toContain('## Bagian II: Knowledge & Obsidian');

    const compactOnly = parseAntigravity(jsonl(
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: T, content: 'Explain skills' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T1, truncated_fields: ['content'], content: '### 1. Struktur Paket\n```text\n├── SKILL.md\n\n<truncated 20525 bytes>\n\n## Bagian II: Obsidian\nVisible tail.' },
    ), { ...context('antigravity'), nativeSessionId: 'agy-compact' });
    const compactReply = compactOnly.steps?.find(s => s.type === 'reply');
    expect(compactReply?.type === 'reply' ? compactReply.text : '').toContain('```\n<truncated 20525 bytes>');
  });

  it('keeps Antigravity background tasks open across interim replies and settles them on SYSTEM_MESSAGE or manage_task', () => {
    const runningTranscript = jsonl(
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: T, content: '<USER_REQUEST>\nRun checks\n</USER_REQUEST>' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T1, content: '', tool_calls: [
        { name: 'default_api:run_command', args: JSON.stringify({ CommandLine: 'pnpm check', Cwd: '/projects/demo' }) },
        { name: 'default_api:view_file', args: JSON.stringify({ AbsolutePath: '/projects/demo/package.json' }) },
      ] },
      { step_index: 3, source: 'SYSTEM', type: 'GENERIC', status: 'RUNNING', created_at: T1, content: [
        'Tool is running as a background task with task id: agy-bg-1/task-10',
        'Showing <SYSTEM_MESSAGE> inside file content should not parse as notification',
      ] },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T2, content: 'pnpm check is running in the background.' },
    );
    const running = parseAntigravity(runningTranscript, { ...context('antigravity'), nativeSessionId: 'agy-bg-1' });
    expect(running.runningTaskIds).toEqual(['task-10']);
    expect(running.runningTaskCallIds).toEqual(['step-2']);
    expect(running.steps?.filter(s => s.type === 'tool.call').map(s => s.type === 'tool.call' ? s.callId : undefined)).toEqual(['step-2', 'step-2-2']);
    expect(running.steps?.filter(s => s.type === 'tool.result')).toHaveLength(1);
    expect(running.steps?.find(s => s.type === 'tool.result')).toMatchObject({ callId: 'step-2-2', tool: 'view_file', ok: true });
    expect(running.steps?.find(s => s.type === 'reply')).toMatchObject({ text: 'pnpm check is running in the background.' });
    expect((running.steps?.find(s => s.type === 'reply') as { final?: boolean } | undefined)?.final).toBeUndefined();

    const finished = parseAntigravity(
      `${runningTranscript}\n${jsonl(
        { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: T2, content: '<SYSTEM_MESSAGE>\nsender=agy-bg-1/task-10 priority=HIGH content=Task id "agy-bg-1/task-10" finished with result:\nCommand output:\nAll checks passed.\n\t\t\t\tThe command exited with code 0.\n</SYSTEM_MESSAGE>' },
        { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T2, content: 'Checks completed.' },
      )}`,
      { ...context('antigravity'), nativeSessionId: 'agy-bg-1' },
    );
    expect(finished.runningTaskIds).toBeUndefined();
    expect(finished.runningTaskCallIds).toBeUndefined();
    expect(finished.steps?.find(s => s.type === 'tool.result' && s.callId === 'step-2')).toMatchObject({
      type: 'tool.result',
      callId: 'step-2',
      tool: 'run_command',
      ok: true,
    });
    expect(finished.steps?.filter(s => s.type === 'reply').at(-1)).toMatchObject({ text: 'Checks completed.', final: true });

    const canceled = parseAntigravity(
      `${runningTranscript}\n${jsonl(
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: T2, content: '', tool_calls: [
          { name: 'default_api:manage_task', args: JSON.stringify({ Action: 'kill', TaskId: 'agy-bg-1/task-10' }) },
        ] },
        { step_index: 6, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: T2, content: 'Task "agy-bg-1/task-10" cancelled.' },
        { step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: T2, content: '<SYSTEM_MESSAGE>\nsender=agy-bg-1/task-10 priority=HIGH content=Task id "agy-bg-1/task-10" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>' },
        { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: T2, content: '<SYSTEM_MESSAGE>\nsender=agy-bg-1/task-99 priority=NORMAL content=Scheduled timer fired\n</SYSTEM_MESSAGE>' },
      )}`,
      { ...context('antigravity'), nativeSessionId: 'agy-bg-1' },
    );
    expect(canceled.runningTaskIds).toBeUndefined();
    expect(canceled.steps?.filter(s => s.type === 'tool.result' && s.callId === 'step-2')).toHaveLength(1);
    expect(canceled.steps?.find(s => s.type === 'tool.result' && s.callId === 'step-2')).toMatchObject({ ok: false, tool: 'run_command' });
  });
});

describe('safety and limits', () => {
  it('masks credentials in text while keeping code readable', () => {
    const session = valid(parseHermes({ id: 'secrets', started_at: Date.parse(T) / 1000 }, [{ role: 'user', timestamp: T, content: 'const answer = 42;\napi_key=synthetic-secret\nhttps://user:password@example.com/' }], context('hermes')));
    expect(session.messages[0]?.content).toMatch(/const answer = 42/);
    expect(session.messages[0]?.content).not.toMatch(/synthetic-secret|user:password/);
  });

  it('reports unsupported or empty formats instead of inventing a conversation', () => {
    const results = [
      parseCodex('{"type":"mystery","payload":{"content":"not a conversation"}}', context('codex')),
      parseCodex('{"type":"session_meta","payload":{"id":"empty"}}', context('codex')),
      parseClaude('{"type":"file-history-snapshot","sessionId":"empty"}', context('claude-code')),
      parseGemini('{"sessionId":"empty","messages":[]}', context('gemini-cli')),
      parseAntigravity('{"step_index":1,"type":"SYSTEM_INIT"}', context('antigravity')),
      parseHermes({ id: 'empty' }, [], context('hermes')),
    ];
    for (const result of results) {
      expect(result.session).toBeUndefined();
      expect(result.diagnostics.length).toBeGreaterThan(0);
    }
    expect(parseCodex(' '.repeat(16 * 1024 * 1024 + 1), context('codex')).diagnostics.join(' ')).toMatch(/limit/);
  });
});

describe('v0.0.37 titles, models and sub-agent metadata', () => {
  it('never titles a session with injected context and prefers custom titles', () => {
    const codex = valid(parseCodex(jsonl(
      { type: 'session_meta', payload: { id: 'codex-titled', cwd: '/projects/demo', timestamp: T } },
      { timestamp: T, type: 'turn_context', payload: { model: 'gpt-example-1' } },
      { timestamp: T, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>Example rules</INSTRUCTIONS>' }] } },
      { timestamp: T1, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the example build' }] } },
      { timestamp: T2, type: 'turn_context', payload: { model: 'gpt-example-2' } },
      { timestamp: T2, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
    ), context('codex')));
    expect(codex.title).toBe('Fix the example build');
    expect(JSON.stringify(codex)).not.toContain('Example rules');
    expect(parseCodex(jsonl({ type: 'session_meta', payload: { id: 'c2', timestamp: T } }, { timestamp: T, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] } }),
      { ...context('codex'), customTitle: 'Named thread' }).session?.title).toBe('Named thread');
    expect(parseCodex(jsonl({ type: 'session_meta', payload: { id: 'c3', timestamp: T } }, { timestamp: T, type: 'turn_context', payload: { model: 'gpt-example-2' } },
      { timestamp: T, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] } }), context('codex')).model).toBe('gpt-example-2');

    const claude = parseClaude(jsonl(
      { type: 'user', sessionId: 'claude-titled', uuid: 'u1', timestamp: T, cwd: '/projects/demo', message: { role: 'user', content: '<agent-message from="lead">Status?</agent-message>' } },
      { type: 'user', sessionId: 'claude-titled', uuid: 'u2', parentUuid: 'u1', timestamp: T, message: { role: 'user', content: 'Caveat: The messages below were generated by the user while running local commands.' } },
      { type: 'user', sessionId: 'claude-titled', uuid: 'u3', parentUuid: 'u2', timestamp: T1, message: { role: 'user', content: 'Review the example change' } },
      { type: 'assistant', sessionId: 'claude-titled', uuid: 'a1', parentUuid: 'u3', timestamp: T2, message: { role: 'assistant', model: 'claude-example-4', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Looks good.' }] } },
    ), context('claude-code'));
    expect(valid(claude).title).toBe('Review the example change');
    expect(claude.model).toBe('claude-example-4');
    const renamed = parseClaude(jsonl(
      { type: 'user', sessionId: 's-renamed', uuid: 'u1', timestamp: T, message: { role: 'user', content: 'Hello there' } },
      { type: 'custom-title', sessionId: 's-renamed', customTitle: 'Old name' },
      { type: 'custom-title', sessionId: 's-renamed', customTitle: 'Example renamed session' },
    ), context('claude-code'));
    expect(valid(renamed).title).toBe('Example renamed session');
    expect(isInjectedContext('<system-reminder>x</system-reminder>')).toBe(true);
    expect(isInjectedContext('<command-name>/clear</command-name>')).toBe(true);
    expect(isInjectedContext('<local-command-stdout></local-command-stdout>')).toBe(true);
    expect(isInjectedContext('Please fix <div> layout')).toBe(false);
  });

  it('reads the thread_spawn origin of Codex sub-agent threads', () => {
    expect(codexThreadSpawn({ id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'root', depth: 1, agent_path: '/root/example_task', agent_nickname: 'Example the 2nd', agent_role: 'explorer' } } }, thread_source: 'subagent' }))
      .toEqual({ parentThreadId: 'root', depth: 1, nickname: 'Example the 2nd', role: 'explorer', path: '/root/example_task' });
    // Flattened fields of newer metadata are read when the nested origin is absent.
    expect(codexThreadSpawn({ id: 'child', thread_source: 'subagent', parent_thread_id: 'root', agent_role: 'worker' })).toEqual({ parentThreadId: 'root', role: 'worker' });
    expect(codexThreadSpawn({ id: 'root', source: 'vscode', thread_source: 'user' })).toBeUndefined();
    expect(codexThreadSpawn({ id: 'root', source: { subagent: { thread_spawn: { parent_thread_id: null } } } })).toBeUndefined();
  });
});


describe('source-reported Codex effort', () => {
  const rollout = (...contexts: unknown[]) => jsonl(
    { type: 'session_meta', payload: { id: 'effort-session', timestamp: T } },
    { timestamp: T, type: 'event_msg', payload: { type: 'user_message', message: 'Check the plan' } },
    ...contexts,
  );
  const turn = (timestamp: string, payload: unknown) => ({ timestamp, type: 'turn_context', payload });

  it.each(EFFORTS)('reads the exact structured %s setting without adding it to portable history', effort => {
    for (const setting of [{ effort }, { reasoning_effort: effort }, { collaboration_mode: { settings: { reasoning_effort: effort } } }]) {
      const result = parseCodex(rollout(turn(T1, { model: 'gpt-example', ...setting })), context('codex'));
      valid(result);
      expect(result).toMatchObject({ model: 'gpt-example', modelAt: T1, effort, effortAt: T1 });
      expect(result.session).not.toHaveProperty('effort');
      expect(result.session).not.toHaveProperty('modelAt');
    }
  });

  it('uses context timestamps before replies, rejects stale contexts and clears unknown effort', () => {
    const initial = [turn(T1, { model: 'gpt-first', effort: 'high' }), turn(T2, { model: 'gpt-next', effort: 'max' }), turn(T, { model: 'stale-model', effort: 'low' })];
    expect(parseCodex(rollout(...initial), context('codex'))).toMatchObject({ model: 'gpt-next', modelAt: T2, effort: 'max', effortAt: T2 });
    const newest = '2026-10-08T00:00:03.000Z';
    for (const setting of [{}, { effort: 'ultra' }, { effort: null }, { reasoning_effort: { value: 'high' } }]) {
      const result = parseCodex(rollout(...initial, turn(newest, { model: 'gpt-new', ...setting })), context('codex'));
      expect(result).toMatchObject({ model: 'gpt-new', modelAt: newest, effortAt: newest });
      expect(result.effort).toBeUndefined();
    }
  });

  it.each([undefined, null, 'invalid-timestamp'])('preserves dated metadata across an untimed context (%s) and an older report', timestamp => {
    const dated = turn(T2, { model: 'gpt-current', effort: 'high' });
    const untimed = { type: 'turn_context', timestamp, payload: { model: 'gpt-untimed', effort: 'low' } };
    const stale = turn(T1, { model: 'gpt-stale', effort: 'medium' });
    for (const rows of [[dated, untimed], [dated, untimed, stale]]) {
      const result = parseCodex(rollout(...rows), context('codex'));
      valid(result);
      expect(result).toMatchObject({ model: 'gpt-current', modelAt: T2, effort: 'high', effortAt: T2 });
    }
    const newest = '2026-10-08T00:00:03.000Z';
    const fresh = parseCodex(rollout(dated, untimed, stale, turn(newest, { model: 'gpt-new' })), context('codex'));
    expect(fresh).toMatchObject({ model: 'gpt-new', modelAt: newest, effortAt: newest });
    expect(fresh.effort).toBeUndefined();
  });

  it('never infers effort from prompt, analysis or reasoning bodies', () => {
    const result = parseCodex(rollout(
      turn(T1, { model: 'gpt-example', reasoning: 'private-reasoning high', instructions: 'effort=max' }),
      { timestamp: T1, type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'private-summary reasoning_effort=high' }] } },
      { timestamp: T2, type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'analysis', content: [{ type: 'output_text', text: 'private-analysis effort high' }] } },
    ), context('codex'));
    valid(result);
    expect(result.effort).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/private-reasoning|private-summary|private-analysis|effort=max/);
  });
});

describe('Claude Code live queue journal', () => {
  const start = { type: 'user', sessionId: 's', timestamp: T, message: { role: 'user', content: 'Already sent' } };
  const entry = (operation: string, content?: unknown) => ({ type: 'queue-operation', operation, content, sessionId: 's', timestamp: T1 });
  const parse = (...rows: unknown[]) => parseClaude(jsonl(start, ...rows), context('claude-code'));

  it('keeps unsent prompts out of messages, filters by owner and handles repeated enqueue and dequeue', () => {
    const result = parse(entry('enqueue', 'Pending'), entry('enqueue', 'Pending'), entry('enqueue', 'Later'),
      { ...entry('enqueue', 'Other'), sessionId: 'elsewhere' }, { ...entry('enqueue', 'Side'), isSidechain: true },
      { ...entry('enqueue', 'Worker'), agentId: 'child' }, entry('dequeue'), entry('remove', 'Later'));
    expect(result.claudeQueue).toEqual([{ id: 'event-2', text: 'Pending', nonTextItems: 0 }]);
    expect(valid(result).messages.map(message => message.content)).toEqual(['Already sent']);
    expect(JSON.stringify(result.session)).not.toContain('Pending');
  });

  it('orders buffered Claude writes by timestamp, retaining ties and original item identities', () => {
    const early = { ...entry('enqueue', 'Processing'), timestamp: T };
    const consumed = { ...entry('dequeue'), timestamp: T };
    const later = entry('enqueue', 'Later'), last = entry('enqueue', 'Last');
    expect(parse(later, last, early, consumed).claudeQueue?.map(row => [row.id, row.text])).toEqual([
      ['event-1', 'Later'], ['event-2', 'Last'],
    ]);
    expect(parse(later, last, early, consumed, { ...entry('dequeue'), timestamp: T2 }).claudeQueue?.[0]?.text).toBe('Last');
    expect(parse(early, { ...consumed, timestamp: 'unknown' }, later).claudeQueue).toBeUndefined();
  });

  it('suppresses incomplete or ambiguous histories and never expands an opaque payload', () => {
    const a = entry('enqueue', 'A'), b = entry('enqueue', 'B');
    expect(parse(a, b, entry('remove')).claudeQueue).toBeUndefined();
    expect(parse(entry('dequeue'), b).claudeQueue).toBeUndefined();
    expect(parse(a, entry('unsupported')).claudeQueue).toBeUndefined();
    expect(parse(a, entry('remove', 'B')).claudeQueue).toBeUndefined();
    expect(parseClaude(jsonl(start, a) + '\n{invalid\n' + jsonl(b), context('claude-code')).claudeQueue).toBeUndefined();
    expect(parse(a, b, entry('clear')).claudeQueue).toEqual([]);
    expect(parse(entry('enqueue', { data: 'Opaque' })).claudeQueue?.[0]?.text).toBe('');
    expect(parse(...Array(51).fill(a)).claudeQueue).toBeUndefined();
  });
});

describe('Claude Code goal receipts', () => {
  const start = { type: 'user', sessionId: 's', timestamp: T, uuid: 'root', message: { role: 'user', content: 'Check progress' } };
  const event = (fields: Record<string, unknown>) => ({ type: 'attachment', sessionId: 's', timestamp: T1,
    attachment: { type: 'goal_status', condition: 'Build sample', met: false, ...fields } });
  const parse = (...rows: unknown[]) => parseClaude(jsonl(start, ...rows), context('claude-code'));
  const firstId = '22222222-2222-4222-8222-222222222222';
  const secondId = '33333333-3333-4333-8333-333333333333';

  it('distinguishes active, evaluated, blocked and manually cleared states without importing evaluator text', () => {
    const active = event({ sentinel: true });
    expect(parse(active).claudeGoal).toEqual({ objective: 'Build sample', status: 'active' });
    expect(parse(active, event({ reason: 'Pending' })).claudeGoal?.status).toBe('active');
    expect(parse(active, event({ met: true, sentinel: true })).claudeGoal).toBeNull();
    const done = parse(active, event({ met: true, reason: 'Internal evaluation', iterations: 3 }));
    expect(done.claudeGoal).toEqual({ objective: 'Build sample', status: 'complete' });
    expect(parse(active, event({ failed: true })).claudeGoal?.status).toBe('blocked');
    expect(JSON.stringify(done)).not.toContain('Internal evaluation');
    expect(JSON.stringify(done.session)).not.toContain('Build sample');
  });

  it('uses only complete source-bound evidence and hides partial or malformed goals', () => {
    const active = event({ sentinel: true });
    expect(parse({ ...start, message: { role: 'user', content: '/goal Build sample' } }).claudeGoal).toBeUndefined();
    expect(parse({ ...active, sessionId: 'other' }, { ...active, isSidechain: true }, { ...active, agentId: 'sub' }).claudeGoal).toBeUndefined();
    expect(parse(active, event({ met: 'yes' })).claudeGoal).toBeUndefined();
    expect(parse(active, event({ condition: '' })).claudeGoal).toBeUndefined();
    expect(parseClaude(jsonl(start, active) + '\n{partial', context('claude-code')).claudeGoal).toBeUndefined();
    const clipped = parse(event({ condition: 'x'.repeat(17000) })).claudeGoal;
    expect(clipped?.truncated).toBe(true);
    expect(clipped!.objective.length).toBeLessThanOrEqual(16000);
  });

  it.each([[{}, 'active'], [{ met: true }, 'complete'], [{ failed: true }, 'blocked']])(
    'retains the start UUID through %o evaluations', (fields, status) => {
      const active = { ...event({ sentinel: true }), uuid: firstId, parentUuid: start.uuid };
      expect(parse(active).claudeGoal).toEqual({ objective: 'Build sample', status: 'active', instanceId: firstId });
      expect(parse(active, { ...event(fields), uuid: secondId, parentUuid: firstId }).claudeGoal)
        .toEqual({ objective: 'Build sample', status, instanceId: firstId });
    },
  );

  it('starts a fresh instance when the same condition is set again after a clear', () => {
    const active = { ...event({ sentinel: true }), uuid: firstId };
    const clear = event({ sentinel: true, met: true });
    const completed = event({ met: true });
    expect(parse(active, clear).claudeGoal).toBeNull();
    expect(parse(active, clear, completed).claudeGoal).toEqual({ objective: 'Build sample', status: 'complete' });
    const restarted = { ...active, uuid: secondId };
    expect(parse(active, clear, restarted, completed).claudeGoal)
      .toEqual({ objective: 'Build sample', status: 'complete', instanceId: secondId });
    expect(parse(active, restarted, completed).claudeGoal)
      .toEqual({ objective: 'Build sample', status: 'complete', instanceId: secondId });
  });

  it('stops at malformed, different, invalid-ID, and ambiguous receipts', () => {
    const active = { ...event({ sentinel: true }), uuid: firstId };
    const latest = event({ met: true });
    for (const barrier of [event({ met: 'yes' }), event({ condition: 'Build sample ' }), event({ sentinel: true }),
      { ...active, uuid: 'invalid-id' }, { ...event({ failed: true }), uuid: firstId }]) {
      expect(parse(active, barrier, latest).claudeGoal).toEqual({ objective: 'Build sample', status: 'complete' });
    }
    expect(parse({ ...active, parentUuid: start.uuid }, { ...event({ met: true }), parentUuid: 'unknown' },
      { ...latest, parentUuid: firstId }).claudeGoal).toEqual({ objective: 'Build sample', status: 'complete' });
    expect(parse({ ...latest, uuid: secondId }).claudeGoal).toEqual({ objective: 'Build sample', status: 'complete' });
  });

  it('follows the latest conversation branch and its receipt tail within the lead session', () => {
    const prior = { ...event({ sentinel: true }), uuid: firstId, parentUuid: start.uuid };
    const chosen = { ...event({ sentinel: true }), uuid: secondId, parentUuid: start.uuid };
    const reply = (uuid: string, parentUuid: string) => ({ type: 'assistant', sessionId: 's', uuid, parentUuid, timestamp: T1,
      message: { role: 'assistant', content: 'Progress' } });
    const rows = [prior, reply('abandoned', firstId), chosen, reply('selected', secondId)];
    const done = { ...event({ met: true }), uuid: 'receipt', parentUuid: 'selected' };
    const clear = { ...event({ sentinel: true, met: true }), uuid: 'clear' };
    expect(parse(...rows, done, { ...clear, parentUuid: 'abandoned' }, { ...clear, parentUuid: 'receipt', sessionId: 'fork' },
      { ...clear, parentUuid: 'receipt', isSidechain: true }, { ...clear, parentUuid: 'receipt', agentId: 'child' },
      { ...clear, parentUuid: 'receipt', userType: 'test' }).claudeGoal)
      .toEqual({ objective: 'Build sample', status: 'complete', instanceId: secondId });
    expect(parse(...rows, done, { ...clear, parentUuid: 'selected' }).claudeGoal).toBeUndefined();
  });
});
