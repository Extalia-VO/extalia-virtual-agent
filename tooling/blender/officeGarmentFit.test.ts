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

  it('gives the pink jacket bounded outward front clearance instead of compressing inward', async () => {
    let maxEase = 0;
    for (const mesh of await loadMeshes('wardrobe/female/outer/cloth-jacket.glb')) {
      const original = mesh.geometry.getAttribute('position');
      const boneCount = mesh.skeleton.bones.length;
      const fitted = fitSourceGarment(mesh, 'cloth-jacket');
      expect(mesh.skeleton.bones.length).toBe(boneCount);
      expect(fitted.morphAttributes.position?.length ?? 0).toBe(mesh.geometry.morphAttributes.position?.length ?? 0);
      if (fitted === mesh.geometry) continue;
      const after = fitted.getAttribute('position');
      for (let i = 0; i < original.count; i++) {
        const shiftZ = after.getZ(i) - original.getZ(i);
        expect(shiftZ).toBeGreaterThanOrEqual(-.00001);
        maxEase = Math.max(maxEase, shiftZ);
      }
    }
    expect(maxEase).toBeGreaterThan(.003);
    expect(maxEase).toBeLessThanOrEqual(.00601);
  });

  it('tucks only the prom suit AdditiveUnderlap layer without moving outer suit seams or skin', async () => {
    let maxTuck = 0;
    for (const mesh of await loadMeshes('outfits/male/outfit-prom-suit.glb')) {
      const name = Array.isArray(mesh.material) ? '' : mesh.material.name;
      const original = mesh.geometry.getAttribute('position');
      const fitted = fitSourceGarment(mesh, 'outfit-prom-suit');
      if (!name.startsWith('OriginalTop_')) {
        expect(fitted).toBe(mesh.geometry);
        continue;
      }
      const after = fitted.getAttribute('position');
      if (/_AdditiveUnderlap_/.test(name)) {
        for (let i = 0; i < original.count; i++) {
          const tuck = original.getZ(i) - after.getZ(i);
          expect(tuck).toBeGreaterThanOrEqual(-.00001);
          maxTuck = Math.max(maxTuck, tuck);
        }
      } else {
        for (let i = 0; i < original.count; i++) {
          expect(Math.abs(after.getZ(i) - original.getZ(i))).toBeLessThanOrEqual(.00001);
        }
      }
    }
    expect(maxTuck).toBeGreaterThan(.002);
    expect(maxTuck).toBeLessThanOrEqual(.00501);
  });

  it('eases the green jumper waist and tucks the inner blouse behind it without moving skin or the lower skirt', async () => {
    let maxInset = 0, reduced = 0;
    let waistTopMaxZ = -Infinity, waistBottomMaxZ = -Infinity, waistSkinMaxZ = -Infinity;
    for (const mesh of await loadMeshes('outfits/female/outfit-source-jumper-skirt.glb')) {
      const fitted = fitSourceGarment(mesh, 'outfit-source-jumper-skirt');
      const name = Array.isArray(mesh.material) ? '' : mesh.material.name;
      const pos = mesh.geometry.getAttribute('position');
      const index = mesh.skeleton.bones.findIndex(b => b.name === 'hips');
      const hip = mesh.position.clone().setFromMatrixPosition(mesh.skeleton.boneInverses[index]!.clone().invert());
      expect(fitted.morphAttributes.position?.length ?? 0).toBe(mesh.geometry.morphAttributes.position?.length ?? 0);
      if (name.startsWith('Skin')) {
        expect(fitted).toBe(mesh.geometry);
        for (let i = 0; i < pos.count; i++) {
          const ry = pos.getY(i) - hip.y;
          if (ry >= .06 && ry <= .12 && Math.abs(pos.getX(i) - hip.x) < .10) {
            waistSkinMaxZ = Math.max(waistSkinMaxZ, pos.getZ(i) - hip.z);
          }
        }
        continue;
      }
      const afterPos = fitted.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        const ry = pos.getY(i) - hip.y;
        const rz = afterPos.getZ(i) - hip.z;
        if (ry >= .06 && ry <= .12 && Math.abs(pos.getX(i) - hip.x) < .10 && rz > .05) {
          if (name.startsWith('OriginalTop_')) waistTopMaxZ = Math.max(waistTopMaxZ, rz);
          if (name.startsWith('OriginalBottom_')) waistBottomMaxZ = Math.max(waistBottomMaxZ, rz);
        }
      }
      if (!name.startsWith('OriginalBottom')) continue;
      for (const [key, target] of Object.entries(mesh.morphTargetDictionary ?? {})) {
        if (!key.startsWith(SEATED_DRAPE_MORPH)) continue;
        const original = mesh.geometry.morphAttributes.position![target]!;
        const after = fitted.morphAttributes.position![target]!;
        let maxChange = 0;
        for (let i = 0; i < pos.count; i++) {
          const inset = pos.getZ(i) - afterPos.getZ(i);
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
    expect(maxInset).toBeGreaterThan(.045);
    expect(maxInset).toBeLessThanOrEqual(.06001);
    expect(waistBottomMaxZ - waistTopMaxZ).toBeGreaterThan(.008);
    expect(waistTopMaxZ - waistSkinMaxZ).toBeGreaterThan(.015);
    expect(reduced).toBe(2);
    expect(runtimeFittedGarmentId('outfit-original-dress')).toBeUndefined();
  });

  it('rebinds erroneous arm/hand weights below the chest on the green jumper bottom primitive', async () => {
    const armRe = /^(?:left|right)(?:UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/;
    let sourceBad = 0, fixedBad = 0, strapsPreserved = 0;
    for (const mesh of await loadMeshes('outfits/female/outfit-source-jumper-skirt.glb')) {
      const name = Array.isArray(mesh.material) ? '' : mesh.material.name;
      const srcIdx = mesh.geometry.getAttribute('skinIndex');
      const srcWt = mesh.geometry.getAttribute('skinWeight');
      const beforeIdx = srcIdx.array.slice();
      const beforeWt = srcWt.array.slice();
      const fitted = fitSourceGarment(mesh, 'outfit-source-jumper-skirt');
      expect(srcIdx.array).toEqual(beforeIdx);
      expect(srcWt.array).toEqual(beforeWt);
      const dstIdx = fitted.getAttribute('skinIndex');
      const dstWt = fitted.getAttribute('skinWeight');
      if (!name.startsWith('OriginalBottom')) {
        expect(dstIdx.array).toEqual(beforeIdx);
        expect(dstWt.array).toEqual(beforeWt);
        continue;
      }
      const pos = mesh.geometry.getAttribute('position');
      const chestI = mesh.skeleton.bones.findIndex(b => b.name === 'chest');
      const chestY = mesh.position.clone().setFromMatrixPosition(mesh.skeleton.boneInverses[chestI]!.clone().invert()).y;
      const armBones = new Set(mesh.skeleton.bones.flatMap((b, i) => armRe.test(b.name) ? [i] : []));
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i);
        const hasSrcArm = [0, 1, 2, 3].some(k => srcWt.getComponent(i, k) > 1e-4 && armBones.has(srcIdx.getComponent(i, k)));
        const hasDstArm = [0, 1, 2, 3].some(k => dstWt.getComponent(i, k) > 1e-4 && armBones.has(dstIdx.getComponent(i, k)));
        if (y >= chestY) {
          if (hasSrcArm) strapsPreserved++;
          for (let k = 0; k < 4; k++) {
            expect(dstIdx.getComponent(i, k)).toBe(srcIdx.getComponent(i, k));
            expect(dstWt.getComponent(i, k)).toBe(srcWt.getComponent(i, k));
          }
          continue;
        }
        if (hasSrcArm) {
          sourceBad++;
          const sum = [0, 1, 2, 3].reduce((acc, k) => acc + dstWt.getComponent(i, k), 0);
          expect(sum).toBeCloseTo(1, 5);
        }
        if (hasDstArm) fixedBad++;
      }
    }
    expect(sourceBad).toBeGreaterThanOrEqual(74);
    expect(fixedBad).toBe(0);
    expect(strapsPreserved).toBeGreaterThan(0);
  });
});
