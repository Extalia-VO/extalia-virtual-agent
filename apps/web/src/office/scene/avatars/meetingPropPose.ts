/**
 * Pure pose solver for seated meeting props, keeping geometry clear of the
 * meeting table slab (top ~0.79m, outer edge at local +Z = `edge`).
 */

export type MeetingPropRole = 'laptop' | 'notes' | 'lead' | 'listen';

export interface MeetingPropPose {
  /** Base centre height in metres from the seated floor anchor. */
  y: number;
  /** Base centre distance in metres along local +Z (toward the table). */
  z: number;
  /** Lid opening angle in radians (0 closed, >0 hinged up facing the user). */
  angle: number;
  /** Screen illumination factor in [0, 1]. */
  lit: number;
}

export const LAPTOP_WIDTH = 0.31;
export const LAPTOP_DEPTH = 0.215;
export const LAPTOP_BASE_HEIGHT = 0.011;
export const LAPTOP_LID_HEIGHT = 0.006;
export const LAPTOP_OPEN_ANGLE = 1.92;
export const LAPTOP_TABLE_SET_OFFSET = 0.175;
export const LAPTOP_CLEAR_GAP = 0.032;
export const LAPTOP_START_Z_OFFSET = 0.06;
export const LAPTOP_START_DROP = 0.182;
export const LAPTOP_HOVER_CLEARANCE = 0.048;

// Matching MeetingFurniture's MeetingTable slab & under-table reveal offsets from `top`.
export const TABLE_SLAB_THICKNESS = 0.121;
export const TABLE_REVEAL_BOTTOM_DROP = 0.1635;
export const TABLE_REVEAL_INSET = 0.09;

const PULL_END = 0.16;
const LIFT_END = 0.44;
const PLACE_END = 0.66;
const OPEN_END = 0.88;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function segment(p: number, start: number, end: number): number {
  return clamp01((p - start) / (end - start));
}

/**
 * Computes laptop base centre (y, z) in metres, hinge angle in radians, and
 * screen illumination [0, 1] for progress in [0, 1]:
 *   0.00–0.16: pull CLOSED horizontally out from under the table (below slab &
 *              reveal, above knees) to clear of the outer table edge
 *   0.16–0.44: lift CLOSED vertically clear in front of the edge to above `top`
 *   0.44–0.66: glide onto the tabletop staying at or above `top` throughout
 *   0.66–0.88: unfold the lid hinge toward the seated user
 *   0.88–1.00: illuminate the screen with presentation lines
 */
export function meetingPropPose(
  progress: number,
  edge: number,
  top: number,
): MeetingPropPose {
  const p = clamp01(progress);
  const startZ = edge + LAPTOP_START_Z_OFFSET;
  const holdZ = edge - LAPTOP_DEPTH / 2 - LAPTOP_CLEAR_GAP;
  const startY = top - LAPTOP_START_DROP;
  const hoverY = top + LAPTOP_HOVER_CLEARANCE;
  const restZ = edge + LAPTOP_TABLE_SET_OFFSET;
  const restY = top + LAPTOP_BASE_HEIGHT / 2;

  if (p <= PULL_END) {
    const t = easeOutCubic(segment(p, 0, PULL_END));
    return {
      y: startY,
      z: startZ + (holdZ - startZ) * t,
      angle: 0,
      lit: 0,
    };
  }

  if (p <= LIFT_END) {
    const t = easeOutCubic(segment(p, PULL_END, LIFT_END));
    return {
      y: startY + (hoverY - startY) * t,
      z: holdZ,
      angle: 0,
      lit: 0,
    };
  }

  if (p <= PLACE_END) {
    const t = easeInOutCubic(segment(p, LIFT_END, PLACE_END));
    const drop = Math.pow(t, 1.35);
    return {
      y: hoverY + (restY - hoverY) * drop,
      z: holdZ + (restZ - holdZ) * t,
      angle: 0,
      lit: 0,
    };
  }

  const angle = LAPTOP_OPEN_ANGLE * easeInOutCubic(segment(p, PLACE_END, OPEN_END));
  const lit = p <= OPEN_END ? 0 : easeOutCubic(segment(p, OPEN_END, 1));
  return {
    y: restY,
    z: restZ,
    angle,
    lit,
  };
}
