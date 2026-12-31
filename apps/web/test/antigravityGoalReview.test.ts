import type { ObservedCodexNativeQueueStatus } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { NativeDestination } from '../src/observe/observeDelivery';
import { MESSAGES } from '../src/i18n';
import { AntigravityGoalReview, antigravityGoalCommand } from '../src/observe/AntigravityGoalReview';

it('builds one exact /goal command for a valid single-line objective', () => {
  expect(antigravityGoalCommand('List the remaining issues')).toBe('/goal List the remaining issues');
  expect(antigravityGoalCommand('Review the launch plan')).toBe('/goal Review the launch plan');
  expect(antigravityGoalCommand('  Review the launch plan  ')).toBe('/goal   Review the launch plan  ');
});

it('rejects unsafe, multiline, prefixed, reserved and oversized objectives', () => {
  for (const objective of ['', '   ', '/goal Review this', '!run something', 'clear', 'status',
    'first line\nsecond line', 'first line\rsecond line', 'line\u2028break', 'tab\there', 'nul\0byte', 'wide'.repeat(5000)]) {
    expect(antigravityGoalCommand(objective), JSON.stringify(objective.slice(0, 30))).toBeUndefined();
  }
});

it('renders copy-only review without a target, send action or invented model', () => {
  const html = renderToStaticMarkup(createElement(AntigravityGoalReview, {
    t: MESSAGES.en, text: 'Review the launch plan', close: vi.fn(),
  }));
  expect(html).toContain('<code>/goal Review the launch plan</code>');
  expect(html).toContain('Copy /goal command');
  expect(html).toContain('Copying does not send it.');
  expect(html).toContain('cancels the previous goal in that conversation');
  expect(html).not.toContain('Send to Antigravity queue');
  expect(html).not.toContain(' · undefined');
  expect(html).toContain('Close');
});

it('does not render a command copy action for an invalid targetless objective', () => {
  const html = renderToStaticMarkup(createElement(AntigravityGoalReview, {
    t: MESSAGES.en, text: 'first line\nsecond line', close: vi.fn(),
  }));
  expect(html).not.toContain('<code>/goal');
  expect(html).not.toContain('Copy /goal command');
  expect(html).not.toContain('Send to Antigravity queue');
  expect(html).not.toContain('could not submit');
  expect(html).toContain('Close');
});

it('keeps the existing plain queue send available for multiline text without a CLI command', () => {
  const target = { sourceId: 'antigravity', sessionId: 'session', threadId: 'thread', revision: 'revision', model: 'model', control: {} } as unknown as NativeDestination;
  const html = renderToStaticMarkup(createElement(AntigravityGoalReview, {
    t: MESSAGES.en, target: target as Extract<NativeDestination, { sourceId: 'antigravity' }>, current: target,
    text: 'first line\nsecond line', close: vi.fn(),
  }));
  expect(html).toContain('Send to Antigravity queue');
  expect(html).not.toContain('<code>/goal');
  expect(html).not.toContain('Copy /goal command');
});

it('recognizes only the same active goal in the original session and suppresses duplicate delivery', () => {
  const text = 'Review the launch plan';
  const target = { sourceId: 'antigravity', sessionId: 'session', threadId: 'thread', revision: 'revision', model: 'model', control: {} } as const;
  const goal = { instanceId: 'a'.repeat(64), objective: text, status: 'active' as const };
  const snapshot = { sessionId: 'session', threadId: 'thread', state: 'ready' as const, items: [], queueUnavailable: true, goal };
  const render = (value: ObservedCodexNativeQueueStatus) => renderToStaticMarkup(createElement(AntigravityGoalReview, {
    t: MESSAGES.en, text, close: vi.fn(), sessionId: 'session', threadId: 'thread', onFollow: vi.fn(),
    target: target as Extract<NativeDestination, { sourceId: 'antigravity' }>, current: target as NativeDestination, snapshot: value,
  }));
  const c = MESSAGES.en.observedCodexNativeQueue;
  const active = render(snapshot);
  expect(active).toContain(c.antigravityGoalMatched);
  expect(active).toContain(c.followTeam);
  expect(active).not.toContain('Copy /goal command');
  expect(active).not.toContain(c.antigravityQueueSend);
  for (const changes of [{ sessionId: 'other' }, { threadId: 'other' }, { state: 'private' as const },
    { goal: { ...goal, instanceId: '' } }, { goal: { ...goal, truncated: true } }, { goal: { ...goal, objective: 'Another goal' } }]) {
    const html = render({ ...snapshot, ...changes });
    expect(html).not.toContain(c.antigravityGoalMatched);
    expect(html).not.toContain(c.followTeam);
  }
  const other = render({ ...snapshot, goal: { ...goal, objective: 'Another goal' } });
  expect(other).toContain(c.antigravityGoalDifferent);
  expect(other).not.toContain('Another goal');
  const complete = render({ ...snapshot, goal: { ...goal, status: 'complete' } });
  expect(complete).toContain(c.statesGoal.complete);
  expect(complete).not.toContain(c.followTeam);
});
