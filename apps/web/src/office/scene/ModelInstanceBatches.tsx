import { prepareShadowCamera } from './environment/shadowCoverage';
import { useLayoutEffect } from 'react';
import { useThree } from '@react-three/fiber';
import { DynamicDrawUsage, InstancedMesh, Object3D, type Mesh, type Material, type Scene, type Camera, type WebGLRenderer } from 'three';
import { InteriorVisibility } from './interiorVisibility';
import { OVERVIEW_CULLED_LAYER } from './environment/overviewLod';
import { registerModelBatchSource, releaseModelBatchSource } from './modelBatchSources';

const OVERVIEW_CULLED_MASK = 1 << OVERVIEW_CULLED_LAYER;

const MIN_INSTANCES = 2;
const RESCAN_MS = 500;

type Source = {
  mesh: Mesh;
  descriptor: PropertyDescriptor;
  visible: boolean;
  batchSource: unknown;
  world: number[];
  shown: boolean | null;
  slot: number;
  parent: ParentVisibility;
};
type Batch = { key: string; mesh: InstancedMesh; sources: Source[]; shadowOnly: Source[]; colourCount: number };
type ParentVisibility = { node: Object3D | null; parent: ParentVisibility | null; frame: number; connected: boolean; shown: boolean };
const detached: ParentVisibility = { node: null, parent: null, frame: -1, connected: false, shown: false };

function authored(mesh: Object3D, scene: Scene): boolean {
  let found = mesh.userData.officeInstanceable === true;
  for (let node: Object3D | null = mesh; node; node = node.parent) {
    if (node === scene) return found;
    if (node.userData.interiorAuthored === true || node.userData.workstationAuthored === true ||
      node.userData.exteriorAuthored === true || node.userData.teamPodAuthored === true) found = true;
  }
  return false;
}

function exteriorAuthored(mesh: Object3D, scene: Scene): boolean {
  for (let node: Object3D | null = mesh; node && node !== scene; node = node.parent) if (node.userData.exteriorAuthored === true) return true;
  return false;
}

function eligibleKey(mesh: Mesh, scene: Scene, owned: ReadonlyMap<Mesh, Source>): string | null {
  if (!mesh.isMesh || mesh.children.length > 0 || !(owned.get(mesh)?.visible ?? mesh.visible) || (mesh as InstancedMesh).isInstancedMesh || (mesh as Mesh & { isSkinnedMesh?: boolean }).isSkinnedMesh ||
    Array.isArray(mesh.material) || mesh.morphTargetInfluences?.length || mesh.customDepthMaterial || mesh.customDistanceMaterial ||
    !authored(mesh, scene) || (mesh.userData.officeBatchSource && !owned.has(mesh)) ||
    // Overview level of detail parked this mesh on its culled layer; it batches again once restored.
    mesh.layers.mask === OVERVIEW_CULLED_MASK) return null;
  if (mesh.onBeforeRender !== Object3D.prototype.onBeforeRender || mesh.onAfterRender !== Object3D.prototype.onAfterRender ||
    mesh.onBeforeShadow !== Object3D.prototype.onBeforeShadow || mesh.onAfterShadow !== Object3D.prototype.onAfterShadow) return null;
  const material = mesh.material as Material;
  // Translucent surfaces require object sorting. Array materials and custom draw
  // callbacks also stay in the original scene rather than approximating them.
  if (material.transparent || mesh.matrixWorld.determinant() <= 0) return null;
  const descriptor = owned.get(mesh)?.descriptor ?? Object.getOwnPropertyDescriptor(mesh, 'visible');
  if (!descriptor || !('value' in descriptor) || !descriptor.configurable || !descriptor.writable) return null;
  return [mesh.geometry.uuid, material.uuid, mesh.castShadow, mesh.receiveShadow, mesh.layers.mask, mesh.renderOrder, mesh.frustumCulled].join('/');
}

/** Reuse immutable Blender geometry/materials across repeated loaded parts.
 * Sources remain available for collision/picking; only their render visibility
 * is intercepted. This class never advances animation or owns shared assets.
 */
