import { Color, Matrix4 } from 'three';
import type { GreeneryEntry, GreeneryPlacement } from './greenery';

type PlantPart = { matrix: Matrix4; color: Color };

/** A few tinted, faceted crowns per outdoor plant in place of individual leaves.
 * Use the height, width, centre and yaw of the placement, including on raised lots. */
export function overviewPlants(placements: readonly GreeneryPlacement[], catalog: ReadonlyMap<string, GreeneryEntry>) {
  const foliage: PlantPart[] = [], trunks: PlantPart[] = [];
  for (const { id, x, y, z, height, rotationY } of placements) {
    const spec = catalog.get(id);
    if (!spec) continue;
    const tree = spec.kind === 'tree', palm = id.includes('palm');
    const radius = height * spec.width / spec.height / 2;
    const seed = x * 19.37 + z * 5.15;
    const tone = new Color(id.includes('maple') ? '#aa5141' : id.includes('pasque') ? '#8c719c'
      : palm ? '#6c9945' : tree ? '#4e8040' : '#789f42').multiplyScalar(1 + 0.19 * Math.sin(seed));
    if (tree) {
      const stem = height * (palm ? 0.9 : 0.65);
      trunks.push({ color: new Color('#71523d'), matrix: new Matrix4().makeScale(height * 0.031, stem, height * 0.031)
        .setPosition(x, y + stem / 2, z) });
    }
    const rise = tree ? palm ? 0.15 : 0.36 : 0.5;
    const lobes = palm ? 7 : tree ? 5 : 1;
    for (let i = 0; i < lobes; i++) {
      const angle = (rotationY ?? seed) + 2 * Math.PI * i / lobes;
      const spread = (palm ? 0.44 : tree ? 0.34 : 0) * radius;
      const h = rise * height * (i === 0 ? 1 : 0.73 + 0.19 * Math.sin(seed + i));
      const w = radius * (palm ? 0.6 : tree ? 0.69 : 1);
      const matrix = new Matrix4().makeScale(w, h, w * (palm ? 0.28 : 0.88));
      matrix.premultiply(new Matrix4().makeRotationY(angle))
        .setPosition(x + spread * Math.cos(angle), y + (1 - rise) * height, z - spread * Math.sin(angle));
      foliage.push({ matrix, color: tone.clone().multiplyScalar(1 + 0.12 * Math.cos(angle)) });
    }
  }
  return { trunks, foliage };
}
