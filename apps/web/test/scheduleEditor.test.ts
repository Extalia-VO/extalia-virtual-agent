import { describe, expect, it } from 'vitest';
import { previewScheduleNextRuns, type HostState } from '@extalia/platform';
import { isoToLocalInput, oneOffTrigger, quickScheduleTime, scheduleChatSession, scheduleRecurrenceTrigger, scheduleTriggerPreset } from '../src/schedules/SchedulesPage';

describe('schedule editor and host calendar agreement', () => {
  it('round trips selected weekdays and previews only their local occurrences', () => {
    const trigger = scheduleRecurrenceTrigger('weekly', '08:15', '1,3,5', 'Asia/Jakarta')!;
    expect(trigger).toMatchObject({ kind: 'cron', cron: '15 8 * * 1,3,5', timeZone: 'Asia/Jakarta' });
    expect(scheduleTriggerPreset(trigger)).toEqual({ recurrence: 'weekly', time: '08:15', weekday: '1,3,5' });
    const next = previewScheduleNextRuns(trigger, 3, Date.parse('2026-12-27T00:00Z'));
    expect(next.runs.map(row => row.utc)).toEqual(['2026-12-28T01:15:00.000Z', '2026-12-30T01:15:00.000Z', '2027-01-01T01:15:00.000Z']);
  });
  it('skips shorter months and preserves exact monthly dates through edits', () => {
    const trigger = scheduleRecurrenceTrigger('monthly', '16:30', '1', 'UTC', '31')!;
    expect(scheduleTriggerPreset(trigger)).toMatchObject({ recurrence: 'monthly', time: '16:30', monthDay: '31' });
    expect(previewScheduleNextRuns(trigger, 2, Date.parse('2027-01-01T00:00Z')).runs.map(run => run.utc))
      .toEqual(['2027-01-31T16:30:00.000Z', '2027-03-31T16:30:00.000Z']);
    for (const value of ['', '0', '32', '2.5', '7,12']) expect(scheduleRecurrenceTrigger('monthly', '16:30', '1', 'UTC', value)).toBeUndefined();
  });
  it('does not silently repair bad weekday sets or simplify complex calendar rules', () => {
    for (const value of ['', '1,', '1,1', '1,7', '1-6', '*']) expect(scheduleRecurrenceTrigger('weekly', '09:00', value)).toBeUndefined();
    for (const cron of ['5 10 1 * 1,2', '0 9 1,15 * *', '0 9 * 3 1,3', '0 9 * * 1,1'])
      expect(scheduleTriggerPreset({ kind: 'cron', cron }).recurrence).toBe('custom');
  });
  it('preserves untouched one-off seconds, rejects invalid dates and handles year rollover', () => {
    const original = '2027-01-01T12:45:31.100Z', local = isoToLocalInput(original);
    expect(oneOffTrigger(local, original)).toEqual({ kind: 'once', runAt: original });
    expect(oneOffTrigger('2027-02-30T17:00')).toBeUndefined();
    const now = new Date(2026, 11, 31, 23, 50).getTime();
    expect(quickScheduleTime(15, now)).toBe('2027-01-01T00:05');
    expect(quickScheduleTime('tomorrow', now)).toBe('2027-01-01T09:00');
  });
  it('binds only the exact retained Native conversation to an incoming draft', () => {
    const request = { sessionId: 'a', workspaceId: 'w' };
    const state = (patch = {}) => ({ workspaces: [{ id: 'w', mode: 'managed' }], sessions: [
      { id: 'b', control: 'managed', workspaceId: 'w' }, { id: 'a', control: 'managed', workspaceId: 'w', ...patch },
    ] }) as unknown as HostState;
    expect(scheduleChatSession(state(), 'w', request)?.id).toBe('a');
    for (const patch of [{ id: 'c' }, { workspaceId: 'other' }, { runtime: {} }, { control: 'observed' }, { workspaceReviewRequired: true }, { transient: true }])
      expect(scheduleChatSession(state(patch), 'w', request)).toBeUndefined();
    expect(scheduleChatSession(state(), 'other', request)).toBeUndefined();
  });
});