export class ModelBatchController {
  private readonly batches = new Map<string, Batch>();
  private readonly owned = new Map<Mesh, Source>();
  private nextScan = 0;
  private detail: Object3D | undefined;
  private floorMask = 0;
  private updating = false;
  private stopped = false;
  private frame = 0;
  private readonly visibility = new WeakMap<Object3D, ParentVisibility>();
  private readonly rootVisibility: ParentVisibility;
  private readonly stats = { batches: 0, sources: 0, visibleInstances: 0 };
  private readonly interior: InteriorVisibility;
  constructor(private readonly scene: Scene) {
    this.interior = new InteriorVisibility(scene);
    this.rootVisibility = { node: scene, parent: null, frame: 0, connected: true, shown: true };
  }

  private releaseSource(source: Source): void {
    if (this.owned.get(source.mesh) !== source) return;
    Object.defineProperty(source.mesh, 'visible', { ...source.descriptor, value: source.visible });
    if (source.batchSource === undefined) delete source.mesh.userData.officeBatchSource;
    else source.mesh.userData.officeBatchSource = source.batchSource;
    this.owned.delete(source.mesh);
    releaseModelBatchSource(source.mesh, source);
  }

  private release(batch: Batch): void {
    for (const source of batch.sources) this.releaseSource(source);
    this.scene.remove(batch.mesh);
    // InstancedMesh.dispose releases instance buffers through the renderer's
    // dispose event; geometry and material still belong to the model library.
    batch.mesh.dispose();
  }

  private scan(): void {
    const groups = new Map<string, Mesh[]>();
    const collect = (object: Object3D) => {
      const mesh = object as Mesh;
      if (!mesh.isMesh) return;
      const key = eligibleKey(mesh, this.scene, this.owned);
      if (!key) return;
      const list = groups.get(key) ?? [];
      list.push(mesh);
      groups.set(key, list);
    };
    for (const root of this.scene.children) {
      if (root !== this.detail) root.traverse(collect);
      else if (root.visible) {
        // Cold floors release their static batches. Leave their authored
        // originals unclaimed so the static owner can rebuild on re-entry.
        for (const floor of root.children) if (floor.visible) floor.traverse(collect);
      }
    }
    const changed = new Set<string>();
    for (const [key, batch] of this.batches) {
      const next = groups.get(key);
      if (!next || next.length < MIN_INSTANCES || next.length !== batch.sources.length ||
        next.some((mesh, index) => mesh !== batch.sources[index]!.mesh || this.owned.get(mesh) !== batch.sources[index])) {
        changed.add(key);
      }
    }
    // Release every changed group before assigning any new one: a source may
    // have moved between material groups since the previous scan.
    for (const key of changed) {
      this.release(this.batches.get(key)!);
      this.batches.delete(key);
    }
    for (const [key, meshes] of groups) {
      if (meshes.length < MIN_INSTANCES || this.batches.has(key)) continue;
      const first = meshes[0]!;
      const instance = new InstancedMesh(first.geometry, first.material, meshes.length);
      instance.name = 'loaded-model-instance-batch';
      // Interior batches (no exterior-authored ancestor) may leave the campus overview's key-light shadow pass.
      instance.userData = { officeCollision: false, officePassable: true, officeDynamic: true, modelInstanceBatch: true,
        officeInterior: meshes.every(mesh => !exteriorAuthored(mesh, this.scene)) };
      instance.castShadow = first.castShadow;
      instance.receiveShadow = first.receiveShadow;
      instance.layers.mask = first.layers.mask;
      instance.renderOrder = first.renderOrder;
      // Preserve explicit source opt-outs (for example custom vertex displacement).
      // Cullable batches refresh bounds after visible transform/count changes.
      instance.frustumCulled = first.frustumCulled;
      instance.matrixAutoUpdate = false;
      instance.matrixWorldAutoUpdate = false;
      instance.matrix.identity();
      instance.matrixWorld.identity();
      instance.instanceMatrix.setUsage(DynamicDrawUsage);
      instance.raycast = () => {};
      const sources = meshes.map(mesh => {
        const source: Source = { mesh, descriptor: Object.getOwnPropertyDescriptor(mesh, 'visible')!,
          visible: mesh.visible, batchSource: mesh.userData.officeBatchSource, world: mesh.matrixWorld.elements.slice(), shown: null, slot: -1, parent: this.visibilityState(mesh.parent) };
        Object.defineProperty(mesh, 'visible', { configurable: true, enumerable: source.descriptor.enumerable,
          get: () => false, set: (visible: boolean) => { source.visible = visible; } });
        mesh.userData.officeBatchSource = true;
        this.owned.set(mesh, source);
        registerModelBatchSource(mesh, source);
        return source;
      });
      this.scene.add(instance);
      const batch: Batch = { key, mesh: instance, sources, shadowOnly: [], colourCount: 0 };
      // WebGLShadowMap runs before the colour pass. The shadow draw sees the
      // whole buffer. The colour draw needs only its visible prefix, even when
      // a slow device refreshes the shadow map every frame.
      instance.onBeforeRender = () => { instance.count = batch.colourCount; };
      this.batches.set(key, batch);
    }
  }

