import { createEvent, type EventBody } from '@extalia/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { projectTranscript } from '../src/chat/transcript';
import { MESSAGES } from '../src/i18n';
import { DelegationTree, workerEvidence } from '../src/observe/DelegationTree';
import { observedSubagentRows } from '../src/observe/ObservedSubagents';

const event = (agentId: string, runtime: string, body: EventBody, sessionId = 'session') =>
  createEvent({ sessionId, agentId, source: { runtime, channel: 'hook' }, body });
const spawn = (subagentId: string): EventBody => ({ type: 'subagent.spawned', subagentId, model: 'test-model' });

describe('supervisor delegation tree', () => {
  it.each([['codex', 'antigravity', 'Antigravity'], ['claude-code', 'codex', 'Codex'], ['antigravity', 'claude-code', 'Claude Code']])(
    'keeps %s → %s and its nested worker in recorded order', (parent, target, label) => {
      const events = [event('lead', parent, spawn('first')), event('first', target, spawn('second')),
        event('second', 'gemini-cli', { type: 'agent.state', state: 'working' })];
      const rows = observedSubagentRows(projectTranscript(events));
      expect(rows.map(r => r.depth)).toEqual([0, 1]);
      const html = renderToStaticMarkup(createElement(DelegationTree, { t: MESSAGES.id, rows, primaryName: parent,
        events, sessionId: 'session', selectedWorkerId: events[1]!.id, onOpenWorker: vi.fn(), calls: [] }));
      expect(html).toContain('Pohon delegasi');
      expect(html).toContain(label);
      expect(html).toContain('aria-pressed="true"');
      expect(html.indexOf(label)).toBeLessThan(html.indexOf('Gemini CLI'));
    });
  it('does not borrow a parent runtime, another session, or a later invocation', () => {
    const first = event('lead', 'codex', spawn('worker'));
    const next = event('lead', 'codex', spawn('worker'));
    const evidence = workerEvidence([first, event('worker', 'other', { type: 'agent.state', state: 'idle' }, 'other'),
      next, event('worker', 'claude-code', { type: 'agent.state', state: 'working' })], 'session');
    expect(evidence.get(first.id)).toEqual({ model: 'test-model' });
    expect(evidence.get(next.id)?.runtime).toBe('Claude Code');
  });
});
