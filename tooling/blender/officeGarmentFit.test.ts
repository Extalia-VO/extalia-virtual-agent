import { describe, expect, it } from 'vitest';
import { fitCollarEdge, fitJacketShirt, tailoredGarmentId } from '../../apps/web/src/office/scene/avatars/sourceGarmentFit';
import { SEATED_DRAPE_MORPH, SEATED_DRAPE_TALL_MORPH, seatedDrapeBindings, applySeatedDrape } from '../../apps/web/src/office/scene/avatars/sourceSeatedDrape';
import { loadMeshes } from './garmentTestAssets';

describe('reviewed garment fit', () => {
  it('keeps suit trousers independent of both arms during typing', async () => {
    const meshes = await loadMeshes('outfits/male/outfit-prom-suit.glb');
    let checked = 0;
    for (const mesh of meshes) {
      if (Array.isArray(mesh.material) || mesh.material.name !== 'OriginalBottom_P1S1') continue;
      const joints = mesh.geometry.getAttribute('skinIndex');
      const weights = mesh.geometry.getAttribute('skinWeight');
      for (let i = 0; i < joints.count; i++) {
        for (let j = 0; j < weights.itemSize; j++) {
          if (weights.getComponent(i, j) <= 0) continue;
          const bone = mesh.skeleton.bones[joints.getComponent(i, j)]!;
          expect(bone.name, `trouser vertex ${i}`).not.toMatch(/arm|hand|shoulder/i);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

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
    ['cloth-jacket', 'wardrobe/female/outer/cloth-jacket.glb'],
    ['outfit-prom-suit', 'outfits/male/outfit-prom-suit.glb'],
    ['outfit-source-jumper-skirt', 'outfits/female/outfit-source-jumper-skirt.glb'],
  ] as const)('ships %s with finite vertices and normalized weights on the shared rig', async (id, file) => {
    expect(tailoredGarmentId(id)).toBe(id);
    const meshes = await loadMeshes(file);
    expect(meshes.length).toBeGreaterThan(0);
    for (const mesh of meshes) {
      expect(mesh.skeleton.bones).toHaveLength(20);
      expect(fitCollarEdge(mesh)).toBe(mesh.geometry);
      expect(fitJacketShirt(mesh)).toBe(mesh.geometry);
      const pos = mesh.geometry.getAttribute('position');
      const idx = mesh.geometry.getAttribute('skinIndex');
      const weights = mesh.geometry.getAttribute('skinWeight');
      expect(pos.count).toBeGreaterThan(0);
      expect(idx.count).toBe(pos.count);
      expect(weights.count).toBe(pos.count);
      expect(pos.array.every(Number.isFinite)).toBe(true);
      let maxError = 0;
      for (let i = 0; i < pos.count; i++) {
        let total = 0;
        for (let k = 0; k < 4; k++) {
          const weight = weights.getComponent(i, k);
          if (weight < 0 || !mesh.skeleton.bones[idx.getComponent(i, k)]) throw new Error('Invalid influence at vertex ' + i);
          total += weight;
        }
        maxError = Math.max(maxError, Math.abs(1 - total));
      }
      // Four quantized influences can round by two uint16 units in total.
      expect(maxError).toBeLessThanOrEqual(2 / 65535 + 1e-7);
    }
  });

  it('leaves other outfits outside the tailored body adjustments', () => {
    expect(tailoredGarmentId('outfit-original-dress')).toBeUndefined();
    expect(tailoredGarmentId()).toBeUndefined();
  });

  it('keeps the prom suit collar below the head and the sleeve caps close to the shoulder line', async () => {
    const meshes = await loadMeshes('outfits/male/outfit-prom-suit.glb');
    const tops = meshes.filter(m => !Array.isArray(m.material) && m.material.name.startsWith('OriginalTop_'));
    expect(tops.map(m => !Array.isArray(m.material) && m.material.name)).toEqual(expect.arrayContaining([
      'OriginalTop_P0S0', 'OriginalTop_P1S1', 'OriginalTop_AdditiveUnderlap_S0',
    ]));
    const rig = tops[0]!.skeleton;
    const height = (name: string) => {
      const index = rig.bones.findIndex(b => b.name === name);
      return tops[0]!.position.clone().setFromMatrixPosition(rig.boneInverses[index]!.clone().invert()).y;
    };
    for (const side of ['left', 'right']) {
      const sign = side === 'left' ? -1 : 1;
      const shoulder = height(side + 'UpperArm');
      const wrist = height(side + 'Hand');
      let collar = -Infinity, cap = -Infinity, cuff = Infinity, underlap = -Infinity;
      for (const mesh of tops) {
        const pos = mesh.geometry.getAttribute('position');
        for (let i = 0; i < pos.count; i++) {
          const x = sign * pos.getX(i), y = pos.getY(i);
          if (x >= 0 && x < .07) collar = Math.max(collar, y);
          if (x > .21) {
            cap = Math.max(cap, y);
            if (!Array.isArray(mesh.material) && mesh.material.name === 'OriginalTop_P1S1') cuff = Math.min(cuff, y);
          }
          if (x > .13 && !Array.isArray(mesh.material) && mesh.material.name === 'OriginalTop_AdditiveUnderlap_S0') {
            underlap = Math.max(underlap, y);
          }
        }
      }
      expect(collar).toBeGreaterThan(height('neck'));
      expect(collar).toBeLessThan(height('head') - .015);
      expect(cap).toBeGreaterThan(shoulder - .015);
      expect(cap).toBeLessThan(shoulder + .05);
      expect(underlap).toBeGreaterThan(shoulder - .02);
      expect(underlap).toBeLessThan(shoulder + .05);
      expect(Math.abs(cuff - wrist)).toBeLessThan(.035);
    }
  });

  it('applies both seated drapes to the lower jumper while keeping the upper body fixed', async () => {
    const meshes = await loadMeshes('outfits/female/outfit-source-jumper-skirt.glb');
    const skirt = meshes.find(m => !Array.isArray(m.material) && m.material.name === 'OriginalBottom_P1S1')!;
    const bindings = seatedDrapeBindings(meshes);
    expect(bindings.some(b => b.mesh === skirt)).toBe(true);
    expect(skirt.geometry.morphTargetsRelative).toBe(true);
    for (const [name, height] of [[SEATED_DRAPE_MORPH, 1.7], [SEATED_DRAPE_TALL_MORPH, 1.95]] as const) {
      const index = skirt.morphTargetDictionary![name]!;
      applySeatedDrape(bindings, 1, height);
      expect(skirt.morphTargetInfluences![index]).toBeCloseTo(1);
      const delta = skirt.geometry.morphAttributes.position![index]!;
      const pos = skirt.geometry.getAttribute('position');
      expect(delta.count).toBe(pos.count);
      expect(delta.array.every(Number.isFinite)).toBe(true);
      let moving = 0, maxUpperMotion = 0;
      for (let i = 0; i < pos.count; i++) {
        const distance = Math.hypot(delta.getX(i), delta.getY(i), delta.getZ(i));
        if (pos.getY(i) < 1.03 && distance > .025) moving++;
        if (pos.getY(i) > 1.28) maxUpperMotion = Math.max(maxUpperMotion, distance);
      }
      expect(moving).toBeGreaterThan(1000);
      expect(maxUpperMotion).toBeLessThan(.001);
      applySeatedDrape(bindings, 0, height);
      expect(skirt.morphTargetInfluences![index]).toBe(0);
    }
  });
});
