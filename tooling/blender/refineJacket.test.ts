import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { refineJacket } from '../../apps/web/src/office/scene/avatars/refineJacket';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const THREE = await import(webRequire.resolve('three').replace(/three\.cjs$/, 'three.module.js'));
const { GLTFLoader } = await import(webRequire.resolve('three/examples/jsm/loaders/GLTFLoader.js'));

type SkinnedMesh = Parameters<typeof refineJacket>[0];
type BufferGeometry = Parameters<typeof refineJacket>[1];

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const JACKET_GLB = path.resolve(TEST_DIR, '../../apps/web/public-assets/avatars/wardrobe/female/outer/cloth-jacket.glb');

async function loadJacketMesh() {
  const bytes = fs.readFileSync(JACKET_GLB);
  const size = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.subarray(20, 20 + size).toString('utf8'));
  json.materials = json.materials.map(({ name }: { name: string }) => ({ name }));
  delete json.textures;
  delete json.images;
  const header = Buffer.from(JSON.stringify(json));
  bytes.fill(32, 20, 20 + size);
  header.copy(bytes, 20);
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '');
  let mesh: SkinnedMesh | undefined;
  scene.traverse((child: SkinnedMesh) => {
    if (child.isSkinnedMesh) mesh = child;
  });
  if (!mesh) throw new Error('Expected SkinnedMesh in cloth-jacket.glb');
  return mesh;
}

function measureBand(geom: BufferGeometry, mesh: SkinnedMesh, yMin: number, yMax: number, filterArm: 'torso' | 'rightArm' | 'all' = 'all') {
  const pos = geom.getAttribute('position');
  const si = geom.getAttribute('skinIndex');
  const sw = geom.getAttribute('skinWeight');
  const names = mesh.skeleton.bones.map(b => b.name);
  const armRe = /^(?:left|right)(?:UpperArm|LowerArm|Hand)$/;
  const rArmRe = /^right(?:UpperArm|LowerArm|Hand)$/;
  const pts: SkinnedMesh['position'][] = [];
  for (let i = 0; i < pos.count; i++) {
    const p = new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.bindMatrix);
    if (p.y < yMin || p.y > yMax) continue;
    let armW = 0;
    let rArmW = 0;
    for (let k = 0; k < 4; k++) {
      const bn = names[si.getComponent(i, k)] ?? '';
      const w = sw.getComponent(i, k);
      if (armRe.test(bn)) armW += w;
      if (rArmRe.test(bn)) rArmW += w;
    }
    if (filterArm === 'torso' && armW >= 0.5) continue;
    if (filterArm === 'rightArm' && rArmW <= 0.5) continue;
    pts.push(p);
  }
  const maxAbsX = Math.max(...pts.map((p) => Math.abs(p.x)));
  const maxZ = Math.max(...pts.map((p) => p.z));
  const minZ = Math.min(...pts.map((p) => p.z));
  const maxY = Math.max(...pts.map((p) => p.y));
  const minY = Math.min(...pts.map((p) => p.y));
  return { count: pts.length, maxAbsX, maxZ, minZ, maxY, minY, pts };
}

describe('refineJacket', () => {
  it('mutates only the passed clone, lowers collar/shoulders, slims torso and arms, and preserves cuffs', async () => {
    const mesh = await loadJacketMesh();
    const sharedBefore = mesh.geometry.getAttribute('position').array.slice();
    const sharedWeights = mesh.geometry.getAttribute('skinWeight').array.slice();
    const clone = mesh.geometry.clone();

    refineJacket(mesh, clone);

    // Shared source geometry must stay completely untouched.
    expect(mesh.geometry.getAttribute('position').array).toEqual(sharedBefore);
    expect(clone.getAttribute('skinWeight').array).toEqual(sharedWeights);

    // No NaNs or Infs introduced.
    const posAfter = clone.getAttribute('position');
    for (let i = 0; i < posAfter.count; i++) {
      expect(Number.isFinite(posAfter.getX(i))).toBe(true);
      expect(Number.isFinite(posAfter.getY(i))).toBe(true);
      expect(Number.isFinite(posAfter.getZ(i))).toBe(true);
    }

    // Passing mesh.geometry directly is a no-op guard.
    refineJacket(mesh, mesh.geometry);
    expect(mesh.geometry.getAttribute('position').array).toEqual(sharedBefore);

    // Collar lowered noticeably so neck is visible.
    const origAll = measureBand(mesh.geometry, mesh, -1, 3);
    const refAll = measureBand(clone, mesh, -1, 3);
    expect(origAll.maxY - refAll.maxY).toBeGreaterThan(0.03);
    expect(refAll.maxY).toBeLessThan(1.62);

    // Torso waist/chest sides, front, and back are clearly slimmer.
    const origWaist = measureBand(mesh.geometry, mesh, 1.08, 1.24, 'torso');
    const refWaist = measureBand(clone, mesh, 1.08, 1.24, 'torso');
    expect(refWaist.maxAbsX).toBeLessThan(origWaist.maxAbsX - 0.015);
    expect(refWaist.maxZ).toBeLessThan(origWaist.maxZ - 0.01);
    expect(refWaist.minZ).toBeGreaterThan(origWaist.minZ + 0.02);

    const origUpperBack = measureBand(mesh.geometry, mesh, 1.38, 1.54, 'torso');
    const refUpperBack = measureBand(clone, mesh, 1.38, 1.54, 'torso');
    expect(refUpperBack.minZ).toBeGreaterThan(origUpperBack.minZ + 0.025);

    // Arms are radially slimmer on the forearm/upper arm.
    const rHandIdx = mesh.skeleton.bones.findIndex(b => b.name === 'rightHand');
    const rLowerIdx = mesh.skeleton.bones.findIndex(b => b.name === 'rightLowerArm');
    const rHand = new THREE.Vector3().setFromMatrixPosition(mesh.skeleton.boneInverses[rHandIdx]!.clone().invert());
    const rLower = new THREE.Vector3().setFromMatrixPosition(mesh.skeleton.boneInverses[rLowerIdx]!.clone().invert());
    const midY = (rHand.y + rLower.y) * 0.5;
    const midAxis = rLower.clone().lerp(rHand, 0.5);
    const avgRadius = (geom: BufferGeometry) => {
      const band = measureBand(geom, mesh, midY - 0.03, midY + 0.03, 'rightArm');
      return band.pts.reduce((sum, p) => sum + Math.hypot(p.x - midAxis.x, p.z - midAxis.z), 0) / band.count;
    };
    expect(avgRadius(clone)).toBeLessThan(avgRadius(mesh.geometry) * 0.85);

    // Cuff contacts and arm length are preserved exactly.
    const origPos = mesh.geometry.getAttribute('position');
    let cuffChecked = 0;
    for (let i = 0; i < origPos.count; i++) {
      const y = origPos.getY(i);
      if (y <= rHand.y + 0.02) {
        expect(Math.abs(posAfter.getX(i) - origPos.getX(i))).toBeLessThan(1e-6);
        expect(Math.abs(posAfter.getY(i) - origPos.getY(i))).toBeLessThan(1e-6);
        expect(Math.abs(posAfter.getZ(i) - origPos.getZ(i))).toBeLessThan(1e-6);
        cuffChecked++;
      }
    }
    expect(cuffChecked).toBeGreaterThan(50);
    expect(Math.abs(refAll.minY - origAll.minY)).toBeLessThan(1e-5);
  });
});
