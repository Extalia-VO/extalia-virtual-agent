import { BufferGeometry, Float32BufferAttribute } from 'three';

const cache = new WeakMap<BufferGeometry, BufferGeometry>();

export function distantChairShape(pixelsPerMetre: number, distant: boolean) {
  return pixelsPerMetre < (distant ? 25 : 21);
}

/**
 * The merged chair has just three non-indexed attributes. Snap positions together
 * across seams (maximum displacement 0.31 CSS px at 25 px/m). Preserve the authored
 * corner normals and colours on surviving triangles, including sharp edges.
 */
export function distantChair(source: BufferGeometry): BufferGeometry {
  const existing = cache.get(source);
  if (existing) return existing;
  const p = source.getAttribute('position'), n = source.getAttribute('normal'), c = source.getAttribute('color');
  if (!p || !n || !c || source.index) return source;
  const points: number[] = [], normals: number[] = [], colours: number[] = [];
  const cell = .014, snap = (x: number) => Math.round(x / cell) * cell;
  for (let i = 0; i < p.count; i += 3) {
    const start = points.length;
    for (let j = i; j < i + 3; j++) points.push(snap(p.getX(j)), snap(p.getY(j)), snap(p.getZ(j)));
    const same = (a: number, b: number) => points[a] === points[b] && points[a+1] === points[b+1] && points[a+2] === points[b+2];
    if (same(start, start+3) || same(start, start+6) || same(start+3, start+6)) {
      points.length = start;
      continue;
    }
    for (let j = i; j < i + 3; j++) {
      normals.push(n.getX(j), n.getY(j), n.getZ(j));
      colours.push(c.getX(j), c.getY(j), c.getZ(j));
    }
  }
  if (!points.length || points.length >= p.count * 3 * .95) {
    cache.set(source, source);
    return source;
  }
  const result = new BufferGeometry();
  result.setAttribute('position', new Float32BufferAttribute(points, 3));
  result.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  result.setAttribute('color', new Float32BufferAttribute(colours, 3));
  result.computeBoundingSphere();
  const dispose = () => {
    cache.delete(source);
    source.removeEventListener('dispose', dispose);
    result.dispose();
  };
  source.addEventListener('dispose', dispose);
  cache.set(source, result);
  return result;
}
