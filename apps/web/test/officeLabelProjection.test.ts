import { describe, expect, it, vi } from 'vitest';
import { Group, OrthographicCamera, PerspectiveCamera } from 'three';
import { createOfficeLabelProjection } from '../src/office/scene/officeLabelProjection';

function label() {
  const style = { visibility: 'hidden', transform: '', zIndex: '' };
  const writes = vi.fn();
  const element = { style: new Proxy(style, {
    set(target, property, value) {
      writes(property, value);
      return Reflect.set(target, property, value);
    },
  }) } as unknown as HTMLDivElement;
  return { element, style, writes };
}

function expectPosition(transform: string, x: number, y: number) {
  const coordinates = /^translate3d\(([^,]+)px,([^,]+)px,0\)$/.exec(transform);
  expect(coordinates).not.toBeNull();
  expect(Number(coordinates?.[1])).toBeCloseTo(x);
  expect(Number(coordinates?.[2])).toBeCloseTo(y);
}

const range = [100, 0] as const;
const size = { width: 800, height: 800 };

describe('Office label projection', () => {
  it('tracks orthographic labels through moving ancestors and resizes, writing only changes', () => {
    const camera = new OrthographicCamera(-4, 4, 4, -4, 1, 101);
    camera.position.z = 10;
    const parent = new Group();
    const anchor = new Group();
    const unrelated = new Group();
    parent.add(anchor, unrelated);
    parent.position.set(2, -1, 0);
    anchor.position.set(1, 3, 0);
    const visitUnrelated = vi.spyOn(unrelated, 'updateWorldMatrix');
    const project = createOfficeLabelProjection();
    const { element, style, writes } = label();

    project(anchor, camera, size, range, element);
    expectPosition(style.transform, 700, 200);
    expect(style).toMatchObject({ visibility: 'visible', zIndex: '90' });

    writes.mockClear();
    project(anchor, camera, size, range, element);
    expect(writes).not.toHaveBeenCalled();
    project(anchor, camera, { width: 400, height: 600 }, range, element);
    expectPosition(style.transform, 350, 150);
    expect(writes.mock.calls.map(([property]) => property)).toEqual(['transform']);

    parent.position.x = 3;
    project(anchor, camera, size, range, element);
    expectPosition(style.transform, 800, 200);
    expect(visitUnrelated).not.toHaveBeenCalled();
  });

  it('projects a perspective camera with current parent transforms and updates depth when screen position is fixed', () => {
    const camera = new PerspectiveCamera(90, 2, 1, 101);
    const rig = new Group();
    rig.add(camera);
    rig.position.x = 4;
    camera.position.z = 10;
    const anchor = new Group();
    anchor.position.set(6, 1, 6);
    const project = createOfficeLabelProjection();
    const { element, style, writes } = label();
    const viewport = { width: 800, height: 400 };

    project(anchor, camera, viewport, range, element);
    expectPosition(style.transform, 500, 150);
    expect(style.zIndex).toBe('96');

    rig.position.x = 6;
    project(anchor, camera, viewport, range, element);
    expectPosition(style.transform, 400, 150);

    writes.mockClear();
    project(anchor, camera, viewport, [10, 0], element);
    expect(writes.mock.calls).toEqual([['zIndex', '10']]);
  });

  it('hides invalid viewports and invisible ancestry, then recovers without rewriting the unchanged position', () => {
    const camera = new OrthographicCamera(-4, 4, 4, -4, 1, 101);
    camera.position.z = 10;
    const grandparent = new Group();
    const parent = new Group();
    const anchor = new Group();
    grandparent.add(parent);
    parent.add(anchor);
    const project = createOfficeLabelProjection();
    const { element, style, writes } = label();

    for (const viewport of [{ width: 0, height: 1 }, { width: 1, height: -1 },
      { width: Infinity, height: 1 }, { width: 1, height: NaN }]) {
      project(anchor, camera, viewport, range, element);
    }
    expect(writes).not.toHaveBeenCalled();
    project(anchor, camera, size, range, element);
    expect(style.visibility).toBe('visible');

    writes.mockClear();
    grandparent.visible = false;
    project(anchor, camera, size, range, element);
    project(anchor, camera, size, range, element);
    expect(writes.mock.calls).toEqual([['visibility', 'hidden']]);

    grandparent.visible = true;
    anchor.visible = false;
    project(anchor, camera, size, range, element);
    expect(style.visibility).toBe('hidden');

    anchor.visible = true;
    project(anchor, camera, size, range, element);
    expect(writes.mock.calls).toEqual([['visibility', 'hidden'], ['visibility', 'visible']]);
  });

  it.each([
    new OrthographicCamera(-4, 4, 4, -4, 1, 101),
    new PerspectiveCamera(90, 1, 1, 101),
  ])('hides $type labels behind the camera when the projected position stays centered', camera => {
    const anchor = new Group();
    const project = createOfficeLabelProjection();
    const { element, style, writes } = label();
    camera.rotation.y = Math.PI / 2;
    anchor.position.x = -10;
    project(anchor, camera, size, range, element);
    expectPosition(style.transform, 400, 400);

    writes.mockClear();
    anchor.position.x = 10;
    project(anchor, camera, size, range, element);
    expect(writes.mock.calls).toEqual([['visibility', 'hidden']]);

    anchor.position.x = -10;
    project(anchor, camera, size, range, element);
    expect(writes.mock.calls).toEqual([['visibility', 'hidden'], ['visibility', 'visible']]);
  });

  it('initializes the replacement DOM label even when the scene stays still', () => {
    const camera = new OrthographicCamera(-4, 4, 4, -4, 1, 101);
    const anchor = new Group();
    anchor.position.z = -10;
    const project = createOfficeLabelProjection();
    const first = label();
    const replacement = label();

    project(anchor, camera, size, range, first.element);
    project(anchor, camera, size, range, replacement.element);
    expect(replacement.style).toEqual(first.style);
    expect(replacement.writes.mock.calls.map(([property]) => property)).toEqual(['transform', 'zIndex', 'visibility']);
  });
});
