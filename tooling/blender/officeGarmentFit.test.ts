import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { fitCollarEdge, fitJacketShirt, fitSourceGarment, runtimeFittedGarmentId } from '../../apps/web/src/office/scene/avatars/sourceGarmentFit';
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
  it('keeps the casual shirt under the jacket shoulders without moving the hem', async () => {
    let shoulders = 0;
    for (const mesh of await loadMeshes('bodies/female/female-casual.glb')) {
      const fitted = fitJacketShirt(mesh);
      if (Array.isArray(mesh.material) || mesh.material.name !== 'OfficeTop_Casual') {
        expect(fitted).toBe(mesh.geometry);
        continue;
      }
      const before = mesh.geometry.getAttribute('position');
      const after = fitted.getAttribute('position');
      for (let i = 0; i < before.count; i++) {
        const y = before.getY(i);
        if (y < 1.4) expect(after.getY(i)).toBe(y);
        if (y >= 1.52) {
          expect(y - after.getY(i)).toBeCloseTo(.023, 6);
          shoulders++;
        }
      }
    }
    expect(shoulders).toBeGreaterThan(10);
  });

  it.each(['male/office-classic', 'female/female-casual'])('extends only the lower neck edge of %s', async body => {
    let lowered = 0;
    for (const mesh of await loadMeshes('bodies/' + body + '.glb')) {
      const pos = mesh.geometry.getAttribute('position');
      const before = pos.array.slice();
      const fitted = fitCollarEdge(mesh);
      if (mesh.geometry === fitted) continue;
      expect(fitCollarEdge(mesh)).toBe(fitted);
      const after = fitted.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        if (pos.getY(i) >= 1.608 || pos.getZ(i) > .04) {
          for (let j = 0; j < 3; j++) expect(after.getComponent(i, j)).toBe(pos.getComponent(i, j));
        } else if (pos.getY(i) - after.getY(i) > .04) lowered++;
      }
      expect(pos.array).toEqual(before);
    }
    expect(lowered).toBeGreaterThan(5);
  });

  it.each([
    ['cloth-jacket', 'wardrobe/female/outer/cloth-jacket.glb', .055],
    ['outfit-prom-suit', 'outfits/male/outfit-prom-suit.glb', .067],
  ] as const)('lowers %s collar and shoulders without changing cuff heights or weights', async (id, file, cap) => {
    let maxDrop = 0, collar = 0, shoulder = 0;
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
        const x = Math.abs(original.getX(i));
        if (x < .07) collar = Math.max(collar, drop);
        if (x > .13 && x < .20) shoulder = Math.max(shoulder, drop);
        if (original.getY(i) < 1.25 && drop !== 0) throw new Error('Lower sleeve moved vertically');
        maxDrop = Math.max(maxDrop, drop);
      }
      expect(original.array).toEqual(before);
    }
    expect(collar).toBeGreaterThan(.03);
    expect(shoulder).toBeGreaterThan(.018);
    expect(maxDrop).toBeLessThanOrEqual(cap + .00001);
  });

  it('trims excess front volume on the pink jacket', async () => {
    let inset = 0;
    for (const mesh of await loadMeshes('wardrobe/female/outer/cloth-jacket.glb')) {
      const original = mesh.geometry.getAttribute('position');
      const boneCount = mesh.skeleton.bones.length;
      const fitted = fitSourceGarment(mesh, 'cloth-jacket');
      expect(mesh.skeleton.bones.length).toBe(boneCount);
      expect(fitted.morphAttributes.position?.length ?? 0).toBe(mesh.geometry.morphAttributes.position?.length ?? 0);
      if (fitted === mesh.geometry) continue;
      const after = fitted.getAttribute('position');
      for (let i = 0; i < original.count; i++) {
        if (Math.abs(original.getX(i)) > .12 || original.getY(i) > 1.42) continue;
        const shiftZ = original.getZ(i) - after.getZ(i);
        if (original.getZ(i) < .08) continue;
        inset = Math.max(inset, shiftZ);
      }
    }
    expect(inset).toBeGreaterThan(.012);
    expect(inset).toBeLessThanOrEqual(.03201);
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
      if (name.startsWith('OriginalTop')) continue;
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
        if (y >= chestY + .14) {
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
        if (y < chestY && hasDstArm) fixedBad++;
      }
    }
    expect(sourceBad).toBeGreaterThanOrEqual(74);
    expect(fixedBad).toBe(0);
    expect(strapsPreserved).toBeGreaterThan(0);
  });
});
