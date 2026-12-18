/**
 * cartoonFilter.js
 *
 * High-quality CPU-based cartoon / cel-shaded filter for video frames.
 *
 * Pipeline (O(W * H) with reusable typed-array buffers for zero per-frame GC):
 * 1. Separable 5-tap Gaussian-like smoothing ([1, 4, 6, 4, 1] / 16) to remove
 *    video compression noise and grass grain while preserving major shapes.
 * 2. Hue-preserving luminance cel-shading: quantizes luminance into soft
 *    cel bands rather than quantizing R/G/B independently, preventing muddy
 *    or neon color blotches on pitches and kits.
 * 3. Vibrancy boost around the cel-shaded luminance.
 * 4. 3x3 Sobel edge detection on smoothed luminance for crisp, anti-aliased
 *    comic/anime ink outlines.
 */

// Reusable buffers cached by pixel count to avoid per-frame allocations
let cachedSize = 0;
let tmpR = null;
let tmpG = null;
let tmpB = null;
let smR = null;
let smG = null;
let smB = null;
let smL = null;

function ensureBuffers(size) {
  if (cachedSize === size) return;
  cachedSize = size;
  tmpR = new Float32Array(size);
  tmpG = new Float32Array(size);
  tmpB = new Float32Array(size);
  smR = new Float32Array(size);
  smG = new Float32Array(size);
  smB = new Float32Array(size);
  smL = new Float32Array(size);
}

/**
 * Apply the cartoon filter to a frame's ImageData.
 * Writes output pixels directly into outData.
 *
 * @param {ImageData} srcData  Source pixels (from canvas/video)
 * @param {ImageData} outData  Target pixels to write into
 * @param {number} W           Canvas width
 * @param {number} H           Canvas height
 * @param {Object} settings    { detail: 'low'|'medium'|'high', vibrancy: 'normal'|'vibrant'|'intense', thickness: 'thin'|'medium'|'thick' }
 */
