import { describe, expect, it } from 'vitest';
import {
  LAPTOP_BASE_HEIGHT,
  LAPTOP_CLEAR_GAP,
  LAPTOP_DEPTH,
  LAPTOP_LID_HEIGHT,
  LAPTOP_OPEN_ANGLE,
  LAPTOP_START_DROP,
  LAPTOP_START_Z_OFFSET,
  LAPTOP_TABLE_SET_OFFSET,
  TABLE_REVEAL_BOTTOM_DROP,
  TABLE_REVEAL_INSET,
  TABLE_SLAB_THICKNESS,
  meetingPropPose,
} from '../src/office/scene/avatars/meetingPropPose';

const EDGE = 0.39;
const TOP = 0.806;

function clearsTable(y: number, z: number, edge: number, top: number): boolean {
  const bottom = y - LAPTOP_BASE_HEIGHT / 2;
  const closedTop = y + LAPTOP_BASE_HEIGHT / 2 + LAPTOP_LID_HEIGHT;
  const frontEdge = z + LAPTOP_DEPTH / 2;
  const backEdge = z - LAPTOP_DEPTH / 2;

  // Outside the table's footprint in front of the outer edge.
  if (frontEdge <= edge - 1e-3) return true;
  // Above the tabletop surface.
  if (bottom >= top - 1e-6) return true;
  // Below both the main slab and (if overlapping it) the recessed under-table reveal.
  const slabBottom = top - TABLE_SLAB_THICKNESS;
  const revealBottom = top - TABLE_REVEAL_BOTTOM_DROP;
  const underReveal = frontEdge > edge + TABLE_REVEAL_INSET && backEdge < Number.POSITIVE_INFINITY;
  const minClearTop = underReveal ? revealBottom : slabBottom;
  return closedTop <= minClearTop - 1e-4;
}

describe('meetingPropPose', () => {
  it('starts closed under the table at edge + 0.06 and top - 0.17, then pulls out horizontally', () => {
    const start = meetingPropPose(0, EDGE, TOP);
    expect(start.z).toBeCloseTo(EDGE + LAPTOP_START_Z_OFFSET, 5);
    expect(start.y).toBeCloseTo(TOP - LAPTOP_START_DROP, 5);
    expect(start.angle).toBe(0);
    expect(start.lit).toBe(0);

    const pulled = meetingPropPose(0.16, EDGE, TOP);
    expect(pulled.y).toBeCloseTo(start.y, 5);
    expect(pulled.z).toBeCloseTo(EDGE - LAPTOP_DEPTH / 2 - LAPTOP_CLEAR_GAP, 5);
    expect(pulled.angle).toBe(0);
    expect(pulled.lit).toBe(0);
  });

  it('clears the table slab and reveal below and above throughout the entire 0 -> 1 animation', () => {
    for (let i = 0; i <= 400; i++) {
      const p = i / 400;
      const pose = meetingPropPose(p, EDGE, TOP);
      expect(clearsTable(pose.y, pose.z, EDGE, TOP)).toBe(true);
      if (p <= 0.44) {
        expect(pose.angle).toBe(0);
        expect(pose.lit).toBe(0);
      }
    }
  });

  it('sequences pull -> lift -> place -> hinge -> illuminate', () => {
    const pulled = meetingPropPose(0.16, EDGE, TOP);
    const lifted = meetingPropPose(0.44, EDGE, TOP);
    const placed = meetingPropPose(0.66, EDGE, TOP);
    const opening = meetingPropPose(0.77, EDGE, TOP);
    const openUnlit = meetingPropPose(0.88, EDGE, TOP);
    const full = meetingPropPose(1, EDGE, TOP);

    expect(pulled.y).toBeLessThan(TOP - TABLE_SLAB_THICKNESS);
    expect(lifted.y).toBeGreaterThan(TOP);
    expect(lifted.angle).toBe(0);
    expect(lifted.lit).toBe(0);

    expect(placed.y).toBeCloseTo(TOP + LAPTOP_BASE_HEIGHT / 2, 5);
    expect(placed.z).toBeCloseTo(EDGE + LAPTOP_TABLE_SET_OFFSET, 5);
    expect(placed.angle).toBe(0);
    expect(placed.lit).toBe(0);

    expect(opening.angle).toBeGreaterThan(0);
    expect(opening.angle).toBeLessThan(LAPTOP_OPEN_ANGLE);
    expect(opening.lit).toBe(0);

    expect(openUnlit.angle).toBeCloseTo(LAPTOP_OPEN_ANGLE, 5);
    expect(openUnlit.lit).toBe(0);

    expect(full.y).toBeCloseTo(TOP + LAPTOP_BASE_HEIGHT / 2, 5);
    expect(full.z).toBeCloseTo(EDGE + LAPTOP_TABLE_SET_OFFSET, 5);
    expect(full.angle).toBeCloseTo(LAPTOP_OPEN_ANGLE, 5);
    expect(full.lit).toBe(1);
  });

  it('clamps out-of-range and non-finite progress values', () => {
    expect(meetingPropPose(-0.5, EDGE, TOP)).toEqual(meetingPropPose(0, EDGE, TOP));
    expect(meetingPropPose(1.5, EDGE, TOP)).toEqual(meetingPropPose(1, EDGE, TOP));
    expect(meetingPropPose(Number.NaN, EDGE, TOP)).toEqual(meetingPropPose(0, EDGE, TOP));
  });

  it('clears the table across occupied and standard seat edge distances', () => {
    for (const edge of [0.39, 0.5, 0.62, 0.75]) {
      for (let i = 0; i <= 100; i++) {
        const pose = meetingPropPose(i / 100, edge, 0.79);
        expect(clearsTable(pose.y, pose.z, edge, 0.79)).toBe(true);
      }
    }
  });
});
