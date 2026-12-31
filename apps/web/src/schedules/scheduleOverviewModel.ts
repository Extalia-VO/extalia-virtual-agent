import { isValidIanaTimeZone, type GeneralSchedule } from '@extalia/platform';

export interface ScheduleDay {
  id: string;
  label: string;
  runs: { id: string; schedule: GeneralSchedule; at: string; time: string }[];
}

export function groupScheduleDays(items: readonly GeneralSchedule[], now: number, timeZone: string, copy: {
  locale: string; today: string; tomorrow: string;
}, limit?: number): { groups: ScheduleDay[]; count: number } {
  const zone = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
  const calendar = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const heading = new Intl.DateTimeFormat(copy.locale, { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const clock = new Intl.DateTimeFormat(copy.locale, { timeZone: zone, timeStyle: 'short' });
  const dateParts = (time: number) => Object.fromEntries(calendar.formatToParts(time).map(part => [part.type, Number(part.value)]));
  const dateKey = (year: number, month: number, day: number) => `${year}-${month}-${day}`;
  const today = Number.isFinite(now) ? now : 0;
  const fields = dateParts(today);
  // Advance the wall-calendar date independently of this timezone's DST offset.
  const nextDay = new Date(Date.UTC(fields.year!, fields.month! - 1, fields.day! + 1));
  const tomorrow = dateKey(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate());
  const todayKey = dateKey(fields.year!, fields.month!, fields.day!);
  const sorted = items.flatMap(schedule => {
    const at = schedule.nextRunAt;
    const time = Date.parse(at ?? '');
    return at && Number.isFinite(time) ? [{ schedule, at, time }] : [];
  }).sort((a, b) => a.time - b.time || a.schedule.name.localeCompare(b.schedule.name, copy.locale));
  const days = new Map<string, ScheduleDay>();
  for (const { schedule, at, time } of sorted.slice(0, limit)) {
    const parts = dateParts(time);
    const id = dateKey(parts.year!, parts.month!, parts.day!);
    let day = days.get(id);
    if (!day) {
      day = { id, label: id === todayKey ? copy.today : id === tomorrow ? copy.tomorrow : heading.format(time), runs: [] };
      days.set(id, day);
    }
    day.runs.push({ id: schedule.id, schedule, at, time: clock.format(time) });
  }
  return { groups: [...days.values()], count: sorted.length };
}

export type ScheduleAttentionReason = 'recoveryBusy' | 'recoveryConnection' | 'failed' | 'scheduleFailed' | 'missed' | 'skippedBusy' | 'deferred';
interface ScheduleAttentionItem { schedule: GeneralSchedule; reason: ScheduleAttentionReason; retryAt?: string }

export function scheduleAttention(items: readonly GeneralSchedule[]): ScheduleAttentionItem[] {
  const outcomes = { failed: 'failed', missed: 'missed', 'skipped-busy': 'skippedBusy', 'deferred-connection': 'deferred' } as const;
  return items.flatMap<ScheduleAttentionItem>(schedule => {
    if (schedule.enabled && schedule.state !== 'running' && schedule.recovery) {
      const reason: ScheduleAttentionReason = schedule.recovery.reason === 'busy' ? 'recoveryBusy' : 'recoveryConnection';
      const retryAt = schedule.nextRunAt && Number.isFinite(Date.parse(schedule.nextRunAt)) ? schedule.nextRunAt : undefined;
      return [{ schedule, reason, retryAt }];
    }
    const outcome = schedule.lastOutcome;
    const reason: ScheduleAttentionReason | undefined = outcome && outcome !== 'succeeded' ? outcomes[outcome]
      : schedule.state === 'failed' ? 'scheduleFailed' : undefined;
    return reason ? [{ schedule, reason, retryAt: undefined }] : [];
  }).sort((a, b) => Number(b.reason.startsWith('recovery')) - Number(a.reason.startsWith('recovery'))
    || b.schedule.updatedAt.localeCompare(a.schedule.updatedAt) || a.schedule.id.localeCompare(b.schedule.id));
}
