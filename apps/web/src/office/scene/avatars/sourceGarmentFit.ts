import { Matrix3, Vector3, type BufferGeometry, type SkinnedMesh } from 'three';
import { SEATED_DRAPE_MORPH, SEATED_DRAPE_SHORT_MORPH, SEATED_DRAPE_TALL_MORPH } from './sourceSeatedDrape';

const profiles = {
  'cloth-jacket': /^OriginalOuter_ClothJacket$/,
  'outfit-prom-suit': /^OriginalTop_/,
  'outfit-source-jumper-skirt': /^Original(?:Top|Bottom)_/,
};
type Garment = keyof typeof profiles;
export function runtimeFittedGarmentId(id?: string): Garment | undefined {
  return id && Object.hasOwn(profiles, id) ? id as Garment : undefined;
}

const cache = new WeakMap<BufferGeometry, Map<string, BufferGeometry>>();
function smooth(value: number) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

/** Tailor only reviewed, single-material cloth primitives in skeleton bind space.
 * Corrections live on cached clones. The shared source buffers stay untouched. */
export function fitSourceGarment(mesh: SkinnedMesh, id: Garment): BufferGeometry {
  const source = mesh.geometry;
  if (Array.isArray(mesh.material) || !profiles[id].test(mesh.material.name)) return source;
  const position = source.getAttribute('position');
  if (!position || !mesh.skeleton || !mesh.bindMatrix.elements.every(Number.isFinite) ||
    Math.abs(mesh.bindMatrix.determinant()) < 1e-9) return source;
  const landmark = (name: string) => {
    const index = mesh.skeleton.bones.findIndex(b => b.name === name);
    const inverse = mesh.skeleton.boneInverses[index];
    return inverse && new Vector3().setFromMatrixPosition(inverse.clone().invert());
  };
  const hip = landmark('hips'), shoulder = landmark('leftUpperArm');
  if (!hip || !shoulder || !Number.isFinite(hip.x + hip.y + hip.z + shoulder.y)) return source;
  const skirt = id === 'outfit-source-jumper-skirt';
  const jacket = id === 'cloth-jacket';
  const isJumperTop = skirt && mesh.material.name.startsWith('OriginalTop_');
  const isJumperBottom = skirt && mesh.material.name === 'OriginalBottom_P1S1';
  const isSuitUnderlap = id === 'outfit-prom-suit' && /_AdditiveUnderlap_/.test(mesh.material.name);
  const targets = skirt && source.morphTargetsRelative
    ? [SEATED_DRAPE_MORPH, SEATED_DRAPE_TALL_MORPH, SEATED_DRAPE_SHORT_MORPH]
      .map(name => mesh.morphTargetDictionary?.[name]).filter((i): i is number => i !== undefined && !!source.morphAttributes.position?.[i])
    : [];
  const key = JSON.stringify([id, isJumperTop, isJumperBottom, isSuitUnderlap, hip.toArray(), shoulder.y, mesh.bindMatrix.elements, targets]);
  const variants = cache.get(source) ?? new Map<string, BufferGeometry>();
  cache.set(source, variants);
  const cached = variants.get(key);
  if (cached) return cached;
  const inverse = mesh.bindMatrix.clone().invert();
  const basis = new Matrix3().setFromMatrix4(mesh.bindMatrix);
  const inverseBasis = new Matrix3().setFromMatrix4(inverse);
  const point = new Vector3(), delta = new Vector3();
  let result: BufferGeometry | undefined;
  for (let i = 0; i < position.count; i++) {
    point.fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix);
    const x = Math.abs(point.x - hip.x), y = point.y - hip.y, z = point.z - hip.z;
    const front = smooth((z - .075) / .08) * (1 - smooth((x - .10) / .085));
    // Both layers of the jumper must follow the same waist curve. Preserve
    // the authored knee/lap clearance and taper only outward motion above it.
    if (skirt && front > 0 && y > -.045) {
      for (const target of targets) {
        const morph = source.morphAttributes.position![target]!;
        delta.fromBufferAttribute(morph, i).applyMatrix3(basis);
        if (delta.z <= 0) continue;
        delta.z -= Math.min(.027, delta.z * .45) * front * smooth((y + .045) / .085);
        delta.applyMatrix3(inverseBasis);
        result ??= source.clone();
        result.morphAttributes.position![target]!.setXYZ(i, delta.x, delta.y, delta.z);
      }
    }
    // Ease the jumper front waist ridge (21 cm -> ~15 cm, still >3 cm clear of
    // skin) and tuck the inner blouse behind the skirt across their overlap.
    const waist = smooth((y + .095) / .09) * (1 - smooth((y - .04) / .145));
    const skirtInset = Math.min(.06, Math.max(0, z - .135) * .85) * waist * front;
    const blouseTuck = isJumperTop
      ? .018 * smooth((y - .02) / .04) * (1 - smooth((y - .11) / .06)) * front : 0;
    // Give the pink jacket bounded outward front clearance over the inner
    // shirt instead of compressing it inward; tuck only the prom suit's
    // explicit AdditiveUnderlap layer so outer suit seams stay welded.
    const jacketFront = smooth((z - .06) / .08) * (1 - smooth((x - .12) / .09));
    const jacketEase = jacket
      ? .006 * jacketFront * smooth((y - .02) / .08) * (1 - smooth((y - .38) / .12)) : 0;
    const underlapTuck = isSuitUnderlap
      ? .005 * smooth((z - .04) / .05) * (1 - smooth((x - .15) / .09))
        * smooth((y - .22) / .08) * (1 - smooth((y - .48) / .10)) : 0;
    const shiftZ = skirt ? -(skirtInset + blouseTuck) : jacketEase - underlapTuck;
    // Feather down to zero at the collar and sleeve. No per-frame deformation.
    const drop = skirt ? 0 : (jacket ? .014 : .012) * smooth((x - .052) / .065)
      * (1 - smooth((x - .165) / .105)) * smooth((point.y - shoulder.y + .085) / .115);
    if (!drop && !shiftZ) continue;
    point.y -= drop;
    point.z += shiftZ;
    point.applyMatrix4(inverse);
    result ??= source.clone();
    result.getAttribute('position').setXYZ(i, point.x, point.y, point.z);
  }
  // OriginalBottom_P1S1 has skirt vertices below the chest erroneously bound to
  // arm/hand bones (up to 100% LowerArm/UpperArm), stretching the skirt into
  // the arms while walking. Rebind only those vertices from the nearest clean
  // skirt neighbor below the chest, preserving shoulder straps and source data.
  if (isJumperBottom) {
    const chest = landmark('chest');
    const skinIndex = source.getAttribute('skinIndex');
    const skinWeight = source.getAttribute('skinWeight');
    const armBones = new Set(mesh.skeleton.bones.flatMap((bone, idx) =>
      /^(?:left|right)(?:UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/.test(bone.name) ? [idx] : []));
    const hipIndex = mesh.skeleton.bones.findIndex(b => b.name === 'hips');
    const spineIndex = mesh.skeleton.bones.findIndex(b => b.name === 'spine');
    if (chest && skinIndex && skinWeight && armBones.size > 0 && hipIndex >= 0 && spineIndex >= 0) {
      const bad: Array<{ i: number; p: Vector3 }> = [];
      const clean: Array<{ i: number; p: Vector3 }> = [];
      for (let i = 0; i < position.count; i++) {
        point.fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix);
        if (point.y >= chest.y) continue;
        let hasArm = false, sum = 0;
        for (let k = 0; k < 4; k++) {
          const w = skinWeight.getComponent(i, k);
          if (w > 1e-4) {
            sum += w;
            if (armBones.has(skinIndex.getComponent(i, k))) hasArm = true;
          }
        }
        if (hasArm) bad.push({ i, p: point.clone() });
        else if (sum > 0) clean.push({ i, p: point.clone() });
      }
      if (bad.length > 0) {
        result ??= source.clone();
        const dstIndex = result.getAttribute('skinIndex');
        const dstWeight = result.getAttribute('skinWeight');
        for (const { i, p } of bad) {
          let best = -1, bestDist = Infinity;
          for (const candidate of clean) {
            const d = p.distanceToSquared(candidate.p);
            if (d < bestDist) { bestDist = d; best = candidate.i; }
          }
          if (best >= 0) {
            const w0 = skinWeight.getComponent(best, 0), w1 = skinWeight.getComponent(best, 1);
            const w2 = skinWeight.getComponent(best, 2), w3 = skinWeight.getComponent(best, 3);
            const sum = w0 + w1 + w2 + w3;
            const inv = sum > 0 ? 1 / sum : 1;
            dstIndex.setXYZW(i, skinIndex.getComponent(best, 0), skinIndex.getComponent(best, 1),
              skinIndex.getComponent(best, 2), skinIndex.getComponent(best, 3));
            dstWeight.setXYZW(i, w0 * inv, w1 * inv, w2 * inv, w3 * inv);
          } else {
            const spineBlend = smooth((p.y - hip.y) / Math.max(.05, chest.y - hip.y));
            dstIndex.setXYZW(i, hipIndex, spineIndex, 0, 0);
            dstWeight.setXYZW(i, 1 - spineBlend, spineBlend, 0, 0);
          }
        }
      }
    }
  }
  if (result) { result.computeBoundingBox(); result.computeBoundingSphere(); }
  variants.set(key, result ?? source);
  return result ?? source;
}
