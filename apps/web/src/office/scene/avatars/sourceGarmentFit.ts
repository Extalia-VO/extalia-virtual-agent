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
 * The source geometry and the animation weights remain shared and untouched. */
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
  const targets = skirt && source.morphTargetsRelative
    ? [SEATED_DRAPE_MORPH, SEATED_DRAPE_TALL_MORPH, SEATED_DRAPE_SHORT_MORPH]
      .map(name => mesh.morphTargetDictionary?.[name]).filter((i): i is number => i !== undefined && !!source.morphAttributes.position?.[i])
    : [];
  const key = JSON.stringify([id, hip.toArray(), shoulder.y, mesh.bindMatrix.elements, targets]);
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
    const chest = id === 'cloth-jacket';
    // At the front seam the skirt projects 21 cm from the hips, versus
    // 16–17 cm immediately above and below it. Ease only the excess depth.
    const waist = smooth((y + .095) / .09) * (1 - smooth((y - .03) / .145));
    const inset = skirt ? Math.min(.05, Math.max(0, z - .145) * .8) * waist
      : chest ? .007 * smooth((x - .075) / .055) * (1 - smooth(Math.abs(y - .22) / .22)) : 0;
    // Feather down to zero at the collar and sleeve. No per-frame deformation.
    const drop = skirt ? 0 : (chest ? .014 : .012) * smooth((x - .052) / .065)
      * (1 - smooth((x - .165) / .105)) * smooth((point.y - shoulder.y + .085) / .115);
    if (!drop && !(inset * front)) continue;
    point.y -= drop;
    point.z -= inset * front;
    point.applyMatrix4(inverse);
    result ??= source.clone();
    result.getAttribute('position').setXYZ(i, point.x, point.y, point.z);
  }
  if (result) { result.computeBoundingBox(); result.computeBoundingSphere(); }
  variants.set(key, result ?? source);
  return result ?? source;
}
