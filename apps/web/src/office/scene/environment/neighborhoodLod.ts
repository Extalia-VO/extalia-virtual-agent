import {
  Box3, BoxGeometry, CircleGeometry, Frustum, InstancedBufferAttribute, Matrix4, Sphere, Vector3,
  type BufferGeometry, type Camera, type Color, type InstancedMesh,
} from 'three';
import type { MobilityGeometry } from '../CampusMobilityModels';

/** CampusNeighborhood has an identity world transform. These batches neither cast
 * shadows nor own lights. Their visibility must never affect the traffic simulation. */
export class NeighborhoodView {
  private readonly projection = new Matrix4();
  private readonly scratch = new Matrix4();
  private readonly frustum = new Frustum();
  private readonly sphere = new Sphere();
  private lastFrame?: number;
  pixelsPerMetre = Infinity;
  revision = 0;

  update(camera: Camera, height: number, frame?: number) {
    // All vehicle styles share one view and one camera update each frame.
    if (frame !== undefined && frame === this.lastFrame) return;
    this.lastFrame = frame;
    camera.updateWorldMatrix(true, false);
    this.scratch.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    // Orthographic scale is constant across the whole viewport. Keep full detail
    // for any other camera rather than approximating its depth with the focus point.
    const scale = 'isOrthographicCamera' in camera && height > 0
      ? Math.abs(camera.projectionMatrix.elements[5]!) * height / 2 : Infinity;
    if (this.revision && this.projection.equals(this.scratch) && this.pixelsPerMetre === scale) return;
    this.projection.copy(this.scratch);
    this.frustum.setFromProjectionMatrix(this.projection);
    this.pixelsPerMetre = scale;
    this.revision++;
  }

  intersects(box: Box3) { return this.frustum.intersectsBox(box); }

  visible(x: number, y: number, z: number, radius: number) {
    if (!this.revision) return true;
    this.sphere.center.set(x, y, z);
    this.sphere.radius = radius;
    return this.frustum.intersectsSphere(this.sphere);
  }
}

/** A rigid part can rotate around its origin, including skewed or off-centre templates. */
function extent(geometry: BufferGeometry): number {
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const sphere = geometry.boundingSphere!;
  return sphere.center.length() + sphere.radius;
}

export function mobilityRadius({ body, lamp, wheels }: MobilityGeometry) {
  let radius = Math.max(extent(body), extent(lamp));
  if (wheels) {
    const tyre = extent(wheels.geometry);
    for (const hub of wheels.hubs) radius = Math.max(radius, Math.hypot(hub.x, hub.y, hub.z) + tyre);
  }
  return radius;
}

export function compactBody(diameterPx: number, compact: boolean) {
  return diameterPx < (compact ? 22 : 18);
}

export function compactWheel(diameterPx: number, compact: boolean) {
  return diameterPx < (compact ? 9 : 7);
}

/** A single opaque fan, with curved normals so the skyline's sun, moon and haze
 * still shade the silhouette. No texture, transparent sorting or alpha overdraw. */
export function createCanopyBillboard() {
  const disc = new CircleGeometry(1, 12);
  const position = disc.getAttribute('position'), normal = disc.getAttribute('normal');
  for (let i = 1; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i);
    const r = i % 2 ? 1 : .94;
    position.setXY(i, x * r, y * r);
    normal.setXYZ(i, x * .96, y * .96, .28);
  }
  return disc;
}

export interface SkylineSet { matrices: readonly Matrix4[]; colors: readonly Color[]; seeds?: readonly number[] }

