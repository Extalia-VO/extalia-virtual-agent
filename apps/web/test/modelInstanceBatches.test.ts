import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Frustum, Group, type InstancedMesh, Matrix4, Mesh, OrthographicCamera, MeshStandardMaterial, Scene } from 'three';
import { installModelInstanceBatches, ModelBatchController } from '../src/office/scene/ModelInstanceBatches';

function fixture(count = 4) {
  const scene = new Scene(), geometry = new BoxGeometry(1, 1, 1), material = new MeshStandardMaterial();
  const parents: Group[] = [], sources: Mesh[] = [];
  for (let i = 0; i < count; i++) {
    const parent = new Group(); parent.userData.interiorAuthored = true;
    parent.position.set(i * 2, i * 3, i * -4); parent.rotation.y = i * .3;
    const mesh = new Mesh(geometry, material); mesh.position.set(.2, .4, .8);
    mesh.castShadow = true; parent.add(mesh); scene.add(parent);
    parents.push(parent); sources.push(mesh);
  }
  const controller = new ModelBatchController(scene);
  const update = (now = 0) => { scene.updateMatrixWorld(true); controller.update(now); };
  const batches = () => scene.children.filter(o => (o as InstancedMesh).isInstancedMesh) as InstancedMesh[];
  return { scene, geometry, material, parents, sources, controller, update, batches };
}
const matrixAt = (mesh: InstancedMesh, index: number) => { const matrix = new Matrix4(); mesh.getMatrixAt(index, matrix); return matrix; };
function expectMatrix(actual: Matrix4, expected: Matrix4) {
  actual.elements.forEach((value, i) => expect(value).toBeCloseTo(expected.elements[i]!, 5));
}

