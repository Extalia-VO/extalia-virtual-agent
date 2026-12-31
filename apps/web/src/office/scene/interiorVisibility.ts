import {
  Box3, Frustum, Matrix4, Object3D, Vector3, VSMShadowMap,
  type Camera, type Mesh, type MeshStandardMaterial, type OrthographicCamera, type Scene, type WebGLRenderer,
} from 'three';
import { overviewFlags } from './environment/overviewLod';
import { isInsideBuildingFootprint } from './interior/buildingFootprintGeometry';
import { modelBatchSourceVisibility } from './modelBatchSources';

// Static batches retain their authored (invisible) originals for collision. Check the
// *actual draw* too so removing, parking or hiding the merged mesh opens the view.
interface MergedOccluder {
  draw: Mesh; world: Matrix4; geometry: Mesh['geometry']; sourceWorld: Matrix4; sourceGeometry: Mesh['geometry'];
}
export const mergedOccluderDraw = new WeakMap<Mesh, MergedOccluder>();

// A rescan must never certify a moved/replaced merged draw against stale
// originals. StaticCampusBatch creates identity draws under its own parent.
export function registerMergedOccluder(source: Mesh, draw: Mesh, world: Matrix4): void {
  mergedOccluderDraw.set(source, {
    draw, world: world.clone(), geometry: draw.geometry,
    sourceWorld: source.matrixWorld.clone(), sourceGeometry: source.geometry,
  });
}
export function isOfficeOccluder(mesh: Mesh): boolean {
  return mesh.name === 'office-floor-slab' || mesh.name === 'office-solid-wall' || mesh.userData.officePlasterWall === true;
}

/** Previous render's visibility is suitable for decorative animation only. */
export const hiddenOfficeEffects = new WeakSet<Object3D>();

type Axis = 'x' | 'y' | 'z';
type Entry = {
  mesh: Mesh; world: Matrix4; box: Box3; geometry: Mesh['geometry']; material: Mesh['material']; culledAt: number;
};
type Occluder = Entry & {
  axis: Axis; u: Axis; v: Axis; plane: number; active: boolean; inset: number;
  merged?: MergedOccluder;
};
type Cluster = { root: Object3D; bounds: Box3; entries: Entry[]; walls: Occluder[] };
const OUTSIDE = 1, COVERED = 2;

function candidate(mesh: Mesh): boolean {
  const material = mesh.material as MeshStandardMaterial;
  return mesh.frustumCulled && mesh.children.length === 0 && !mesh.morphTargetInfluences?.length &&
    !('isInstancedMesh' in mesh || 'isBatchedMesh' in mesh || 'isSkinnedMesh' in mesh) &&
    !mesh.customDepthMaterial && !mesh.customDistanceMaterial && !mesh.userData.officePick &&
    (material.isMeshStandardMaterial || 'isMeshBasicMaterial' in material) && material.depthTest &&
    !material.displacementMap && !material.polygonOffset && !material.stencilWrite &&
    mesh.onBeforeRender === Object3D.prototype.onBeforeRender && mesh.onAfterRender === Object3D.prototype.onAfterRender;
}

function opaque(mesh: Mesh): boolean {
  const m = mesh.material as MeshStandardMaterial;
  return m.visible && m.depthWrite && m.colorWrite && !m.transparent && m.opacity === 1 && !m.wireframe &&
    !m.alphaMap && !m.alphaTest && !m.alphaHash && !m.clippingPlanes?.length && !m.displacementMap &&
    !m.polygonOffset && !m.stencilWrite && !('transmission' in m && m.transmission);
}

