import { BoxGeometry, Group, Mesh } from 'three';
import { expect, it } from 'vitest';
import { gaitParameters } from '../src/office/scene/avatars/gait';
import { meetingTableContact } from '../src/office/scene/avatars/MeetingAtTable';
import { isDeskChair } from '../src/office/scene/interior/deskChairs';
import { officeNavigation, seatStageId } from '../src/office/scene/movement/navGraph';
import { WalkingClearance } from '../src/office/scene/movement/naturalClearance';
import { createMover, routeFrom, sendMover, stepMover, type ElevatorAccess, type MovementEnv } from '../src/office/scene/movement/mover';

const navigation = officeNavigation();
const elevators: ElevatorAccess = {
  request() {}, waitingSlot: () => 0, canBoard: () => false, standingPosition: () => null, confirmBoarded: () => false,
  canExit: () => false, confirmExited: () => false, release() {}, door: () => ({ x: 0, z: 0 }),
};

it('pulls out, scoots in and returns every conference chair without crossing the tabletop', () => {
  const seats = [...navigation.seats.values()].filter(s => s.seatStyle === 'meeting');
  expect(seats).toHaveLength(24);
  for (const seat of seats) {
    expect(isDeskChair(seat.seatId), seat.seatId).toBe(true);
    const root = new Group();
    root.position.set(...seat.seat);
    root.rotation.y = seat.rotationY;
    const table = new Mesh(new BoxGeometry(4, .11, 2));
    table.position.set(0, .74, meetingTableContact(seat.seatId)!.edge + 1);
    const floor = new Mesh(new BoxGeometry(6, .1, 6));
    floor.position.y = -.05;
    root.add(table, floor);
    const field = new WalkingClearance();
    field.rebuild([root]);
    const env: MovementEnv = { navigation, elevators, chairMotionClear: field.chairMotionClear };
    const mover = createMover(seat.seatId, gaitParameters(), [...seat.staging], seat.rotationY, false);
    mover.seat = seat;
    expect(routeFrom(mover, seatStageId(seat.seatId), { kind: 'seat', seat }, env, false)).toBe(true);
    const run = (entering: boolean) => {
      let pull = 0;
      for (let frame = 0; frame < 450; frame++) {
        stepMover(mover, 1 / 30, env);
        pull = Math.max(pull, mover.chairPull);
        if (entering ? mover.phase === 'seated' : mover.phase === 'walking' && !mover.chair) break;
      }
      expect(pull, seat.seatId).toBeGreaterThan(.95);
      expect(mover.chairPull).toBe(0);
      expect(mover.motion.sit).toBe(entering ? 1 : 0);
    };
    run(true);
    expect(sendMover(mover, { kind: 'leave', node: navigation.entryId }, env)).toBe(true);
    run(false);
    table.geometry.dispose();
    floor.geometry.dispose();
  }
});
