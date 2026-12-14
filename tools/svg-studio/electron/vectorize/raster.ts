/**
 * raster.ts — pixel work before tracing: decode, background removal (border flood
 * fill), despeckle, mirrored frame corners, frame window, luminance + Otsu.
 * Pure functions over RGBA buffers (no Electron) so they run in the trace worker
 * and in plain-node tests.
 */
import sharp from 'sharp';

export interface Rgba {
  /** RGBA, 4 bytes per pixel, row-major. */
  data: Uint8Array;
  width: number;
  height: number;
}

/** Decode any image sharp reads into RGBA with the long side capped at `maxSize` (never enlarged). */
export async function decodeRgba(input: string | Buffer, maxSize: number): Promise<Rgba> {
  const { data, info } = await sharp(input)
    .rotate()
    .ensureAlpha()
    .resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

export function cloneRgba(img: Rgba): Rgba {
  return { data: new Uint8Array(img.data), width: img.width, height: img.height };
}

/** RGBA → PNG data URL, long side ≤ `max`. */
export async function rgbaToDataUrl(img: Rgba, max = 1024): Promise<string> {
  const png = await sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length), { raw: { width: img.width, height: img.height, channels: 4 } })
    .resize({ width: max, height: max, fit: 'inside', withoutEnlargement: true })
    .png({ compressionLevel: 6 })
    .toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

/** Distance between two RGB colours (max of per-channel differences, weighted a little toward luminance). */
function dist(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = Math.abs(r1 - r2); const dg = Math.abs(g1 - g2); const db = Math.abs(b1 - b2);
  return Math.max(dr, dg, db) * 0.6 + (dr + dg + db) / 3 * 0.4;
}

/**
 * Background colour from the border: the most common 4-bit-per-channel bucket of the
 * opaque border pixels, averaged. Returns null when the border is mostly transparent
 * already (the image has its own alpha) or has no dominant colour.
 */
export function estimateBackground(img: Rgba): [number, number, number] | null {
  const { data, width: w, height: h } = img;
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  let total = 0; let transparent = 0;
  const visit = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    total++;
    if (data[i + 3] < 128) { transparent++; return; }
    const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
    let b = buckets.get(key);
    if (!b) { b = { n: 0, r: 0, g: 0, b: 0 }; buckets.set(key, b); }
    b.n++; b.r += data[i]; b.g += data[i + 1]; b.b += data[i + 2];
  };
  const step = Math.max(1, Math.floor(Math.max(w, h) / 512));
  for (let x = 0; x < w; x += step) { visit(x, 0); visit(x, h - 1); }
  for (let y = 0; y < h; y += step) { visit(0, y); visit(w - 1, y); }
  if (transparent > total * 0.5) return null;
  let best: { n: number; r: number; g: number; b: number } | null = null;
  // Merge each bucket with its neighbours' counts (noise straddles bucket edges).
  for (const b of buckets.values()) if (!best || b.n > best.n) best = b;
  if (!best || best.n < (total - transparent) * 0.2) return null;
  return [best.r / best.n, best.g / best.n, best.b / best.n];
}

/**
 * Background removal ('auto'): flood-fill from every border pixel through pixels close
 * to the estimated background colour and make them transparent; the 1-px fringe next
 * to the cleared area gets a soft alpha (anti-aliased edge). Then despeckle.
 * Returns a new image; images that already have a transparent border are only despeckled.
 */
