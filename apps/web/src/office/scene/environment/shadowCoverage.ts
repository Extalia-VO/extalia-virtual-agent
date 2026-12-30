import { foliageFor, type FoliageRange } from './foliageVisibility';
import {
  Frustum, Matrix4, Sphere, Vector3, VSMShadowMap,
  type Camera, type DirectionalLight, type Mesh, type OrthographicCamera, type Scene, type WebGLRenderer,
} from 'three';

/** A caster can be outside the eye frustum and still project a shadow into it.
 * Clip the entire ray of possible receivers against all six expanded half-spaces.
 * A false positive is harmless. Keep grazing rays and a guard band for PCF. */
export function reachesReceiver(frustum: Frustum, sphere: Sphere, direction: Vector3, margin: number) {
  let from = 0, until = Infinity;
  for (const plane of frustum.planes) {
    const depth = plane.distanceToPoint(sphere.center) + sphere.radius + margin;
    const speed = plane.normal.dot(direction);
    if (Math.abs(speed) < 1e-9) {
      if (depth < 0) return false;
    } else if (speed > 0) from = Math.max(from, -depth / speed);
    else until = Math.min(until, -depth / speed);
    if (until < from) return false;
  }
  return true;
}

type ShadowMap = WebGLRenderer['shadowMap'];
const coverage = new WeakMap<Scene, ShadowCoverage>();

/** Must precede instance packing and interior culling, even for continuity redraws. */
export function prepareShadowCamera(scene: Scene, camera: Camera, renderer: WebGLRenderer) {
  coverage.get(scene)?.prepare(camera, renderer.shadowMap);
}

export class ShadowCoverage {
  readonly casters: Mesh[] = [];
  private readonly hidden: Mesh[] = [];
  private readonly frustum = new Frustum();
  private readonly sphere = new Sphere();
  private readonly direction = new Vector3();
  private readonly origin = new Vector3();
  private readonly previous = new Matrix4();
  private readonly projection = new Matrix4();
  private moved = true;
  private revision = 0;
  private foliage?: Set<FoliageRange>;
  private cropped = false;
  private readonly stats = { tested: 0, skipped: 0, refreshes: 0, foliageSkipped: 0, foliageShadowSkipped: 0 };

  register(scene: Scene) {
    coverage.set(scene, this);
    this.foliage = foliageFor(scene);
    scene.userData.officeShadowStats = this.stats;
    return () => {
      coverage.delete(scene);
      delete scene.userData.officeShadowStats;
      this.casters.length = 0;
      this.restore();
      for (const range of this.foliage ?? []) range.release();
    };
  }

  prepare(camera: Camera, shadow: ShadowMap) {
    this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.moved = !this.previous.equals(this.projection);
    this.previous.copy(this.projection);
    if (this.moved || !this.revision) {
      this.frustum.setFromProjectionMatrix(this.projection);
      this.revision++;
    }
    this.stats.foliageSkipped = 0;
    if (this.foliage) for (const range of this.foliage) {
      range.prepare(this.frustum, this.revision);
      this.stats.foliageSkipped += range.mesh.count - range.colourCount;
    }
    // Only the first frame of a pan away from a cropped map needs an extra
    // refresh. Use complete maps while moving, then resume at the normal cadence.
    if (this.moved && this.cropped && shadow.enabled) shadow.needsUpdate = true;
  }

  filter(lights: unknown, camera: Camera, shadow: ShadowMap) {
    if (!shadow.enabled || !(shadow.autoUpdate || shadow.needsUpdate)) return;
    this.stats.refreshes++;
    this.stats.foliageShadowSkipped = 0;
    this.stats.skipped = this.stats.tested = 0;
    this.cropped = false;
    if (this.moved || shadow.type === VSMShadowMap || !(camera as OrthographicCamera).isOrthographicCamera ||
        !Array.isArray(lights) || lights.length !== 1 || !lights[0]?.isDirectionalLight) return;
    const sun = lights[0] as DirectionalLight;
    this.direction.setFromMatrixPosition(sun.target.matrixWorld).sub(this.origin.setFromMatrixPosition(sun.matrixWorld));
    if (!(this.direction.lengthSq() > 1e-6)) return;
    this.direction.normalize();
    this.frustum.setFromProjectionMatrix(this.projection);
    const map = sun.shadow, box = map.camera;
    const margin = Math.max(1, (map.radius + 2) * Math.max(
      (box.right - box.left) / map.mapSize.width, (box.top - box.bottom) / map.mapSize.height));
    if (this.foliage) {
      const relevant = (sphere: Sphere) => reachesReceiver(this.frustum, sphere, this.direction, margin);
      for (const range of this.foliage) this.stats.foliageShadowSkipped += range.trimShadow(relevant);
    }
    for (const mesh of this.casters) {
      if (!mesh.visible || !mesh.castShadow || !mesh.frustumCulled || !mesh.layers.test(camera.layers) ||
          mesh.customDepthMaterial || mesh.morphTargetInfluences || 'isSkinnedMesh' in mesh ||
          'isInstancedMesh' in mesh || 'isBatchedMesh' in mesh) continue;
      const geometry = mesh.geometry;
      if (!geometry.boundingSphere) geometry.computeBoundingSphere();
      if (!geometry.boundingSphere) continue;
      this.stats.tested++;
      this.sphere.copy(geometry.boundingSphere).applyMatrix4(mesh.matrixWorld);
      if (reachesReceiver(this.frustum, this.sphere, this.direction, margin)) continue;
      this.hidden.push(mesh);
      mesh.castShadow = false;
    }
    this.stats.skipped = this.hidden.length;
    this.cropped = this.hidden.length > 0 || this.stats.foliageShadowSkipped > 0;
  }

  restore() {
    if (this.foliage) for (const range of this.foliage) range.mesh.count = range.colourCount;
    for (const mesh of this.hidden) mesh.castShadow = true;
    this.hidden.length = 0;
  }
}
