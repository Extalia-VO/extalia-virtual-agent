import { Vector3, type BufferAttribute, type BufferGeometry, type SkinnedMesh } from 'three';

const ARM_BONE_RE = /^(?:left|right)(?:UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/;
const LEG_BONE_RE = /^(?:left|right)(?:UpperLeg|LowerLeg|Foot)/;

function smooth(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

/** Continuous tailored front waist Z profile (relative to hips.z) bridging the
 * lower skirt (ry=-0.12) to the under-belt bodice (ry=0.165) without pinch or lump. */
function frontProfileZ(ax: number, ry: number): number {
  const s = smooth((ry + 0.12) / 0.285);
  const waistTaper = Math.sin(Math.PI * Math.max(0, Math.min(1, (ry + 0.05) / 0.22))) * 0.008;
  return 0.180 - 0.017 * s - waistTaper - (2.0 + 1.6 * s) * ax * ax;
}

function writeNormalizedWeights(
  si: BufferAttribute,
  sw: BufferAttribute,
  vertex: number,
  weights: Map<number, number>,
): void {
  const ranked = [...weights.entries()].filter(([, w]) => w > 1e-6).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4);
  const sum = ranked.reduce((acc, [, w]) => acc + w, 0);
  if (sum <= 1e-6) return;
  for (let k = 0; k < 4; k++) {
    si.setComponent(vertex, k, ranked[k]?.[0] ?? 0);
    sw.setComponent(vertex, k, (ranked[k]?.[1] ?? 0) / sum);
  }
}

/**
 * Refines a private clone of `outfit-source-jumper-skirt` cloth geometry in place
 * after `fitSourceGarment`. Smooths the front waist silhouette while aligning inner
 * and outer layers and preserving the belt, rebinds remaining bodice arm weights
 * without touching straps, relaxes baked side spikes, corrects misplaced blouse
 * arm influences, and tucks excessive inward/forward sleeve ballooning away from
 * the skirt while preserving cuff/hand contacts and morph semantics.
 * Never mutates `mesh.geometry`.
 */
export function refineJumper(mesh: SkinnedMesh, geometry: BufferGeometry): void {
  if (geometry === mesh.geometry || Array.isArray(mesh.material)) return;
  const matName = mesh.material.name;
  const isTop = matName.startsWith('OriginalTop_');
  const isBot = matName.startsWith('OriginalBottom_');
  if (!isTop && !isBot) return;

  const pos = geometry.getAttribute('position') as BufferAttribute | undefined;
  const srcPos = mesh.geometry.getAttribute('position') as BufferAttribute | undefined;
  const si = geometry.getAttribute('skinIndex') as BufferAttribute | undefined;
  const sw = geometry.getAttribute('skinWeight') as BufferAttribute | undefined;
  const srcSi = mesh.geometry.getAttribute('skinIndex') as BufferAttribute | undefined;
  const srcSw = mesh.geometry.getAttribute('skinWeight') as BufferAttribute | undefined;
  if (!pos || !srcPos || !si || !sw || !srcSi || !srcSw || !mesh.skeleton) return;
  if (!mesh.bindMatrix.elements.every(Number.isFinite) || Math.abs(mesh.bindMatrix.determinant()) < 1e-9) return;

  const bones = mesh.skeleton.bones;
  const inverses = mesh.skeleton.boneInverses;
  const boneIndex = (name: string) => bones.findIndex((b) => b.name === name);
  const landmark = (name: string): Vector3 | undefined => {
    const idx = boneIndex(name);
    const inv = inverses[idx];
    return inv ? new Vector3().setFromMatrixPosition(inv.clone().invert()) : undefined;
  };

  const hip = landmark('hips');
  const chest = landmark('chest');
  const lUp = landmark('leftUpperArm');
  const lLo = landmark('leftLowerArm');
  const lHa = landmark('leftHand');
  const rUp = landmark('rightUpperArm');
  const rLo = landmark('rightLowerArm');
  const rHa = landmark('rightHand');
  if (!hip || !chest || !lUp || !lLo || !lHa || !rUp || !rLo || !rHa) return;

  const inverseBind = mesh.bindMatrix.clone().invert();
  const n = pos.count;

  // Build index-connected components and 1-ring adjacency once.
  const parent = new Int32Array(n).fill(-1);
  const find = (x: number): number => {
    let r = x;
    while (parent[r]! >= 0) r = parent[r]!;
    while (parent[x]! >= 0) { const next = parent[x]!; parent[x] = r; x = next; }
    return r;
  };
  const union = (a: number, b: number) => {
    a = find(a); b = find(b);
    if (a === b) return;
    if (parent[a]! > parent[b]!) { const tmp = a; a = b; b = tmp; }
    parent[a] = parent[a]! + parent[b]!;
    parent[b] = a;
  };
  const adj: number[][] = Array.from({ length: n }, () => []);
  const index = geometry.index;
  if (index) {
    for (let t = 0; t + 2 < index.count; t += 3) {
      const a = index.getX(t), b = index.getX(t + 1), c = index.getX(t + 2);
      union(a, b); union(b, c);
      adj[a]!.push(b, c); adj[b]!.push(a, c); adj[c]!.push(a, b);
    }
  }

  const compStats = new Map<number, { minX: number; maxX: number; minY: number; maxY: number }>();
  const p = new Vector3();
  for (let i = 0; i < n; i++) {
    p.fromBufferAttribute(srcPos, i).applyMatrix4(mesh.bindMatrix);
    const r = find(i);
    let st = compStats.get(r);
    if (!st) { st = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }; compStats.set(r, st); }
    if (p.x < st.minX) st.minX = p.x;
    if (p.x > st.maxX) st.maxX = p.x;
    if (p.y < st.minY) st.minY = p.y;
    if (p.y > st.maxY) st.maxY = p.y;
  }

  const armBones = new Set<number>();
  const legBones = new Set<number>();
  for (let i = 0; i < bones.length; i++) {
    if (ARM_BONE_RE.test(bones[i]!.name)) armBones.add(i);
    else if (LEG_BONE_RE.test(bones[i]!.name)) legBones.add(i);
  }

  const moved = new Uint8Array(n);
  let posChanged = false;
  let weightsChanged = false;

  if (isBot) {
    const isStrap = new Uint8Array(n);
    const isBelt = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const st = compStats.get(find(i))!;
      if (st.minY > chest.y + 0.08) isStrap[i] = 1;
      else if (st.minY > hip.y + 0.08 && st.maxY < hip.y + 0.28) isBelt[i] = 1;
    }

    // 1. Continuous front waist profile on main bodice/skirt (preserving belt, straps, and lower skirt).
    for (let i = 0; i < n; i++) {
      if (isStrap[i] || isBelt[i]) continue;
      p.fromBufferAttribute(pos, i).applyMatrix4(mesh.bindMatrix);
      const ax = Math.abs(p.x - hip.x), ry = p.y - hip.y, rz = p.z - hip.z;
      if (ry <= -0.12 || ry >= 0.175 || rz <= 0.05) continue;
      const blend = 0.92
        * smooth((ry + 0.12) / 0.045) * (1 - smooth((ry - 0.13) / 0.045))
        * (1 - smooth((ax - 0.095) / 0.075))
        * smooth((rz - 0.07) / 0.05);
      if (blend <= 1e-5) continue;
      p.z = hip.z + rz + (frontProfileZ(ax, ry) - rz) * blend;
      p.applyMatrix4(inverseBind);
      pos.setXYZ(i, p.x, p.y, p.z);
      moved[i] = 1;
      posChanged = true;
    }

    // 2. Rebind the skirt and bodice to adjacent cloth, preserving the straps.
    const bad: Array<{ i: number; p: Vector3; r: number }> = [];
    const clean: Array<{ i: number; p: Vector3; r: number }> = [];
    for (let i = 0; i < n; i++) {
      if (isStrap[i]) continue;
      p.fromBufferAttribute(srcPos, i).applyMatrix4(mesh.bindMatrix);
      let hasArm = false, sum = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        if (w > 1e-4) { sum += w; if (armBones.has(si.getComponent(i, k))) hasArm = true; }
      }
      if (hasArm) bad.push({ i, p: p.clone(), r: find(i) });
      else if (sum > 0) clean.push({ i, p: p.clone(), r: find(i) });
    }
    for (const { i, p: bp, r } of bad) {
      let best = -1, bestDist = Infinity;
      for (const c of clean) {
        const d = bp.distanceToSquared(c.p) * (c.r === r ? 1 : 2.5);
        if (d < bestDist) { bestDist = d; best = c.i; }
      }
      if (best < 0) continue;
      const w0 = sw.getComponent(best, 0), w1 = sw.getComponent(best, 1);
      const w2 = sw.getComponent(best, 2), w3 = sw.getComponent(best, 3);
      const inv = 1 / Math.max(1e-6, w0 + w1 + w2 + w3);
      si.setXYZW(i, si.getComponent(best, 0), si.getComponent(best, 1), si.getComponent(best, 2), si.getComponent(best, 3));
      sw.setXYZW(i, w0 * inv, w1 * inv, w2 * inv, w3 * inv);
      weightsChanged = true;
    }

    // 3. Relax baked geometric side spikes (non-strap vertices originally bound >50% to arms).
    const isSpike = new Uint8Array(n);
    let spikeCount = 0;
    for (let i = 0; i < n; i++) {
      if (isStrap[i]) continue;
      let origArm = 0;
      for (let k = 0; k < 4; k++) {
        const w = srcSw.getComponent(i, k);
        if (w > 1e-4 && armBones.has(srcSi.getComponent(i, k))) origArm += w;
      }
      if (origArm > 0.5) { isSpike[i] = 1; spikeCount++; }
    }
    if (spikeCount > 0) {
      const pts = Array.from({ length: n }, (_, i) => new Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.bindMatrix));
      const nextX = new Float32Array(n);
      const nextZ = new Float32Array(n);
      for (let iter = 0; iter < 8; iter++) {
        for (let i = 0; i < n; i++) {
          if (!isSpike[i]) continue;
          const nbs = adj[i]!;
          if (!nbs.length) continue;
          let sx = 0, sz = 0, wSum = 0;
          for (const j of nbs) {
            const w = isSpike[j] ? 0.35 : 1.0;
            sx += pts[j]!.x * w;
            sz += pts[j]!.z * w;
            wSum += w;
          }
          const cur = pts[i]!;
          const tx = sx / wSum, tz = sz / wSum;
          nextX[i] = Math.abs(tx - hip.x) < Math.abs(cur.x - hip.x) ? cur.x + (tx - cur.x) * 0.75 : cur.x;
          nextZ[i] = cur.y >= hip.y - 0.12 ? cur.z + (tz - cur.z) * 0.65 : cur.z;
        }
        for (let i = 0; i < n; i++) {
          if (!isSpike[i]) continue;
          pts[i]!.x = nextX[i]!;
          pts[i]!.z = nextZ[i]!;
        }
      }
      for (let i = 0; i < n; i++) {
        if (!isSpike[i]) continue;
        p.copy(pts[i]!).applyMatrix4(inverseBind);
        pos.setXYZ(i, p.x, p.y, p.z);
        moved[i] = 1;
        posChanged = true;
      }
    }
  }

  if (isTop) {
    const sleeveSide = new Int8Array(n);
    const isTorso = new Uint8Array(n);
    const armSpan = Math.max(0.2, ((lUp.y - lHa.y) + (rUp.y - rHa.y)) * 0.5);
    for (let i = 0; i < n; i++) {
      const st = compStats.get(find(i))!;
      const leftOnly = st.maxX < hip.x - 0.02;
      const rightOnly = st.minX > hip.x + 0.02;
      if ((leftOnly || rightOnly) && (st.maxY - st.minY) > armSpan * 0.65) {
        sleeveSide[i] = rightOnly ? 1 : -1;
      } else if (st.minY < chest.y && st.maxY > chest.y + 0.15) {
        isTorso[i] = 1;
      }
    }

    // 1. Align inner blouse front waist smoothly behind the outer jumper profile.
    for (let i = 0; i < n; i++) {
      if (!isTorso[i]) continue;
      p.fromBufferAttribute(pos, i).applyMatrix4(mesh.bindMatrix);
      const ax = Math.abs(p.x - hip.x), ry = p.y - hip.y, rz = p.z - hip.z;
      if (ry < 0.03 || ry > 0.18 || rz <= 0.05) continue;
      const blend = 0.88
        * smooth((ry - 0.03) / 0.03) * (1 - smooth((ry - 0.14) / 0.04))
        * (1 - smooth((ax - 0.095) / 0.075))
        * smooth((rz - 0.07) / 0.05);
      if (blend <= 1e-5) continue;
      p.z = hip.z + rz + (frontProfileZ(ax, ry) - 0.015 - rz) * blend;
      p.applyMatrix4(inverseBind);
      pos.setXYZ(i, p.x, p.y, p.z);
      moved[i] = 1;
      posChanged = true;
    }

    // 2. Sleeve fit: tuck excessive inward/forward forearm balloon toward arm axis
    //    while preserving cuff seam/hand contacts and armhole seam weld.
    for (let i = 0; i < n; i++) {
      const side = sleeveSide[i]!;
      if (!side) continue;
      p.fromBufferAttribute(pos, i).applyMatrix4(mesh.bindMatrix);
      const u = side > 0 ? rUp : lUp;
      const l = side > 0 ? rLo : lLo;
      const h = side > 0 ? rHa : lHa;
      const topFade = 1 - smooth((p.y - (u.y - 0.185)) / 0.065);
      if (topFade <= 1e-5) continue;
      const t = p.y >= l.y
        ? Math.max(0, Math.min(1, (p.y - l.y) / Math.max(1e-4, u.y - l.y)))
        : Math.max(0, Math.min(1, (p.y - h.y) / Math.max(1e-4, l.y - h.y)));
      const ax = p.y >= l.y ? l.x + t * (u.x - l.x) : h.x + t * (l.x - h.x);
      const az = p.y >= l.y ? l.z + t * (u.z - l.z) : h.z + t * (l.z - h.z);
      const dxOut = (p.x - ax) * side;
      const dz = p.z - az;
      const inLimit = 0.058 - 0.012 * smooth((p.y - (h.y + 0.005)) / 0.045);
      const fwdLimit = 0.052;
      let changed = false;
      if (dxOut < -inLimit) {
        p.x = ax - side * (inLimit + (-dxOut - inLimit) * (1 - 0.85 * topFade));
        changed = true;
      }
      if (dz > fwdLimit) {
        const forearmMask = 1 - smooth((p.y - (l.y - 0.04)) / 0.12);
        if (forearmMask > 1e-5) {
          p.z = az + fwdLimit + (dz - fwdLimit) * (1 - 0.85 * topFade * forearmMask);
          changed = true;
        }
      }
      if (changed) {
        p.applyMatrix4(inverseBind);
        pos.setXYZ(i, p.x, p.y, p.z);
        moved[i] = 1;
        posChanged = true;
      }
    }

    // 3. Correct misplaced arm/leg influences on blouse (armpit seam, inner torso, collar)
    //    purely from bind-pose position so welded torso+sleeve seam vertices stay locked.
    const chestIdx = boneIndex('chest');
    const spineIdx = boneIndex('spine');
    const hipsIdx = boneIndex('hips');
    const lShIdx = boneIndex('leftShoulder');
    const rShIdx = boneIndex('rightShoulder');
    const lUpIdx = boneIndex('leftUpperArm');
    const rUpIdx = boneIndex('rightUpperArm');
    const upperX = (Math.abs(lUp.x - hip.x) + Math.abs(rUp.x - hip.x)) * 0.5;
    const upperY = (lUp.y + rUp.y) * 0.5;

    for (let i = 0; i < n; i++) {
      p.fromBufferAttribute(srcPos, i).applyMatrix4(mesh.bindMatrix);
      let hasLeg = false;
      for (let k = 0; k < 4; k++) {
        if (sw.getComponent(i, k) > 1e-5 && legBones.has(si.getComponent(i, k))) hasLeg = true;
      }
      if (hasLeg) {
        const kept = new Map<number, number>();
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(i, k), j = si.getComponent(i, k);
          if (w > 1e-5 && !legBones.has(j)) kept.set(j, (kept.get(j) ?? 0) + w);
        }
        if (!kept.size && (hipsIdx >= 0 || spineIdx >= 0)) kept.set(hipsIdx >= 0 ? hipsIdx : spineIdx, 1);
        writeNormalizedWeights(si, sw, i, kept);
        weightsChanged = true;
      }

      const vFade = smooth((p.y - (chest.y + 0.01)) / 0.13);
      if (vFade <= 1e-5) continue;
      const isRight = p.x >= hip.x;
      const armBone = isRight ? rUpIdx : lUpIdx;
      const shBone = isRight ? rShIdx : lShIdx;
      if (armBone < 0) continue;
      let curArm = 0;
      for (let k = 0; k < 4; k++) if (si.getComponent(i, k) === armBone) curArm += sw.getComponent(i, k);
      if (curArm <= 1e-5) continue;

      const ax = Math.abs(p.x - hip.x);
      const aboveShoulder = smooth((p.y - (upperY - 0.04)) / 0.06);
      const radialAllow = smooth((ax - (upperX - 0.055 + 0.032 * aboveShoulder)) / 0.075);
      const allowedBase = Math.max(radialAllow, 0.35 * (1 - aboveShoulder) * smooth((ax - 0.09) / 0.04));
      const capTop = 1 - 0.35 * smooth((p.y - (upperY + 0.02)) / 0.05) * (1 - smooth((ax - (upperX + 0.02)) / 0.04));
      const effectiveMax = 1 - (1 - Math.min(allowedBase, capTop)) * vFade;
      if (curArm <= effectiveMax + 1e-5) continue;

      const excess = curArm - effectiveMax;
      const next = new Map<number, number>();
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k), j = si.getComponent(i, k);
        if (w <= 1e-6) continue;
        if (j === armBone) { if (effectiveMax > 1e-5) next.set(j, effectiveMax); }
        else next.set(j, (next.get(j) ?? 0) + w);
      }
      const shShare = aboveShoulder * 0.55;
      if (shBone >= 0 && shShare > 1e-5) next.set(shBone, (next.get(shBone) ?? 0) + excess * shShare);
      if (chestIdx >= 0) next.set(chestIdx, (next.get(chestIdx) ?? 0) + excess * (1 - shShare));
      writeNormalizedWeights(si, sw, i, next);
      weightsChanged = true;
    }
  }

  // Refresh normals only on moved vertices (orientation-guarded) so waist/sleeve
  // shading stays smooth without flipping authored normals on belts, hems, or seams.
  const norm = geometry.getAttribute('normal') as BufferAttribute | undefined;
  if (posChanged && norm && index) {
    const acc = new Float32Array(n * 3);
    const va = new Vector3(), vb = new Vector3(), vc = new Vector3(), ab = new Vector3(), ac = new Vector3();
    for (let t = 0; t + 2 < index.count; t += 3) {
      const a = index.getX(t), b = index.getX(t + 1), c = index.getX(t + 2);
      if (!moved[a] && !moved[b] && !moved[c]) continue;
      va.fromBufferAttribute(pos, a); vb.fromBufferAttribute(pos, b); vc.fromBufferAttribute(pos, c);
      ab.subVectors(vb, va); ac.subVectors(vc, va).crossVectors(ab, ac);
      for (const v of [a, b, c]) {
        if (!moved[v]) continue;
        acc[v * 3] = acc[v * 3]! + ac.x;
        acc[v * 3 + 1] = acc[v * 3 + 1]! + ac.y;
        acc[v * 3 + 2] = acc[v * 3 + 2]! + ac.z;
      }
    }
    for (let i = 0; i < n; i++) {
      if (!moved[i]) continue;
      const nx = acc[i * 3]!, ny = acc[i * 3 + 1]!, nz = acc[i * 3 + 2]!;
      const len = Math.hypot(nx, ny, nz);
      if (len <= 1e-6) continue;
      const inv = 1 / len;
      const dot = nx * inv * norm.getX(i) + ny * inv * norm.getY(i) + nz * inv * norm.getZ(i);
      if (dot > 0.15) norm.setXYZ(i, nx * inv, ny * inv, nz * inv);
    }
    norm.needsUpdate = true;
  }

  if (posChanged) {
    pos.needsUpdate = true;
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
  }
  if (weightsChanged) {
    si.needsUpdate = true;
    sw.needsUpdate = true;
  }
}
