import { describe, expect, it } from 'vitest';
import { BufferGeometry, Float32BufferAttribute, Vector3 } from 'three';
import { overviewLeaves } from '../src/office/scene/treeLod';

function canopy(count: number) {
  const source = new BufferGeometry();
  const vertices: number[] = [], uv: number[] = [], first: number[] = [], second: number[] = [];
  for (let i = 0; i < count; i++) {
    const x = i % 20, y = Math.floor(i / 20), z = Math.sin(i);
    vertices.push(x, y, z, x + 1, y, z, x + 1, y + 1, z, x, y + 1, z);
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    const a = 4 * i;
    first.push(a, a + 1, a + 2);
    second.push(a, a + 2, a + 3);
  }
  source.setAttribute('position', new Float32BufferAttribute(vertices, 3));
  source.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  source.setIndex([...first, ...second]);
  source.computeVertexNormals();
  return source;
}

describe('Normal tree overview', () => {
  it('keeps whole, stable sprays with authored shading when triangle indices are interleaved', () => {
    const source = canopy(300), positions = source.getAttribute('position').array.slice();
    const far = overviewLeaves(source)!;
    expect(far.index!.count).toBe(600);
    expect(far.index!.array).toEqual(overviewLeaves(source)!.index!.array);
    expect(far.getAttribute('uv')).toBe(source.getAttribute('uv'));
    expect(far.getAttribute('normal')).toBe(source.getAttribute('normal'));
    expect(source.getAttribute('position').array).toEqual(positions);
    expect(source.index!.count).toBe(1800);
    const counts = new Map<number, number>();
    const point = new Vector3();
    for (const vertex of far.index!.array) {
      const card = Math.floor(vertex / 4);
      counts.set(card, (counts.get(card) ?? 0) + 1);
      point.fromBufferAttribute(far.getAttribute('position'), vertex);
      expect(source.boundingBox!.containsPoint(point)).toBe(true);
      expect(source.boundingSphere!.distanceToPoint(point)).toBeLessThan(0.00001);
    }
    expect(new Set(counts.values())).toEqual(new Set([6]));
    expect(far.getAttribute('position').getX(12)).toBeLessThan(source.getAttribute('position').getX(12));
  });

  it('leaves small, unindexed and continuous meshes untouched', () => {
    expect(overviewLeaves(canopy(10))).toBeUndefined();
    const joined = canopy(300);
    expect(overviewLeaves(joined.toNonIndexed())).toBeUndefined();
    const index = joined.index!;
    for (let i = 0; i < 300; i++) index.setX(i * 3, 0);
    expect(overviewLeaves(joined)).toBeUndefined();
  });
});
