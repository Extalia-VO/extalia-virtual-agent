import type { ObserveTeamSnapshot, TeamSourceClosure } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { TeamSourceClosures } from '../src/observe/TeamSourceClosures';

const source = { sourceId: 'codex', sessionId: 'session-a', threadId: 'thread-a', codexCreatedAt: 1_700_000_000_000 } as const;
const closure = (patch: Partial<TeamSourceClosure> = {}): TeamSourceClosure => ({
  itemId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', source, goal: 'Review the cache invalidation plan', outcome: 'complete', observedAt: 1_800_000_000_000,
  ...patch,
});
const snapshot = (sourceClosures: unknown[]): ObserveTeamSnapshot => ({
  revision: 1, supervisor: null, workers: [], runtimes: [], runs: [], sourceClosures,
} as ObserveTeamSnapshot);
const render = (sourceClosures: unknown[], language: 'en' | 'id' = 'en') => renderToStaticMarkup(
  createElement(TeamSourceClosures, { t: MESSAGES[language], snapshot: snapshot(sourceClosures) }),
);

describe('TeamSourceClosures', () => {
  it('shows a collapsed source and actual outcome, with exact goal and time in the disclosure', () => {
    const html = render([closure()]);
    expect(html).toContain('Codex');
    expect(html).toContain('Completed in source app');
    expect(html).toContain('1 archived goal');
    expect(html).toContain('These goals closed in their source apps before the supervisor started them.');
    expect(html).toContain('<details>');
    expect(html).not.toContain(' open');
    expect(html).toContain('Review the cache invalidation plan');
    expect(html).toContain('2027');
  });

  it('labels cancellation as a source outcome and localizes the history in Indonesian', () => {
    const html = render([closure({
      source: { sourceId: 'antigravity', sessionId: 'session-a', threadId: 'thread-a', goalId: 'a'.repeat(64) },
      outcome: 'cancelled',
    })], 'id');
    expect(html).toContain('Antigravity · Dibatalkan di aplikasi asal');
    expect(html).toContain('Dibatalkan di aplikasi asal');
    expect(html).toContain('Tujuan ini sudah ditutup di aplikasi asal sebelum supervisor mulai bekerja.');
  });

  it('rejects invalid, duplicate, and oversized receipt arrays', () => {
    const repeated = closure({ itemId: 'same' });
    const html = render([
      { ...closure(), goal: 'oversized invalid goal', outcome: 'unknown' },
      repeated, repeated,
      ...Array.from({ length: 6 }, (_, i) => closure({ itemId: `goal-${i}`, goal: `Goal ${i}` })),
    ]);
    expect(html).not.toContain('oversized invalid goal');
    expect(html).toBe('');
  });

  it('shows at most five validated receipts in the expanded history', () => {
    const html = render(Array.from({ length: 5 }, (_, i) => closure({
      itemId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`,
      goal: `Goal ${i}`,
    })));
    expect((html.match(/<li>/g) ?? []).length).toBe(5);
    expect(html).toContain('5 archived goals');
  });

  it('renders nothing without validated closures', () => {
    expect(render([])).toBe('');
    expect(render([{ itemId: '../bad', source, goal: 'x', outcome: 'complete', observedAt: NaN }])).toBe('');
  });
});