describe('loaded model shared-geometry instancing', () => {
  it('drops hidden interior batches and re-batches the current pose immediately on zoom', () => {
    const h = fixture(), detail = new Group();
    detail.userData.officeDetailedInteriors = true;
    h.scene.add(detail); detail.add(...h.parents);
    h.update();
    expect(h.batches()).toHaveLength(1);
    detail.visible = false; h.update(16);
    expect(h.batches()).toHaveLength(0);
    expect(h.sources.every(source => source.visible)).toBe(true);
    h.parents[0]!.position.x += 2;
    detail.visible = true; h.update(32);
    expectMatrix(matrixAt(h.batches()[0]!, 0), h.sources[0]!.matrixWorld);
    h.controller.dispose();
  });

  it('reuses direct ancestry records without weak-map lookups and detects ancestor reparenting immediately', () => {
    const h = fixture(128), shared = new Group(), hidden = new Group();
    h.scene.add(shared, hidden); hidden.visible = false;
    h.parents.forEach(parent => shared.add(parent));
    h.update();
    const visibility = (h.controller as unknown as { visibility: WeakMap<Group, unknown> }).visibility;
    const lookup = vi.spyOn(visibility, 'get');
    try {
      h.update(16); h.update(32);
      // Every source still validates its render state, but unchanged ancestry no
      // longer performs a weak identity lookup per source on every frame.
      expect(lookup).not.toHaveBeenCalled();
      hidden.add(shared); h.update(48);
      expect(h.batches()[0]!.count).toBe(0);
      expect(lookup).toHaveBeenCalled();
      h.scene.add(shared); h.update(64);
      expect(h.batches()[0]!.count).toBe(128);
      h.scene.remove(shared); h.update(80);
      expect(h.batches()[0]!.count).toBe(0);
      expect(h.sources.every(source => source.visible)).toBe(true);
    } finally { lookup.mockRestore(); h.controller.dispose(); }
  });

  it('reduces repeated opaque loaded parts to one draw using exact current world matrices', () => {
    const h = fixture(); h.update();
    expect(h.batches()).toHaveLength(1);
    const batch = h.batches()[0]!;
    expect(batch.geometry).toBe(h.geometry); expect(batch.material).toBe(h.material);
    expect(batch.castShadow).toBe(true); expect(batch.frustumCulled).toBe(true);
    h.sources.forEach((source, i) => {
      expect(source.visible).toBe(false); expect(source.userData.officeBatchSource).toBe(true);
      expectMatrix(matrixAt(batch, i), source.matrixWorld);
    });
    h.parents[1]!.position.z = 17; h.update(16);
    expect(h.batches()[0]).toBe(batch);
    expectMatrix(matrixAt(batch, 1), h.sources[1]!.matrixWorld);
    expect(h.scene.userData.modelInstanceBatchStats).toEqual({ batches: 1, sources: 4, visibleInstances: 4 });
    h.controller.dispose();
  });

  it('tracks hidden floors and explicit source visibility without showing the hidden originals', () => {
    const h = fixture(); h.parents[2]!.visible = false; h.update();
    const batch = h.batches()[0]!;
    expect(batch.count).toBe(3);
    expectMatrix(matrixAt(batch, 2), h.sources[3]!.matrixWorld);
    h.parents[2]!.visible = true; h.sources[1]!.visible = false; h.update(16);
    expect(batch.count).toBe(3);
    expectMatrix(matrixAt(batch, 1), h.sources[2]!.matrixWorld);
    h.sources[1]!.visible = true; expect(h.sources[1]!.visible).toBe(true); h.update(32);
    expect(batch.count).toBe(3);
    h.update(600); expect(h.sources[1]!.visible).toBe(false);
    h.sources[1]!.visible = false; h.controller.dispose();
    expect(h.sources[1]!.visible).toBe(false);
    expect(h.sources[0]!.visible).toBe(true);
    expect(Object.getOwnPropertyDescriptor(h.sources[0]!, 'visible')?.get).toBeUndefined();
  });

  it('omits disconnected sources immediately and restores sources/resources when a bucket falls below its threshold', () => {
    const h = fixture(2); h.update();
    const batch = h.batches()[0]!, dispose = vi.spyOn(batch, 'dispose');
    const geometryDispose = vi.spyOn(h.geometry, 'dispose'), materialDispose = vi.spyOn(h.material, 'dispose');
    h.scene.remove(h.parents[1]!); h.update(16);
    expect(batch.count).toBe(1);
    h.update(600);
    expect(h.batches()).toHaveLength(0); expect(dispose).toHaveBeenCalledOnce();
    h.sources.forEach(mesh => { expect(mesh.visible).toBe(true); expect(mesh.userData.officeBatchSource).toBeUndefined(); });
    expect(geometryDispose).not.toHaveBeenCalled(); expect(materialDispose).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it('reconciles asynchronously replaced model instances without leaving stale geometry visible', () => {
    const h = fixture(3); h.update(); const previous = h.batches()[0]!;
    const replacement = h.sources[0]!.clone(); h.parents[0]!.remove(h.sources[0]!); h.parents[0]!.add(replacement);
    // clone reads the deliberately hidden source; a newly loaded clone normally
    // starts visible, so restore that intended state for this replacement.
    replacement.visible = true; delete replacement.userData.officeBatchSource;
    h.update(20); expect(previous.count).toBe(2);
    expectMatrix(matrixAt(previous, 0), h.sources[1]!.matrixWorld);
    h.update(600); expect(h.batches()).toHaveLength(1); expect(h.batches()[0]).not.toBe(previous);
    expect(h.sources[0]!.visible).toBe(true); expect(replacement.visible).toBe(false);
    expect(h.scene.children).not.toContain(previous);
    h.controller.dispose(); expect(replacement.visible).toBe(true);
  });

  it('keeps unique emissions, transparency, custom callbacks, mirrored and procedural objects separate', () => {
    const h = fixture(12);
    h.sources[0]!.material = new MeshStandardMaterial();
    h.sources[1]!.material = new MeshStandardMaterial({ transparent: true, opacity: .5 });
    h.sources[2]!.onBeforeRender = () => {};
    h.parents[3]!.scale.x = -1;
    h.parents[4]!.userData.interiorAuthored = false;
    h.sources[5]!.material = [h.material];
    h.sources[6]!.layers.set(1);
    h.sources[7]!.receiveShadow = true;
    h.sources[8]!.renderOrder = 3;
    h.update();
    expect(h.batches()).toHaveLength(1); expect(h.batches()[0]!.count).toBe(3);
    for (let i = 0; i < 9; i++) expect(h.sources[i]!.visible).toBe(true);
    h.controller.dispose();
  });

  it('returns a material-swapped source to normal rendering immediately while omitting its stale instance', () => {
    const h = fixture(); h.update(); const batch = h.batches()[0]!;
    h.sources[0]!.material = new MeshStandardMaterial({ color: '#338877' });
    h.update(16);
    expect(h.sources[0]!.visible).toBe(true);
    expect(h.sources[0]!.userData.officeBatchSource).toBeUndefined();
    expect(batch.count).toBe(3);
    expectMatrix(matrixAt(batch, 0), h.sources[1]!.matrixWorld);
    // If the shared material returns before the scan, retain normal rendering
    // until the grouping pass can safely take ownership again.
    h.sources[0]!.material = h.material; h.update(32);
    expect(h.sources[0]!.visible).toBe(true); expect(batch.count).toBe(3);
    expectMatrix(matrixAt(batch, 0), h.sources[1]!.matrixWorld);
    h.update(600); expect(h.sources[0]!.visible).toBe(false);
    expect(h.batches()).toHaveLength(1);
    h.controller.dispose(); expect(h.sources[0]!.visible).toBe(true);
  });

  it('keeps hidden templates and mesh parents out of batches so children and collision remain unchanged', () => {
    const h = fixture(5);
    h.sources[0]!.visible = false;
    const child = new Mesh(h.geometry, h.material); child.castShadow = true; h.sources[1]!.add(child);
    h.update();
    expect(h.sources[0]!.userData.officeBatchSource).toBeUndefined();
    expect(h.sources[0]!.visible).toBe(false);
    expect(h.sources[1]!.visible).toBe(true);
    expect(h.sources[1]!.userData.officeBatchSource).toBeUndefined();
    expect(child.visible).toBe(false);
    expect(h.batches()).toHaveLength(1);
    h.controller.dispose(); expect(child.visible).toBe(true);
  });

  it('keeps unchanged buckets between scans and preserves prior collision flags on cleanup', () => {
    const h = fixture(); h.sources[0]!.userData.officeBatchSource = false; h.update();
    const batch = h.batches()[0]!; h.update(600); expect(h.batches()[0]).toBe(batch);
    h.controller.dispose(); h.controller.dispose();
    expect(h.sources[0]!.userData.officeBatchSource).toBe(false);
    expect(h.batches()).toHaveLength(0);
    h.update(1200); expect(h.batches()).toHaveLength(0);
  });

  it('keeps static instance buffers clean and rechecks transform handedness only after movement', () => {
    const h = fixture(); h.update(); const batch = h.batches()[0]!;
    const version = batch.instanceMatrix.version;
    const determinant = vi.spyOn(h.sources[0]!.matrixWorld, 'determinant');
    h.update(16); h.update(32);
    expect(batch.instanceMatrix.version).toBe(version);
    expect(determinant).not.toHaveBeenCalled();
    h.parents[0]!.position.x += .25; h.update(48);
    expect(determinant).toHaveBeenCalledOnce();
    expect(batch.instanceMatrix.version).toBe(version + 1);
    expectMatrix(matrixAt(batch, 0), h.sources[0]!.matrixWorld);
    h.parents[0]!.scale.x = -1; h.update(64);
    expect(h.sources[0]!.visible).toBe(true);
    expect(h.sources[0]!.userData.officeBatchSource).toBeUndefined();
    expect(batch.count).toBe(3);
    expectMatrix(matrixAt(batch, 0), h.sources[1]!.matrixWorld);
    h.controller.dispose();
  });

  it('skips drawing wholly hidden batches and restores a floor without rebuilding or uploading unchanged matrices', () => {
    const h = fixture(); const floor = new Group(); h.scene.add(floor);
    h.parents.forEach(parent => floor.add(parent)); floor.visible = false; h.update();
    const batch = h.batches()[0]!;
    expect(batch.visible).toBe(false); const version = batch.instanceMatrix.version;
    h.update(16); expect(batch.instanceMatrix.version).toBe(version);
    floor.visible = true; h.update(32);
    expect(h.batches()[0]).toBe(batch); expect(batch.visible).toBe(true);
    expect(batch.instanceMatrix.version).toBe(version + 1);
    h.update(48); expect(batch.instanceMatrix.version).toBe(version + 1);
    h.sources.forEach((source, index) => expectMatrix(matrixAt(batch, index), source.matrixWorld));
    h.controller.dispose();
  });

  it('batches explicitly loaded pod and static-chair pairs while leaving unmarked procedural backups alone', () => {
    for (const mode of ['pod', 'chair'] as const) {
      const h = fixture(2);
      h.parents.forEach((parent, index) => {
        parent.userData.interiorAuthored = false;
        parent.userData.officeSeat = true;
        if (mode === 'pod') parent.userData.teamPodAuthored = true;
        else h.sources[index]!.userData.officeInstanceable = true;
      });
      const backupParent = new Group(), backup = new Mesh(h.geometry, h.material);
      backup.castShadow = true; backupParent.userData.teamPodAuthored = false;
      backupParent.userData.officeSeat = true; backupParent.add(backup); h.scene.add(backupParent);
      h.update();
      expect(h.batches()).toHaveLength(1); expect(h.batches()[0]!.count).toBe(2);
      expect(backup.visible).toBe(true); expect(backup.userData.officeBatchSource).toBeUndefined();
      h.parents.forEach(parent => expect(parent.userData.officeSeat).toBe(true));
      // A replacement with different geometry renders normally immediately,
      // then the lone remaining shared source is released by the next scan.
      const previous = h.batches()[0]!;
      h.sources[0]!.geometry = new BoxGeometry(2, 1, 1); h.update(16);
      expect(h.sources[0]!.visible).toBe(true);
      expect(previous.count).toBe(1);
      expectMatrix(matrixAt(previous, 0), h.sources[1]!.matrixWorld);
      h.update(600); expect(h.batches()).toHaveLength(0);
      h.controller.dispose();
      h.sources[0]!.geometry.dispose();
    }
  });

  it('preserves explicit culling opt-outs and releases policy changes before the next grouping scan', () => {
    const h = fixture(4);
    h.sources[2]!.frustumCulled = false; h.sources[3]!.frustumCulled = false; h.update();
    expect(h.batches()).toHaveLength(2);
    const cullable = h.batches().find(batch => batch.frustumCulled)!;
    const uncullable = h.batches().find(batch => !batch.frustumCulled)!;
    expect(cullable.count).toBe(2); expect(uncullable.count).toBe(2);
    h.sources[0]!.frustumCulled = false; h.update(16);
    expect(h.sources[0]!.visible).toBe(true); expect(h.sources[0]!.frustumCulled).toBe(false);
    expect(cullable.count).toBe(1); expect(uncullable.count).toBe(2);
    h.update(600);
    expect(h.batches()).toHaveLength(1);
    expect(h.batches()[0]!.frustumCulled).toBe(false); expect(h.batches()[0]!.count).toBe(3);
    expect(h.sources[1]!.visible).toBe(true);
    h.sources[2]!.frustumCulled = true; h.update(616);
    expect(h.sources[2]!.visible).toBe(true); expect(h.sources[2]!.frustumCulled).toBe(true);
    expect(h.batches()[0]!.count).toBe(2);
    h.controller.dispose();
    expect(h.sources[0]!.frustumCulled).toBe(false); expect(h.sources[2]!.frustumCulled).toBe(true);
  });

  it('culls batches with current bounds after movement, hide/reveal and floor switches', () => {
    const h = fixture(4); h.update(); const batch = h.batches()[0]!;
    const camera = new OrthographicCamera(-5, 5, 5, -5, .1, 100);
    camera.position.set(0, 0, 20); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    expect(frustum.intersectsObject(batch)).toBe(true);
    h.parents.forEach(parent => { parent.position.x += 200; }); h.update(16);
    expect(frustum.intersectsObject(batch)).toBe(false);
    h.parents.forEach(parent => { parent.visible = false; }); h.update(32);
    expect(batch.count).toBe(0); expect(batch.boundingSphere!.isEmpty()).toBe(true);
    h.parents[2]!.position.set(0, 0, 0); h.parents[2]!.visible = true; h.update(48);
    expect(batch.count).toBe(1); expect(frustum.intersectsObject(batch)).toBe(true);
    expectMatrix(matrixAt(batch, 0), h.sources[2]!.matrixWorld);
    const bounds = vi.spyOn(batch, 'computeBoundingSphere');
    h.update(64); expect(bounds).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it('keeps off-camera casters available to the shadow camera and refreshes scaled bounds', () => {
    const h = fixture(2);
    h.parents.forEach(parent => { parent.position.set(200, 0, 0); }); h.update();
    const batch = h.batches()[0]!;
    const frustumAt = (x: number) => {
      const camera = new OrthographicCamera(-5, 5, 5, -5, .1, 100);
      camera.position.set(x, 0, 20); camera.lookAt(x, 0, 0); camera.updateMatrixWorld();
      return new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    };
    expect(frustumAt(0).intersectsObject(batch)).toBe(false);
    expect(batch.visible).toBe(true); expect(batch.castShadow).toBe(true);
    expect(frustumAt(200).intersectsObject(batch)).toBe(true);
    const radius = batch.boundingSphere!.radius;
    h.parents[0]!.scale.set(20, 3, 2); h.update(16);
    expect(batch.boundingSphere!.radius).toBeGreaterThan(radius);
    // Geometry identity swaps immediately leave the old batch. After the scan,
    // remaining singleton rendering owns its own native geometry bounds again.
    h.sources[0]!.geometry = new BoxGeometry(3, 3, 3); h.update(32);
    expect(batch.count).toBe(1); expect(h.sources[0]!.visible).toBe(true);
    expect(frustumAt(200).intersectsObject(batch)).toBe(true);
    h.update(600); expect(h.batches()).toHaveLength(0);
    h.controller.dispose(); h.sources[0]!.geometry.dispose();
  });

  it('submits only the visible prefix when most repeated furniture is on hidden floors', () => {
    const h = fixture(1000);
    h.parents.forEach((parent, i) => { parent.position.set(i % 10, i % 3, i % 7); parent.visible = i % 10 === 0; }); h.update();
    const batch = h.batches()[0]!;
    expect(batch.count).toBe(100);
    expect(batch.instanceMatrix.count).toBe(1000); // capacity is retained for later floor reveals
    for (let i = 0; i < 100; i++) expectMatrix(matrixAt(batch, i), h.sources[i * 10]!.matrixWorld);
    h.parents.forEach(parent => { parent.visible = true; }); h.update(16);
    expect(batch.count).toBe(1000);
    h.sources.forEach((source, i) => expectMatrix(matrixAt(batch, i), source.matrixWorld));
    h.controller.dispose();
  });

  it('chains the existing scene callback and restores only its own installed hook', () => {
    const h = fixture(); const before = vi.fn(); h.scene.onBeforeRender = before;
    const stop = installModelInstanceBatches(h.scene, () => 0);
    h.scene.updateMatrixWorld(true);
    h.scene.onBeforeRender(null!, h.scene, null!, null!, null!, null!);
    expect(before).toHaveBeenCalledOnce(); expect(h.batches()).toHaveLength(1);
    stop(); expect(h.scene.onBeforeRender).toBe(before); expect(h.batches()).toHaveLength(0);
    const stopAgain = installModelInstanceBatches(h.scene); const later = vi.fn(); h.scene.onBeforeRender = later;
    stopAgain(); expect(h.scene.onBeforeRender).toBe(later);
    h.controller.dispose();
  });
});
