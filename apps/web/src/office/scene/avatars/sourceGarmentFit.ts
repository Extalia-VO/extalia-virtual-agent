import { refineJacket } from './refineJacket';
import { refineJumper } from './refineJumper';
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
    // A high collar needs to move with the lapels, bib and tie. Apply one
    // continuous height field across their seams, tapering out before the elbow.
    const lift = point.y - shoulder.y;
    const collar = 1 - smooth((x - .066) / .134);
    const drop = jacket ? .014 * smooth((x - .052) / .065)
      * (1 - smooth((x - .165) / .105)) * smooth((lift + .085) / .115)
      : skirt ? (.025 + .016 * collar) * smooth((lift + .096) / .167)
      : (.031 + .029 * collar) * smooth((lift + .134) / .20)
        + .033 * smooth((x - .153) / .09) * smooth((lift + .01) / .10);
    if (!drop && !shiftZ) continue;
    point.y -= drop;
    point.z += shiftZ;
    point.applyMatrix4(inverse);
    result ??= source.clone();
    result.getAttribute('position').setXYZ(i, point.x, point.y, point.z);
  }
  if (jacket) refineJacket(mesh, result ??= source.clone());
  if (isJumperTop || isJumperBottom) refineJumper(mesh, result ??= source.clone());
  if (result) { result.computeBoundingBox(); result.computeBoundingSphere(); }
  variants.set(key, result ?? source);
  return result ?? source;
}

const neckEdges = new WeakMap<BufferGeometry, BufferGeometry>();
/** Fill the open lower edge of the canonical head inside a lowered collar.
 * The jaw, face, neck joints and all animated transforms stay in place. */
export function fitCollarEdge(mesh: SkinnedMesh): BufferGeometry {
  const source = mesh.geometry;
  if (mesh.name.replace(/_\d+$/, '') !== 'Body' || Array.isArray(mesh.material)
    || !/^Skin_Head(?:\.|$)/.test(mesh.material.name)) return source;
  const cached = neckEdges.get(source);
  if (cached) return cached;
  const pos = source.getAttribute('position');
  // Only the reviewed shared head topology has this open neck rim.
  if (!pos || pos.count !== 4182) return source;
  const out = source.clone();
  const dst = out.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    if (y >= 1.608 || pos.getZ(i) > .04) continue;
    const reach = smooth((1.608 - y) / .028);
    dst.setXYZ(i, pos.getX(i) * (1 - .17 * reach), y - .047 * reach, pos.getZ(i) + .008 * reach);
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  neckEdges.set(source, out);
  return out;
}

const shirtCache = new WeakMap<BufferGeometry, BufferGeometry>();

/** Lower the casual shirt under the tailored jacket as the shoulders rotate forward. */
export function fitJacketShirt(mesh: SkinnedMesh): BufferGeometry {
  const source = mesh.geometry;
  if (Array.isArray(mesh.material) || mesh.material.name !== 'OfficeTop_Casual') return source;
  const cached = shirtCache.get(source);
  if (cached) return cached;
  const pos = source.getAttribute('position');
  if (!pos) return source;
  const out = source.clone();
  const dst = out.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const amount = smooth((y - 1.4) / .12);
    dst.setY(i, y - .023 * amount);
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  shirtCache.set(source, out);
  return out;
}
