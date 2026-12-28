import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { fitSourceGarment } from '../../apps/web/src/office/scene/avatars/sourceGarmentFit';
import { refineJumper } from '../../apps/web/src/office/scene/avatars/refineJumper';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const THREE = await import(webRequire.resolve('three').replace(/three\.cjs$/, 'three.module.js'));
const { GLTFLoader } = await import(webRequire.resolve('three/examples/jsm/loaders/GLTFLoader.js'));
type SkinnedMesh = Parameters<typeof refineJumper>[0];
type BufferGeometry = Parameters<typeof refineJumper>[1];

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AVATAR_ROOT = path.resolve(TEST_DIR, '../../apps/web/public-assets/avatars');
const JUMPER_GLB = 'outfits/female/outfit-source-jumper-skirt.glb';
const ARM_RE = /^(?:left|right)(?:UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/;
const LEG_RE = /^(?:left|right)(?:UpperLeg|LowerLeg|Foot)/;

async function loadJumperMeshes(): Promise<Map<string, SkinnedMesh>> {
  const bytes = fs.readFileSync(path.join(AVATAR_ROOT, JUMPER_GLB));
  const size = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.subarray(20, 20 + size).toString('utf8'));
  json.materials = json.materials.map(({ name }: { name: string }) => ({ name }));
  delete json.textures;
  delete json.images;
  const header = Buffer.from(JSON.stringify(json));
  bytes.fill(32, 20, 20 + size);
  header.copy(bytes, 20);
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '');
  const byMat = new Map<string, SkinnedMesh>();
  scene.traverse((child: SkinnedMesh) => {
    if (child.isSkinnedMesh && !Array.isArray(child.material)) byMat.set(child.material.name, child);
  });
  return byMat;
}

function landmark(mesh: SkinnedMesh, name: string) {
  const idx = mesh.skeleton.bones.findIndex((b) => b.name === name);
  return mesh.position.clone().setFromMatrixPosition(mesh.skeleton.boneInverses[idx]!.clone().invert());
}

function componentsOf(geom: BufferGeometry) {
  const pos = geom.getAttribute('position');
  const ix = geom.index!;
  const n = pos.count;
  const parent = new Int32Array(n).fill(-1);
  const find = (x: number): number => (parent[x]! < 0 ? x : (parent[x] = find(parent[x]!)));
  const union = (a: number, b: number) => {
    a = find(a); b = find(b);
    if (a === b) return;
    if (parent[a]! > parent[b]!) { const tmp = a; a = b; b = tmp; }
    parent[a] = parent[a]! + parent[b]!;
    parent[b] = a;
  };
  for (let t = 0; t + 2 < ix.count; t += 3) {
    union(ix.getX(t), ix.getX(t + 1));
    union(ix.getX(t + 1), ix.getX(t + 2));
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const list = groups.get(r) ?? [];
    list.push(i);
    groups.set(r, list);
  }
  return [...groups.values()];
}

function fitAndRefine(mesh: SkinnedMesh): BufferGeometry {
  return fitSourceGarment(mesh, 'outfit-source-jumper-skirt');
}

