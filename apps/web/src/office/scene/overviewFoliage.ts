import {
  BufferGeometry, ClampToEdgeWrapping, CylinderGeometry, DataTexture, DoubleSide,
  Float32BufferAttribute, LinearFilter, LinearMipmapLinearFilter, MeshStandardMaterial,
  RGBAFormat, SRGBColorSpace, UnsignedByteType, Vector3,
} from 'three';

export interface OverviewFoliageResources {
  trunkGeometry: BufferGeometry; canopyGeometry: BufferGeometry;
  trunkMaterial: MeshStandardMaterial; canopyMaterial: MeshStandardMaterial;
  texture: DataTexture; dispose(): void;
}

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic procedural leaf-sprig RGBA DataTexture with twigs, layered leaves and alpha gaps. */
export function createOverviewFoliageTexture(size = 128): DataTexture {
  const rand = prng(0x5a7e31c9), data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = 206; data[i + 1] = 208; data[i + 2] = 198; }

  const blend = (x: number, y: number, r: number, g: number, b: number, cov: number) => {
    const o = (y * size + x) * 4, oldA = data[o + 3]!;
    if (oldA === 0) { data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = Math.round(cov * 255); return; }
    const inv = 1 - cov;
    data[o] = Math.round(data[o]! * inv + r * cov);
    data[o + 1] = Math.round(data[o + 1]! * inv + g * cov);
    data[o + 2] = Math.round(data[o + 2]! * inv + b * cov);
    data[o + 3] = Math.min(255, Math.round(oldA + (255 - oldA) * cov));
  };

  const paintTwig = (x0: number, y0: number, x1: number, y1: number, w0: number, w1: number) => {
    const dx = x1 - x0, dy = y1 - y0, len2 = Math.max(1e-4, dx * dx + dy * dy), pad = Math.ceil(Math.max(w0, w1)) + 1;
    const xA = Math.max(3, Math.floor(Math.min(x0, x1) - pad)), xB = Math.min(size - 4, Math.ceil(Math.max(x0, x1) + pad));
    const yA = Math.max(3, Math.floor(Math.min(y0, y1) - pad)), yB = Math.min(size - 4, Math.ceil(Math.max(y0, y1) + pad));
    for (let y = yA; y <= yB; y++) for (let x = xA; x <= xB; x++) {
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len2));
      const d = (w0 + (w1 - w0) * t) - Math.hypot(x - (x0 + dx * t), y - (y0 + dy * t));
      if (d > 0) blend(x, y, 134, 122, 108, Math.min(1, d * 1.6));
    }
  };

  const paintLeaf = (cx: number, cy: number, len: number, wid: number, angle: number, shade: number) => {
    const ca = Math.cos(angle), sa = Math.sin(angle), reach = Math.ceil(Math.max(len, wid)) + 1;
    const xA = Math.max(3, Math.floor(cx - reach)), xB = Math.min(size - 4, Math.ceil(cx + reach));
    const yA = Math.max(3, Math.floor(cy - reach)), yB = Math.min(size - 4, Math.ceil(cy + reach));
    for (let y = yA; y <= yB; y++) for (let x = xA; x <= xB; x++) {
      const dx = x - cx, dy = y - cy, u = (dx * ca + dy * sa) / len, au = Math.abs(u);
      if (au >= 1) continue;
      const av = Math.abs((-dx * sa + dy * ca) / wid);
      const dist = Math.sqrt(1 - u * u) * (1 - 0.24 * au) - av;
      if (dist <= 0) continue;
      const tone = Math.min(1, Math.max(0.5, shade * (0.93 + 0.08 * u + 0.04 * av)));
      blend(x, y, Math.round(tone * 255), Math.round(tone * 253), Math.round(tone * 244), Math.min(1, dist * 3.2));
    }
  };

  const c = (size - 1) / 2, radius = size * 0.42;
  const sprigs: Array<readonly [number, number]> = [[c, c]];
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + (rand() - 0.5) * 0.34, tipR = radius * (0.52 + rand() * 0.2);
    const tx = c + Math.cos(a) * tipR, ty = c + Math.sin(a) * tipR;
    paintTwig(c, c + radius * 0.03, tx, ty, size * 0.017, size * 0.008);
    sprigs.push([tx, ty]);
    const fa = a + (i % 2 === 0 ? 1 : -1) * (0.46 + rand() * 0.24);
    const mx = c + Math.cos(a) * tipR * 0.5, my = c + Math.sin(a) * tipR * 0.5;
    const fx = mx + Math.cos(fa) * radius * 0.26, fy = my + Math.sin(fa) * radius * 0.26;
    paintTwig(mx, my, fx, fy, size * 0.011, size * 0.007);
    if (i < 6) sprigs.push([fx, fy]);
  }

  for (const [count, minShade, span] of [[5, 0.67, 0.11], [5, 0.79, 0.11], [4, 0.9, 0.1]] as const) {
    for (const [sx, sy] of sprigs) for (let j = 0; j < count; j++) {
      const oa = rand() * Math.PI * 2, od = Math.sqrt(rand()) * radius * (sx === c && sy === c ? 0.28 : 0.21);
      const lx = sx + Math.cos(oa) * od, ly = sy + Math.sin(oa) * od;
      paintLeaf(lx, ly, size * (0.072 + rand() * 0.036), size * (0.036 + rand() * 0.018),
        Math.atan2(ly - c, lx - c) + (rand() - 0.5) * 1.1, minShade + rand() * span);
    }
  }

  // Dilate leaf RGB into transparent neighbours so mipmaps and bilinear sampling stay halo-free.
  const copy = new Uint8Array(data);
  for (let pass = 0; pass < 2; pass++) {
    copy.set(data);
    for (let y = 1; y < size - 1; y++) for (let x = 1; x < size - 1; x++) {
      const o = (y * size + x) * 4;
      if (copy[o + 3]! > 0) continue;
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const q = ((y + dy) * size + (x + dx)) * 4;
        if (copy[q + 3]! > 0) { r += copy[q]!; g += copy[q + 1]!; b += copy[q + 2]!; n++; }
      }
      if (n > 0) { data[o] = Math.round(r / n); data[o + 1] = Math.round(g / n); data[o + 2] = Math.round(b / n); }
    }
  }

  const texture = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

