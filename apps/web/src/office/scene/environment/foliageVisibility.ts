import { Color, Matrix4, Sphere, type Frustum, type InstancedMesh, type Scene } from 'three';
import { shownInHierarchy } from './overviewLod';

const groves = new WeakMap<Scene, Set<FoliageRange>>();

export function foliageFor(scene: Scene) {
  let ranges = groves.get(scene);
  if (!ranges) { ranges = new Set(); groves.set(scene, ranges); }
  return ranges;
}

/** Static, non-interactive planting only. Keep the original placement order and
 * colour association in both partitions. The shared full bounds stay valid. */
export class FoliageRange {
  private readonly world = new Matrix4();
  private readonly items;
  private readonly order: number[];
  private readonly outside: number[] = [];
  private revision = -1;
  colourCount: number;

  constructor(readonly mesh: InstancedMesh) {
    if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
    this.colourCount = mesh.count;
    this.items = Array.from({ length: mesh.count }, (_, index) => {
      const matrix = new Matrix4(), color = mesh.instanceColor ? new Color() : null;
      mesh.getMatrixAt(index, matrix);
      if (color) mesh.getColorAt(index, color);
      const local = mesh.geometry.boundingSphere!.clone().applyMatrix4(matrix);
      return { matrix, color, local, world: new Sphere() };
    });
    this.order = this.items.map((_, i) => i);
  }

  prepare(frustum: Frustum, revision: number) {
    const { mesh, items } = this;
    mesh.count = items.length;
    if (!shownInHierarchy(mesh) || (revision === this.revision && this.world.equals(mesh.matrixWorld))) return;
    this.revision = revision;
    this.world.copy(mesh.matrixWorld);
    this.outside.length = 0;
    let inside = 0, changed = false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      item.world.copy(item.local).applyMatrix4(this.world);
      if (frustum.intersectsSphere(item.world)) {
        if (this.write(inside++, i)) changed = true;
      } else this.outside.push(i);
    }
    this.colourCount = inside;
    for (const i of this.outside) if (this.write(inside++, i)) changed = true;
    if (changed) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  private write(slot: number, i: number) {
    if (this.order[slot] === i) return false;
    const { matrix, color } = this.items[i]!;
    this.order[slot] = i;
    this.mesh.setMatrixAt(slot, matrix);
    if (color) this.mesh.setColorAt(slot, color);
    return true;
  }

  /** Index data was uploaded during projectObject. Only trim a safe suffix here. */
  trimShadow(relevant: (sphere: Sphere) => boolean) {
    if (!this.mesh.castShadow || !shownInHierarchy(this.mesh)) return 0;
    let end = this.items.length;
    while (end > this.colourCount && !relevant(this.items[this.order[end - 1]!]!.world)) end--;
    this.mesh.count = end;
    return this.items.length - end;
  }

  release() { this.mesh.count = this.items.length; }
}

export function trackFoliage(scene: Scene, mesh: InstancedMesh) {
  if (mesh.count < 2) return;
  const ranges = foliageFor(scene);
  const range = new FoliageRange(mesh);
  ranges.add(range);
  return () => { ranges.delete(range); range.release(); };
}
