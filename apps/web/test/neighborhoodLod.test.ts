import {
  BoxGeometry, Color, IcosahedronGeometry, InstancedMesh, Matrix4, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, Vector3,
} from 'three';
import { describe, expect, it } from 'vitest';
import {
  compactBody, compactWheel, createCanopyBillboard, createSkylineBox, mobilityRadius, NeighborhoodView, SkylineBlocks, SkylineCanopies,
} from '../src/office/scene/environment/neighborhoodLod';
import { createMobilityFallbackModels, createOverviewBody, createOverviewWheel, disposeMobilityLibrary } from '../src/office/scene/CampusMobilityModels';

function viewCamera() {
  const camera = new OrthographicCamera(-10, 10, 10, -10, .1, 200);
  camera.position.z = 30;
  return camera;
}

describe('neighborhood view-dependent batches', () => {
  it('keeps crossing vehicles visible, reuses the idle frustum, and restores vehicles after a pan', () => {
    const camera = viewCamera(), view = new NeighborhoodView();
    expect(view.visible(90, 0, 0, 1)).toBe(true);
    view.update(camera, 200, 1);
    expect(view.visible(11.99, 0, 0, 2)).toBe(true);
    expect(view.visible(12.01, 0, 0, 2)).toBe(false);
    expect(view.visible(0, 0, 35, 2)).toBe(false);
    view.update(camera, 200, 2);
    expect(view.revision).toBe(1);
    camera.position.x = 15;
    view.update(camera, 200, 3);
    expect(view.revision).toBe(2);
    expect(view.visible(12.01, 0, 0, 2)).toBe(true);
    expect(view.visible(0, 0, 0, 2)).toBe(false);
    expect(view.pixelsPerMetre).toBe(10);
    view.update(camera, 300, 4);
    expect(view.pixelsPerMetre).toBe(15);
    view.update(new PerspectiveCamera(), 300, 5);
    expect(view.pixelsPerMetre).toBe(Infinity);
  });

  it('clusters only subpixel body detail and retains the original paint and normals', () => {
    const box = new BoxGeometry(4, 1.8, 1.6, 48, 24, 32);
    const source = box.toNonIndexed();
    source.computeBoundingSphere();
    const colors = source.getAttribute('normal').clone();
    for (let i = 0; i < colors.count; i++) colors.setXYZ(i, .7, .72, .74);
    source.setAttribute('color', colors);
    const overview = createOverviewBody(source)!;
    expect(overview.getAttribute('position').count).toBeLessThan(source.getAttribute('position').count * .75);
    expect(overview.getAttribute('color').getX(0)).toBeCloseTo(.7);
    expect(overview.getAttribute('normal').getX(0)).toBe(1);
    expect(overview.boundingSphere!.radius).toBeCloseTo(source.boundingSphere!.radius, 1);
    expect(compactBody(17, false)).toBe(true);
    expect(compactBody(20, true)).toBe(true);
    expect(compactBody(22, true)).toBe(false);
    expect(compactBody(20, false)).toBe(false);
    overview.dispose(); source.dispose(); box.dispose();
  });

  it('retains tyre dimensions, axle and paint at tiny sizes with a stable zoom band', () => {
    const library = createMobilityFallbackModels(['mobility-sedan']);
    const vehicle = library.get('mobility-sedan')!, wheels = vehicle.wheels!;
    const overview = createOverviewWheel(wheels);
    try {
      overview.computeBoundingBox();
      expect(overview.boundingBox!.min.x).toBeCloseTo(wheels.geometry.boundingBox!.min.x);
      expect(overview.boundingBox!.max.x).toBeCloseTo(wheels.geometry.boundingBox!.max.x);
      expect(overview.boundingBox!.max.y).toBeCloseTo(wheels.radius);
      expect(overview.index!.count / 3).toBe(48);
      expect(overview.getAttribute('color').count).toBe(overview.getAttribute('position').count);
      expect(mobilityRadius(vehicle)).toBeGreaterThan(wheels.radius + Math.abs(wheels.hubs[0]!.z));
      expect(compactWheel(6.9, false)).toBe(true);
      expect(compactWheel(8, true)).toBe(true);
      expect(compactWheel(9, true)).toBe(false);
      expect(compactWheel(8, false)).toBe(false);
    } finally { overview.dispose(); disposeMobilityLibrary(library); }
  });

  it('uses exclusive, camera-facing canopy impostors and restores exact colours and transforms', () => {
    const camera = viewCamera(), material = new MeshBasicMaterial();
    const detail = new InstancedMesh(new IcosahedronGeometry(1, 1), material, 3);
    const flat = new InstancedMesh(createCanopyBillboard(), material, 3);
    const small = new Matrix4().makeScale(1, .9, 1);
    const large = new Matrix4().makeScale(2, 1.8, 2).setPosition(3, 0, 0);
    const batch = new SkylineCanopies({
      matrices: [small.clone().setPosition(80, 0, 0), small, large],
      colors: [new Color('red'), new Color('blue'), new Color('green')],
    }, detail.geometry);
    const update = (height: number, threshold = 24) => batch.update(camera, height, threshold, detail, flat);
    update(200);
    expect([flat.count, detail.count]).toEqual([1, 1]);
    const tint = new Color();
    flat.getColorAt(0, tint);
    expect(tint.getHexString()).toBe('0000ff');
    const version = flat.instanceMatrix.version;
    update(200);
    expect(flat.instanceMatrix.version).toBe(version);
    camera.position.set(12, 15, -16);
    camera.lookAt(0, 0, 0);
    update(260);
    expect(flat.count).toBe(1);
    const transform = new Matrix4();
    flat.getMatrixAt(0, transform);
    const facing = new Vector3().setFromMatrixColumn(transform, 2).normalize();
    expect(facing.dot(camera.getWorldDirection(new Vector3()))).toBeCloseTo(-1);
    update(290);
    expect([flat.visible, detail.count]).toEqual([false, 2]);
    detail.getMatrixAt(0, transform);
    expect(transform.elements[5]).toBeCloseTo(.9);
    detail.getColorAt(0, tint);
    expect(tint.getHexString()).toBe('0000ff');
    update(260);
    expect(flat.count).toBe(0);
    update(200, 0);
    expect(flat.count).toBe(0);
    camera.position.y += 400;
    update(200);
    expect([flat.visible, detail.visible]).toEqual([false, false]);
    camera.position.y -= 400;
    update(200);
    expect([flat.count, detail.count]).toEqual([1, 1]);
    flat.dispose(); detail.dispose(); flat.geometry.dispose(); detail.geometry.dispose(); material.dispose();
  });

  it('keeps the same three visible faces of rotated towers in every camera octant, including their window seeds', () => {
    const camera = viewCamera(), geometry = createSkylineBox(2), material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(geometry, material, 2);
    const block = new Matrix4().makeRotationY(.35).scale(new Vector3(2, 8, 4));
    const batch = new SkylineBlocks({
      matrices: [block.clone().setPosition(100, 0, 0), block],
      colors: [new Color('blue'), new Color('white')], seeds: [2, 53],
    });
    const shell = new Matrix4();
    for (const x of [-15, 15]) for (const y of [-15, 15]) for (const z of [-15, 15]) {
      camera.position.set(x, y, z);
      camera.lookAt(0, 0, 0);
      batch.update(camera, 200, true, mesh);
      expect(mesh.count).toBe(1);
      expect(geometry.getAttribute('aSeed').getX(0)).toBe(53);
      expect(geometry.drawRange.count).toBe(18);
      mesh.getMatrixAt(0, shell);
      expect(shell.determinant()).toBeCloseTo(block.determinant());
      for (let i = 0; i < 18; i += 6) {
        const normal = new Vector3().fromBufferAttribute(geometry.getAttribute('normal'), geometry.index!.getX(i));
        const face = normal.applyMatrix4(shell);
        expect(face.dot(camera.position)).toBeGreaterThan(0);
        expect([0, 1, 2].some(axis => {
          const original = new Vector3().setFromMatrixColumn(block, axis);
          return Math.min(face.distanceTo(original), face.distanceTo(original.negate())) < 1e-5;
        })).toBe(true);
      }
    }
    batch.update(camera, 200, false, mesh);
    expect(geometry.drawRange.count).toBe(36);
    camera.position.x += 100;
    batch.update(camera, 200, true, mesh);
    expect(geometry.getAttribute('aSeed').getX(0)).toBe(2);
    mesh.dispose(); geometry.dispose(); material.dispose();
  });
});
