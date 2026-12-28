import { describe, expect, it } from 'vitest';
import { createHandGoals } from '../src/office/scene/avatars/handGoals';
import { meetingRole, writeMeetingHands } from '../src/office/scene/avatars/meetingActivity';
import { meetingTableContact } from '../src/office/scene/avatars/MeetingAtTable';
import { MEETING_ROOM_LAYOUTS } from '../src/office/scene/interior/roomRedesignLayout';

describe('meeting activity', () => {
  it('keeps the same facilitator and devices through contributions, with variety between sessions', () => {
    const participants = ['a', 'b', 'c', 'd', 'e'];
    const variants = new Set<string>();
    const counts = new Set<number>();
    for (let i = 0; i < 64; i++) {
      const meeting = { meetingId: String(i), participants };
      const roles = participants.map(id => meetingRole(meeting, id));
      const next = { ...meeting, participants: [...participants].reverse(), speakerId: 'c' };
      expect(participants.map(id => meetingRole(next, id))).toEqual(roles);
      expect(meetingRole(next, 'visitor')).toBeUndefined();
      expect(roles.filter(r => r === 'lead')).toHaveLength(1);
      counts.add(roles.filter(r => r === 'laptop').length);
      variants.add(roles.join());
    }
    expect(counts).toEqual(new Set([2, 3]));
    expect(variants.size).toBeGreaterThan(4);
  });

  it('places gear only on actual meeting seats and keeps contact with the table', () => {
    for (const [room, layout] of Object.entries(MEETING_ROOM_LAYOUTS)) {
      for (let i = 1; i <= layout.seats; i++) {
        const contact = meetingTableContact(room + '.seat-' + i)!;
        expect(contact.edge).toBeGreaterThan(.28);
        expect(contact.edge).toBeLessThan(.48);
        for (const role of ['notes', 'laptop', 'listen', 'lead'] as const) {
          const goals = createHandGoals();
          writeMeetingHands(goals, { ...contact, role, progress: { current: 1 } }, 1);
          if (role === 'lead') expect(goals.weight).toEqual([1, 1]);
          else if (role === 'listen') expect(goals).toEqual(createHandGoals());
          else for (const [, y, z] of goals.target) {
            expect(y).toBeGreaterThan(contact.top);
            expect(z).toBeGreaterThan(contact.edge);
            expect(z).toBeLessThan(.57);
          }
        }
      }
    }
    for (const other of ['meeting-a.presenter', 'meeting-b.seat-15', 'engineering.station-1', undefined]) {
      expect(meetingTableContact(other)).toBeUndefined();
    }
  });
});