export function removeBackgroundAuto(src: Rgba, opts: { tolerance?: number; soft?: number; holes?: boolean } = {}): Rgba {
  const img = cloneRgba(src);
  const { data, width: w, height: h } = img;
  const bg = estimateBackground(img);
  if (bg) {
    const tol = opts.tolerance ?? 42;
    const soft = opts.soft ?? 110;
    const n = w * h;
    const state = new Uint8Array(n); // 0 = unvisited, 1 = background, 2 = queued/visited non-bg
    const queue = new Int32Array(n);
    let qh = 0; let qt = 0;
    const near = (p: number) => {
      const i = p * 4;
      if (data[i + 3] < 16) return true;
      return dist(data[i], data[i + 1], data[i + 2], bg[0], bg[1], bg[2]) <= tol;
    };
    const seed = (p: number) => { if (!state[p] && near(p)) { state[p] = 1; queue[qt++] = p; } };
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % w; const y = (p - x) / w;
      if (x > 0) seed(p - 1);
      if (x < w - 1) seed(p + 1);
      if (y > 0) seed(p - w);
      if (y < h - 1) seed(p + w);
    }
    // Enclosed background (gaps between strings, inside rings): regions of the background
    // colour (tighter tolerance) that the border flood could not reach, when big enough.
    if (opts.holes !== false) {
      const tight = tol * 0.6;
      const minHole = Math.max(64, Math.round(n * 0.0004));
      const comp: number[] = [];
      for (let s0 = 0; s0 < n; s0++) {
        if (state[s0]) continue;
        const i0 = s0 * 4;
        if (dist(data[i0], data[i0 + 1], data[i0 + 2], bg[0], bg[1], bg[2]) > tight) continue;
        comp.length = 0; qh = 0; qt = 0; queue[qt++] = s0; state[s0] = 3;
        while (qh < qt) {
          const p = queue[qh++]; comp.push(p);
          const x = p % w; const y = (p - x) / w;
          const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
          for (const q of nb) {
            if (q < 0 || state[q]) continue;
            const qi = q * 4;
            if (dist(data[qi], data[qi + 1], data[qi + 2], bg[0], bg[1], bg[2]) <= tight) { state[q] = 3; queue[qt++] = q; }
          }
        }
        if (comp.length >= minHole) for (const p of comp) state[p] = 1;
      }
    }
    // Clear + soft fringe.
    for (let p = 0; p < n; p++) {
      if (state[p] === 1) { data[p * 4 + 3] = 0; continue; }
      const x = p % w; const y = (p - x) / w;
      const touches = (x > 0 && state[p - 1] === 1) || (x < w - 1 && state[p + 1] === 1) || (y > 0 && state[p - w] === 1) || (y < h - 1 && state[p + w] === 1);
      if (!touches) continue;
      const i = p * 4;
      const d = dist(data[i], data[i + 1], data[i + 2], bg[0], bg[1], bg[2]);
      if (d < soft) data[i + 3] = Math.min(data[i + 3], Math.round(255 * Math.max(0.15, (d - tol) / (soft - tol))));
    }
  }
  despeckle(img, Math.max(6, Math.round(w * h * 0.00002)));
  return img;
}

/** Drop opaque islands (alpha ≥ 128) smaller than `minArea` pixels. In place. */
export function despeckle(img: Rgba, minArea: number): void {
  const { data, width: w, height: h } = img;
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const comp: number[] = [];
  for (let s = 0; s < n; s++) {
    if (seen[s] || data[s * 4 + 3] < 128) continue;
    let sp = 0; stack[sp++] = s; seen[s] = 1; comp.length = 0;
    while (sp) {
      const p = stack[--sp];
      if (comp.length <= minArea) comp.push(p);
      const x = p % w; const y = (p - x) / w;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) if (q >= 0 && !seen[q] && data[q * 4 + 3] >= 128) { seen[q] = 1; stack[sp++] = q; }
    }
    if (comp.length < minArea) for (const p of comp) data[p * 4 + 3] = 0;
  }
}

/** Frames: rebuild the image from its top-left quarter mirrored into all four quarters. In place. */
export function mirrorQuarters(img: Rgba): void {
  const { data, width: w, height: h } = img;
  const hw = Math.ceil(w / 2); const hh = Math.ceil(h / 2);
  for (let y = 0; y < h; y++) {
    const sy = y < hh ? y : h - 1 - y;
    for (let x = 0; x < w; x++) {
      if (x < hw && y < hh) continue;
      const sx = x < hw ? x : w - 1 - x;
      const si = (sy * w + sx) * 4; const di = (y * w + x) * 4;
      data[di] = data[si]; data[di + 1] = data[si + 1]; data[di + 2] = data[si + 2]; data[di + 3] = data[si + 3];
    }
  }
}

