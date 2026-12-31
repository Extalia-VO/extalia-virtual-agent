import { describe, expect, it } from 'vitest';
import {
  BoxGeometry, Group, Mesh, MeshStandardMaterial, OrthographicCamera, PerspectiveCamera, Scene, VSMShadowMap,
  type Camera, type InstancedMesh, type WebGLRenderer,
} from 'three';
import { installModelInstanceBatches } from '../src/office/scene/ModelInstanceBatches';
import { hiddenOfficeEffects, mergedOccluderDraw, registerMergedOccluder } from '../src/office/scene/interiorVisibility';
import { modelBatchSourceVisibility } from '../src/office/scene/modelBatchSources';

function box(x: number, y: number, z: number, w = .5, h = .5, d = .5, name = '') {
  const mesh = new Mesh(new BoxGeometry(w, h, d), new MeshStandardMaterial());
  mesh.position.set(x, y, z);
  mesh.name = name;
  return mesh;
}

function setup(now = () => 16) {
  const scene = new Scene(), detail = new Group(), lower = new Group(), upper = new Group(), room = new Group();
  scene.add(detail);
  detail.userData.officeDetailedInteriors = true;
  lower.name = 'furnished-floor-1';
  upper.name = 'furnished-floor-2';
  room.name = 'office-room:test';
  detail.add(lower, upper);
  lower.add(room);
  const camera = new OrthographicCamera(-6, 6, 6, -6, .1, 100);
  camera.position.z = 20;
  const shadowMap = { enabled: true, autoUpdate: false, needsUpdate: false, type: VSMShadowMap };
  const renderer = { shadowMap, domElement: { height: 600 } } as unknown as WebGLRenderer;
  const stop = installModelInstanceBatches(scene, now);
  const start = (view: Camera = camera) => {
    scene.updateMatrixWorld(true);
    view.updateMatrixWorld(true);
    Reflect.apply(scene.onBeforeRender, scene, [renderer, scene, view]);
  };
  const end = () => Reflect.apply(scene.onAfterRender, scene, [renderer, scene, camera]);
  return { scene, room, lower, upper, detail, camera, start, end, stop, shadowMap };
}

