import type { GeneralSchedule } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { ScheduleAgenda } from '../src/schedules/ScheduleAgenda';
import { groupScheduleDays, scheduleAttention } from '../src/schedules/scheduleOverviewModel';

const now = Date.parse('2026-12-30T20:00:00Z');
const base: GeneralSchedule = {
  id: 'daily', revision: 1, workspaceId: 'example', name: 'Workspace review', prompt: 'Summarize verified changes', enabled: true,
  trigger: { kind: 'cron', cron: '0 9 * * *', timeZone: 'Asia/Jakarta' }, sessionTarget: { mode: 'create-and-reuse' },
  assignment: { teamMode: 'workspace' }, missedPolicy: 'skip', state: 'scheduled', nextRunAt: '2026-12-30T22:00:00Z', runCount: 3,
  createdAt: '2026-12-10T10:00:00Z', updatedAt: '2026-12-30T20:00:00Z',
};

it('groups by viewer-local dates and sorts the ISO times across new year', () => {
  const copy = MESSAGES.en.schedules.overview;
  const items = [{ ...base, id: 'later', nextRunAt: '2027-01-03T01:00:00Z' },
    { ...base, id: 'tomorrow', nextRunAt: '2026-12-31T17:00:00Z' }, base,
    { ...base, id: 'earlier-today', nextRunAt: '2026-12-30T21:00:00Z' }, { ...base, id: 'invalid', nextRunAt: 'invalid' }];
  const { groups, count } = groupScheduleDays(items, now, 'Asia/Jakarta', copy);
  expect(count).toBe(4);
  expect(groups.map(group => group.id)).toEqual(['2026-12-31', '2027-1-1', '2027-1-3']);
  expect(groups.map(group => group.label)).toEqual([copy.today, copy.tomorrow, expect.stringContaining('2027')]);
  expect(groups[0]?.runs.map(run => run.id)).toEqual(['earlier-today', 'daily']);
});

it('labels the next local calendar day across a DST transition', () => {
  const copy = MESSAGES.en.schedules.overview;
  const beforeGap = Date.parse('2026-03-08T04:55:00Z');
  const items = [{ ...base, nextRunAt: '2026-03-08T05:01:00Z' }];
  expect(groupScheduleDays(items, beforeGap, 'America/New_York', copy).groups[0]?.label).toBe(copy.tomorrow);
});

it('distinguishes dispatch failures, skips, misses and two concrete scheduler recovery reasons', () => {
  const retry = { reason: 'busy' as const, dueAt: '2026-12-27T01:00:00Z', attempt: 1 };
  const rows = scheduleAttention([
    { ...base, id: 'accepted', lastOutcome: 'succeeded' },
    { ...base, id: 'failed', lastOutcome: 'failed', lastError: 'Internal provider detail' },
    { ...base, id: 'missed', state: 'completed', lastOutcome: 'missed', enabled: false },
    { ...base, id: 'skipped', lastOutcome: 'skipped-busy' },
    { ...base, id: 'past-deferred', enabled: false, lastOutcome: 'deferred-connection' },
    { ...base, id: 'busy', recovery: retry, lastOutcome: 'skipped-busy' },
    { ...base, id: 'connection', recovery: { ...retry, reason: 'connection-unavailable' } },
    { ...base, id: 'currently-running', state: 'running', recovery: retry },
  ]);
  expect(rows.map(row => row.reason)).toEqual(['recoveryBusy', 'recoveryConnection', 'failed', 'missed', 'deferred', 'skippedBusy']);
  expect(rows[0]?.retryAt).toBe(base.nextRunAt);
  expect(rows[1]?.retryAt).toBe(base.nextRunAt);
  expect(rows[3]?.retryAt).toBeUndefined();
});

it.each(['en', 'id'] as const)('renders five grouped runs and optional attention actions in %s', language => {
  const text = MESSAGES[language].schedules;
  const items = Array.from({ length: 6 }, (_, index) => ({ ...base, id: `run-${index}`, name: `Routine ${index}` }));
  const failed = { ...base, name: 'Needs review', lastOutcome: 'failed' as const, lastError: 'Internal provider detail' };
  const onHistory = vi.fn(), onShowSchedule = vi.fn();
  const html = renderToStaticMarkup(createElement(ScheduleAgenda, { text, items, schedules: [failed], localZone: 'Asia/Jakarta', now, onShowSchedule, onHistory }));
  expect(html).toContain(text.overview.today);
  expect(html).toContain(text.overview.showMore.replace('{count}', '1'));
  expect(html).toContain('Routine 4');
  expect(html).not.toContain('Routine 5');
  expect(html).toContain(text.overview.attention);
  expect(html).toContain(text.overview.failed);
  expect(html).toContain(text.overview.historyFor.replace('{name}', failed.name));
  expect(html).not.toContain(failed.lastError);
  expect(onHistory).not.toHaveBeenCalled();
  expect(onShowSchedule).not.toHaveBeenCalled();
});
