import type { BodyOf, ExtaliaEvent } from '@extalia/protocol';

export type LocalSkillAction = 'inspect' | 'change' | 'command';

export interface LocalSkillPattern {
  steps: LocalSkillAction[];
  turns: number;
  sessions: number;
  errorTurns: number;
  commandAfterChangeTurns: number;
}

interface LocalSkillSource {
  sessionId: string;
  events: readonly ExtaliaEvent[];
}

interface Turn {
  pending: Map<string, string>;
  returned: Set<string>;
  steps: LocalSkillAction[];
  hadError: boolean;
  changed: boolean;
  commandAfterChange: boolean;
}

type CompletedTurn = Pick<Turn, 'steps' | 'hadError' | 'commandAfterChange'>;

const MAX_SESSIONS = 3;
const MAX_EVENTS_PER_SESSION = 4_000;
const MAX_TURNS_PER_SESSION = 32;
const MAX_STEPS = 12;
const MAX_PATTERNS = 6;

const localTools = new Map<string, LocalSkillAction>([
  ['list_files', 'inspect'], ['search_files', 'inspect'], ['read_file', 'inspect'],
  ['write_file', 'change'], ['edit_file', 'change'], ['run_command', 'command'],
]);

// Check user text only for an explicit refusal. Its content never enters a pattern.
const SKILL_LEARNING_REFUSAL = /\b(?:do\s+not|don['’]t|never|jangan|tanpa)\s+(?:save|store|create|add|learn|simpan|menyimpan|buat|membuat|tambahkan|pelajari)\b[^.!?\r\n]{0,60}\bskills?\b/iu;

function nativeStream(event: ExtaliaEvent): boolean {
  return event.source.runtime === 'extalia-native' && event.source.channel === 'stream' && event.source.adapter === 'extalia-native';
}

function newTurn(): Turn {
  return { pending: new Map(), returned: new Set(), steps: [], hadError: false, changed: false, commandAfterChange: false };
}

function recordTool(turn: Turn, body: BodyOf<'tool.started' | 'tool.completed'>): boolean {
  const action = localTools.get(body.tool);
  const callId = body.toolCallId;
  if (!action) return !callId || (!turn.pending.has(callId) && !turn.returned.has(callId));
  if (typeof callId !== 'string' || !callId.trim() || turn.returned.has(callId)) return false;
  if (body.type === 'tool.started') {
    if (turn.pending.has(callId)) return false;
    turn.pending.set(callId, body.tool);
    return true;
  }
  if (turn.pending.get(callId) !== body.tool || typeof body.ok !== 'boolean') return false;
  turn.pending.delete(callId);
  turn.returned.add(callId);
  // A command before a later edit attempt cannot describe the final change.
  if (action === 'change') turn.commandAfterChange = false;
  if (!body.ok) {
    turn.hadError = true;
    return true;
  }
  if (action === 'change') turn.changed = true;
  if (action === 'command' && turn.changed) turn.commandAfterChange = true;
  if (turn.steps.at(-1) !== action) turn.steps.push(action);
  return turn.steps.length <= MAX_STEPS;
}

function recentLocalTurns({ sessionId, events }: LocalSkillSource): CompletedTurn[] {
  const turns: CompletedTurn[] = [];
  const seenEvents = new Set<string>();
  let turn: Turn | undefined;
  // Saved session events are supplied in log order. A clipped prefix cannot start a turn.
  for (const event of events.slice(-MAX_EVENTS_PER_SESSION)) {
    if (event.sessionId !== sessionId || seenEvents.has(event.id)) continue;
    seenEvents.add(event.id);
    const { body } = event;
    const native = nativeStream(event);
    const primary = event.agentId === 'primary' && event.taskId === undefined && event.correlationId === undefined;
    if (body.type === 'prompt.submitted') {
      turn = native && primary && body.via === 'extalia' && typeof body.text === 'string'
        && (body.text.trim() || body.attachments?.length) && !SKILL_LEARNING_REFUSAL.test(body.text) ? newTurn() : undefined;
      continue;
    }
    if (!turn || !native) continue;
    // The host also publishes a primary spawn event when it displays a preconfigured roster.
    if (!primary || body.type === 'subagent.state' || body.type.startsWith('task.') || body.type.startsWith('meeting.')) {
      turn = undefined;
      continue;
    }
    switch (body.type) {
      case 'turn.completed':
        if (!turn.pending.size && turn.steps.some(step => step !== 'inspect')) {
          const { steps, hadError, commandAfterChange } = turn;
          turns.push({ steps, hadError, commandAfterChange });
        }
        turn = undefined;
        break;
      case 'turn.failed':
      case 'session.ended':
      case 'session.started':
      case 'agent.stopped':
        turn = undefined;
        break;
      case 'agent.state':
        if (body.phase === 'error' || body.phase === 'interrupted' || body.phase === 'ended') turn = undefined;
        break;
      case 'agent.error':
        if (body.recoverable !== true) turn = undefined;
        break;
      case 'user.intervention':
        if (body.action === 'cancel' || (body.action === 'steer' && body.text && SKILL_LEARNING_REFUSAL.test(body.text))) turn = undefined;
        break;
      case 'tool.started':
      case 'tool.completed':
        // Background learning receipts can share this stream without belonging to the prompt.
        if (body.tool !== 'automatic_learning' && (body.kind === 'delegate' || !recordTool(turn, body))) turn = undefined;
        break;
    }
  }
  return turns.slice(-MAX_TURNS_PER_SESSION);
}

/** Summarize selected, saved Native sessions into coarse actions and counts only. */
export function localSkillPatterns(sources: readonly LocalSkillSource[]): LocalSkillPattern[] {
  const sessions = new Set<string>();
  const groups = new Map<string, { pattern: LocalSkillPattern; sessions: Set<string> }>();
  for (const source of sources) {
    if (!source.sessionId || sessions.has(source.sessionId)) continue;
    if (sessions.size === MAX_SESSIONS) break;
    sessions.add(source.sessionId);
    for (const turn of recentLocalTurns(source)) {
      const key = turn.steps.join(',');
      let group = groups.get(key);
      if (!group) {
        group = { pattern: { steps: turn.steps, turns: 0, sessions: 0, errorTurns: 0, commandAfterChangeTurns: 0 }, sessions: new Set() };
        groups.set(key, group);
      }
      group.sessions.add(source.sessionId);
      group.pattern.sessions = group.sessions.size;
      group.pattern.turns++;
      group.pattern.errorTurns += Number(turn.hadError);
      group.pattern.commandAfterChangeTurns += Number(turn.commandAfterChange);
    }
  }
  return [...groups.values()].map(group => group.pattern)
    .sort((a, b) => b.sessions - a.sessions || b.turns - a.turns || b.steps.length - a.steps.length
      || a.steps.join(',').localeCompare(b.steps.join(','), 'en'))
    .slice(0, MAX_PATTERNS);
}