/** Frames: make the centred `fraction` × `fraction` window fully transparent. In place. */
export function clearWindow(img: Rgba, fraction: number): void {
  if (!(fraction > 0)) return;
  const f = Math.min(0.9, fraction);
  const { data, width: w, height: h } = img;
  const ww = Math.round(w * f); const wh = Math.round(h * f);
  const x0 = Math.round((w - ww) / 2); const y0 = Math.round((h - wh) / 2);
  for (let y = y0; y < y0 + wh; y++) for (let x = x0; x < x0 + ww; x++) data[(y * w + x) * 4 + 3] = 0;
}

/** Luminance (0..255) of every pixel composited over white. */
export function luminanceOverWhite(img: Rgba): Float32Array {
  const { data, width: w, height: h } = img;
  const out = new Float32Array(w * h);
  for (let p = 0, i = 0; p < out.length; p++, i += 4) {
    const a = data[i + 3] / 255;
    const r = 255 + (data[i] - 255) * a; const g = 255 + (data[i + 1] - 255) * a; const b = 255 + (data[i + 2] - 255) * a;
    out[p] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  return out;
}

/** Otsu's threshold over a luminance array. */
export function otsu(lum: Float32Array): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < lum.length; i++) hist[Math.max(0, Math.min(255, Math.round(lum[i])))]++;
  const total = lum.length;
  let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0; let wB = 0; let best = 0; let thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB; const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr + 0.5;
}

/** Bilinear upsample of a scalar field by an integer factor (sub-pixel edges for potrace). */
export function upsample(src: Float32Array, w: number, h: number, s: number): Float32Array {
  if (s === 1) return src;
  const W = w * s; const H = h * s;
  const out = new Float32Array(W * H);
  for (let Y = 0; Y < H; Y++) {
    const fy = Math.min(h - 1, Math.max(0, (Y + 0.5) / s - 0.5));
    const y0 = Math.floor(fy); const y1 = Math.min(h - 1, y0 + 1); const ty = fy - y0;
    for (let X = 0; X < W; X++) {
      const fx = Math.min(w - 1, Math.max(0, (X + 0.5) / s - 0.5));
      const x0 = Math.floor(fx); const x1 = Math.min(w - 1, x0 + 1); const tx = fx - x0;
      const a = src[y0 * w + x0] * (1 - tx) + src[y0 * w + x1] * tx;
      const b = src[y1 * w + x0] * (1 - tx) + src[y1 * w + x1] * tx;
      out[Y * W + X] = a * (1 - ty) + b * ty;
    }
  }
  return out;
}

/** Alpha channel as a float field. */
export function alphaField(img: Rgba): Float32Array {
  const out = new Float32Array(img.width * img.height);
  for (let p = 0; p < out.length; p++) out[p] = img.data[p * 4 + 3];
  return out;
}

/** Bounding box of pixels with alpha > threshold, or null. */
export function opaqueBounds(img: Rgba, threshold = 24): { x: number; y: number; width: number; height: number } | null {
  const { data, width: w, height: h } = img;
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > threshold) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

export interface FrameAssembly {
  /** Canvas width / height. */
  aspect: number;
  /** Long side of the canvas in px. */
  longSide: number;
  /** Corner art size (its longer side) as a fraction of the canvas' short side. */
  cornerSize: number;
  /** Thin inner rectangle linking the corners. */
  border: boolean;
}

/**
 * Frames from ONE corner: the art (trimmed to its bounds) is the top-left corner; it and
 * mirrored copies (flip X, flip Y, both) go to the four corners of a transparent canvas of
 * the given aspect. Optional hairline border: a rectangle inset into the corner art, drawn
 * between the corners and running into each corner until it meets the art. Symmetric by
 * construction; the centre stays transparent.
 */
