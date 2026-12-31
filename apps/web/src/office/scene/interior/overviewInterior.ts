import { BoxGeometry, Color, Float32BufferAttribute, Matrix4, type BufferGeometry } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { FLOOR_HEIGHT, OFFICE_BUILDING, OFFICE_STAIRCASE, OFFICE_STAIR_LAYOUT } from '../layout';
import { createBuildingFootprintGeometry } from './buildingFootprintGeometry';
import { FLOOR_STRUCTURE_DEPTH } from './floorElevation';
import { OFFICE_OBSTACLES, OFFICE_RESOURCES } from './resourceRegistry';
import { OFFICE_ROOMS } from './worldRegistry';

/**
 * At building scale, a desk is about 15 pixels wide behind tinted glass. Keep the
 * real slabs, stair openings, room boundaries and seat anchors in two draw calls.
 * These surfaces are visual only. The mounted floor assemblies still own collision,
 * fixture registration, seat motion, meeting equipment and interaction state.
 */
export function createOverviewInterior() {
  const parts: BufferGeometry[] = [], lamps: BufferGeometry[] = [];
  const tint = new Color(), matrix = new Matrix4();
  function add(shape: BufferGeometry, color: string, lit = false) {
    const count = shape.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    tint.set(color);
    for (let i = 0; i < count; i++) tint.toArray(colors, 3 * i);
    shape.setAttribute('color', new Float32BufferAttribute(colors, 3));
    (lit ? lamps : parts).push(shape);
  }
  function box(x: number, y: number, z: number, width: number, height: number, depth: number, color: string, yaw = 0, lit = false) {
    const shape = new BoxGeometry(width, height, depth);
    shape.applyMatrix4(matrix.makeRotationY(yaw).setPosition(x, y, z));
    add(shape, color, lit);
  }
  const b = OFFICE_BUILDING, stair = OFFICE_STAIR_LAYOUT;
  function slab(y: number, west: number, east: number, north: number, south: number) {
    const x = (west + east) / 2, z = (north + south) / 2;
    const geometry = createBuildingFootprintGeometry({ origin: [x, z], size: [east - west, south - north],
      profile: 'lower', thickness: FLOOR_STRUCTURE_DEPTH });
    if (geometry) add(geometry.translate(x, y - FLOOR_STRUCTURE_DEPTH, z), '#cdc8bd');
  }
  slab(0, b.west, b.east, b.north, b.south);
  for (const y of [FLOOR_HEIGHT, 2 * FLOOR_HEIGHT]) {
    slab(y, b.west, stair.westEdge, b.north, b.south);
    slab(y, stair.westEdge, b.east, b.north, stair.bridgeSouthZ);
    slab(y, stair.westEdge, b.east, stair.voidSouthZ, b.south);
    const flight = OFFICE_STAIRCASE;
    const step = flight.runPerFlight / flight.stepsPerFlight;
    const rise = flight.rise / (flight.stepsPerFlight * 2);
    for (const direction of [-1, 1]) {
      const x = flight.x - direction * (flight.width + flight.gap) / 2;
      const base = y - (direction === 1 ? flight.rise : flight.rise / 2);
      for (let i = 0; i < flight.stepsPerFlight; i++) {
        const z = flight.z + direction * ((i + 0.5) * step - flight.runPerFlight / 2);
        box(x, base + (i + 0.5) * rise, z, flight.width, rise, step, '#a58262');
      }
    }
    box(flight.x, y - flight.rise / 2 - 0.09, flight.z + (flight.runPerFlight + flight.midLandingDepth) / 2,
      2 * flight.width + flight.gap, 0.18, flight.midLandingDepth, '#97795e');
  }
  for (const room of OFFICE_ROOMS) {
    if (room.exterior || room.id === 'staircase' || room.id === 'rooftop-terrace') continue;
    const [x, y, z] = room.center, [width, depth] = room.size;
    const height = FLOOR_HEIGHT - FLOOR_STRUCTURE_DEPTH;
    // Exterior walls and glass belong to the unchanged campus shell.
    const east = x + width / 2;
    if (east < b.east - 0.1) box(east - 0.06, y + height / 2, z, 0.12, height, depth - 0.2, '#d3cbbf');
    for (const side of [-1, 1]) {
      const span = width * 0.5 - 1.05;
      box(x + side * (span / 2 + 1), y + height / 2, room.door[2], span, height, 0.1, '#a2b4b9');
      box(x + side * width * 0.24, y + height - 0.25, z, width * 0.32, 0.09, 0.25, '#ffedce', 0, true);
    }
  }
  for (const item of OFFICE_OBSTACLES) {
    const [x, y, z] = item.center, [width, depth] = item.size;
    const tall = /shelf|storage|rack/.test(item.id);
    const height = tall ? 2.25 : 0.74;
    box(x, y + height / 2, z, width, height, depth, tall ? '#536270' : '#a78266', item.rotationY);
  }
  for (const seat of OFFICE_RESOURCES) {
    if (seat.interaction.seatStyle === 'none' || Math.abs(seat.position[2]) > b.south || seat.position[0] < b.west || seat.position[0] > b.east) continue;
    const [x, y, z] = seat.position, yaw = seat.rotationY;
    const dx = Math.sin(yaw), dz = Math.cos(yaw);
    const height = seat.interaction.seatHeight;
    box(x, y + height - 0.09, z, 0.6, 0.18, 0.56, '#425363', yaw);
    box(x - dx * 0.23, y + height + 0.27, z - dz * 0.23, 0.58, 0.58, 0.12, '#344555', yaw);
    if (seat.kind !== 'workstation') continue;
    box(x + dx * 0.81, y + 0.72, z + dz * 0.81, 1.48, 0.12, 0.76, '#b99774', yaw);
    box(x + dx, y + 1.1, z + dz, 0.71, 0.43, 0.09, '#203340', yaw);
    box(x + dx * 0.95, y + 1.1, z + dz * 0.95, 0.63, 0.35, 0.015, '#7297ad', yaw);
  }
  const solid = mergeGeometries(parts), light = mergeGeometries(lamps);
  for (const part of [...parts, ...lamps]) part.dispose();
  return { solid, light };
}
