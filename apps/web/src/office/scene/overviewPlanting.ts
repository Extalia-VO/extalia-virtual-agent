import { Color, Matrix4, Vector3 } from 'three';
import type { GreeneryEntry, GreeneryPlacement } from './greenery';

type PlantPart = { matrix: Matrix4; color: Color };

/** Tiered, tinted leafy canopy clusters per outdoor plant in place of individual GLB leaves.
 * Use the height, width, centre and yaw of the placement, including on raised lots. */
export function overviewPlants(placements: readonly GreeneryPlacement[], catalog: ReadonlyMap<string, GreeneryEntry>) {
  const foliage: PlantPart[] = [], trunks: PlantPart[] = [];
  const scale = new Vector3(), tilt = new Matrix4();
  for (const { id, x, y, z, height, rotationY } of placements) {
    const spec = catalog.get(id);
    if (!spec) continue;
    const tree = spec.kind === 'tree', palm = id.includes('palm');
    const radius = height * spec.width / spec.height / 2;
    const seed = x * 19.37 + z * 5.15;
    const baseHex = id.includes('maple') ? '#bc5a48' : id.includes('pasque') ? '#9a7dab'
      : id.includes('birch') ? '#6ea149' : palm ? '#77a84d' : tree ? '#589046' : '#85ae4a';
    const tone = new Color(baseHex).multiplyScalar(1 + 0.16 * Math.sin(seed));
    if (tree) {
      const stem = height * (palm ? 0.88 : 0.65);
      trunks.push({ color: new Color('#71523d'), matrix: new Matrix4().makeScale(height * 0.031, stem, height * 0.031)
        .setPosition(x, y + stem / 2, z) });
    }
    const rise = tree ? palm ? 0.15 : 0.34 : 0.5;
    const lobes = palm ? 7 : tree ? 5 : 1;
    const baseYaw = rotationY ?? seed;
    for (let i = 0; i < lobes; i++) {
      const crown = tree && !palm && i === 0;
      const angle = crown ? baseYaw : baseYaw + (palm ? 2 * Math.PI * i / lobes : (i - 1) * Math.PI / 2 + 0.36 * Math.sin(seed + i * 2.1));
      const spread = (palm ? 0.48 : crown ? 0.08 : tree ? 0.36 + 0.1 * Math.cos(seed + i * 1.7) : 0) * radius;
      const h = rise * height * (crown ? 1.04 : i === 0 ? 1 : 0.76 + 0.18 * Math.sin(seed + i));
      const w = radius * (palm ? 0.64 : crown ? 0.76 : tree ? 0.66 + 0.1 * Math.sin(seed + i * 1.3) : 1);
      const cy = palm ? y + 0.86 * height : crown ? y + 0.74 * height
        : tree ? y + (0.55 + 0.11 * ((i & 1) * 0.7 + 0.3 * Math.sin(seed + i))) * height : y + (1 - rise) * height;
      const matrix = new Matrix4().makeRotationY(angle);
      if (palm || (tree && !crown)) matrix.multiply(tilt.makeRotationZ(palm ? -0.3 : 0.16 * Math.sin(seed + i * 2.7)));
      matrix.scale(scale.set(w, h, w * (palm ? 0.34 : 0.92)))
        .setPosition(x + spread * Math.cos(angle), cy, z - spread * Math.sin(angle));
      const shade = crown ? 1.07 : 1 + 0.11 * Math.cos(angle);
      foliage.push({ matrix, color: tone.clone().multiplyScalar(shade) });
    }
  }
  return { trunks, foliage };
}
