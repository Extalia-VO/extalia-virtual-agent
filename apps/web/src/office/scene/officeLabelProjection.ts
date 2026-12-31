import { OrthographicCamera, PerspectiveCamera, Vector3, type Camera, type Object3D } from 'three';

function isAnchorVisible(anchor: Object3D) {
  for (let object: Object3D | null = anchor; object; object = object.parent) {
    if (!object.visible) return false;
  }
  return true;
}

function hide(style: CSSStyleDeclaration) {
  if (style.visibility !== 'hidden') style.visibility = 'hidden';
}

/** Track one DOM label using the screen position and distance ordering of Drei Html. */
export function createOfficeLabelProjection() {
  const point = new Vector3();
  let previousElement: HTMLDivElement | undefined;
  let previousX = NaN;
  let previousY = NaN;
  let previousZ: number | undefined = NaN;

  return (anchor: Object3D, camera: Camera, size: { width: number; height: number },
    range: readonly [number, number], element: HTMLDivElement) => {
    const { width, height } = size;
    const { style } = element;
    if (element !== previousElement) {
      previousElement = element;
      previousX = previousY = previousZ = NaN;
    }
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || !isAnchorVisible(anchor)) {
      hide(style);
      return;
    }

    // Frame callbacks run before the renderer refreshes transforms. Touch only
    // the relevant ancestry, including moving or reparented labels and cameras.
    anchor.updateWorldMatrix(true, false);
    camera.updateWorldMatrix(true, false);
    point.setFromMatrixPosition(anchor.matrixWorld);
    const matrix = camera.matrixWorld.elements;
    const dx = point.x - matrix[12]!;
    const dy = point.y - matrix[13]!;
    const dz = point.z - matrix[14]!;
    // The camera's positive Z axis points backward.
    if (dx * matrix[8]! + dy * matrix[9]! + dz * matrix[10]! > 0) {
      hide(style);
      return;
    }

    point.project(camera);
    const x = point.x * (width / 2) + width / 2;
    const y = -point.y * (height / 2) + height / 2;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      hide(style);
      return;
    }
    if (x !== previousX || y !== previousY) {
      style.transform = `translate3d(${x}px,${y}px,0)`;
      previousX = x;
      previousY = y;
    }

    let zIndex: number | undefined;
    if (camera instanceof PerspectiveCamera || camera instanceof OrthographicCamera) {
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const slope = (range[1] - range[0]) / (camera.far - camera.near);
      const depth = Math.round(slope * distance + (range[1] - slope * camera.far));
      if (Number.isFinite(depth)) zIndex = depth;
    }
    if (zIndex !== previousZ) {
      style.zIndex = zIndex === undefined ? '' : String(zIndex);
      previousZ = zIndex;
    }
    if (style.visibility !== 'visible') style.visibility = 'visible';
  };
}
