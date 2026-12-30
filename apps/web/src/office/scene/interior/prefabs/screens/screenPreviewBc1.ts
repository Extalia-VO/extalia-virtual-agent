import { CompressedTexture, RGB_S3TC_DXT1_Format, SRGBColorSpace } from 'three';

// BC1 is only used for tiny, stationary, opaque screen previews on GPUs supporting sRGB S3TC.
// Keep the source canvas for context changes. Never encode a full-resolution or animating screen.
export const PREVIEW_WIDTH = 128;
export const PREVIEW_HEIGHT = 64;

const rgb565 = (pixels: Uint8ClampedArray, i: number) =>
  (pixels[i]! >> 3) << 11 | (pixels[i + 1]! >> 2) << 5 | (pixels[i + 2]! >> 3);

function encodeLevel(pixels: Uint8ClampedArray, width: number, height: number) {
  const data = new Uint8Array(Math.ceil(width / 4) * Math.ceil(height / 4) * 8);
  const bytes = new DataView(data.buffer);
  const block = new Int32Array(16);
  let offset = 0;
  for (let by = 0; by < height; by += 4) {
    for (let bx = 0; bx < width; bx += 4) {
      let lo = Infinity, hi = -Infinity, first = 0, last = 0;
      for (let i = 0; i < 16; i++) {
        // CompressedTexture cannot flipY on upload. Match CanvasTexture's UVs in the block itself.
        const y = Math.max(0, height - 1 - by - (i >> 2));
        const j = 4 * (y * width + Math.min(width - 1, bx + (i & 3)));
        block[i] = j;
        const value = 2 * pixels[j]! + 3 * pixels[j + 1]! + pixels[j + 2]!;
        if (value < lo) { lo = value; first = j; }
        if (value > hi) { hi = value; last = j; }
      }
      // Larger endpoint first selects the four-colour palette. A flat block uses only index 0.
      if (rgb565(pixels, first) < rgb565(pixels, last)) [first, last] = [last, first];
      const c0 = rgb565(pixels, first), c1 = rgb565(pixels, last);
      bytes.setUint16(offset, c0, true);
      bytes.setUint16(offset + 2, c1, true);
      if (c0 !== c1) {
        const r = pixels[last]! - pixels[first]!, g = pixels[last + 1]! - pixels[first + 1]!, b = pixels[last + 2]! - pixels[first + 2]!;
        const lengthSquared = r * r + g * g + b * b;
        let indices = 0;
        for (let i = 0; i < 16; i++) {
          const j = block[i]!;
          const t = ((pixels[j]! - pixels[first]!) * r + (pixels[j + 1]! - pixels[first + 1]!) * g
            + (pixels[j + 2]! - pixels[first + 2]!) * b) / lengthSquared;
          const index = t < 1 / 6 ? 0 : t < 1 / 2 ? 2 : t < 5 / 6 ? 3 : 1;
          indices |= index << (2 * i);
        }
        bytes.setUint32(offset + 4, indices, true);
      }
      offset += 8;
    }
  }
  return { data, width, height };
}

// Average light, not sRGB bytes, so the smallest mips don't darken when viewed from above.
const linear = Float32Array.from({ length: 256 }, (_, i) => {
  const x = i / 255;
  return x < 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
});
const srgb = Uint8ClampedArray.from({ length: 4097 }, (_, i) => {
  const x = i / 4096;
  return 255 * (x < 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055);
});

export function encodeScreenPreview({ data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>): CompressedTexture | null {
  // Every S3TC mip must have a multiple-of-four extent (or 1/2 at the tail).
  if (width !== PREVIEW_WIDTH || height !== PREVIEW_HEIGHT || data.length !== width * height * 4) return null;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return null;
  const mips = [encodeLevel(data, width, height)];
  let pixels = data, w = width, h = height;
  while (w > 1 || h > 1) {
    const nextW = Math.max(1, w / 2), nextH = Math.max(1, h / 2);
    const next = new Uint8ClampedArray(4 * nextW * nextH);
    const row = h > 1 ? 4 * w : 0;
    for (let y = 0; y < nextH; y++) {
      for (let x = 0; x < nextW; x++) {
        for (let c = 0; c < 3; c++) {
          const i = 8 * (y * w + x) + c;
          const sum = linear[pixels[i]!]! + linear[pixels[i + 4]!]! + linear[pixels[i + row]!]! + linear[pixels[i + row + 4]!]!;
          next[4 * (y * nextW + x) + c] = srgb[Math.round(1024 * sum)]!;
        }
      }
    }
    pixels = next; w = nextW; h = nextH;
    mips.push(encodeLevel(pixels, w, h));
  }
  const texture = new CompressedTexture(mips, width, height, RGB_S3TC_DXT1_Format);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}
