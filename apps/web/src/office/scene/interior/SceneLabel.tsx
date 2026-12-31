import { OfficeLabel } from '../OfficeLabel';
import { cloneElement, isValidElement, type CSSProperties, type ReactNode, type ReactElement } from 'react';
import type { Point3 } from '../layout';
import { useInteriorText } from './FurnishedFloorContext';

/** Elements mapped out of a child list need a key; the list index keeps the output stable. */
function keyedAt(node: ReactNode, index: number): ReactNode {
  return isValidElement(node) && node.key === null ? cloneElement(node, { key: index }) : node;
}

function translateChildren(children: ReactNode, translate: (text: string) => string): ReactNode {
  if (typeof children === 'string') {
    const normalized = children.trim();
    const translated = translate(normalized);
    return translated === normalized ? children : translated;
  }
  if (Array.isArray(children)) return children.map((child, index) => keyedAt(translateChildren(child, translate), index));
  if (isValidElement(children)) {
    const element = children as ReactElement<{ children?: ReactNode }>;
    return cloneElement(element, undefined, translateChildren(element.props.children, translate));
  }
  return children;
}

/** World-space architectural labels use the app language catalog. */
export function SceneLabel({ children, position, center = false, style }: {
  children: ReactNode; position: Point3; center?: boolean; style?: CSSProperties;
}) {
  const translate = useInteriorText();
  return <OfficeLabel position={position} center={center} style={{ pointerEvents: 'none', ...style }} zIndexRange={[10, 0]}>
    {translateChildren(children, translate)}
  </OfficeLabel>;
}