function occluder(entry: Entry): Occluder | undefined {
  const { mesh, world } = entry;
  // Only axis-aligned rectangles, allowing quarter turns. A rotated box's
  // bounding rectangle would otherwise fill the empty triangles at its ends.
  const e = world.elements;
  if (Math.abs(e[1]) + Math.abs(e[4]) + Math.abs(e[6]) + Math.abs(e[9]) > 1e-8 ||
    Math.min(Math.abs(e[0]) + Math.abs(e[10]), Math.abs(e[2]) + Math.abs(e[8])) > 1e-8) return;
  const box = entry.box.clone(), { min, max } = box;
  const slab = mesh.name === 'office-floor-slab';
  if (slab && mesh.geometry.type !== 'BoxGeometry') {
    // FootprintBox extrudes a convex rounded polygon for campus views. Inscribe
    // each plate independently. Never bridge the stairwell or the terrace.
    while (!box.isEmpty() && !(isInsideBuildingFootprint(min.x, min.z, 'lower') &&
      isInsideBuildingFootprint(max.x, min.z, 'lower') && isInsideBuildingFootprint(min.x, max.z, 'lower') &&
      isInsideBuildingFootprint(max.x, max.z, 'lower'))) {
      min.x += .25; min.z += .25; max.x -= .25; max.z -= .25;
    }
  }
  if (mesh.userData.officePlasterWall) {
    // The painted GLB combines a bevelled body and a separate top cap.
    const trim = (max.y - min.y) * .04;
    min.y += trim; max.y -= trim;
    const axis = max.x - min.x > max.z - min.z ? 'x' : 'z';
    const bevel = (max[axis] - min[axis]) * .01;
    min[axis] += bevel; max[axis] -= bevel;
  }
  if (box.isEmpty()) return;
  const axis = slab ? 'y' : max.x - min.x > max.z - min.z ? 'z' : 'x';
  return { ...entry, box, merged: mergedOccluderDraw.get(mesh),
    axis, u: axis === 'x' ? 'z' : 'x', v: slab ? 'z' : 'y',
    plane: (min[axis] + max[axis]) / 2, active: false, inset: 0 };
}

function drawable(plate: Occluder, scene: Scene, camera: Camera): boolean {
  const { mesh, merged } = plate;
  const draw = merged?.draw ?? mesh;
  // A model batch may park an entire instance prefix. Logical visibility
  // of its source alone is insufficient proof of an opaque draw.
  if (!draw.visible || !draw.layers.test(camera.layers) || !opaque(draw) ||
    mesh.geometry !== plate.geometry || !mesh.matrixWorld.equals(plate.world) ||
    mergedOccluderDraw.get(mesh) !== merged) return false;
  if (merged && (!opaque(mesh) || draw.geometry !== merged.geometry || mesh.geometry !== merged.sourceGeometry ||
    !draw.matrixWorld.equals(merged.world) || !mesh.matrixWorld.equals(merged.sourceWorld))) return false;
  const { drawRange, index, attributes } = draw.geometry;
  if (drawRange.start !== 0 || drawRange.count < (index?.count ?? attributes.position!.count)) return false;
  for (let parent = draw.parent; parent; parent = parent.parent) {
    if (!parent.visible) return false;
    if (parent === scene) return true;
  }
  return false;
}

/** Orthographic rays are parallel. Project the extreme corners of the full world
 * box along the camera normal onto ONE opaque rectangle. Both projected intervals
 * must lie strictly inside its edges. No centre-ray guesses or GPU readbacks. */
function covered(box: Box3, plates: readonly Occluder[], toward: Vector3): boolean {
  for (let i = 0; i < plates.length; i++) {
    const plate = plates[i]!;
    if (!plate.active) continue;
    const { axis, u, v, plane, inset } = plate;
    const d = toward[axis];
    const a = (plane - box.min[axis]) / d, b = (plane - box.max[axis]) / d;
    if (a <= .001 || b <= .001) continue;
    if (box.min[u] + Math.min(a * toward[u], b * toward[u]) <= plate.box.min[u] + inset ||
        box.max[u] + Math.max(a * toward[u], b * toward[u]) >= plate.box.max[u] - inset) continue;
    if (box.min[v] + Math.min(a * toward[v], b * toward[v]) > plate.box.min[v] + inset &&
        box.max[v] + Math.max(a * toward[v], b * toward[v]) < plate.box.max[v] - inset) return true;
  }
  return false;
}

/** Operates after Three updates transforms. Only colour-pass leaf draws and
 * instance prefixes change. Simulation, picking, lights and room roots stay live. */
