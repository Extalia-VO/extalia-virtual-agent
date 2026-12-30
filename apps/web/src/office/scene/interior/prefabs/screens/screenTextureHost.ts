import { CanvasTexture, CompressedTexture, SRGBColorSpace, type Object3D, type WebGLRenderer } from 'three';
import { officeInteriorText, type Language } from '../../../../../i18n';
import { ScreenTextureCache, type TextureConsumer, type TextureHost } from './screenTextureCache';
import { DESIGN_WIDTH, type SurfaceSpec } from './screenContent';
import { paintScreen } from './screenPainters';
import { measureScreenPixels } from './screenPhotometry';
import { encodeScreenPreview, PREVIEW_HEIGHT, PREVIEW_WIDTH } from './screenPreviewBc1';
import { projectedPanelHeight } from './screenView';

const RELEASE_MS = 1800;
const PROBE_MS = 150;
let nextProbe = 0, promotions = 0, demotions = 0;

/** A canvas plus its GPU texture and the photometry of what is currently painted on it. */
export interface ScreenSurface {
  canvas: HTMLCanvasElement;
  texture: CanvasTexture | CompressedTexture;
  /** Average linear luminance (0..1) and peak-normalised colour of the current frame. */
  luminance: number;
  color: readonly [number, number, number];
  version: number;
  releaseAt: number;
  compressAt: number;
}

export interface ScreenConsumer extends TextureConsumer<ScreenSurface> {
  group: Object3D;
  height: number;
}

let sampler: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null = null;
function sampleContext() {
  if (sampler) return sampler;
  const canvas = document.createElement('canvas');
  canvas.width = 16; canvas.height = 9;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  sampler = { canvas, ctx };
  return sampler;
}

function screenMap(canvas: HTMLCanvasElement) {
  // Three's linear mip filtering keeps tiny panels stable when the camera moves.
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function replaceMap(surface: ScreenSurface, texture: ScreenSurface['texture']) {
  surface.texture.dispose();
  surface.texture = texture;
}

const host: TextureHost<ScreenSurface, SurfaceSpec> = {
  create() {
    const canvas = document.createElement('canvas');
    // Power-of-two first paint for a complete BC1 mip chain. The design-space transform
    // below preserves the authored aspect when this texture is mapped onto the panel.
    canvas.width = PREVIEW_WIDTH; canvas.height = PREVIEW_HEIGHT;
    nextProbe = 0;
    // A CPU-backed 2D canvas: every paint is sampled for photometry (drawImage + getImageData below), and
    // reading back a GPU-accelerated canvas stalled the WebGL frame on each repaint.
    canvas.getContext('2d', { willReadFrequently: true });
    return { canvas, texture: screenMap(canvas), luminance: 0, color: [0, 0, 0], version: 0, releaseAt: 0, compressAt: 0 };
  },
  paint(surface, spec, now, frame) {
    const ctx = surface.canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(surface.canvas.width / DESIGN_WIDTH, 0, 0, surface.canvas.height / spec.designHeight, 0, 0);
    paintScreen(ctx, spec, frame, Date.now(), text => officeInteriorText(spec.language as Language, text));
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Live content can wake before the next residency probe. Never upload stale compressed bytes.
    if (surface.texture instanceof CompressedTexture) replaceMap(surface, screenMap(surface.canvas));
    surface.compressAt = now + RELEASE_MS;
    surface.texture.needsUpdate = true;
    const probe = sampleContext();
    if (probe) {
      probe.ctx.drawImage(surface.canvas, 0, 0, 16, 9);
      const measured = measureScreenPixels(probe.ctx.getImageData(0, 0, 16, 9).data);
      surface.luminance = measured.luminance; surface.color = measured.color;
    }
    surface.version++;
  },
  dispose(surface) { surface.texture.dispose(); },
};

/** One cache for the whole scene: screens with the same content share a surface. */
export const screenTextures = new ScreenTextureCache<ScreenSurface, SurfaceSpec, ScreenConsumer>(host, { budgetPerTick: 8, minIntervalMs: 500, graceMs: 8000 });

/** Size for the largest visible copy of a picture, including device pixels and a zoom guard band. */
function targetWidth(spec: SurfaceSpec, current: number, consumers: ReadonlySet<ScreenConsumer>, dpr: number) {
  const aspect = DESIGN_WIDTH / spec.designHeight;
  let width = 0;
  for (const consumer of consumers) {
    width = Math.max(width, projectedPanelHeight(consumer.group, consumer.height, 1.3) * dpr * aspect);
    if (width >= (current === spec.pixelWidth ? 64 : 84)) return spec.pixelWidth;
  }
  // Promote before text can blur and use a lower release threshold to avoid jitter.
  if (width >= (current > PREVIEW_WIDTH ? 24 : 32)) return 256;
  return PREVIEW_WIDTH;
}

/** At most two uploads and one BC1 encode per frame. Drain bursts before sleeping between probes. */
export function streamScreenTextures(gl: WebGLRenderer, now = performance.now()) {
  if (now < nextProbe) return;
  const dpr = gl.getPixelRatio();
  const bc1 = gl.extensions.has('WEBGL_compressed_texture_s3tc_srgb');
  let encoded = false;
  const changes = screenTextures.stream((surface, spec, consumers) => {
    const { canvas, texture } = surface;
    const width = targetWidth(spec, canvas.width, consumers, dpr);
    if (width >= canvas.width) surface.releaseAt = now + RELEASE_MS;
    if (width > canvas.width || (width < canvas.width && now >= surface.releaseAt)) {
      if (width > canvas.width) promotions++;
      else demotions++;
      surface.releaseAt = now + RELEASE_MS;
      canvas.width = width;
      canvas.height = width === PREVIEW_WIDTH ? PREVIEW_HEIGHT : Math.round(width * spec.pixelHeight / spec.pixelWidth);
      replaceMap(surface, screenMap(canvas));
      return 'repaint';
    }
    if (texture instanceof CompressedTexture) {
      if (bc1) return;
      replaceMap(surface, screenMap(canvas));
      return 'rebind';
    }
    if (!bc1 || encoded || canvas.width !== PREVIEW_WIDTH || now < surface.compressAt) return;
    // Only frozen, tiny previews. Skip repeated attempts for transparent or unavailable pixels.
    surface.compressAt = Infinity;
    encoded = true;
    const image = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
    const preview = image && encodeScreenPreview(image);
    if (!preview) return;
    replaceMap(surface, preview);
    return 'rebind';
  }, now);
  // Drain resize bursts immediately. Compression alone never triggers another full camera scan.
  nextProbe = changes >= 2 ? now : now + PROBE_MS;
}

function rgbaBytes(w: number, h: number) {
  let bytes = 0;
  while (true) {
    bytes += 4 * w * h;
    if (w === 1 && h === 1) return bytes;
    w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
  }
}

/** Texture payload estimates, including mips. Excludes driver overhead and CPU canvas storage. */
export function screenResidencyStats() {
  let fullBytes = 0, residentBytes = 0, compressed = 0, previews = 0;
  screenTextures.forEachSurface(({ canvas, texture }, spec) => {
    fullBytes += rgbaBytes(spec.pixelWidth, spec.pixelHeight);
    if (canvas.width === PREVIEW_WIDTH) previews++;
    if (texture instanceof CompressedTexture) {
      compressed++;
      for (const level of texture.mipmaps) residentBytes += level.data.byteLength;
    } else residentBytes += rgbaBytes(canvas.width, canvas.height);
  });
  return { fullBytes, residentBytes, previews, compressed, promotions, demotions };
}
