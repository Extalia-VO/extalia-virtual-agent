import { describe, expect, it, vi } from 'vitest';
import { DoubleSide, SRGBColorSpace, Vector3 } from 'three';
import {
  createOverviewCanopyGeometry,
  createOverviewFoliageResources,
  createOverviewFoliageTexture,
  getOverviewFoliage,
  retainOverviewFoliage,
} from '../src/office/scene/overviewFoliage';
import { overviewPlants } from '../src/office/scene/overviewPlanting';

describe('overview foliage texture and canopy', () => {
  it('generates a deterministic 128x128 RGBA leafy sprig texture with gaps, varied tones and clean border', () => {
    const first = createOverviewFoliageTexture();
    const second = createOverviewFoliageTexture();
    try {
      expect(first.image.width).toBe(128);
      expect(first.image.height).toBe(128);
      expect(first.colorSpace).toBe(SRGBColorSpace);
      expect(first.generateMipmaps).toBe(true);
      const pixels = first.image.data as Uint8Array;
      expect(pixels).toEqual(second.image.data);

      let opaque = 0, minLum = 255, maxLum = 0;
      const size = 128;
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const o = (y * size + x) * 4, a = pixels[o + 3]!;
        if (x < 2 || y < 2 || x >= size - 2 || y >= size - 2) expect(a).toBe(0);
        if (a >= 107) {
          opaque++;
          const lum = 0.299 * pixels[o]! + 0.587 * pixels[o + 1]! + 0.114 * pixels[o + 2]!;
          if (lum < minLum) minLum = lum;
          if (lum > maxLum) maxLum = lum;
        }
      }
      const coverage = opaque / (size * size);
      expect(coverage).toBeGreaterThan(0.32);
      expect(coverage).toBeLessThan(0.75);
      expect(maxLum - minLum).toBeGreaterThan(70);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('builds a compact volumetric canopy with outward blended normals, vertex AO and low triangle count', () => {
    const geometry = createOverviewCanopyGeometry();
    try {
      const pos = geometry.getAttribute('position');
      const norm = geometry.getAttribute('normal');
      const uv = geometry.getAttribute('uv');
      const color = geometry.getAttribute('color');
      const idx = geometry.getIndex()!;
      expect(pos.count).toBe(44);
      expect(idx.count / 3).toBe(22);
      expect(uv.count).toBe(pos.count);
      expect(color.count).toBe(pos.count);

      const n = new Vector3(), min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity);
      const a = new Vector3(), b = new Vector3(), c = new Vector3(), ab = new Vector3(), ac = new Vector3(), face = new Vector3();
      let upwardFaces = 0;
      for (let i = 0; i < pos.count; i++) {
        n.fromBufferAttribute(norm, i);
        expect(n.length()).toBeCloseTo(1, 3);
        expect(Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.z)).toBe(true);
        min.min(n); max.max(n);
        const ao = color.getX(i);
        expect(ao).toBeGreaterThanOrEqual(0.74 - 1e-4);
        expect(ao).toBeLessThanOrEqual(1.14 + 1e-4);
      }
      for (let i = 0; i < idx.count; i += 6) {
        a.fromBufferAttribute(pos, idx.getX(i));
        b.fromBufferAttribute(pos, idx.getX(i + 1));
        c.fromBufferAttribute(pos, idx.getX(i + 2));
        face.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a)).normalize();
        if (face.y > 0.35) upwardFaces++;
      }
      // Varied normals across X, Y, Z for sunlight and oblique silhouettes.
      expect(max.x - min.x).toBeGreaterThan(1.2);
      expect(max.y - min.y).toBeGreaterThan(0.8);
      expect(max.z - min.z).toBeGreaterThan(1.2);
      expect(upwardFaces).toBe(11);
      expect(geometry.boundingSphere!.radius).toBeGreaterThan(0.9);
      expect(geometry.boundingSphere!.radius).toBeLessThan(1.5);
    } finally {
      geometry.dispose();
    }
  });

  it('configures alpha-tested double-sided foliage material and disposes shared GPU resources cleanly', () => {
    const standalone = createOverviewFoliageResources();
    expect(standalone.canopyMaterial.alphaTest).toBeGreaterThan(0.35);
    expect(standalone.canopyMaterial.side).toBe(DoubleSide);
    expect(standalone.canopyMaterial.vertexColors).toBe(true);
    expect(standalone.canopyMaterial.map).toBe(standalone.texture);
    const texDispose = vi.spyOn(standalone.texture, 'dispose');
    const geoDispose = vi.spyOn(standalone.canopyGeometry, 'dispose');
    const matDispose = vi.spyOn(standalone.canopyMaterial, 'dispose');
    standalone.dispose();
    expect(texDispose).toHaveBeenCalledOnce();
    expect(geoDispose).toHaveBeenCalledOnce();
    expect(matDispose).toHaveBeenCalledOnce();

    const shared = getOverviewFoliage();
    const sharedDispose = vi.spyOn(shared, 'dispose');
    const releaseA = retainOverviewFoliage();
    const releaseB = retainOverviewFoliage();
    expect(getOverviewFoliage()).toBe(shared);
    releaseA();
    expect(sharedDispose).not.toHaveBeenCalled();
    releaseB();
    expect(sharedDispose).toHaveBeenCalledOnce();
    sharedDispose.mockRestore();
  });

  it('staggers tree crowns vertically while preserving species colours and palm frond layout', () => {
    const catalog = new Map([
      ['tree-oak-tall', { id: 'tree-oak-tall', kind: 'tree' as const, width: 9, height: 9, triangles: 13000 }],
      ['tree-japanese-maple', { id: 'tree-japanese-maple', kind: 'tree' as const, width: 3.6, height: 4.6, triangles: 12000 }],
      ['tree-butia-palm', { id: 'tree-butia-palm', kind: 'tree' as const, width: 4.6, height: 5.2, triangles: 9000 }],
    ]);
    const plants = overviewPlants([
      { id: 'tree-oak-tall', x: 10, y: 0, z: -5, height: 8 },
      { id: 'tree-japanese-maple', x: -6, y: 1, z: 4, height: 4.5 },
      { id: 'tree-butia-palm', x: 2, y: 0, z: 12, height: 5 },
    ], catalog);
    expect(plants.trunks).toHaveLength(3);
    expect(plants.foliage).toHaveLength(5 + 5 + 7);
    const oakHeights = plants.foliage.slice(0, 5).map(part => part.matrix.elements[13]!);
    expect(Math.max(...oakHeights) - Math.min(...oakHeights)).toBeGreaterThan(0.8);
    const oakColor = plants.foliage[0]!.color;
    const mapleColor = plants.foliage[5]!.color;
    expect(oakColor.g).toBeGreaterThan(oakColor.r);
    expect(mapleColor.r).toBeGreaterThan(mapleColor.g);
  });
});
