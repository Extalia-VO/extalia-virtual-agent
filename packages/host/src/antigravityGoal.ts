import { createHash } from 'node:crypto';
import { redact } from '@extalia/core';
import type { ObservedCodexNativeGoal } from '@extalia/platform';

const GOAL_TYPE = 'type.googleapis.com/exa.cortex_pb.GoalState';
const MAX_TEXT = 16_000;
type Row = Record<string, unknown>;

function record(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Protobuf JSON timestamps use UTC with up to nanosecond precision. Keep that
// precision so restarting the same goal within one millisecond invalidates it.
function timestamp(value: unknown) {
  if (typeof value !== 'string') return;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!match) return;
  const date = new Date(match[1] + 'Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== match[1]) return;
  return match[1] + '.' + (match[2] ?? '').padEnd(9, '0');
}

function parse(value: Row, conversationId: string, trajectoryId: string) {
  const { goalText, startedAt, state, startStepIndex = '0', continuationCount = 0 } = value;
  const status = state === 'STATE_ACTIVE' ? 'active' : state === 'STATE_COMPLETED' ? 'complete'
    : state === 'STATE_CANCELLED' ? 'cancelled' : undefined;
  const time = timestamp(startedAt);
  if (!status || !time || typeof goalText !== 'string' || !goalText.trim() || goalText.includes('\0')
    || typeof startStepIndex !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(startStepIndex)
    || BigInt(startStepIndex) > 9223372036854775807n || !Number.isInteger(continuationCount)
    || typeof continuationCount !== 'number' || continuationCount < 0 || continuationCount > 2147483647) return;
  const instanceId = createHash('sha256').update(JSON.stringify([conversationId, trajectoryId, time, startStepIndex])).digest('hex');
  const safe = redact(goalText);
  const objective = safe.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, '');
  const goal: ObservedCodexNativeGoal = { status, instanceId, objective, ...(objective !== goalText ? { truncated: true } : {}) };
  return { goal, time };
}

/** Consume only the provider's typed accumulator, never rendered Markdown, prompts or historical steps. */
export function readAntigravityGoal(update: unknown, conversationId: string, trajectoryId: string): ObservedCodexNativeGoal | undefined {
  if (!conversationId || !trajectoryId || !record(update) || !Array.isArray(update.accumulatedSections)) return;
  let latest: ReturnType<typeof parse>;
  let active: string | undefined;
  for (const section of update.accumulatedSections) {
    if (!record(section)) return;
    if (section.items === undefined) continue;
    if (!Array.isArray(section.items)) return;
    for (const item of section.items) {
      if (!record(item)) return;
      if (!record(item.value) || item.value['@type'] !== GOAL_TYPE) continue;
      const entry = parse(item.value, conversationId, trajectoryId);
      if (!entry) return;
      // A history section and an active section may repeat the same record.
      if (entry.goal.status === 'active') {
        if (active && active !== entry.goal.instanceId) return;
        active = entry.goal.instanceId;
      }
      if (latest && latest.time === entry.time && (entry.goal.instanceId !== latest.goal.instanceId
        || entry.goal.status !== latest.goal.status || entry.goal.objective !== latest.goal.objective
        || entry.goal.truncated !== latest.goal.truncated)) return;
      if (!latest || entry.time > latest.time) latest = entry;
    }
  }
  if (active && latest?.goal.instanceId !== active) return;
  return latest?.goal;
}
