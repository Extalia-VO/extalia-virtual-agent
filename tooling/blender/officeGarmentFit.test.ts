import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { fitSourceGarment, runtimeFittedGarmentId } from '../../apps/web/src/office/scene/avatars/sourceGarmentFit';
import { SEATED_DRAPE_MORPH } from '../../apps/web/src/office/scene/avatars/sourceSeatedDrape';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { GLTFLoader } = await import(webRequire.resolve('three/examples/jsm/loaders/GLTFLoader.js'));
type SkinnedMesh = Parameters<typeof fitSourceGarment>[0];
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AVATAR_ROOT = path.resolve(TEST_DIR, '../../apps/web/public-assets/avatars');

// Exercise the production loader, including sparse morphs. Keep material names
// but skip image decoding in Node. The source files are never rewritten.
async function loadMeshes(relPath: string) {
  const bytes = fs.readFileSync(path.join(AVATAR_ROOT, relPath));
  const size = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.subarray(20, 20 + size).toString('utf8'));
  json.materials = json.materials.map(({ name }: { name: string }) => ({ name }));
  delete json.textures;
  delete json.images;
  const header = Buffer.from(JSON.stringify(json));
  expect(header.length).toBeLessThanOrEqual(size);
  bytes.fill(32, 20, 20 + size);
  header.copy(bytes, 20);
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '');
  const meshes: SkinnedMesh[] = [];
  scene.traverse((child: SkinnedMesh) => { if (child.isSkinnedMesh) meshes.push(child); });
  return meshes;
}

describe('reviewed garment fit', () => {
  it.each([
    ['cloth-jacket', 'wardrobe/female/outer/cloth-jacket.glb', .014],
    ['outfit-prom-suit', 'outfits/male/outfit-prom-suit.glb', .012],
  ] as const)('relaxes %s shoulders without moving the neckline or changing weights', async (id, file, cap) => {
    let maxDrop = 0;
    for (const mesh of await loadMeshes(file)) {
      const original = mesh.geometry.getAttribute('position');
      const before = original.array.slice();
      const fitted = fitSourceGarment(mesh, id);
      expect(fitSourceGarment(mesh, id)).toBe(fitted);
      if (fitted === mesh.geometry) continue;
      expect(fitted.getAttribute('skinWeight').array).toEqual(mesh.geometry.getAttribute('skinWeight').array);
      const after = fitted.getAttribute('position');
      for (let i = 0; i < original.count; i++) {
        const drop = original.getY(i) - after.getY(i);
        if (Math.abs(original.getX(i)) < .045 && drop !== 0) throw new Error('Neckline moved');
        maxDrop = Math.max(maxDrop, drop);
      }
      expect(original.array).toEqual(before);
    }
    expect(maxDrop).toBeGreaterThan(.005);
    expect(maxDrop).toBeLessThanOrEqual(cap + .00001);
  });

  it('eases the green jumper waist across seated poses without moving skin or the lower skirt', async () => {
    let maxInset = 0, reduced = 0;
    for (const mesh of await loadMeshes('outfits/female/outfit-source-jumper-skirt.glb')) {
      const fitted = fitSourceGarment(mesh, 'outfit-source-jumper-skirt');
      const name = Array.isArray(mesh.material) ? '' : mesh.material.name;
      if (name.startsWith('Skin')) expect(fitted).toBe(mesh.geometry);
      if (!name.startsWith('OriginalBottom')) continue;
      const pos = mesh.geometry.getAttribute('position');
      const index = mesh.skeleton.bones.findIndex(b => b.name === 'hips');
      const hip = mesh.position.clone().setFromMatrixPosition(mesh.skeleton.boneInverses[index]!.clone().invert());
      for (const [key, target] of Object.entries(mesh.morphTargetDictionary ?? {})) {
        if (!key.startsWith(SEATED_DRAPE_MORPH)) continue;
        const original = mesh.geometry.morphAttributes.position![target]!;
        const after = fitted.morphAttributes.position![target]!;
        let maxChange = 0;
        for (let i = 0; i < pos.count; i++) {
          const inset = pos.getZ(i) - fitted.getAttribute('position').getZ(i);
          const change = original.getZ(i) - after.getZ(i);
          if (pos.getY(i) < hip.y - .12 && (inset || change)) throw new Error('Lower skirt moved');
          maxInset = Math.max(maxInset, inset);
          maxChange = Math.max(maxChange, change);
        }
        expect(maxChange).toBeGreaterThan(0);
        expect(maxChange).toBeLessThanOrEqual(.02701);
        reduced++;
      }
    }
    expect(maxInset).toBeGreaterThan(.035);
    expect(maxInset).toBeLessThanOrEqual(.05001);
    expect(reduced).toBe(2);
    expect(runtimeFittedGarmentId('outfit-original-dress')).toBeUndefined();
  });
});