function finish(mesh: InstancedMesh, count: number) {
  mesh.count = count;
  mesh.visible = count > 0;
  if (!count) return;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

/** Compact the two disjoint batches only on camera or detail changes. Store
 * hysteresis per source tree, never per packed slot (panning changes the order). */
export class SkylineCanopies {
  private readonly view = new NeighborhoodView();
  private readonly facing = new Matrix4();
  private readonly matrix = new Matrix4();
  private readonly size = new Vector3();
  private readonly small: Uint8Array;
  private readonly radius: number;
  private threshold = -1;

  constructor(private readonly trees: SkylineSet, geometry: BufferGeometry) {
    this.small = new Uint8Array(trees.matrices.length);
    this.radius = Math.max(1, extent(geometry));
  }

  update(camera: Camera, height: number, threshold: number, detail: InstancedMesh, impostors: InstancedMesh) {
    const previous = this.view.revision;
    this.view.update(camera, height);
    if (this.view.revision === previous && this.threshold === threshold) return;
    this.threshold = threshold;
    this.facing.extractRotation(camera.matrixWorld);
    // Project the 1 : 0.9 : 1 canopy ellipsoid onto the camera's vertical axis.
    const vertical = Math.sqrt(1 - .19 * this.facing.elements[5]! ** 2);
    let full = 0, flat = 0;
    for (let i = 0; i < this.trees.matrices.length; i++) {
      const source = this.trees.matrices[i]!, e = source.elements, radius = e[0]!;
      const x = e[12]!, y = e[13]!, z = e[14]!;
      if (!this.view.visible(x, y, z, radius * this.radius)) continue;
      const pixels = 2 * radius * this.view.pixelsPerMetre;
      const small = threshold > 0 && pixels < threshold + (this.small[i] ? 4 : 0);
      this.small[i] = small ? 1 : 0;
      if (small) {
        this.matrix.copy(this.facing).scale(this.size.set(radius, radius * vertical, radius)).setPosition(x, y, z);
        impostors.setMatrixAt(flat, this.matrix);
        impostors.setColorAt(flat++, this.trees.colors[i]!);
      } else {
        detail.setMatrixAt(full, source);
        detail.setColorAt(full++, this.trees.colors[i]!);
      }
    }
    finish(detail, full);
    finish(impostors, flat);
  }
}

/** Put the +X, +Y, +Z faces first so a single draw range can select the
 * three-face shell. The remaining faces are retained for perspective cameras. */
export function createSkylineBox(seedCount = 0) {
  const geometry = new BoxGeometry();
  const indices = geometry.getIndex()!, normal = geometry.getAttribute('normal');
  const front: number[] = [], back: number[] = [];
  for (let i = 0; i < indices.count; i++) {
    const v = indices.getX(i);
    const positive = normal.getX(v) + normal.getY(v) + normal.getZ(v) > 0;
    (positive ? front : back).push(v);
  }
  geometry.clearGroups();
  geometry.setIndex(front.concat(back));
  if (seedCount) geometry.setAttribute('aSeed', new InstancedBufferAttribute(new Float32Array(seedCount), 1));
  return geometry;
}

/** View-dependent proxy for the outer skyline's opaque cuboids. Orthographic
 * rays are parallel, so three faces reproduce a box exactly, including depth,
 * world-space window grids and lighting. No shadow pass uses these meshes. */
export class SkylineBlocks {
  private readonly view = new NeighborhoodView();
  private readonly bounds: Box3[];
  private readonly eye = new Vector3();
  private readonly axes = [new Vector3(), new Vector3(), new Vector3()] as const;
  private readonly matrix = new Matrix4();
  private enabled = false;

  constructor(private readonly blocks: SkylineSet) {
    const unit = new Box3(new Vector3(-.5, -.5, -.5), new Vector3(.5, .5, .5));
    this.bounds = blocks.matrices.map(matrix => unit.clone().applyMatrix4(matrix));
  }

  private shell(source: Matrix4) {
    let mirrored = false;
    for (let i = 0; i < 3; i++) {
      const axis = this.axes[i]!.setFromMatrixColumn(source, i);
      if (axis.dot(this.eye) < 0) { axis.negate(); mirrored = !mirrored; }
    }
    // Swap two columns after an odd number of flips to keep winding positive.
    const [x, y, z] = this.axes;
    return this.matrix.makeBasis(mirrored ? z : x, y, mirrored ? x : z).copyPosition(source);
  }

  update(camera: Camera, height: number, enabled: boolean, mesh: InstancedMesh) {
    const previous = this.view.revision;
    this.view.update(camera, height);
    if (this.view.revision === previous && this.enabled === enabled) return;
    this.enabled = enabled;
    const proxy = enabled && Number.isFinite(this.view.pixelsPerMetre);
    this.eye.setFromMatrixColumn(camera.matrixWorld, 2);
    mesh.geometry.setDrawRange(0, proxy ? 18 : 36);
    const seeds = mesh.geometry.getAttribute('aSeed');
    let count = 0;
    for (let i = 0; i < this.bounds.length; i++) {
      if (!this.view.intersects(this.bounds[i]!)) continue;
      const matrix = this.blocks.matrices[i]!;
      mesh.setMatrixAt(count, proxy ? this.shell(matrix) : matrix);
      mesh.setColorAt(count, this.blocks.colors[i]!);
      if (seeds && this.blocks.seeds) seeds.setX(count, this.blocks.seeds[i]!);
      count++;
    }
    if (seeds && count) seeds.needsUpdate = true;
    finish(mesh, count);
  }
}
