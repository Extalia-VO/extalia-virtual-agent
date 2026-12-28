import { createContext, useMemo, useRef, type ReactNode } from 'react';
import { useFrame } from '@react-three/fiber';
import { MEETING_ROOM_LAYOUTS } from '../interior/roomRedesignLayout';
import type { CharacterMotion } from '../movement/walkCycle';
import { MeetingProps } from './MeetingProps';
import type { MeetingActivity, MeetingRole } from './meetingActivity';

export const MeetingContext = createContext<MeetingActivity | null>(null);

export function meetingTableContact(resourceId: string | undefined) {
  const match = /^meeting-([ab])\.seat-(\d+)$/.exec(resourceId ?? '');
  if (!match) return;
  const layout = MEETING_ROOM_LAYOUTS[match[1] === 'a' ? 'meeting-a' : 'meeting-b'];
  const chair = layout.chairs[Number(match[2]) - 1];
  if (!chair) return;
  const [x, , z] = chair.position;
  const gap = z === 0 ? Math.abs(x) - layout.tableLength / 2 : Math.abs(z) - layout.tableWidth / 2;
  return { edge: gap - .04, top: .806 };
}

export function MeetingAtTable({ role, contact, motion, reducedMotion, children }: {
  role: MeetingRole; contact: { edge: number; top: number }; motion: CharacterMotion | undefined;
  reducedMotion: boolean; children: ReactNode;
}) {
  const { edge, top } = contact;
  const progress = useRef(0);
  const activity = useMemo(() => ({ role, edge, top, progress }), [role, edge, top]);
  // Read after movement and before either avatar renderer and its equipment.
  useFrame((_, delta) => {
    const ready = !motion || (motion.sit >= .999 && motion.reach.every(hand => hand.weight < .01));
    if (!ready) progress.current = 0;
    else progress.current = reducedMotion ? 1 : Math.min(1, progress.current + Math.min(delta, .1) / 3.6);
  }, -.5);
  return <MeetingContext.Provider value={activity}>
    {children}
    <MeetingProps {...activity} reducedMotion={reducedMotion} />
  </MeetingContext.Provider>;
}
