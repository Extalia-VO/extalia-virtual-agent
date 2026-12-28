import { describe, expect, it } from 'vitest';
import { landmark, loadMeshes, THREE, type SkinnedMesh } from './garmentTestAssets';

type BufferGeometry = SkinnedMesh['geometry'];

const JUMPER_GLB = 'outfits/female/outfit-source-jumper-skirt.glb';
const ARM_RE = /^(?:left|right)(?:UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/;
const LEG_RE = /^(?:left|right)(?:UpperLeg|LowerLeg|Foot)/;

async function loadJumperMeshes() {
  const byMat = new Map<string, SkinnedMesh>();
  for (const mesh of await loadMeshes(JUMPER_GLB)) {
    if (!Array.isArray(mesh.material)) byMat.set(mesh.material.name, mesh);
  }
  return byMat;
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

describe('Blender-fitted jumper skirt', () => {
  it('keeps the waist continuous, with the belt over the skirt and the blouse above the skin', async () => {
    const meshes = await loadJumperMeshes();
    const bot = meshes.get('OriginalBottom_P1S1')!;
    const top = meshes.get('OriginalTop_P0S0')!;
    const skin = meshes.get('Skin_Skin')!;
    const hip = landmark(bot, 'hips');

    const botPos = bot.geometry.getAttribute('position');
    const topPos = top.geometry.getAttribute('position');
    const skinPos = skin.geometry.getAttribute('position');

    // Front waist centerline (|x| < 0.05, ry in [-0.10, 0.14]) should taper smoothly into the belt.
    const binMax: number[] = [];
    for (let ry = -0.10; ry < 0.14; ry += 0.02) {
      let mx = -Infinity;
      for (let i = 0; i < botPos.count; i++) {
        const y = botPos.getY(i) - hip.y;
        if (y >= ry && y < ry + 0.02 && Math.abs(botPos.getX(i) - hip.x) < 0.05 && botPos.getZ(i) - hip.z > 0.05) {
          mx = Math.max(mx, botPos.getZ(i) - hip.z);
        }
      }
      expect(mx).toBeGreaterThan(.145);
      expect(mx).toBeLessThan(.185);
      binMax.push(mx);
    }
    for (let i = 1; i < binMax.length; i++) {
      expect(Math.abs(binMax[i]! - binMax[i - 1]!)).toBeLessThan(0.0085);
    }

    // Belt remains proud (> 0.174).
    const beltVerts = componentsOf(bot.geometry).filter((verts) => {
      const ys = verts.map((i) => botPos.getY(i));
      return Math.min(...ys) > hip.y + 0.08 && Math.max(...ys) < hip.y + 0.28;
    });
    expect(beltVerts.length).toBeGreaterThanOrEqual(2);
    let frontBeltMaxZ = -Infinity;
    for (const verts of beltVerts) {
      for (const i of verts) {
        if (botPos.getZ(i) - hip.z > 0.05) {
          frontBeltMaxZ = Math.max(frontBeltMaxZ, botPos.getZ(i) - hip.z);
        }
      }
    }
    expect(frontBeltMaxZ).toBeGreaterThan(0.174);

    // Compare the three front surfaces in the same 6 cm band above the hips.
    const waistDepth = (pos: typeof botPos) => {
      let depth = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const ry = pos.getY(i) - hip.y;
        if (ry >= .06 && ry <= .12 && Math.abs(pos.getX(i) - hip.x) < .10) {
          depth = Math.max(depth, pos.getZ(i) - hip.z);
        }
      }
      expect(Number.isFinite(depth)).toBe(true);
      return depth;
    };
    const blouse = waistDepth(topPos);
    expect(waistDepth(botPos) - blouse).toBeGreaterThan(.008);
    expect(blouse - waistDepth(skinPos)).toBeGreaterThan(.020);
  });

  it('keeps the plaid blouse inside both sides of the skirt just below the belt', async () => {
    const meshes = await loadJumperMeshes();
    const blouse = meshes.get('OriginalTop_P0S0')!.geometry;
    const skirt = meshes.get('OriginalBottom_P1S1')!.geometry;
    // Exclude the two long sleeve islands when probing the blouse from the side.
    const sleeves = new Set<number>();
    const pos = blouse.getAttribute('position');
    for (const island of componentsOf(blouse)) {
      const heights = island.map(i => pos.getY(i));
      if (Math.min(...heights) < 1 && Math.max(...heights) > 1.4) {
        for (const i of island) sleeves.add(i);
      }
    }
    const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    const inner = new THREE.Mesh(blouse, material);
    const outer = new THREE.Mesh(skirt, material);
    const ray = new THREE.Raycaster();
    for (const side of [-1, 1]) {
      for (const height of [1.105, 1.125, 1.145]) {
        for (const depth of [-.04, 0, .04]) {
          ray.set(new THREE.Vector3(side, height, depth), new THREE.Vector3(-side, 0, 0));
          const skirtHit = ray.intersectObject(outer)[0]!;
          const shirtHit = ray.intersectObject(inner).find((hit: { face: { a: number } }) => !sleeves.has(hit.face.a))!;
          expect(shirtHit.distance - skirtHit.distance).toBeGreaterThan(.01);
        }
      }
    }
  });

  it('keeps arm influences on straps and avoids spikes along the skirt sides', async () => {
    const meshes = await loadJumperMeshes();
    const bot = meshes.get('OriginalBottom_P1S1')!;
    const chest = landmark(bot, 'chest');
    const pos = bot.geometry.getAttribute('position');
    const si = bot.geometry.getAttribute('skinIndex');
    const sw = bot.geometry.getAttribute('skinWeight');
    const armBones = new Set(bot.skeleton.bones.flatMap((b, i) => (ARM_RE.test(b.name) ? [i] : [])));

    const isStrap = new Uint8Array(pos.count);
    for (const verts of componentsOf(bot.geometry)) {
      if (Math.min(...verts.map((i) => pos.getY(i))) > chest.y + 0.08) {
        for (const i of verts) isStrap[i] = 1;
      }
    }

    let nonStrapArm = 0, strapArm = 0;
    for (let i = 0; i < pos.count; i++) {
      const hasArm = [0, 1, 2, 3].some((k) => sw.getComponent(i, k) > 1e-4 && armBones.has(si.getComponent(i, k)));
      if (isStrap[i]) {
        if (hasArm) strapArm++;
        expect(pos.getY(i)).toBeLessThan(1.585);
      } else if (hasArm) {
        nonStrapArm++;
      }
    }
    expect(nonStrapArm).toBe(0);
    expect(strapArm).toBeGreaterThan(0);

    // Side spike outlier check against 1-ring mesh neighbors.
    const ix = bot.geometry.index!;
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

  it('keeps blouse sleeves clear of the skirt and cuffs centred on each wrist', async () => {
    const meshes = await loadJumperMeshes();
    const top = meshes.get('OriginalTop_P0S0')!;
    const hip = landmark(top, 'hips');
    const pos = top.geometry.getAttribute('position');
    const si = top.geometry.getAttribute('skinIndex');
    const sw = top.geometry.getAttribute('skinWeight');
    const upArmBones = new Set(top.skeleton.bones.flatMap((b, i) => (/^(?:left|right)UpperArm$/.test(b.name) ? [i] : [])));
    const legBones = new Set(top.skeleton.bones.flatMap((b, i) => (LEG_RE.test(b.name) ? [i] : [])));

    // No leg weights remain; collar & deep inner armpit have bounded UpperArm influence.
    for (let i = 0; i < pos.count; i++) {
      let upW = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k), j = si.getComponent(i, k);
        if (w > 1e-4) {
          expect(legBones.has(j)).toBe(false);
          if (upArmBones.has(j)) upW += w;
        }
      }
      const ax = Math.abs(pos.getX(i) - hip.x), y = pos.getY(i);
      if (y > 1.56 && ax < 0.12) expect(upW).toBeLessThan(0.01);
      if (y > 1.40 && y < 1.45 && ax < 0.115) expect(upW).toBeLessThan(0.45);
    }

    // The two short sleeve islands must straddle the wrist without covering the hand.
    const comps = componentsOf(top.geometry);
    const cuffs = new Set<string>();
    let forearmMinAbsX = Infinity, forearmMaxZ = -Infinity;
    for (const verts of comps) {
      const ys = verts.map(i => pos.getY(i));
      const xs = verts.map(i => pos.getX(i));
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      const side = Math.max(...xs) < hip.x - .02 ? 'left' : Math.min(...xs) > hip.x + .02 ? 'right' : undefined;
      if (!side) continue;
      const hand = landmark(top, side + 'Hand');
      if (maxY < hand.y + .05) {
        cuffs.add(side);
        expect(minY).toBeGreaterThan(hand.y - .06);
        expect(minY).toBeLessThan(hand.y - .02);
        expect(maxY).toBeGreaterThan(hand.y);
        for (const i of verts) {
          expect(Math.hypot(pos.getX(i) - hand.x, pos.getZ(i) - hand.z)).toBeLessThan(.067);
          let wristWeight = 0;
          for (let k = 0; k < 4; k++) {
            const name = top.skeleton.bones[si.getComponent(i, k)]!.name;
            if (name === side + 'Hand' || name === side + 'LowerArm') wristWeight += sw.getComponent(i, k);
          }
          expect(wristWeight).toBeGreaterThan(.99);
        }
      } else if (maxY - minY > .4) {
        for (const i of verts) {
          if (pos.getY(i) >= .90 && pos.getY(i) <= 1.15) {
            forearmMinAbsX = Math.min(forearmMinAbsX, Math.abs(pos.getX(i) - hip.x));
            forearmMaxZ = Math.max(forearmMaxZ, pos.getZ(i) - hip.z);
          }
        }
      }
    }
    expect(cuffs).toEqual(new Set(['left', 'right']));
    expect(Number.isFinite(forearmMinAbsX)).toBe(true);
    expect(forearmMinAbsX).toBeGreaterThan(0.130);
    expect(forearmMaxZ).toBeLessThan(0.015);
  });

  it('keeps shared sleeve, cuff and torso seams closed at rest and during a walking stride', async () => {
    const meshes = await loadJumperMeshes();
    const top = meshes.get('OriginalTop_P0S0')!;
    const pos = top.geometry.getAttribute('position');
    const byPos = new Map<string, number[]>();
    for (let i = 0; i < pos.count; i++) {
      const key = `${Math.round(pos.getX(i) * 1e4)},${Math.round(pos.getY(i) * 1e4)},${Math.round(pos.getZ(i) * 1e4)}`;
      const list = byPos.get(key) ?? [];
      list.push(i);
      byPos.set(key, list);
    }
    // Require real shared seams so a split export cannot pass an empty comparison.
    const seams = [...byPos.values()].filter(group => group.length > 1);
    expect(seams.length).toBeGreaterThan(230);
    expect(seams.filter(group => pos.getY(group[0]!) < 1).length).toBeGreaterThan(80);
    const evalSkinned = () => {
      for (const bone of top.skeleton.bones) bone.updateWorldMatrix(true, false);
      return Array.from({ length: pos.count }, (_, i) => top.applyBoneTransform(i,
        new THREE.Vector3().fromBufferAttribute(pos, i)));
    };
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
    const walkPts = evalSkinned();

    let maxGap = 0;
    let maxMotion = 0;
    for (const group of seams) {
      const first = group[0]!;
      maxMotion = Math.max(maxMotion, restPts[first]!.distanceTo(walkPts[first]!));
      for (let a = 0; a < group.length; a++) {
        for (let b = a + 1; b < group.length; b++) {
          maxGap = Math.max(maxGap, restPts[group[a]!]!.distanceTo(restPts[group[b]!]!));
          maxGap = Math.max(maxGap, walkPts[group[a]!]!.distanceTo(walkPts[group[b]!]!));
        }
      }
    }
    expect(maxMotion).toBeGreaterThan(.15);
    expect(maxGap).toBeLessThan(0.0005);
  });
});
