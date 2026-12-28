import { Vector3, type BufferGeometry, type SkinnedMesh } from 'three';

const ARM_LEFT_RE = /^left(?:UpperArm|LowerArm|Hand)$/;
const ARM_RIGHT_RE = /^right(?:UpperArm|LowerArm|Hand)$/;

function smooth(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

function closestOnSegmentXZ(p: Vector3, a: Vector3, b: Vector3, out: Vector3): number {
  const dy = b.y - a.y;
  const t = Math.abs(dy) > 1e-6 ? Math.max(0, Math.min(1, (p.y - a.y) / dy)) : 0;
  out.lerpVectors(a, b, t);
  return t;
}

/**
 * Tailors a private clone of the female pink cloth-jacket geometry in place
 * after `fitSourceGarment`. Lowers the collar and shoulders, slims the torso
 * sides/back/front and waist, and tapers the sleeves radially while preserving
 * cuff contacts and arm length. Never mutates `mesh.geometry`.
 */
export function refineJacket(mesh: SkinnedMesh, geometry: BufferGeometry): void {
  if (geometry === mesh.geometry) return;
  const position = geometry.getAttribute('position');
  const skinIndex = geometry.getAttribute('skinIndex');
  const skinWeight = geometry.getAttribute('skinWeight');
  if (!position || !skinIndex || !skinWeight || !mesh.skeleton) return;
  if (!mesh.bindMatrix.elements.every(Number.isFinite) || Math.abs(mesh.bindMatrix.determinant()) < 1e-9) return;

  const bones = mesh.skeleton.bones;
  const inverses = mesh.skeleton.boneInverses;
  const landmark = (name: string): Vector3 | undefined => {
    const idx = bones.findIndex((b) => b.name === name);
    const inv = inverses[idx];
    return inv ? new Vector3().setFromMatrixPosition(inv.clone().invert()) : undefined;
  };

  const hips = landmark('hips');
  const neck = landmark('neck');
  const lUpper = landmark('leftUpperArm');
  const lLower = landmark('leftLowerArm');
  const lHand = landmark('leftHand');
  const rUpper = landmark('rightUpperArm');
  const rLower = landmark('rightLowerArm');
  const rHand = landmark('rightHand');
  if (!hips || !neck || !lUpper || !lLower || !lHand || !rUpper || !rLower || !rHand) return;

  const leftArmBones = new Set<number>();
  const rightArmBones = new Set<number>();
  for (let i = 0; i < bones.length; i++) {
    const name = bones[i]!.name;
    if (ARM_LEFT_RE.test(name)) leftArmBones.add(i);
    else if (ARM_RIGHT_RE.test(name)) rightArmBones.add(i);
  }

  const inverseBind = mesh.bindMatrix.clone().invert();
  const shoulderY = (lUpper.y + rUpper.y) * 0.5;
  const handY = (lHand.y + rHand.y) * 0.5;
  const waistY = hips.y + 0.16;
  const chestY = shoulderY - 0.18;

  const p = new Vector3();
  const axis = new Vector3();
  const armDelta = new Vector3();
  const upperSeg = new Vector3();
  const lowerSeg = new Vector3();

  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix);

    let leftW = 0;
    let rightW = 0;
    for (let k = 0; k < 4; k++) {
      const idx = skinIndex.getComponent(i, k);
      const w = skinWeight.getComponent(i, k);
      if (w <= 0) continue;
      if (leftArmBones.has(idx)) leftW += w;
      else if (rightArmBones.has(idx)) rightW += w;
    }
    const armW = Math.min(1, leftW + rightW);
    const torsoW = 1 - smooth((armW - 0.18) / 0.58);

    const x = p.x - hips.x;
    const ax = Math.abs(x);
    const y = p.y;
    const z = p.z - hips.z;

    let dx = 0;
    let dy = 0;
    let dz = 0;

    // 1. Torso tailoring: narrower sides, nipped waist, slimmer back and front.
    if (torsoW > 1e-4) {
      const hemFade = smooth((y - (hips.y - 0.03)) / 0.055);
      const waistBand = Math.exp(-Math.pow((y - waistY) / 0.115, 2));
      const chestBand = Math.exp(-Math.pow((y - chestY) / 0.125, 2));
      const upperBand = smooth((y - (shoulderY - 0.09)) / 0.11);

      // Side narrowing (X)
      const xScale = hemFade * (0.12 + 0.08 * waistBand + 0.04 * chestBand + 0.06 * upperBand);
      dx -= x * xScale * torsoW;

      // Back slimming (-Z): remove the 4-6 cm posterior puff while keeping
      // the upper collar safely behind the neck skin.
      if (z < 0.01) {
        const backDepth = Math.max(0, 0.01 - z);
        const collarBackTaper = 1 - 0.65 * smooth((y - (shoulderY + 0.005)) / 0.065);
        const backFactor = (0.23 + 0.05 * waistBand + 0.03 * upperBand) * collarBackTaper;
        dz += Math.min(0.052, backDepth * backFactor) * hemFade * torsoW;
      }

      // Front slimming (+Z): trim bulbous front panels while keeping opening edge clean.
      if (z > 0.025) {
        const frontDepth = z - 0.025;
        const sideFront = 0.55 + 0.45 * smooth((ax - 0.022) / 0.055);
        const frontFactor = (0.16 * waistBand + 0.10 * chestBand + 0.08 * hemFade) * sideFront;
        dz -= Math.min(0.032, frontDepth * frontFactor) * hemFade * torsoW;
      }
    }

    // 2. Lower high collar and boxy shoulders so the neck reads clearly.
    const collarZone = smooth((y - (shoulderY - 0.03)) / 0.105);
    const neckCenter = 1 - smooth((ax - 0.045) / 0.095);
    const collarDrop = 0.039 * smooth((y - (neck.y - 0.055)) / 0.10) * neckCenter;
    const shoulderRidge = 0.019 * collarZone * (1 - smooth((ax - 0.20) / 0.08)) * (1 - 0.12 * smooth((armW - 0.45) / 0.45));
    const upperCapMask = smooth((y - (shoulderY - 0.085)) / 0.08);
    dy -= Math.max(collarDrop, shoulderRidge) * upperCapMask;

    // 3. Radial sleeve slimming around bone axes; preserve cuff contacts & length.
    const cuffFade = smooth((y - (handY + 0.025)) / 0.085);
    if (armW > 1e-4 && cuffFade > 1e-4) {
      const isRight = rightW >= leftW;
      const sideW = isRight ? rightW : leftW;
      const u = isRight ? rUpper : lUpper;
      const l = isRight ? rLower : lLower;
      const h = isRight ? rHand : lHand;

      closestOnSegmentXZ(p, u, l, upperSeg);
      closestOnSegmentXZ(p, l, h, lowerSeg);
      if (y >= l.y) {
        axis.copy(upperSeg);
      } else {
        axis.copy(lowerSeg);
      }

      const upperBlend = smooth((y - l.y) / Math.max(0.05, u.y - l.y));
      const shrink = cuffFade * (0.20 + 0.05 * upperBlend) * Math.min(1, sideW * 1.15);
      armDelta.set(p.x - axis.x, 0, p.z - axis.z);
      const r = Math.hypot(armDelta.x, armDelta.z);
      if (r > 0.028) {
        const cap = Math.min(shrink, (r - 0.028) / r);
        dx -= armDelta.x * cap;
        dz -= armDelta.z * cap;
      }
    }

    if (dx === 0 && dy === 0 && dz === 0) continue;
    p.set(p.x + dx, p.y + dy, p.z + dz).applyMatrix4(inverseBind);
    position.setXYZ(i, p.x, p.y, p.z);
  }

  position.needsUpdate = true;
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
}
