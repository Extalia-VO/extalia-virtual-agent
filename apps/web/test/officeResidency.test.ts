import type * as ReactTypes from "react";
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BoxGeometry, DirectionalLight, Frustum, Matrix4, Mesh, MeshStandardMaterial, OrthographicCamera,
  PCFShadowMap, Scene, Sphere, TorusGeometry, Vector3, VSMShadowMap, type WebGLRenderer,
} from 'three';
import { prepareShadowCamera, reachesReceiver, ShadowCoverage } from '../src/office/scene/environment/shadowCoverage';
import { distantChair, distantChairShape } from '../src/office/scene/interior/chairLod';
import { useResidentZone, ZONE_GRACE_MS } from '../src/office/scene/WorldZone';

const hook = vi.hoisted(() => ({ value: undefined as boolean | undefined, cancel: undefined as (() => void) | undefined }));
vi.mock('react', async original => ({
  ...await original<typeof ReactTypes>(),
  useState: (initial: boolean) => [hook.value ??= initial, (next: boolean) => { hook.value = next; }],
  useEffect: (cb: () => (() => void) | undefined) => { hook.cancel?.(); hook.cancel = cb(); },
}));

afterEach(() => { hook.cancel?.(); hook.value = undefined; vi.useRealTimers(); });

describe('render-only zone residency', () => {
  it('does not allocate cold zones, cancels pending eviction, and returns before paint', () => {
    vi.useFakeTimers();
    expect(useResidentZone(false)).toBe(false);
    expect(useResidentZone(true)).toBe(true);
    expect(useResidentZone(false)).toBe(true);
    vi.advanceTimersByTime(ZONE_GRACE_MS - 1);
    expect(useResidentZone(true)).toBe(true);
    vi.advanceTimersByTime(10);
    expect(hook.value).toBe(true);
    expect(useResidentZone(false)).toBe(true);
    vi.advanceTimersByTime(ZONE_GRACE_MS);
    expect(hook.value).toBe(false);
    expect(useResidentZone(true)).toBe(true);
  });
});

describe('directional shadow coverage', () => {
  it('retains an offscreen caster with a receiver inside the camera, grazing rays and soft edges', () => {
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4());
    const sphere = new Sphere(new Vector3(-4, 0, 0), .3);
    expect(reachesReceiver(frustum, sphere, new Vector3(1, 0, 0), 0)).toBe(true);
    expect(reachesReceiver(frustum, sphere, new Vector3(-1, 0, 0), 0)).toBe(false);
    expect(reachesReceiver(frustum, sphere, new Vector3(1, 1, 0).normalize(), 0)).toBe(false);
    sphere.center.x = 1.4;
    expect(reachesReceiver(frustum, sphere, new Vector3(0, 1, 0), .2)).toBe(true);
  });

  it('restores a full shadow map only once during a pan and never changes the main draw', () => {
    const scene = new Scene(), camera = new OrthographicCamera(-5,5,5,-5,.1,100);
    const sun = new DirectionalLight();
    const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
    mesh.position.set(15, 0, -12);
    mesh.castShadow = true;
    scene.add(sun, sun.target, mesh);
    scene.updateMatrixWorld();
    const shadow = { enabled: true, type: PCFShadowMap, needsUpdate: true, autoUpdate: false } as WebGLRenderer['shadowMap'];
    const coverage = new ShadowCoverage(), unregister = coverage.register(scene);
    coverage.casters.push(mesh);
    const prepare = () => {
      camera.updateMatrixWorld();
      prepareShadowCamera(scene, camera, { shadowMap: shadow } as WebGLRenderer);
    };
    prepare(); prepare();
    coverage.filter([sun, sun], camera, shadow);
    expect(mesh.castShadow).toBe(true);
    shadow.type = VSMShadowMap;
    coverage.filter([sun], camera, shadow);
    expect(mesh.castShadow).toBe(true);
    shadow.type = PCFShadowMap;
    coverage.filter([sun], camera, shadow);
    expect(mesh.castShadow).toBe(false);
    expect(mesh.visible).toBe(true);
    coverage.restore();
    expect(mesh.castShadow).toBe(true);
    shadow.needsUpdate = false;
    camera.position.x = 1; prepare();
    expect(shadow.needsUpdate).toBe(true);
    coverage.filter([sun], camera, shadow);
    expect(mesh.castShadow).toBe(true);
    shadow.needsUpdate = false;
    camera.position.x = 2; prepare();
    expect(shadow.needsUpdate).toBe(false);
    unregister();
    expect(scene.userData.officeShadowStats).toBeUndefined();
    mesh.geometry.dispose(); mesh.material.dispose();
  });
});

describe('distant chair geometry', () => {
  it('keeps colour seams and normals, shares the reduced geometry and disposes with its owner', () => {
    const source = new TorusGeometry(.2, .02, 24, 96).toNonIndexed();
    source.setAttribute('color', source.getAttribute('normal').clone());
    const count = source.getAttribute('position').count;
    const proxy = distantChair(source);
    expect(proxy.getAttribute('position').count).toBeLessThan(count);
    expect(proxy.getAttribute('position').count).toBe(proxy.getAttribute('color').count);
    expect(proxy.getAttribute('normal').count).toBe(proxy.getAttribute('color').count);
    expect(distantChair(source)).toBe(proxy);
    expect(source.getAttribute('position').count).toBe(count);
    const release = vi.spyOn(proxy, 'dispose');
    source.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('uses hysteresis and keeps the original close up', () => {
    expect(distantChairShape(20, false)).toBe(true);
    expect(distantChairShape(23, true)).toBe(true);
    expect(distantChairShape(23, false)).toBe(false);
    expect(distantChairShape(25, true)).toBe(false);
  });
});