// [azimuth, pitchFromHorizontal, roll, radialOffset, yOffset, halfSize, uvVariant, tone]
const CANOPY_CARDS: ReadonlyArray<readonly [number, number, number, number, number, number, number, number]> = [
  [0.24, 0.36, 0.18, 0.16, 0.3, 0.8, 0, 1.04], [2.34, 0.44, -0.22, 0.2, 0.26, 0.78, 3, 0.99],
  [4.42, 0.4, 0.14, 0.15, 0.34, 0.79, 5, 1.02], [0.06, 0.92, -0.2, 0.28, 0.05, 0.8, 1, 0.96],
  [1.32, 1.06, 0.24, 0.3, -0.04, 0.78, 4, 1.0], [2.58, 0.96, -0.16, 0.27, 0.08, 0.82, 6, 0.95],
  [3.82, 1.08, 0.22, 0.29, -0.05, 0.78, 2, 1.01], [5.06, 0.9, -0.26, 0.28, 0.03, 0.8, 7, 0.97],
  [0.86, 0.66, 0.2, 0.22, -0.26, 0.76, 2, 0.9], [2.96, 0.74, -0.18, 0.24, -0.3, 0.74, 5, 0.93],
  [5.12, 0.68, 0.16, 0.21, -0.24, 0.76, 1, 0.91],
];
const BASE_UVS: ReadonlyArray<readonly [number, number]> = [[0, 0], [1, 0], [1, 1], [0, 1]];
const CORNERS: ReadonlyArray<readonly [number, number]> = [[-1, -1], [1, -1], [1, 1], [-1, 1]];

/** Volumetric multi-card canopy cluster with blended outward normals and vertex AO. */
export function createOverviewCanopyGeometry(): BufferGeometry {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], colors: number[] = [], indices: number[] = [];
  const right = new Vector3(), up = new Vector3(), normal = new Vector3(), center = new Vector3(), v = new Vector3(), n = new Vector3();

  CANOPY_CARDS.forEach(([az, pitch, roll, radial, yOff, half, uvVar, cardTone], cardIndex) => {
    const ca = Math.cos(az), sa = Math.sin(az), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
    normal.set(sp * sa, cp, sp * ca).normalize();
    const b0x = -cp * sa, b0z = -cp * ca;
    right.set(ca * cr + b0x * sr, sp * sr, -sa * cr + b0z * sr);
    up.set(-ca * sr + b0x * cr, sp * cr, sa * sr + b0z * cr);
    center.set(radial * sa, yOff, radial * ca);

    const base = cardIndex * 4, rot = uvVar & 3, flip = (uvVar & 4) !== 0;
    for (let i = 0; i < 4; i++) {
      const [cx, cy] = CORNERS[i]!, [u0, v0] = BASE_UVS[(i + rot) & 3]!;
      v.copy(center).addScaledVector(right, cx * half).addScaledVector(up, cy * half);
      positions.push(v.x, v.y, v.z);
      n.set(v.x, v.y * 1.15 + 0.34, v.z).normalize().multiplyScalar(0.78).addScaledVector(normal, 0.22).normalize();
      normals.push(n.x, n.y, n.z);
      uvs.push(flip ? 1 - u0 : u0, v0);
      const ao = Math.max(0.74, Math.min(1.14, (0.82 + 0.22 * Math.max(0, Math.min(1, (v.y + 1) * 0.5)) + 0.08 * Math.min(1, v.length() / 1.15)) * cardTone));
      colors.push(ao, ao, ao);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export function createOverviewFoliageResources(): OverviewFoliageResources {
  const texture = createOverviewFoliageTexture();
  const trunkGeometry = new CylinderGeometry(0.55, 1, 1, 6);
  const canopyGeometry = createOverviewCanopyGeometry();
  const trunkMaterial = new MeshStandardMaterial({ roughness: 0.94 });
  const canopyMaterial = new MeshStandardMaterial({
    map: texture, alphaTest: 0.42, side: DoubleSide, vertexColors: true, roughness: 0.88, metalness: 0,
  });
  return {
    trunkGeometry, canopyGeometry, trunkMaterial, canopyMaterial, texture,
    dispose() {
      trunkGeometry.dispose(); canopyGeometry.dispose();
      trunkMaterial.dispose(); canopyMaterial.dispose(); texture.dispose();
    },
  };
}

let shared: OverviewFoliageResources | null = null, sharedRefs = 0, sharedDisposed = false;

/** Shared GPU resources across all compact greenery groups; pair with `retainOverviewFoliage`. */
export function getOverviewFoliage(): OverviewFoliageResources {
  if (!shared) shared = createOverviewFoliageResources();
  else if (sharedDisposed) { shared.texture.needsUpdate = true; sharedDisposed = false; }
  return shared;
}

export function retainOverviewFoliage(): () => void {
  getOverviewFoliage();
  sharedRefs++;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (--sharedRefs === 0 && shared) { shared.dispose(); sharedDisposed = true; }
  };
}