  /** Resolve weak identities only when a source/ancestor first appears or is reparented.
   * The per-frame path follows direct shared records, visiting each ancestor once. */
  private visibilityState(node: Object3D | null): ParentVisibility {
    if (!node) return detached;
    if (node === this.scene) return this.rootVisibility;
    const cached = this.visibility.get(node);
    if (cached) return cached;
    const state: ParentVisibility = { node, parent: this.visibilityState(node.parent), frame: -1, connected: false, shown: false };
    this.visibility.set(node, state);
    return state;
  }

  private parentVisibility(state: ParentVisibility): ParentVisibility {
    if (!state.node || state.frame === this.frame) return state;
    if (state.parent?.node !== state.node.parent) state.parent = this.visibilityState(state.node.parent);
    const parent = this.parentVisibility(state.parent!);
    state.frame = this.frame;
    state.connected = parent.connected;
    state.shown = state.node.visible && parent.shown;
    return state;
  }

  private sameRenderState(source: Source, instance: InstancedMesh): boolean {
    const mesh = source.mesh;
    // Raw identity/scalar comparisons only on the hot path. Authored ancestry,
    // descriptors and UUID grouping keys are checked by the bounded scan.
    return this.owned.get(mesh) === source && source.visible && mesh.children.length === 0 &&
      mesh.geometry === instance.geometry && mesh.material === instance.material &&
      !(mesh.material as Material).transparent && mesh.castShadow === instance.castShadow &&
      mesh.receiveShadow === instance.receiveShadow && mesh.layers.mask === instance.layers.mask &&
      mesh.renderOrder === instance.renderOrder && mesh.frustumCulled === instance.frustumCulled && !mesh.morphTargetInfluences?.length &&
      !mesh.customDepthMaterial && !mesh.customDistanceMaterial &&
      mesh.onBeforeRender === Object3D.prototype.onBeforeRender && mesh.onAfterRender === Object3D.prototype.onAfterRender &&
      mesh.onBeforeShadow === Object3D.prototype.onBeforeShadow && mesh.onAfterShadow === Object3D.prototype.onAfterShadow;
  }

  restoreDraws(): void {
    this.interior.restore();
  }