export class InteriorVisibility {
  private readonly projection = new Matrix4();
  private readonly previous = new Matrix4();
  private readonly frustum = new Frustum();
  private readonly toward = new Vector3();
  private readonly corner = new Vector3();
  private readonly plates: Occluder[] = [];
  private readonly slabs: Occluder[] = [];
  private readonly clusters: Cluster[] = [];
  private readonly culled: Entry[] = [];
  private projectionId = 0;
  private hasCulledSources = false;
  private refreshCasters = false;
  private refreshReceivers = false;
  private readonly masked: Mesh[] = [];
  private readonly entries = new WeakMap<Mesh, Entry>();
  private readonly stats = { frustumCulled: 0, occluded: 0, hiddenRooms: 0, skippedInstances: 0, maskedDraws: 0 };
  private detail?: Object3D;
  private floorMask = 0;
  private nextScan = 0;
  private lastPixel = 0;

  constructor(private readonly scene: Scene) {}

  private entry(mesh: Mesh): Entry | undefined {
    const { geometry, matrixWorld, material } = mesh;
    let item = this.entries.get(mesh);
    if (item && item.geometry === geometry && item.material === material && item.world.equals(matrixWorld)) return item;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const box = geometry.boundingBox?.clone().applyMatrix4(matrixWorld);
    if (!box || box.isEmpty() || !Number.isFinite(box.min.lengthSq() + box.max.lengthSq())) return;
    item = { mesh, geometry, material, world: matrixWorld.clone(), box, culledAt: -1 };
    this.entries.set(mesh, item);
    return item;
  }

  private clear(): void {
    for (const cluster of this.clusters) hiddenOfficeEffects.delete(cluster.root);
    this.clusters.length = this.plates.length = this.slabs.length = this.culled.length = 0;
    this.hasCulledSources = false;
    this.stats.hiddenRooms = this.stats.frustumCulled = this.stats.occluded = 0;
  }

  private collect(detail: Object3D): void {
    this.clear();
    const walk = (node: Object3D, cluster: Cluster | undefined, walls: Occluder[]) => {
      const mesh = node as Mesh;
      if (mesh.isMesh) {
        const blocker = isOfficeOccluder(mesh);
        if (cluster && (blocker || mesh.visible || modelBatchSourceVisibility(mesh)) && candidate(mesh)) {
          const item = this.entry(mesh);
          if (item && blocker) {
            const plate = occluder(item);
            if (plate) {
              this.plates.push(plate);
              (plate.axis === 'y' ? this.slabs : walls).push(plate);
            }
          } else if (item) {
            cluster.bounds.union(item.box);
            cluster.entries.push(item);
          }
        }
      }
      if (!node.visible || !node.children.length) return;
      if (!cluster || node.name.startsWith('office-room:') || node.name === 'server-rack') {
        if (cluster && node.name !== 'server-rack') walls = [];
        cluster = { root: node, bounds: new Box3(), entries: [], walls };
        this.clusters.push(cluster);
      }
      for (const child of node.children) walk(child, cluster, walls);
    };
    for (const floor of detail.children) if (floor.name.startsWith('furnished-floor-')) walk(floor, undefined, []);
  }

  private classify(box: Box3, walls: Occluder[]): number {
    if (!this.frustum.intersectsBox(box)) return OUTSIDE;
    return covered(box, this.slabs, this.toward) || covered(box, walls, this.toward) ? COVERED : 0;
  }

  private project(): void {
    // Reuse entries across camera moves, without allocating a new hash table
    // for thousands of culled model sources on every pan frame.
    this.projectionId++;
    this.hasCulledSources = false;
    this.stats.hiddenRooms = this.stats.frustumCulled = this.stats.occluded = this.culled.length = 0;
    for (const { root, bounds, entries, walls } of this.clusters) {
      if (!entries.length) continue;
      const whole = this.classify(bounds, walls);
      if (root.name === 'server-rack') {
        if (whole) hiddenOfficeEffects.add(root);
        else hiddenOfficeEffects.delete(root);
      }
      if (whole && root.name.startsWith('office-room:')) this.stats.hiddenRooms++;
      for (const item of entries) {
        const reason = whole || this.classify(item.box, walls);
        if (!reason) continue;
        if (reason === OUTSIDE) this.stats.frustumCulled++;
        else this.stats.occluded++;
        // Keep prefix membership between camera updates. A source released
        // between scans simply draws in full until the next projection.
        if (modelBatchSourceVisibility(item.mesh) !== undefined) {
          item.culledAt = this.projectionId;
          this.hasCulledSources = true;
        } else this.culled.push(item);
      }
    }
  }

