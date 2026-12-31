import { createEvent, type EventBody } from '@extalia/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { projectTranscript } from '../src/chat/transcript';
import { MESSAGES } from '../src/i18n';
import { DelegationTree, workerEvidence } from '../src/observe/DelegationTree';
import { observedSubagentRows } from '../src/observe/ObservedSubagents';
import { delegationCalls } from '../src/observe/delegationCalls';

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

describe('delegation progress', () => {
  it('shows completed workers over total with accessible status icons and the observed runtime logo', () => {
    const events = [
      event('lead', 'codex', spawn('finished')),
      event('finished', 'claude-code', { type: 'agent.state', state: 'idle' }),
      event('lead', 'codex', spawn('active')),
    ];
    const rows = observedSubagentRows(projectTranscript(events));
    rows[0]!.worker.status = 'ok';
    rows[1]!.worker.status = 'running';
    const html = renderToStaticMarkup(createElement(DelegationTree, {
      t: MESSAGES.en, rows, primaryName: 'Supervisor', events, sessionId: 'session', calls: [], onOpenWorker: vi.fn(),
    }));
    expect(html).toContain('>1/2<');
    expect(html).toContain('>Done</span>');
    expect(html).toContain('>Running</span>');
    expect(html).toContain('/brand/providers/claude-dark.svg');
    expect(html).not.toContain('/brand/providers/png/openai-dark.png');
  });

  it('closes a nested branch before the next sibling and retains deep caller names', () => {
    const events = [event('lead', 'codex', spawn('one')), event('one', 'codex', spawn('two')),
      event('two', 'codex', spawn('three')), event('three', 'codex', spawn('four')),
      event('four', 'codex', spawn('five')), event('lead', 'codex', spawn('sibling'))];
    const rows = observedSubagentRows(projectTranscript(events));
    const html = renderToStaticMarkup(createElement(DelegationTree, {
      t: MESSAGES.en, rows, primaryName: 'Codex', events, sessionId: 'session', calls: [], onOpenWorker: vi.fn(),
    }));
    expect(html).toContain('<small>Delegated by four</small>');
    expect(html).toMatch(/five<[^]*<\/ul><\/li><li><button[^>]+>[^]*<strong>sibling<\/strong>/);
    expect(html.match(/<button /g)).toHaveLength(6);
  });

  it('keeps tool-only delegation calls out of the worker count and non-clickable', () => {
    const call = { kind: 'tool' as const, id: 'tool-only', tool: 'codex__codex', activity: 'delegate' as const,
      label: 'Delegation request', status: 'ok' as const, files: [] };
    const html = renderToStaticMarkup(createElement(DelegationTree, {
      t: MESSAGES.en, rows: [], primaryName: 'Supervisor', events: [], sessionId: 'session', calls: delegationCalls([call]), onOpenWorker: vi.fn(),
    }));
    expect(html).not.toMatch(/<(?:span|small|strong)[^>]*>\d+\/\d+<\/(?:span|small|strong)>/);
    expect(html).toContain('Codex');
    expect(html).toContain('Tool call');
    expect(html).not.toContain('<button');
  });
});