  update(now: number, renderer?: WebGLRenderer, camera?: Camera): void {
    if (this.stopped || this.updating) return;
    this.updating = true;
    try {
      this.restoreDraws();
      // Reacquire only active floors in the first close-up frame, after
      // transforms refresh. The detail root contains three floors and two stairs.
      const detail = this.scene.children.find(root => root.userData.officeDetailedInteriors === true);
      let floorMask = 0;
      if (detail?.visible) {
        for (let i = 0; i < detail.children.length; i++) if (detail.children[i]!.visible) floorMask |= 1 << i;
      }
      if (now >= this.nextScan || detail !== this.detail || floorMask !== this.floorMask) {
        this.detail = detail;
        this.floorMask = floorMask;
        this.scan();
        this.nextScan = now + RESCAN_MS;
      }
      const visibility = camera && renderer ? this.interior : undefined;
      if (camera && renderer) this.interior.begin(now, renderer, camera, detail, floorMask);
      this.frame++;
      this.rootVisibility.frame = this.frame;
      this.rootVisibility.shown = this.scene.visible;
      let visible = 0;
      for (const batch of this.batches.values()) {
        let dirty = false, active = 0;
        for (let index = 0; index < batch.sources.length; index++) {
          const source = batch.sources[index]!;
          const mesh = source.mesh;
          if (source.parent.node !== mesh.parent) source.parent = this.visibilityState(mesh.parent);
          const parent = this.parentVisibility(source.parent);
          const world = mesh.matrixWorld.elements;
          let moved = source.shown === null;
          for (let i = 0; !moved && i < 16; i++) moved = world[i] !== source.world[i];
          const valid = parent.connected && this.sameRenderState(source, batch.mesh) &&
            (!moved || mesh.matrixWorld.determinant() > 0);
          // Invalidated sources render normally immediately; a later grouping
          // scan can safely acquire them again without a disappearance window.
          if (!valid) this.releaseSource(source);
          const hidden = valid && parent.shown && visibility?.skipColour(mesh);
          const shown = valid && parent.shown && !hidden;
          if (hidden && visibility?.needsShadow(mesh)) batch.shadowOnly.push(source);
          // Keep only visible sources in the submitted prefix. Zero-scale hidden
          // instances still run the vertex shader and inflate triangle work.
          const slot = shown ? active : -1;
          if (shown && (slot !== source.slot || moved)) {
            batch.mesh.setMatrixAt(slot, mesh.matrixWorld);
            dirty = true;
          }
          source.slot = slot;
          if (moved) for (let i = 0; i < 16; i++) source.world[i] = world[i]!;
          source.shown = shown;
          if (shown) active++;
        }
        batch.colourCount = active;
        for (const source of batch.shadowOnly) {
          batch.mesh.setMatrixAt(active++, source.mesh.matrixWorld);
          dirty = true;
        }
        batch.shadowOnly.length = 0;
        // `officeDetailCulled`: campus-overview level of detail (environment/OverviewDetail).
        batch.mesh.visible = active > 0 && batch.mesh.userData.officeDetailCulled !== true;
        const countChanged = batch.mesh.count !== active;
        batch.mesh.count = active;
        if (dirty) batch.mesh.instanceMatrix.needsUpdate = true;
        if (dirty || countChanged) {
          // The batch is rooted at the identity transform. Instance matrices are
          // world-space, so these bounds work for both camera and shadow frusta.
          batch.mesh.computeBoundingSphere();
        }
        visible += batch.colourCount;
      }
      this.stats.batches = this.batches.size;
      this.stats.sources = this.owned.size;
      this.stats.visibleInstances = visible;
      this.scene.userData.modelInstanceBatchStats = this.stats;
    } finally { this.updating = false; }
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.interior.dispose();
    for (const batch of this.batches.values()) this.release(batch);
    this.batches.clear();
    delete this.scene.userData.modelInstanceBatchStats;
  }
}

/** Three invokes Scene.onBeforeRender after updating world matrices and before
 * building its render list, including synchronous continuity redraws.
 */
export function installModelInstanceBatches(scene: Scene, now = () => performance.now()): () => void {
  const controller = new ModelBatchController(scene);
  const previous = scene.onBeforeRender, after = scene.onAfterRender;
  const restore: Scene['onAfterRender'] = function (...args) {
    controller.restoreDraws();
    after.apply(scene, args);
  };
  const callback: Scene['onBeforeRender'] = function (...args) {
    previous.apply(scene, args);
    prepareShadowCamera(scene, args[2], args[0]);
    controller.update(now(), args[0], args[2]);
  };
  scene.onBeforeRender = callback;
  scene.onAfterRender = restore;
  return () => {
    if (scene.onBeforeRender === callback) scene.onBeforeRender = previous;
    if (scene.onAfterRender === restore) scene.onAfterRender = after;
    controller.dispose();
  };
}

export function ModelInstanceBatches() {
  const scene = useThree(state => state.scene);
  useLayoutEffect(() => installModelInstanceBatches(scene), [scene]);
  return null;
}