export function applyCartoonFilter(srcData, outData, W, H, settings = {}) {
  const src = srcData.data;
  const out = outData.data;
  const size = W * H;

  ensureBuffers(size);

  // 1. Map setting strings to numeric parameters
  let levels = 6;
  if (settings.detail === 'low') levels = 4;
  if (settings.detail === 'high') levels = 9;

  let saturation = 1.35;
  if (settings.vibrancy === 'normal') saturation = 1.05;
  if (settings.vibrancy === 'intense') saturation = 1.75;

  let edgeThreshold = 58;
  let edgeStrength = 0.022;
  if (settings.thickness === 'thin') {
    edgeThreshold = 75;
    edgeStrength = 0.018;
  } else if (settings.thickness === 'thick') {
    edgeThreshold = 42;
    edgeStrength = 0.030;
  }

  const outlineR = 18;
  const outlineG = 18;
  const outlineB = 24;

  // 2. Horizontal 5-tap separable blur: [1, 4, 6, 4, 1] / 16
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const x0 = x - 2 < 0 ? 0 : x - 2;
      const x1 = x - 1 < 0 ? 0 : x - 1;
      const x3 = x + 1 >= W ? W - 1 : x + 1;
      const x4 = x + 2 >= W ? W - 1 : x + 2;

      const i0 = (row + x0) * 4;
      const i1 = (row + x1) * 4;
      const i2 = (row + x) * 4;
      const i3 = (row + x3) * 4;
      const i4 = (row + x4) * 4;

      const idx = row + x;
      tmpR[idx] = (src[i0] + 4 * src[i1] + 6 * src[i2] + 4 * src[i3] + src[i4]) * 0.0625;
      tmpG[idx] = (src[i0 + 1] + 4 * src[i1 + 1] + 6 * src[i2 + 1] + 4 * src[i3 + 1] + src[i4 + 1]) * 0.0625;
      tmpB[idx] = (src[i0 + 2] + 4 * src[i1 + 2] + 6 * src[i2 + 2] + 4 * src[i3 + 2] + src[i4 + 2]) * 0.0625;
    }
  }

  // 3. Vertical 5-tap separable blur + smoothed luminance
  for (let y = 0; y < H; y++) {
    const y0 = y - 2 < 0 ? 0 : y - 2;
    const y1 = y - 1 < 0 ? 0 : y - 1;
    const y3 = y + 1 >= H ? H - 1 : y + 1;
    const y4 = y + 2 >= H ? H - 1 : y + 2;

    const r0 = y0 * W;
    const r1 = y1 * W;
    const r2 = y * W;
    const r3 = y3 * W;
    const r4 = y4 * W;

    for (let x = 0; x < W; x++) {
      const idx = r2 + x;
      const r = (tmpR[r0 + x] + 4 * tmpR[r1 + x] + 6 * tmpR[idx] + 4 * tmpR[r3 + x] + tmpR[r4 + x]) * 0.0625;
      const g = (tmpG[r0 + x] + 4 * tmpG[r1 + x] + 6 * tmpG[idx] + 4 * tmpG[r3 + x] + tmpG[r4 + x]) * 0.0625;
      const b = (tmpB[r0 + x] + 4 * tmpB[r1 + x] + 6 * tmpB[idx] + 4 * tmpB[r3 + x] + tmpB[r4 + x]) * 0.0625;

      smR[idx] = r;
      smG[idx] = g;
      smB[idx] = b;
      smL[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }

  // 4. Hue-preserving cel-shading + 3x3 Sobel ink outlines
  const step = 255 / levels;

  for (let y = 0; y < H; y++) {
    const ym1 = y > 0 ? y - 1 : 0;
    const yp1 = y < H - 1 ? y + 1 : H - 1;
    const rowM1 = ym1 * W;
    const row0 = y * W;
    const rowP1 = yp1 * W;

    for (let x = 0; x < W; x++) {
      const xm1 = x > 0 ? x - 1 : 0;
      const xp1 = x < W - 1 ? x + 1 : W - 1;

      const idx = row0 + x;
      const l = smL[idx];

      // Soft cel-shading on luminance (75% quantized band + 25% smooth luminance)
      const band = Math.floor(l / step);
      const qL = (band + 0.5) * step;
      const celL = qL * 0.75 + l * 0.25;

      // Scale smoothed RGB to match cel-shaded luminance while preserving hue
      const scale = l > 1 ? celL / l : 1;
      let cr = smR[idx] * scale;
      let cg = smG[idx] * scale;
      let cb = smB[idx] * scale;

      // Apply vibrancy boost around celL
      cr = celL + saturation * (cr - celL);
      cg = celL + saturation * (cg - celL);
      cb = celL + saturation * (cb - celL);

      // 3x3 Sobel gradient on smoothed luminance
      const tl = smL[rowM1 + xm1];
      const tc = smL[rowM1 + x];
      const tr = smL[rowM1 + xp1];
      const ml = smL[row0 + xm1];
      const mr = smL[row0 + xp1];
      const bl = smL[rowP1 + xm1];
      const bc = smL[rowP1 + x];
      const br = smL[rowP1 + xp1];

      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const grad = Math.abs(gx) + Math.abs(gy);

      if (grad > edgeThreshold) {
        let factor = (grad - edgeThreshold) * edgeStrength;
        if (factor > 1) factor = 1;
        const inv = 1 - factor;
        cr = cr * inv + outlineR * factor;
        cg = cg * inv + outlineG * factor;
        cb = cb * inv + outlineB * factor;
      }

      const outIdx = idx * 4;
      out[outIdx]     = cr < 0 ? 0 : (cr > 255 ? 255 : cr);
      out[outIdx + 1] = cg < 0 ? 0 : (cg > 255 ? 255 : cg);
      out[outIdx + 2] = cb < 0 ? 0 : (cb > 255 ? 255 : cb);
      out[outIdx + 3] = 255;
    }
  }
}