export async function assembleFrame(src: Rgba, f: FrameAssembly): Promise<Rgba> {
  const b = opaqueBounds(src);
  if (!b) return src;
  const aspect = Math.max(0.25, Math.min(4, f.aspect || 1.5));
  const L = Math.max(256, Math.round(f.longSide));
  const W = aspect >= 1 ? L : Math.round(L * aspect);
  const H = aspect >= 1 ? Math.round(L / aspect) : L;
  const short = Math.min(W, H);
  const margin = Math.round(short * 0.015);
  let k = (Math.max(0.1, Math.min(0.5, f.cornerSize || 0.42)) * short) / Math.max(b.width, b.height);
  k = Math.min(k, (W / 2 - margin - 2) / b.width, (H / 2 - margin - 2) / b.height);
  const cw = Math.max(1, Math.round(b.width * k)); const ch = Math.max(1, Math.round(b.height * k));
  const { data: cd } = await sharp(Buffer.from(src.data.buffer, src.data.byteOffset, src.data.length), { raw: { width: src.width, height: src.height, channels: 4 } })
    .extract({ left: b.x, top: b.y, width: b.width, height: b.height })
    .resize(cw, ch, { fit: 'fill', kernel: 'lanczos3' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const out = new Uint8Array(W * H * 4);
  const put = (flipX: boolean, flipY: boolean) => {
    const ox = flipX ? W - margin - cw : margin; const oy = flipY ? H - margin - ch : margin;
    for (let y = 0; y < ch; y++) {
      const sy = flipY ? ch - 1 - y : y;
      for (let x = 0; x < cw; x++) {
        const sx = flipX ? cw - 1 - x : x;
        const si = (sy * cw + sx) * 4; const di = ((oy + y) * W + ox + x) * 4;
        if (cd[si + 3] > out[di + 3]) { out[di] = cd[si]; out[di + 1] = cd[si + 1]; out[di + 2] = cd[si + 2]; out[di + 3] = cd[si + 3]; }
      }
    }
  };
  put(false, false); put(true, false); put(false, true); put(true, true);

  if (f.border) {
    // Ink = the darkest tenth of the corner's opaque pixels (averaged).
    const lums: Array<[number, number]> = [];
    for (let i = 0; i < cd.length; i += 4) if (cd[i + 3] > 200) lums.push([0.2126 * cd[i] + 0.7152 * cd[i + 1] + 0.0722 * cd[i + 2], i]);
    lums.sort((a, c) => a[0] - c[0]);
    const take = lums.slice(0, Math.max(1, Math.floor(lums.length / 10)));
    const ink = [0, 1, 2].map((c) => Math.round(take.reduce((s, [, i]) => s + cd[i + c], 0) / take.length));
    const t = Math.max(2, Math.round(short * 0.0028));
    const d = margin + Math.round(Math.min(cw, ch) * 0.22); // inset: inside the corner art
    const has = (x: number, y: number) => out[(y * W + x) * 4 + 3] > 128;
    const plot = (x: number, y: number) => {
      for (let yy = y; yy < y + t; yy++) for (let xx = x; xx < x + t; xx++) {
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const i = (yy * W + xx) * 4;
        if (out[i + 3] < 255) { out[i] = ink[0]; out[i + 1] = ink[1]; out[i + 2] = ink[2]; out[i + 3] = 255; }
      }
    };
    /** Run from `from` toward `to` (exclusive) along one axis until the art is met. */
    const runTo = (fixed: number, from: number, to: number, horizontal: boolean): number => {
      const step = to > from ? 1 : -1;
      for (let v = from; v !== to; v += step) {
        let hit = false;
        for (let o = -1; o <= t; o++) {
          const x = horizontal ? v : fixed + o; const y = horizontal ? fixed + o : v;
          if (x >= 0 && y >= 0 && x < W && y < H && has(x, y)) { hit = true; break; }
        }
        if (hit) return v;
      }
      return to;
    };
    const segments: Array<[boolean, number]> = [[true, d], [true, H - d - t], [false, d], [false, W - d - t]];
    for (const [horizontal, fixed] of segments) {
      const len = horizontal ? W : H;
      const mid = Math.round(len / 2);
      // From the middle outwards to each corner box, then on into the box until the art.
      const a = runTo(fixed, mid, d - 1, horizontal);
      const z = runTo(fixed, mid, len - d, horizontal);
      if (a === mid || z === mid) continue; // the middle itself is covered by art (unusual) → skip this side
      for (let v = Math.max(d, a + 1); v <= Math.min(len - d - 1, z - 1); v++) {
        if (horizontal) plot(v, fixed); else plot(fixed, v);
      }
    }
  }
  return { data: out, width: W, height: H };
}
