import { describe, expect, it } from 'vitest';
import { BoxGeometry, Color, DirectionalLight, Group, InstancedMesh, Matrix4, MeshStandardMaterial,
  OrthographicCamera, PCFShadowMap, Scene, type WebGLRenderer } from 'three';
import { trackFoliage } from '../src/office/scene/environment/foliageVisibility';
import { ShadowCoverage } from '../src/office/scene/environment/shadowCoverage';

describe('static greenery ranges', () => {
  it('keeps offscreen shadows, colours and transforms across crop, pan, hiding and eviction', () => {
    const scene = new Scene(), parent = new Group();
    const trees = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 3);
    trees.castShadow = true;
    [-15, 2, 15].forEach((x, i) => {
      trees.setMatrixAt(i, new Matrix4().makeTranslation(x, 0, -5));
      trees.setColorAt(i, new Color(i / 2, 0, 0));
    });
    parent.add(trees);
    const camera = new OrthographicCamera(-4, 4, 4, -4, .1, 100);
    const sun = new DirectionalLight();
    sun.position.set(-1, 0, 0);
    scene.add(parent, sun, sun.target);
    const coverage = new ShadowCoverage(), unregister = coverage.register(scene);
    const release = trackFoliage(scene, trees);
    const shadow = { enabled: true, type: PCFShadowMap, needsUpdate: true, autoUpdate: false } as WebGLRenderer['shadowMap'];
    const prepare = () => {
      scene.updateMatrixWorld();
      camera.updateMatrixWorld();
      coverage.prepare(camera, shadow);
    };
    prepare(); prepare();
    expect(trees.count).toBe(3);
    coverage.filter([sun], camera, shadow);
    expect(trees.count).toBe(2);
    coverage.restore();
    expect(trees.count).toBe(1);
    expect(trees.instanceMatrix.array[12]).toBe(2);
    expect(trees.instanceColor?.array[0]).toBe(.5);
    const version = trees.instanceMatrix.version;
    prepare(); coverage.restore();
    expect(trees.instanceMatrix.version).toBe(version);
    parent.visible = false;
    camera.position.x = 15;
    shadow.needsUpdate = false;
    prepare(); coverage.restore();
    expect(shadow.needsUpdate).toBe(true);
    parent.visible = true;
    prepare(); coverage.restore();
    expect(trees.instanceMatrix.array[12]).toBe(15);
    expect(trees.instanceColor?.array[0]).toBe(1);
    parent.position.x = 30;
    prepare(); coverage.restore();
    expect(trees.instanceMatrix.array[12]).toBe(-15);
    expect(trees.instanceColor?.array[0]).toBe(0);
    release?.(); unregister();
    expect(trees.count).toBe(3);
    trees.geometry.dispose(); trees.material.dispose(); trees.dispose();
  });
});
