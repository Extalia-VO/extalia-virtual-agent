import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useFrame } from '@react-three/fiber';
import { Color, DynamicDrawUsage, Group, type InstancedMesh, Matrix4, MeshLambertMaterial, Sphere, SphereGeometry, Vector3 } from 'three';
import { isSceneObjectVisible, visibleCharacterRaycast } from '../officePointerEvents';
import { createWalkPose, writeWalkPose, type CharacterMotion } from '../movement/walkCycle';
import { createActivityPose, writeActivityPose } from './activityPose';
import { characterRig, type AvatarVisualConfig } from './appearance';
import { screenHeightPixels } from './avatarLod';
import { gaitParameters } from './gait';
import { HUMANOID_HEAD_ELONGATION } from './rig';
import { createSeatedLegPose, seatedLegPose } from './seatedPose';
import { resolveWardrobe } from './wardrobe';

// A typical Building view gives a standing person only 16–20 CSS pixels.
// Reuse one faceted surface for every part, in a single draw per person.
const surface = new SphereGeometry(1, 8, 5);
const fabric = new MeshLambertMaterial();
const matrix = new Matrix4();

export function overviewAvatarVisible(pixels: number, previous: boolean, selected: boolean): boolean {
  return !selected && pixels > 0 && pixels < (previous ? 32 : 27);
}

/** The detailed branch stays mounted for immediate zoom-in. Hidden bones and
 * props need neither world matrices nor raycasts. On reveal, update the whole
 * branch from its current mover transform before drawing it again. */
export function updateDetailedAvatar(this: Group, force?: boolean): void {
  if (this.visible) Group.prototype.updateMatrixWorld.call(this, force);
}

export function createOverviewAvatar(visual: AvatarVisualConfig) {
  const rig = characterRig(visual);
  const { proportions: p, scale: [sx, sy, sz] } = rig;
  const gait = gaitParameters({ gait: visual.gait, heightCm: visual.heightMeters && visual.heightMeters * 100 });
  const walk = createWalkPose(), activity = createActivityPose(), seat = createSeatedLegPose();
  const wardrobe = resolveWardrobe(visual, rig.seed);
  const skin = visual.skinTone ?? '#c79a82', hair = visual.hairColor ?? '#302b2c';
  const jacket = wardrobe.layer === 'none' ? wardrobe.top : wardrobe.jacket;
  const skirt = wardrobe.bottomCut !== 'trousers';
  const limb = [wardrobe.bottom, skirt ? skin : wardrobe.bottom, wardrobe.shoes,
    jacket, wardrobe.sleeve === 'rolled' ? skin : jacket, skin];
  const colors = [jacket, skin, skin, hair, ...limb, ...limb].map(color => new Color(color));
  const thigh = p.thighLength * sy, shin = p.shinLength * sy;
  const upper = p.upperArmLength * sy, lower = p.forearmLength * sy;
  const shoulder = p.shoulderHeight * sy, head = p.headHeight * sy, radius = p.headRadius * sy;
  const longHair = /long|ponytail|bob|dreads|wavy/.test(visual.hairVariant ?? '');

  // Pose in the mover's local frame (+Z forward). Width, height and depth are radii.
  function part(mesh: InstancedMesh, index: number, x: number, y: number, z: number,
    width: number, height: number, depth: number, pitch = 0) {
    const c = Math.cos(pitch), s = Math.sin(pitch);
    matrix.set(width, 0, 0, x, 0, height * c, -depth * s, y, 0, height * s, depth * c, z, 0, 0, 0, 1);
    mesh.setMatrixAt(index, matrix);
  }

  // A stationary mover with no activity keeps its uploaded instance transforms.
  let resting: InstancedMesh | undefined;
  function pose(mesh: InstancedMesh, motion: CharacterMotion, seatHeight: number, seatFront: number, time: number, reduced: boolean) {
    const { sit } = motion;
    const still = !sit && !motion.walk && !motion.carry && motion.clip === 'none';
    if (still && resting === mesh) return;
    resting = still ? mesh : undefined;
    writeWalkPose(walk, gait, motion.phase, reduced ? 0 : motion.walk, thigh + shin, motion.stride);
    const clip = reduced && (motion.clip === 'sip' || motion.clip === 'phone') ? 'desk-idle' : motion.clip;
    writeActivityPose(activity, clip, reduced ? 0 : time * rig.motion.tempo + rig.motion.phaseOffset);
    seatedLegPose(seatHeight, seatFront, .09 * sy, thigh, shin, .04, .085 * sy, seat);
    const hip = (thigh + shin) * (1 - sit) + seat.hip * sit + walk.bob + activity.bob;
    const lean = .035 * sit + activity.torsoPitch;
    const dy = Math.cos(lean), dz = Math.sin(lean);
    part(mesh, 0, 0, hip + .48 * shoulder * dy, .48 * shoulder * dz, .25 * sx, .66 * shoulder, .17 * sz, lean);
    const neck = (head + shoulder) / 2;
    part(mesh, 1, 0, hip + neck * dy, neck * dz, radius * .62, radius * 1.3, radius * .62, lean);
    part(mesh, 2, 0, hip + head * dy, head * dz, radius, radius * HUMANOID_HEAD_ELONGATION, radius);
    part(mesh, 3, 0, hip + head * dy + (longHair ? 0 : radius * .54), head * dz - radius * .4,
      radius * 1.09, radius * (longHair ? 1.48 : .76), radius);

    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1, base = 4 + i * 6;
      const x = side * p.hipWidth * sx / 2;
      const pitch = seat.thigh * sit + walk.hip[i]! + activity.thigh[i]!;
      const knee = pitch + seat.knee * sit + walk.knee[i]! + activity.knee[i]!;
      const kneeY = hip - thigh * Math.cos(pitch), kneeZ = -thigh * Math.sin(pitch);
      const ankleY = Math.max(.04, kneeY - shin * Math.cos(knee)), ankleZ = kneeZ - shin * Math.sin(knee);
      part(mesh, base, x, (hip + kneeY) / 2, kneeZ / 2, (skirt ? .16 : .11) * sx, thigh * .63, .12 * sz, pitch);
      const calf = Math.hypot(kneeY - ankleY, kneeZ - ankleZ);
      part(mesh, base + 1, x, (kneeY + ankleY) / 2, (kneeZ + ankleZ) / 2, .085 * sx, calf / 2 + .025, .09 * sz, knee);
      part(mesh, base + 2, x, ankleY, ankleZ + .05, .09 * sx, .04, .17 * sz);

      const armX = side * p.shoulderWidth * sx / 2;
      const arm = -.38 * sit + walk.arm[i]! + activity.arm[i]! - motion.carry * .45;
      const elbow = arm - 1.08 * sit - .06 + walk.elbow + activity.elbow[i]! - motion.carry * 1.05;
      const shoulderY = hip + shoulder * dy, shoulderZ = shoulder * dz;
      const elbowY = shoulderY - upper * Math.cos(arm), elbowZ = shoulderZ - upper * Math.sin(arm);
      const wristY = elbowY - lower * Math.cos(elbow), wristZ = elbowZ - lower * Math.sin(elbow);
      part(mesh, base + 3, armX, (shoulderY + elbowY) / 2, (shoulderZ + elbowZ) / 2, .08 * sx, upper * .68, .09 * sz, arm);
      part(mesh, base + 4, armX, (elbowY + wristY) / 2, (elbowZ + wristZ) / 2, .07 * sx, lower * .62, .07 * sz, elbow);
      part(mesh, base + 5, armX, wristY, wristZ, .055 * sx, .08 * sy, .055 * sz, elbow);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }
  return { colors, pose };
}