describe('conservative interior colour-pass visibility', () => {
  it('hides only fully covered leaves, preserving gaps, roofless edges, glass and picking', () => {
    const h = setup(), hidden = box(-2, 0, 0), gap = box(0, 0, 0), glass = box(2, 0, 0);
    const wall = box(-2, 0, 2, 3, 3, .1, 'office-solid-wall'), pane = box(2, 0, 2, 3, 3, .1, 'office-solid-wall');
    pane.material.transparent = true;
    const edge = box(-.6, 0, 0), top = box(-2, 1.4, 0), front = box(-2, 0, 3);
    const pick = box(-2, 0, 0), overlay = box(-2, 0, 0);
    pick.userData.officePick = true;
    overlay.material.depthTest = false;
    h.room.add(wall, pane, hidden, gap, glass, edge, top, front, pick, overlay);
    h.start();
    expect(hidden.visible).toBe(false);
    expect([gap, glass, edge, top, front, pick, overlay, h.room].every(node => node.visible)).toBe(true);
    expect(h.scene.userData.officeVisibilityStats.maskedDraws).toBe(1);
    h.end();
    expect(hidden.visible).toBe(true);
    // Clipping the blocker with the near plane opens the view immediately.
    h.camera.near = 19;
    h.camera.updateProjectionMatrix();
    h.start();
    expect(hidden.visible).toBe(true);
    h.end();
    h.stop();
  });

  it('keeps the back corner visible at an oblique angle and rejects non-cardinal walls', () => {
    const h = setup();
    h.camera.position.set(20, 0, 20);
    h.camera.lookAt(0, 0, 0);
    const wall = box(0, 0, 2, 4, 4, .1, 'office-solid-wall');
    // At +45 degrees the centre of this long box projects to x=1 on
    // the wall, but its back corner projects past the right edge.
    const grazing = box(-1, 0, 0, .25, .25, 3), behind = box(-2, 0, 0);
    const rotated = box(0, 0, 3, 6, 4, .1, 'office-solid-wall');
    rotated.rotation.y = Math.PI / 4;
    h.room.add(wall, grazing, behind, rotated);
    h.start();
    expect(grazing.visible).toBe(true);
    expect(behind.visible).toBe(false);
    h.end();
    wall.visible = false;
    h.start();
    expect(behind.visible).toBe(true);
    h.end();
    h.stop();
  });

  it('rechecks the camera, blocker and moving props without waiting for a scan', () => {
    const h = setup(), wall = box(0, 0, 2, 3, 3, .1, 'office-solid-wall'), prop = box(0, 0, 0);
    h.room.add(wall, prop);
    const check = (expected: boolean, camera?: Camera) => {
      h.start(camera);
      expect(prop.visible).toBe(expected);
      h.end();
    };
    check(false);
    h.camera.position.x = 16;
    h.camera.lookAt(0, 0, 0);
    check(true);
    h.camera.position.x = 0;
    h.camera.lookAt(0, 0, 0);
    check(false);
    wall.position.x = 5;
    check(true);
    wall.position.x = 0;
    check(false);
    prop.position.x = 3;
    check(true);
    prop.position.x = 0;
    check(false);
    wall.material.opacity = .3;
    check(true);
    wall.material.opacity = 1;
    check(false);
    check(true, new PerspectiveCamera());
    check(false);
    h.room.remove(wall);
    check(true);
    h.stop();
  });

  it('uses individual slab draws and follows merged visibility, stairwells and floor switches', () => {
    const h = setup(), west = box(-2.5, 3, 0, 4, .2, 6, 'office-floor-slab');
    const east = box(2.5, 3, 0, 4, .2, 6, 'office-floor-slab');
    const merged = west.clone();
    merged.name = '';
    west.visible = false;
    west.updateMatrixWorld(); merged.updateMatrixWorld();
    registerMergedOccluder(west, merged, merged.matrixWorld);
    h.upper.add(west, east, merged);
    const rack = new Group(), prop = box(-2, 0, 0), gap = box(0, 0, 0), right = box(2, 0, 0);
    rack.name = 'server-rack';
    rack.add(prop);
    h.room.add(rack, gap, right);
    h.camera.position.set(0, 20, 0);
    h.camera.rotation.x = -Math.PI / 2;
    h.start();
    expect([prop.visible, gap.visible, right.visible]).toEqual([false, true, false]);
    expect(hiddenOfficeEffects.has(rack)).toBe(true);
    h.end();
    merged.visible = false;
    h.start();
    expect([prop.visible, gap.visible, right.visible]).toEqual([true, true, false]);
    expect(hiddenOfficeEffects.has(rack)).toBe(false);
    h.end();
    h.upper.visible = false;
    h.start();
    expect([prop.visible, gap.visible, right.visible]).toEqual([true, true, true]);
    h.end();
    h.stop();
  });

  it('disables dormant, detached or transformed merged wall draws without a camera change', () => {
    let now = 0;
    const h = setup(() => now), wall = box(0, 0, 2, 3, 3, .1, 'office-solid-wall'), prop = box(0, 0, 0);
    const merged = wall.clone();
    merged.name = '';
    wall.visible = false;
    h.room.add(wall, prop, merged);
    h.scene.updateMatrixWorld(true);
    registerMergedOccluder(wall, merged, merged.matrixWorld);
    const check = (expected: boolean) => {
      h.start();
      expect(prop.visible).toBe(expected);
      h.end();
    };
    check(false);
    merged.geometry.setDrawRange(0, 0);
    check(true);
    merged.geometry.setDrawRange(0, Infinity);
    check(false);
    h.room.remove(merged);
    check(true);
    h.room.add(merged);
    check(false);
    merged.position.x = 4;
    check(true);
    now = 2500; // The regular scan must not re-certify a moved draw.
    check(true);
    merged.position.x = 0;
    check(false);
    mergedOccluderDraw.delete(wall);
    check(true);
    h.stop();
  });

  it('reuses cached instance entries without keeping a stale rejection across pans', () => {
    const h = setup(), authored = new Group(), centre = box(0, 0, 0);
    authored.userData.interiorAuthored = true;
    const left = centre.clone(), right = centre.clone();
    left.position.x = -10;
    right.position.x = 10;
    authored.add(left, centre, right);
    h.room.add(authored);
    for (const x of [0, 10, -10, 0]) {
      h.camera.position.x = x;
      h.start();
      const batch = h.scene.getObjectByName('loaded-model-instance-batch') as InstancedMesh;
      expect(batch.count).toBe(1);
      expect(batch.instanceMatrix.array[12]).toBe(x);
      h.end();
    }
    h.stop();
  });

  it('compacts visible instance prefixes, restoring offscreen casters and VSM receivers on refresh', () => {
    const h = setup(), a = box(0, 0, 0);
    a.castShadow = true;
    const b = a.clone(), c = a.clone();
    b.position.x = 4;
    c.position.x = 20;
    const authored = new Group();
    authored.userData.interiorAuthored = true;
    authored.add(a, b, c);
    const receiver = box(0, 0, .5);
    receiver.receiveShadow = true;
    h.room.add(authored, receiver, box(0, 0, 2, 3, 3, .1, 'office-solid-wall'));
    h.start();
    const batch = h.scene.getObjectByName('loaded-model-instance-batch') as InstancedMesh;
    expect(batch.count).toBe(1);
    expect(batch.instanceMatrix.array[12]).toBe(4);
    expect(modelBatchSourceVisibility(a)).toBe(true);
    expect(receiver.visible).toBe(false);
    expect(h.scene.userData.officeVisibilityStats.skippedInstances).toBe(2);
    h.end();
    h.shadowMap.needsUpdate = true;
    h.start();
    expect(batch.count).toBe(3);
    expect(receiver.visible).toBe(true);
    // Three renders the shadow map before the colour draw.
    Reflect.apply(batch.onBeforeRender, batch, []);
    expect(batch.count).toBe(1);
    expect(batch.instanceMatrix.array[12]).toBe(4);
    h.end();
    h.shadowMap.needsUpdate = false;
    c.position.x = 3;
    h.start();
    expect(batch.count).toBe(2);
    h.stop();
    expect([a, b, c, receiver].every(node => node.visible)).toBe(true);
    expect(h.scene.userData.officeVisibilityStats).toBeUndefined();
  });

  it('rejects an entire offscreen room, retaining its roots and restoring on overview changes', () => {
    const h = setup(), prop = box(10, 0, 0);
    h.room.add(prop);
    h.start();
    expect(h.scene.userData.officeVisibilityStats.hiddenRooms).toBe(1);
    expect(h.room.visible).toBe(true);
    expect(prop.visible).toBe(false);
    h.end();
    h.detail.visible = false;
    h.start();
    expect(h.scene.userData.officeVisibilityStats.hiddenRooms).toBe(0);
    expect(prop.visible).toBe(true);
    h.end();
    h.stop();
  });
});
