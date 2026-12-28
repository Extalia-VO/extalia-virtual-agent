import type { OfficeMeeting } from '../../presence';
import type { HandGoals } from './handGoals';
import { meetingPropPose, type MeetingPropRole } from './meetingPropPose';

export type MeetingRole = MeetingPropRole;

function seed(key: string) {
  let value = 2166136261;
  for (let i = 0; i < key.length; i++) value = Math.imul(value ^ key.charCodeAt(i), 16777619);
  return value >>> 0;
}

/** Visual roles only. A new contribution must never reshuffle equipment or invent a speaker. */
export function meetingRole(meeting: OfficeMeeting, id: string): MeetingRole | undefined {
  const { participants, meetingId } = meeting;
  if (!participants.includes(id)) return;
  const order = [...participants].sort().map(member => ({ member, rank: seed(JSON.stringify([meetingId, member])) }))
    .sort((a, b) => a.rank - b.rank);
  const index = order.findIndex(entry => entry.member === id);
  if (!index) return 'lead';
  const count = Math.min(order.length - 2, Math.floor(order.length / 4) + seed(meetingId) % 2);
  if (index > count) return 'laptop';
  return (index + seed(meetingId + ':paper')) % 2 ? 'notes' : 'listen';
}

export interface MeetingActivity {
  role: MeetingRole;
  edge: number;
  top: number;
  progress: { current: number };
}

export function writeMeetingHands(goals: HandGoals, activity: MeetingActivity, time: number, speaking = false) {
  const { role, progress: { current: p }, edge, top } = activity;
  if (p <= 0 || role === 'listen') return;
  if (role === 'lead') {
    // Keep one palm at the table and use the free hand to address the room.
    const hand = goals.target[1];
    hand[0] = .16; hand[1] = top + .028; hand[2] = edge + .012;
    goals.weight[1] = Math.min(1, p * 5);
    if (!speaking) {
      const other = goals.target[0];
      other[0] = -.15 + .035 * Math.sin(time * 1.4);
      other[1] = top + .11 + .04 * Math.sin(time * 2);
      other[2] = edge - .065;
      goals.weight[0] = goals.weight[1];
    }
    return;
  }
  const { y, z, angle } = meetingPropPose(p, edge, top);
  for (const i of [0, 1] as const) {
    const sign = i ? 1 : -1;
    const wrist = goals.target[i];
    goals.weight[i] = Math.min(1, p * 9);
    if (role === 'notes' && p >= .62) {
      wrist[0] = i ? .095 : writingX(time) - .048;
      wrist[1] = top + .04;
      wrist[2] = z - .106 + (i ? 0 : writingZ(time));
    } else {
      // Support both sides through the lift, then follow the lid with one hand.
      const typing = Math.max(0, Math.min(1, (p - .86) / .14));
      const opening = i ? 0 : Math.max(0, Math.min(1, (p - .45) * 7)) * (1 - typing);
      wrist[0] = sign * (.18 - .1 * typing - .097 * opening);
      wrist[1] = y + .028 + .20 * Math.sin(angle) * opening + typing * .006 * Math.sin(time * 9 + i * 3);
      wrist[2] = z - .08 - .05 * typing + opening * (.125 - .185 * Math.cos(angle));
    }
  }
}

// Local page coordinates shared by the pen tip and the writer's right hand.
export const writingX = (time: number) => .032 * Math.sin(time * 1.7);
export const writingZ = (time: number) => .009 * Math.sin(time * 7) - .018;
