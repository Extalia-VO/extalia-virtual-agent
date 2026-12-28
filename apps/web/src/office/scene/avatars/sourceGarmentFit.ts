import type { BufferGeometry, SkinnedMesh } from 'three';

export function tailoredGarmentId(id?: string) {
  return id === 'cloth-jacket' || id === 'outfit-prom-suit' || id === 'outfit-source-jumper-skirt' ? id : undefined;
}

function smooth(value: number) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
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
    const z = pos.getZ(i);
    // Keep the open placket behind the curved front panels, including when
    // the clavicles turn forward during typing.
    const tuck = smooth((z - .025) / .07) * smooth((y - 1.15) / .16)
      * (1 - smooth((y - 1.47) / .12));
    dst.setXYZ(i, pos.getX(i), y - .023 * amount, z - (.006 + .022 * (1 - smooth((y - 1.35) / .084))) * tuck);
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  shirtCache.set(source, out);
  return out;
}
