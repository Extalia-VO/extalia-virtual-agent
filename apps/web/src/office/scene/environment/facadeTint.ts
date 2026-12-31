import { Color, type MeshPhysicalMaterial } from 'three';

// A cool, smoked pane masks the simplified rooms. Preserve the actual night
// glow and avoid a separate transmission pass or a second layer of glass.
const SMOKED = new Color('#304c61');

export function nextFacadeTint(previous: number, light: boolean, fade: boolean, seconds: number): number {
  if (light) return 1;
  // Reveal the furnished rooms only after the renderer has restored them.
  // Use elapsed time even during a slow shader compile. Capping the delta
  // would unnecessarily obscure a close-up on a CPU-limited device.
  return fade ? Math.max(0, previous - Math.max(0, seconds) / 0.24) : 0;
}

export function tintFacadePane(pane: MeshPhysicalMaterial, color: Color, opacity: number, tint: number, night: number) {
  pane.color.copy(color);
  pane.opacity = opacity;
  if (tint <= 0 || opacity <= 0) return;
  pane.color.lerp(SMOKED, tint * 0.88);
  pane.opacity += Math.max(0, 0.86 - 0.14 * night - opacity) * tint;
}