  private inDepthRange(box: Box3): boolean {
    // WebGL near and far planes. Reject clipped blockers even when the
    // candidate itself is inside the camera's depth range.
    for (let i = 4; i <= 5; i++) {
      const plane = this.frustum.planes[i]!, n = plane.normal;
      this.corner.set(n.x < 0 ? box.max.x : box.min.x, n.y < 0 ? box.max.y : box.min.y, n.z < 0 ? box.max.z : box.min.z);
      if (plane.distanceToPoint(this.corner) <= .001) return false;
    }
    return true;
  }

  begin(now: number, renderer: WebGLRenderer, camera: Camera, detail: Object3D | undefined, floors: number): void {
    this.scene.userData.officeVisibilityStats = this.stats;
    this.stats.skippedInstances = this.stats.maskedDraws = 0;
    if (!detail?.visible || !overviewFlags.detailCull || !(camera as OrthographicCamera).isOrthographicCamera ||
      renderer.clippingPlanes?.length || this.scene.overrideMaterial) {
      if (this.detail) this.clear();
      this.detail = undefined;
      return;
    }
    const pixel = 2 / (Math.abs(camera.projectionMatrix.elements[5]) * (renderer.domElement?.height || 1));
    this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    let dirty = pixel !== this.lastPixel || !this.previous.equals(this.projection);
    if (detail !== this.detail || this.floorMask !== floors || now >= this.nextScan) {
      this.collect(detail);
      this.detail = detail;
      this.floorMask = floors;
      this.nextScan = now + 2000;
      dirty = true;
    }
    if (dirty) {
      this.previous.copy(this.projection);
      this.lastPixel = pixel;
      this.frustum.setFromProjectionMatrix(this.projection);
      this.toward.setFromMatrixColumn(camera.matrixWorld, 2).normalize();
    }
    for (const plate of this.plates) {
      const d = Math.abs(this.toward[plate.axis]);
      const active = d > .02 && drawable(plate, this.scene, camera) && this.inDepthRange(plate.box);
      if (active !== plate.active) dirty = true;
      plate.active = active;
      plate.inset = .005 + pixel / Math.max(.02, d);
    }
    if (dirty) this.project();
    const shadow = renderer.shadowMap;
    this.refreshCasters = shadow?.enabled && (shadow.autoUpdate || shadow.needsUpdate);
    this.refreshReceivers = this.refreshCasters && shadow.type === VSMShadowMap;
    for (const item of this.culled) {
      const { mesh } = item;
      if (!mesh.visible || (this.refreshCasters && mesh.castShadow) || (this.refreshReceivers && mesh.receiveShadow)) continue;
      // Animation or replacement between scans always falls back to full detail.
      if (mesh.geometry !== item.geometry || mesh.material !== item.material || !mesh.matrixWorld.equals(item.world) ||
        !mesh.layers.test(camera.layers) || !candidate(mesh)) continue;
      mesh.visible = false;
      this.masked.push(mesh);
    }
    this.stats.maskedDraws = this.masked.length;
  }

  needsShadow(mesh: Mesh): boolean {
    return (this.refreshCasters && mesh.castShadow) || (this.refreshReceivers && mesh.receiveShadow);
  }

  skipColour(mesh: Mesh): boolean {
    if (!this.hasCulledSources) return false;
    const item = this.entries.get(mesh);
    if (!item || item.culledAt !== this.projectionId || item.geometry !== mesh.geometry || item.material !== mesh.material ||
      !mesh.matrixWorld.equals(item.world) || !candidate(mesh)) return false;
    this.stats.skippedInstances++;
    return true;
  }

  restore(): void {
    for (const mesh of this.masked) mesh.visible = true;
    this.masked.length = 0;
  }

  dispose(): void {
    this.restore();
    this.clear();
    delete this.scene.userData.officeVisibilityStats;
  }
}
