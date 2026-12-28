import { describe, expect, it } from 'vitest';
import { landmark, loadMeshes, THREE } from './garmentTestAssets';

async function loadJacketMesh() {
  const meshes = await loadMeshes('wardrobe/female/outer/cloth-jacket.glb');
  expect(meshes).toHaveLength(1);
  return meshes[0]!;
}

describe('Blender-fitted cloth jacket', () => {
  it('exposes the neck and keeps the shoulders, waist and back close to the torso', async () => {
    const mesh = await loadJacketMesh();
    const pos = mesh.geometry.getAttribute('position');
    const si = mesh.geometry.getAttribute('skinIndex');
    const sw = mesh.geometry.getAttribute('skinWeight');
    const arms = mesh.skeleton.bones.map(b => /(?:UpperArm|LowerArm|Hand)$/.test(b.name));
    let collar = -Infinity, shoulder = -Infinity, upperBack = Infinity;
    let halfWidth = 0, front = -Infinity, back = Infinity;
    for (let i = 0; i < pos.count; i++) {
      const x = Math.abs(pos.getX(i)), y = pos.getY(i), z = pos.getZ(i);
      if (x < .07) collar = Math.max(collar, y);
      if (x > .13 && x < .20) shoulder = Math.max(shoulder, y);
      let armWeight = 0;
      for (let k = 0; k < 4; k++) {
        if (arms[si.getComponent(i, k)]) armWeight += sw.getComponent(i, k);
      }
      if (armWeight >= .5) continue;
      if (y >= 1.38 && y <= 1.54) upperBack = Math.min(upperBack, z);
      if (y >= 1.08 && y <= 1.24) {
        halfWidth = Math.max(halfWidth, x);
        front = Math.max(front, z);
        back = Math.min(back, z);
      }
    }
    expect(collar).toBeGreaterThan(landmark(mesh, 'neck').y);
    expect(collar).toBeLessThan(1.62);
    expect(shoulder).toBeGreaterThan(landmark(mesh, 'leftUpperArm').y);
    expect(shoulder).toBeLessThan(1.58);
    expect(halfWidth).toBeGreaterThan(.125);
    expect(halfWidth).toBeLessThan(.155);
    expect(front).toBeGreaterThan(.135);
    expect(front).toBeLessThan(.165);
    expect(back).toBeGreaterThan(-.125);
    expect(back).toBeLessThan(-.09);
    expect(upperBack).toBeGreaterThan(-.16);
    expect(upperBack).toBeLessThan(-.12);
  });

  it.each(['left', 'right'])('fits the %s forearm and keeps the cuff around the wrist', async side => {
    const mesh = await loadJacketMesh();
    const hand = landmark(mesh, side + 'Hand');
    const elbow = landmark(mesh, side + 'LowerArm');
    const mid = hand.clone().lerp(elbow, .5);
    const pos = mesh.geometry.getAttribute('position');
    const si = mesh.geometry.getAttribute('skinIndex');
    const sw = mesh.geometry.getAttribute('skinWeight');
    const arm = mesh.skeleton.bones.map(b => b.name === side + 'LowerArm' || b.name === side + 'Hand');
    const radii: number[] = [];
    let cuff = 0, hem = Infinity, outer = 0;
    for (let i = 0; i < pos.count; i++) {
      let weight = 0;
      for (let k = 0; k < 4; k++) if (arm[si.getComponent(i, k)]) weight += sw.getComponent(i, k);
      if (weight <= .5) continue;
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      if (Math.abs(y - mid.y) <= .03) radii.push(Math.hypot(x - mid.x, z - mid.z));
      if (y <= hand.y + .02) {
        cuff++;
        hem = Math.min(hem, y);
        outer = Math.max(outer, Math.hypot(x - hand.x, z - hand.z));
      }
    }
    expect(radii.length).toBeGreaterThan(25);
    const radius = radii.reduce((sum, r) => sum + r, 0) / radii.length;
    expect(radius).toBeGreaterThan(.03);
    expect(radius).toBeLessThan(.05);
    expect(cuff).toBeGreaterThan(50);
    expect(hem).toBeGreaterThan(hand.y - .03);
    expect(hem).toBeLessThan(hand.y);
    expect(outer).toBeLessThan(.06);
  });

  it('keeps the inward-facing lining behind both front panels above the hem', async () => {
    const { geometry } = await loadJacketMesh();
    // Test both face orientations in bind space. A back face in front produces a dark wedge.
    const jacket = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    const ray = new THREE.Raycaster();
    for (const side of [-1, 1]) {
      for (const x of [.04, .07, .10, .11]) {
        for (const y of [1.11, 1.12, 1.125]) {
          ray.set(new THREE.Vector3(side * x, y, 1), new THREE.Vector3(0, 0, -1));
          const hits = ray.intersectObject(jacket);
          expect(hits[0]?.face?.normal.z).toBeGreaterThan(0);
          expect(hits[1]?.face?.normal.z).toBeLessThan(0);
          expect(hits[1]!.distance - hits[0]!.distance).toBeGreaterThan(.005);
        }
      }
    }
  });
});