describe('refineJumper', () => {
  it('never mutates shared mesh.geometry and ignores skin or uncloned geometry', async () => {
    const meshes = await loadJumperMeshes();
    for (const mesh of meshes.values()) {
      const origPos = mesh.geometry.getAttribute('position').array.slice();
      const origSi = mesh.geometry.getAttribute('skinIndex').array.slice();
      const origSw = mesh.geometry.getAttribute('skinWeight').array.slice();
      // Passing mesh.geometry directly must be a strict no-op.
      refineJumper(mesh, mesh.geometry);
      const clone = fitAndRefine(mesh);
      expect(mesh.geometry.getAttribute('position').array).toEqual(origPos);
      expect(mesh.geometry.getAttribute('skinIndex').array).toEqual(origSi);
      expect(mesh.geometry.getAttribute('skinWeight').array).toEqual(origSw);
      expect(clone.morphAttributes.position?.length ?? 0).toBe(mesh.geometry.morphAttributes.position?.length ?? 0);
      if (!Array.isArray(mesh.material) && mesh.material.name.startsWith('Skin')) {
        expect(clone.getAttribute('position').array).toEqual(origPos);
      }
    }
  });

  it('produces a continuous front waist profile, aligns layers, and preserves belt and seated morphs', async () => {
    const meshes = await loadJumperMeshes();
    const bot = meshes.get('OriginalBottom_P1S1')!;
    const top = meshes.get('OriginalTop_P0S0')!;
    const skin = meshes.get('Skin_Skin')!;
    const hip = landmark(bot, 'hips');

    const botRef = fitAndRefine(bot);
    const topRef = fitAndRefine(top);

    const origBotPos = bot.geometry.getAttribute('position');
    const botPos = botRef.getAttribute('position');
    const topPos = topRef.getAttribute('position');
    const skinPos = skin.geometry.getAttribute('position');

    // Front waist centerline (|x| < 0.05, ry in [-0.10, 0.14]) has no deep pinch (< 0.15) or sharp wave.
    const binMax: number[] = [];
    for (let ry = -0.10; ry < 0.14; ry += 0.02) {
      let mx = -Infinity;
      for (let i = 0; i < botPos.count; i++) {
        const y = botPos.getY(i) - hip.y;
        if (y >= ry && y < ry + 0.02 && Math.abs(botPos.getX(i) - hip.x) < 0.05 && botPos.getZ(i) - hip.z > 0.05) {
          mx = Math.max(mx, botPos.getZ(i) - hip.z);
        }
      }
      expect(mx).toBeGreaterThan(0.150);
      binMax.push(mx);
    }
    for (let i = 1; i < binMax.length; i++) {
      expect(Math.abs(binMax[i]! - binMax[i - 1]!)).toBeLessThan(0.0085);
    }

    // Belt remains proud (> 0.174).
    const beltVerts = componentsOf(bot.geometry).filter((verts) => {
      const ys = verts.map((i) => origBotPos.getY(i));
      return Math.min(...ys) > hip.y + 0.08 && Math.max(...ys) < hip.y + 0.28;
    });
    expect(beltVerts.length).toBeGreaterThanOrEqual(2);
    let frontBeltMaxZ = -Infinity;
    for (const verts of beltVerts) {
      for (const i of verts) {
        if (origBotPos.getZ(i) - hip.z > 0.05) {
          frontBeltMaxZ = Math.max(frontBeltMaxZ, botPos.getZ(i) - hip.z);
        }
      }
    }
    expect(frontBeltMaxZ).toBeGreaterThan(0.174);

    // Layer ordering in waist overlap: skin < blouse < outer jumper, and lower skirt Z untouched.
    let waistBotZ = -Infinity, waistTopZ = -Infinity, waistSkinZ = -Infinity;
    for (let i = 0; i < botPos.count; i++) {
      const ry = origBotPos.getY(i) - hip.y;
      if (ry < -0.12) expect(botPos.getZ(i)).toBeCloseTo(origBotPos.getZ(i), 6);
      if (ry >= 0.06 && ry <= 0.12 && Math.abs(origBotPos.getX(i) - hip.x) < 0.10 && botPos.getZ(i) - hip.z > 0.05) {
        waistBotZ = Math.max(waistBotZ, botPos.getZ(i) - hip.z);
      }
    }
    for (let i = 0; i < topPos.count; i++) {
      const ry = topPos.getY(i) - hip.y;
      if (ry >= 0.06 && ry <= 0.12 && Math.abs(topPos.getX(i) - hip.x) < 0.10 && topPos.getZ(i) - hip.z > 0.05) {
        waistTopZ = Math.max(waistTopZ, topPos.getZ(i) - hip.z);
      }
    }
    for (let i = 0; i < skinPos.count; i++) {
      const ry = skinPos.getY(i) - hip.y;
      if (ry >= 0.06 && ry <= 0.12 && Math.abs(skinPos.getX(i) - hip.x) < 0.10) {
        waistSkinZ = Math.max(waistSkinZ, skinPos.getZ(i) - hip.z);
      }
    }
    expect(waistBotZ - waistTopZ).toBeGreaterThan(0.010);
    expect(waistTopZ - waistSkinZ).toBeGreaterThan(0.020);

  });

  it('rebinds remaining bodice arm weights, relaxes side spikes, and preserves straps', async () => {
    const meshes = await loadJumperMeshes();
    const bot = meshes.get('OriginalBottom_P1S1')!;
    const chest = landmark(bot, 'chest');
    const botRef = fitAndRefine(bot);

    const origPos = bot.geometry.getAttribute('position');
    const origSi = bot.geometry.getAttribute('skinIndex');
    const origSw = bot.geometry.getAttribute('skinWeight');
    const pos = botRef.getAttribute('position');
    const si = botRef.getAttribute('skinIndex');
    const sw = botRef.getAttribute('skinWeight');
    const armBones = new Set(bot.skeleton.bones.flatMap((b, i) => (ARM_RE.test(b.name) ? [i] : [])));

    const isStrap = new Uint8Array(pos.count);
    for (const verts of componentsOf(bot.geometry)) {
      if (Math.min(...verts.map((i) => origPos.getY(i))) > chest.y + 0.08) {
        for (const i of verts) isStrap[i] = 1;
      }
    }

    let nonStrapArm = 0, strapArm = 0;
    for (let i = 0; i < pos.count; i++) {
      const sum = [0, 1, 2, 3].reduce((acc, k) => acc + sw.getComponent(i, k), 0);
      // Four normalized uint16 weights can round by two units in total.
      expect(Math.abs(sum - 1)).toBeLessThanOrEqual(2 / 65535 + 1e-7);
      const hasArm = [0, 1, 2, 3].some((k) => sw.getComponent(i, k) > 1e-4 && armBones.has(si.getComponent(i, k)));
      if (isStrap[i]) {
        if (hasArm) strapArm++;
        for (let k = 0; k < 4; k++) {
          expect(si.getComponent(i, k)).toBe(origSi.getComponent(i, k));
          expect(sw.getComponent(i, k)).toBe(origSw.getComponent(i, k));
        }
        expect(pos.getX(i)).toBeCloseTo(origPos.getX(i), 6);
        expect(origPos.getY(i) - pos.getY(i)).toBeGreaterThanOrEqual(0);
        expect(origPos.getY(i) - pos.getY(i)).toBeLessThanOrEqual(.04101);
        expect(pos.getZ(i)).toBeCloseTo(origPos.getZ(i), 6);
      } else if (hasArm) {
        nonStrapArm++;
      }
    }
    expect(nonStrapArm).toBe(0);
    expect(strapArm).toBeGreaterThan(0);

    // Side spike outlier check against 1-ring mesh neighbors.
    const ix = botRef.index!;
    const adj = Array.from({ length: pos.count }, () => new Set<number>());
    for (let t = 0; t + 2 < ix.count; t += 3) {
      const a = ix.getX(t), b = ix.getX(t + 1), c = ix.getX(t + 2);
      adj[a]!.add(b).add(c); adj[b]!.add(a).add(c); adj[c]!.add(a).add(b);
    }
    let maxSpike = 0;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      if (y < 0.85 || y > 1.48 || !adj[i]!.size) continue;
      let avgAx = 0;
      for (const j of adj[i]!) avgAx += Math.abs(pos.getX(j));
      avgAx /= adj[i]!.size;
      maxSpike = Math.max(maxSpike, Math.abs(pos.getX(i)) - avgAx);
    }
    expect(maxSpike).toBeLessThan(0.018);
  });

  it('corrects misplaced blouse arm weights, tucks sleeve away from skirt, and keeps cuffs and seams locked', async () => {
    const meshes = await loadJumperMeshes();
    const top = meshes.get('OriginalTop_P0S0')!;
    const hip = landmark(top, 'hips');
    const hand = landmark(top, 'rightHand');
    const topRef = fitAndRefine(top);

    const origPos = top.geometry.getAttribute('position');
    const pos = topRef.getAttribute('position');
    const si = topRef.getAttribute('skinIndex');
    const sw = topRef.getAttribute('skinWeight');
    const upArmBones = new Set(top.skeleton.bones.flatMap((b, i) => (/^(?:left|right)UpperArm$/.test(b.name) ? [i] : [])));
    const legBones = new Set(top.skeleton.bones.flatMap((b, i) => (LEG_RE.test(b.name) ? [i] : [])));

    // No leg weights remain; collar & deep inner armpit have bounded UpperArm influence.
    for (let i = 0; i < pos.count; i++) {
      const sum = [0, 1, 2, 3].reduce((acc, k) => acc + sw.getComponent(i, k), 0);
      // Four normalized uint16 weights can round by two units in total.
      expect(Math.abs(sum - 1)).toBeLessThanOrEqual(2 / 65535 + 1e-7);
      let upW = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k), j = si.getComponent(i, k);
        if (w > 1e-4) {
          expect(legBones.has(j)).toBe(false);
          if (upArmBones.has(j)) upW += w;
        }
      }
      const ax = Math.abs(origPos.getX(i) - hip.x), y = origPos.getY(i);
      if (y > 1.56 && ax < 0.12) expect(upW).toBeLessThan(0.01);
      if (y > 1.40 && y < 1.45 && ax < 0.115) expect(upW).toBeLessThan(0.45);
    }

    // Cuffs remain completely stationary (hand contacts preserved); sleeves clear skirt inward & forward.
    const comps = componentsOf(top.geometry);
    let cuffCount = 0;
    let forearmMinAbsX = Infinity, forearmMaxZ = -Infinity;
    for (const verts of comps) {
      const ys = verts.map((i) => origPos.getY(i));
      const xs = verts.map((i) => origPos.getX(i));
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      const unilateral = Math.max(...xs) < hip.x - 0.02 || Math.min(...xs) > hip.x + 0.02;
      if (unilateral && maxY < hand.y + 0.02) {
        cuffCount++;
        for (const i of verts) {
          expect(pos.getX(i)).toBeCloseTo(origPos.getX(i), 6);
          expect(pos.getY(i)).toBeCloseTo(origPos.getY(i), 6);
          expect(pos.getZ(i)).toBeCloseTo(origPos.getZ(i), 6);
        }
      } else if (unilateral && maxY - minY > 0.4) {
        for (const i of verts) {
          if (pos.getY(i) >= 0.90 && pos.getY(i) <= 1.15) {
            forearmMinAbsX = Math.min(forearmMinAbsX, Math.abs(pos.getX(i) - hip.x));
            forearmMaxZ = Math.max(forearmMaxZ, pos.getZ(i) - hip.z);
          }
        }
      }
    }
    expect(cuffCount).toBe(2);
    expect(forearmMinAbsX).toBeGreaterThan(0.130);
    expect(forearmMaxZ).toBeLessThan(0.015);

    // Welded seams between sleeves, cuffs, and torso stay watertight in rest and walk pose.
    const byPos = new Map<string, number[]>();
    for (let i = 0; i < origPos.count; i++) {
      const key = `${Math.round(origPos.getX(i) * 1e4)},${Math.round(origPos.getY(i) * 1e4)},${Math.round(origPos.getZ(i) * 1e4)}`;
      const list = byPos.get(key) ?? [];
      list.push(i);
      byPos.set(key, list);
    }
    const evalSkinned = () => {
      top.skeleton.update();
      const mats = top.skeleton.bones.map((b, i) => new THREE.Matrix4().multiplyMatrices(b.matrixWorld, top.skeleton.boneInverses[i]!));
      const v = new THREE.Vector3(), acc = new THREE.Vector3(), tmp = new THREE.Vector3();
      return Array.from({ length: pos.count }, (_, i) => {
        v.fromBufferAttribute(pos, i).applyMatrix4(top.bindMatrix);
        acc.set(0, 0, 0);
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(i, k);
          if (w > 0) { tmp.copy(v).applyMatrix4(mats[si.getComponent(i, k)]!); acc.addScaledVector(tmp, w); }
        }
        return acc.clone();
      });
    };
    top.parent?.updateMatrixWorld(true);
    const restPts = evalSkinned();
    const rotateWorld = (name: string, axis: [number, number, number], angle: number) => {
      const bone = top.skeleton.bones.find((b) => b.name === name)!;
      const pq = bone.parent!.getWorldQuaternion(new THREE.Quaternion());
      const wq = bone.getWorldQuaternion(new THREE.Quaternion());
      const dq = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...axis), angle);
      bone.quaternion.copy(pq.invert().multiply(dq).multiply(wq));
    };
    rotateWorld('leftUpperArm', [1, 0, 0], -0.42);
    rotateWorld('leftUpperArm', [0, 0, 1], -0.10);
    rotateWorld('rightUpperArm', [1, 0, 0], 0.42);
    rotateWorld('rightUpperArm', [0, 0, 1], 0.10);
    top.parent?.updateMatrixWorld(true);
    const walkPts = evalSkinned();

    let maxGap = 0;
    for (const group of byPos.values()) {
      for (let a = 0; a < group.length; a++) {
        for (let b = a + 1; b < group.length; b++) {
          maxGap = Math.max(maxGap, restPts[group[a]!]!.distanceTo(restPts[group[b]!]!));
          maxGap = Math.max(maxGap, walkPts[group[a]!]!.distanceTo(walkPts[group[b]!]!));
        }
      }
    }
    expect(maxGap).toBeLessThan(0.0005);
  });
});