/** Used only for live movers. Portraits and appearance previews retain their original rig. */
export function OverviewAvatar({ children, visual, motion, seatHeight = .46, seatFront = .22, selected, reducedMotion }: {
  children: ReactNode; visual: AvatarVisualConfig; motion: CharacterMotion; seatHeight?: number; seatFront?: number;
  selected: boolean; reducedMotion: boolean;
}) {
  const detail = useRef<Group>(null), overview = useRef<InstancedMesh>(null);
  const figure = useMemo(() => createOverviewAvatar(visual), [visual]);
  useLayoutEffect(() => {
    const mesh = overview.current!;
    if (mesh.instanceMatrix.usage !== DynamicDrawUsage) mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    figure.colors.forEach((color, index) => mesh.setColorAt(index, color));
    mesh.instanceColor!.needsUpdate = true;
    // Enclose every animation without recomputing a bound from the first seated pose.
    mesh.boundingSphere = new Sphere(new Vector3(0, 1, 0), 1.6);
  }, [figure]);
  useFrame(({ camera, size, clock }) => {
    const full = detail.current, mesh = overview.current;
    if (!full?.parent || !mesh) return;
    const shown = isSceneObjectVisible(full.parent);
    mesh.visible = shown && overviewAvatarVisible(screenHeightPixels(mesh, camera, size.height), mesh.visible, selected);
    full.visible = shown && !mesh.visible;
    if (mesh.visible) figure.pose(mesh, motion, seatHeight, seatFront, clock.elapsedTime, reducedMotion);
  }, -.25); // After movement, before the detailed pose callbacks.
  return <>
    <group ref={detail} updateMatrixWorld={updateDetailedAvatar} raycast={visibleCharacterRaycast}>{children}</group>
    <instancedMesh ref={overview} name="office-overview-avatar" args={[surface, fabric, figure.colors.length]} visible={false} />
  </>;
}
