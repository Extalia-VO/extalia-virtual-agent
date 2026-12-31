import { BufferGeometry, Vector3 } from 'three';

/**
 * The campus GLBs store leaves as disconnected textured cards. Some cards
 * span several triangles and the exporter may interleave their indices.
 * Keep whole cards so that UV seams, leaf shapes and normals stay intact.
 * A joined canopy or an unfamiliar mesh keeps its original geometry.
 */
export function overviewLeaves(source: BufferGeometry): BufferGeometry | undefined {
  const index = source.index;
  const position = source.getAttribute('position');
  if (!index || !position || !source.hasAttribute('uv') || index.count < 1200) return;

  const parent = Uint32Array.from({ length: position.count }, (_, i) => i);
  function root(i: number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  }
  for (let i = 0; i < index.count; i += 3) {
    const a = root(index.getX(i));
    parent[root(index.getX(i + 1))] = a;
    parent[root(index.getX(i + 2))] = a;
  }
  const cards = new Map<number, number[]>();
  for (let i = 0; i < position.count; i++) {
    const id = root(i);
    const vertices = cards.get(id);
    if (vertices) vertices.push(i);
    else cards.set(id, [i]);
  }
  if (cards.size < 200) return;
  const indices: number[] = [];
  const keep = new Uint8Array(position.count);
  const expanded = position.clone();
  if (!source.boundingBox) source.computeBoundingBox();
  if (!source.boundingSphere) source.computeBoundingSphere();
  const point = new Vector3(), center = new Vector3();
  let ordinal = 0;
  for (const card of cards.values()) {
    if (card.length < 3 || card.length > 16) return;
    // Stable spacing through the authored distribution. Slightly wider
    // sprays keep the canopy soft without filling the gaps between branches.
    if (ordinal++ % 3 !== 0) continue;
    center.set(0, 0, 0);
    for (const v of card) center.add(point.fromBufferAttribute(position, v));
    center.divideScalar(card.length);
    for (const v of card) {
      keep[v] = 1;
      point.fromBufferAttribute(position, v).lerp(center, -0.55).clamp(source.boundingBox!.min, source.boundingBox!.max);
      source.boundingSphere!.clampPoint(point, point);
      expanded.setXYZ(v, point.x, point.y, point.z);
    }
  }
  for (let i = 0; i < index.count; i++) {
    const v = index.getX(i);
    if (keep[v]) indices.push(v);
  }
  if (!indices.length) return;
  // The model cache owns both levels. Reuse UVs and normals and the full
  // bounds tracked by the instancing and shadow cullers across zoom changes.
  const geometry = new BufferGeometry();
  for (const [key, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(key, key === 'position' ? expanded : attribute);
  }
  geometry.setIndex(indices);
  geometry.boundingBox = source.boundingBox!.clone();
  geometry.boundingSphere = source.boundingSphere!.clone();
  return geometry;
}
