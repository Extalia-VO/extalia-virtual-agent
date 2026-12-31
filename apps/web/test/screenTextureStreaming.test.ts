import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasTexture, CompressedTexture, Group, OrthographicCamera, RGB_S3TC_DXT1_Format, SRGBColorSpace, type WebGLRenderer } from 'three';
import { buildSurfaceSpec, resolveScreenContent, surfaceGeometry } from '../src/office/scene/interior/prefabs/screens/screenContent';
import { encodeScreenPreview } from '../src/office/scene/interior/prefabs/screens/screenPreviewBc1';
import { screenResidencyStats, screenTextures, streamScreenTextures, type ScreenConsumer } from '../src/office/scene/interior/prefabs/screens/screenTextureHost';
import { setScreenView } from '../src/office/scene/interior/prefabs/screens/screenView';

vi.mock('../src/office/scene/interior/prefabs/screens/screenPainters', () => ({ paintScreen: vi.fn() }));

const pixels = (width = 128, height = 64) => ({
  width, height, data: new Uint8ClampedArray(width * height * 4).fill(255),
});

describe('opaque BC1 previews', () => {
  it('packs all levels, preserves sRGB and matches the CanvasTexture Y orientation', () => {
    const image = pixels();
    for (let i = 0; i < image.data.length; i += 4) {
      image.data.set(i < image.data.length / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], i);
    }
    const texture = encodeScreenPreview(image)!;
    expect(texture).toMatchObject({ format: RGB_S3TC_DXT1_Format, colorSpace: SRGBColorSpace, generateMipmaps: false, flipY: false });
    expect(texture.mipmaps.map(m => m.data.byteLength)).toEqual([4096, 1024, 256, 64, 16, 8, 8, 8]);
    const first = texture.mipmaps[0]!.data;
    expect([...first.slice(0, 4)]).toEqual([31, 0, 31, 0]); // Bottom left, blue
    expect([...first.slice(-8, -4)]).toEqual([0, 248, 0, 248]); // Top right, red
    expect(texture.mipmaps.at(-1)).toMatchObject({ width: 1, height: 1 });
  });

  it('skips alpha content and incompatible extents', () => {
    const image = pixels();
    image.data[3] = 254;
    expect(encodeScreenPreview(image)).toBeNull();
    expect(encodeScreenPreview(pixels(512, 288))).toBeNull();
  });
});

let start = 0;
const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
const renderer = (compression = true, dpr = 1) => ({
  extensions: { has: (name: string) => compression && name === 'WEBGL_compressed_texture_s3tc_srgb' },
  getPixelRatio: () => dpr,
}) as unknown as WebGLRenderer;
const monitor = (phase = 0) => buildSurfaceSpec(
  resolveScreenContent({ device: 'monitor', lightsOn: true, night: false }),
  surfaceGeometry(0.72, 0.4), { language: 'en', phase },
);
const consumer = (height = 1): ScreenConsumer => ({ height, group: new Group(), isVisible: () => true, onPaint: vi.fn() });

describe('screen texture residency', () => {
  beforeEach(() => {
    start += 10_000;
    const ctx = { setTransform: vi.fn(), drawImage: vi.fn(), getImageData: (x: number, y: number, w: number, h: number) => pixels(w, h) };
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => ctx }) });
    camera.position.z = 10;
    camera.updateMatrixWorld();
    setScreenView(camera, 100);
  });
  afterEach(() => { screenTextures.clear(); vi.unstubAllGlobals(); });

  it('uses the largest visible copy, releases previous maps and holds full quality through short occlusions', () => {
    const spec = monitor(), near = consumer(2), far = consumer(0.1);
    const surface = screenTextures.obtain(spec, start);
    const dispose = vi.spyOn(surface.texture, 'dispose');
    screenTextures.retain(spec.key, far, start);
    screenTextures.retain(spec.key, near, start);
    expect(surface.canvas.width).toBe(128);
    setScreenView(camera, 1000);
    streamScreenTextures(renderer(), start);
    expect(surface.canvas).toMatchObject({ width: spec.pixelWidth, height: spec.pixelHeight });
    expect(surface.texture).toBeInstanceOf(CanvasTexture);
    expect(dispose).toHaveBeenCalledOnce();
    expect(near.onPaint).toHaveBeenCalledTimes(2);
    expect(far.onPaint).toHaveBeenCalledTimes(2);
    const full = surface.texture;
    near.group.visible = false;
    streamScreenTextures(renderer(), start + 800);
    expect(surface.texture).toBe(full);
    streamScreenTextures(renderer(), start + 2000);
    expect(surface.canvas.width).toBe(128);
    expect(far.onPaint).toHaveBeenCalledTimes(3);
    const stats = screenResidencyStats();
    expect(stats.residentBytes).toBeLessThan(stats.fullBytes / 10);
  });

  it('honours device pixel ratio, limits changes per frame and drains pending upgrades', () => {
    const surfaces = [0, 1, 2].map(phase => {
      const spec = monitor(phase);
      const surface = screenTextures.obtain(spec, start);
      screenTextures.retain(spec.key, consumer(2), start);
      return surface;
    });
    streamScreenTextures(renderer(false, 2), start);
    expect(surfaces.map(s => s.canvas.width)).toEqual([256, 256, 128]);
    streamScreenTextures(renderer(false, 2), start + 16);
    expect(surfaces.map(s => s.canvas.width)).toEqual([256, 256, 256]);
    expect(surfaces.every(s => s.version === 2)).toBe(true);
  });

  it('keeps a close wall board at its full authored resolution and original aspect ratio', () => {
    const spec = buildSurfaceSpec(
      resolveScreenContent({ device: 'wall', variant: 'monitoring', lightsOn: true, night: false }),
      surfaceGeometry(2.8, 1.55), { language: 'en', phase: 0 },
    );
    const surface = screenTextures.obtain(spec, start);
    screenTextures.retain(spec.key, consumer(1.55), start);
    setScreenView(camera, 1000);
    streamScreenTextures(renderer(), start);
    const full = surface.texture;
    expect(full).toBeInstanceOf(CanvasTexture);
    expect(full.image).toMatchObject({ width: 1024, height: spec.pixelHeight });
    streamScreenTextures(renderer(), start + 3000);
    expect(surface.texture).toBe(full);
    const { residentBytes, fullBytes } = screenResidencyStats();
    expect(residentBytes).toBe(fullBytes);
  });

  it('compresses quiet tiny surfaces only when supported, and restores the canvas immediately on live updates', () => {
    const spec = monitor(), screen = consumer();
    const surface = screenTextures.obtain(spec, start);
    screenTextures.retain(spec.key, screen, start);
    streamScreenTextures(renderer(false), start + 2000);
    expect(surface.texture).toBeInstanceOf(CanvasTexture);
    streamScreenTextures(renderer(), start + 2300);
    expect(surface.texture).toBeInstanceOf(CompressedTexture);
    expect(screenResidencyStats()).toMatchObject({ compressed: 1, residentBytes: 5480 });
    const dispose = vi.spyOn(surface.texture, 'dispose');
    screenTextures.tick(start + 2310);
    expect(dispose).toHaveBeenCalledOnce();
    expect(surface.texture).toBeInstanceOf(CanvasTexture);
    expect(screen.onPaint).toHaveBeenCalledTimes(3);
    streamScreenTextures(renderer(), start + 3000);
    expect(surface.texture).toBeInstanceOf(CanvasTexture);
  });
});
