/**
 * trace.ts — SVG Studio's vectoriser (raster → clean SVG). No Electron imports: it
 * runs inside the trace worker (vectorize/worker.ts) and in plain-node tests.
 *
 * Pipeline
 *   1. decode (sharp) at min(source, maxSize) long side  ─┐ cached per
 *   2. background: none | auto (border flood fill + soft    │ (source, maxSize,
 *      fringe + despeckle) | ai (@imgly, dynamic import)    │  background, mirror,
 *   3. frames: mirror the top-left quarter, clear the window ┘  window)
 *   4a. LINE: luminance over white → Otsu/fixed threshold, bilinear 2× supersampling
 *       for small sources (sub-pixel edges = smoother curves) → potrace.
 *   4b. COLOUR: alpha-aware Wu quantisation (image-q, opaque pixels only) → nearest
 *       palette label per pixel → 3×3 majority filter (kills AI noise speckles) →
 *       layers ordered by area (largest at the bottom) and traced as CUMULATIVE masks
 *       (each layer also covers every layer drawn above it) → no hairline gaps.
 *   5. recolour (gold gradient from Pebble's goldFamily | solid | none) → SVG →
 *      svgo convertPathData (relative commands, 1–2 decimals) → small output.
 */
import { buildPaletteSync, utils as iqUtils } from 'image-q';
import { optimize } from 'svgo';
import Potrace from 'potrace/lib/Potrace.js';
import Bitmap from 'potrace/lib/types/Bitmap.js';
import { promises as fs } from 'node:fs';
import { splitShapes } from '../../shared/shapeSplit';
import type { ArtKind, TraceOptions, TraceResult } from '../../shared/ipc';
import {
  type Rgba, alphaField, assembleFrame, clearWindow, cloneRgba, decodeRgba, despeckle, luminanceOverWhite, mirrorQuarters, otsu,
  removeBackgroundAuto, rgbaToDataUrl, upsample,
} from './raster';

// ── Pebble's gold family (src/config/artColors.json goldFamily) ──────────────
/** The stops of ai_rose_corner.svg's foil gradient — every hex is in Pebble's goldFamily, so recolorGoldSvg re-tints it. */
export const GOLD_STOPS: Array<[number, string]> = [[0, '#8C6A32'], [0.45, '#C9A96E'], [0.7, '#E3CD94'], [1, '#A07C3F']];
/** Dark → light goldFamily ramp for colour-mode layers. */
export const GOLD_RAMP = ['#7A5C2A', '#8C6A32', '#A07C3F', '#B8934F', '#C9A96E', '#E3CD94', '#F4E6C0'];
export const INK = '#1e1e1e';

// ── Caches (live preview: re-tracing with new sliders must not re-decode) ────
interface Cleaned { img: Rgba; dataUrl: string | null }
const decodedCache = new Map<string, Rgba>();
const cleanedCache = new Map<string, Cleaned>();
const CACHE_MAX = 6;
function remember<T>(m: Map<string, T>, k: string, v: T): T {
  m.delete(k); m.set(k, v);
  while (m.size > CACHE_MAX) m.delete(m.keys().next().value as string);
  return v;
}
export function clearTraceCache(): void { decodedCache.clear(); cleanedCache.clear(); }

export type StatusFn = (msg: string) => void;

async function aiRemoveBackground(img: Rgba, onStatus?: StatusFn): Promise<Rgba> {
  onStatus?.('Removing the background (AI model; the first run loads the model)…');
  let mod: { removeBackground: (src: unknown, cfg?: unknown) => Promise<Blob> };
  try {
    mod = await import('@imgly/background-removal-node') as unknown as typeof mod;
  } catch {
    throw new Error('AI background removal is not available (package @imgly/background-removal-node not installed). Use Background: Auto.');
  }
  const sharp = (await import('sharp')).default;
  const png = await sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length), { raw: { width: img.width, height: img.height, channels: 4 } }).png().toBuffer();
  let blob: Blob;
  try {
    blob = await mod.removeBackground(new Blob([png], { type: 'image/png' }));
  } catch (e) {
    throw new Error(`AI background removal failed: ${String((e as Error)?.message || e).slice(0, 200)}. Use Background: Auto.`);
  }
  const out = await decodeRgba(Buffer.from(await blob.arrayBuffer()), Math.max(img.width, img.height));
  if (out.width !== img.width || out.height !== img.height) {
    // Keep the geometry of the source (the model may resize); resample to match.
    const { data, info } = await sharp(Buffer.from(out.data.buffer, out.data.byteOffset, out.data.length), { raw: { width: out.width, height: out.height, channels: 4 } })
      .resize(img.width, img.height, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
  }
  return out;
}

/** Decoded + cleaned raster for these options (cached). */
export async function cleanedRaster(sourcePath: string, o: TraceOptions, onStatus?: StatusFn, withDataUrl = true, kind?: ArtKind): Promise<Cleaned> {
  let stamp = '';
  try { const st = await fs.stat(sourcePath); stamp = `${st.size}:${st.mtimeMs}`; } catch { /* buffer-less path: let decode throw */ }
  const maxSize = Math.max(256, Math.min(4096, Math.round(o.maxSize || 2048)));
  const dKey = `${sourcePath}|${stamp}|${maxSize}`;
  const cornerFrame = kind === 'frame' && o.frameSource === 'corner';
  const frameKey = cornerFrame ? `corner:${(o.frameAspect ?? 1.5).toFixed(3)}:${(o.frameCornerSize ?? 0.42).toFixed(3)}:${o.frameBorder ? 1 : 0}` : `quarter:${o.mirrorCorners ? 1 : 0}`;
  const cKey = `${dKey}|${o.background}|${o.clearHoles === false ? 0 : 1}|${frameKey}|${(o.frameWindow || 0).toFixed(3)}`;
  const hit = cleanedCache.get(cKey);
  if (hit) {
    if (withDataUrl && !hit.dataUrl) hit.dataUrl = await rgbaToDataUrl(hit.img);
    return hit;
  }
  let decoded = decodedCache.get(dKey);
  if (!decoded) decoded = remember(decodedCache, dKey, await decodeRgba(sourcePath, maxSize));
  let img: Rgba;
  if (o.background === 'auto') img = removeBackgroundAuto(decoded, { holes: o.clearHoles !== false });
  else if (o.background === 'ai') {
    const aiKey = `${dKey}|ai-raw`;
    const cachedAi = cleanedCache.get(aiKey);
    img = cachedAi ? cloneRgba(cachedAi.img) : cloneRgba(remember(cleanedCache, aiKey, { img: await aiRemoveBackground(decoded, onStatus), dataUrl: null }).img);
  } else img = cloneRgba(decoded);
  if (cornerFrame) img = await assembleFrame(img, { aspect: o.frameAspect ?? 1.5, longSide: maxSize, cornerSize: o.frameCornerSize ?? 0.42, border: !!o.frameBorder });
  else if (o.mirrorCorners) mirrorQuarters(img);
  if (o.frameWindow > 0) {
    clearWindow(img, o.frameWindow);
    despeckle(img, Math.max(6, Math.round(img.width * img.height * 0.00002))); // slivers cut at the window edge
  }
  const entry: Cleaned = { img, dataUrl: withDataUrl ? await rgbaToDataUrl(img) : null };
  return remember(cleanedCache, cKey, entry);
}

// ── potrace on a binary mask ─────────────────────────────────────────────────
interface PotraceParams { turdSize: number; alphaMax: number; optCurve: boolean; optTolerance: number }

/** Trace a 0/1 mask (1 = filled) of w×h; coordinates scaled by `scale`. Returns path data ('' when empty). */
export function traceMask(mask: Uint8Array, w: number, h: number, p: PotraceParams, scale: number): string {
  let any = false;
  for (let i = 0; i < mask.length; i++) if (mask[i]) { any = true; break; }
  if (!any) return '';
  const bm = new Bitmap(w, h);
  for (let i = 0; i < mask.length; i++) bm.data[i] = mask[i] ? 0 : 255;
  const pt = new Potrace({ turdSize: p.turdSize, alphaMax: p.alphaMax, optCurve: p.optCurve, optTolerance: p.optTolerance, threshold: 128, blackOnWhite: true, turnPolicy: 'minority' });
  pt._luminanceData = bm;
  pt._imageLoaded = true;
  pt._processed = false;
  const tag = pt.getPathTag('#000', { x: scale, y: scale });
  const m = /\sd="([^"]*)"/.exec(tag);
  return m ? m[1].trim() : '';
}

function potraceParams(o: TraceOptions, supersample: number): PotraceParams {
  const simplify = Math.max(0, Math.min(1, o.simplify));
  return {
    turdSize: Math.max(0, Math.round((o.turdSize || 0) * supersample * supersample)),
    alphaMax: Math.max(0, Math.min(1.334, o.smoothing)),
    optCurve: true,
    // potrace's default tolerance is 0.2 px; the slider adds up to 1.2 px (at trace resolution).
    optTolerance: (0.15 + simplify * 1.2) * supersample,
  };
}

/** Supersampling factor: tracing a bilinearly upsampled field gives sub-pixel edges. */
function supersampleFor(w: number, h: number): number {
  return Math.max(w, h) <= 1300 ? 2 : 1;
}

function thresholdField(field: Float32Array, t: number, below: boolean, gate?: Float32Array): Uint8Array {
  const out = new Uint8Array(field.length);
  for (let i = 0; i < field.length; i++) {
    const v = below ? field[i] < t : field[i] > t;
    out[i] = v && (!gate || gate[i] >= 127.5) ? 1 : 0;
  }
  return out;
}

// ── Colour quantisation ─────────────────────────────────────────────────────
interface Quantised { labels: Int16Array; palette: Array<[number, number, number]>; counts: number[] }

function quantise(img: Rgba, colors: number): Quantised {
  const { data, width: w, height: h } = img;
  const n = w * h;
  let opaque = 0;
  for (let p = 0; p < n; p++) if (data[p * 4 + 3] >= 128) opaque++;
  const labels = new Int16Array(n).fill(-1);
  if (!opaque) return { labels, palette: [], counts: [] };
  // Sample ≤ 160k opaque pixels for the palette (Wu is fast; this keeps it ~constant time).
  const stride = Math.max(1, Math.floor(opaque / 160_000));
  const sample: number[] = [];
  for (let p = 0, k = 0; p < n; p++) {
    const i = p * 4;
    if (data[i + 3] < 128) continue;
    if (k++ % stride) continue;
    sample.push(data[i], data[i + 1], data[i + 2], 255);
  }
  const pc = iqUtils.PointContainer.fromUint8Array(new Uint8Array(sample), sample.length / 4, 1);
  const pal = buildPaletteSync([pc], { colors: Math.max(2, Math.min(16, colors)), paletteQuantization: 'wuquant', colorDistanceFormula: 'euclidean-bt709-noalpha' });
  const palette: Array<[number, number, number]> = pal.getPointContainer().getPointArray().map((pt) => [pt.r, pt.g, pt.b]);
  const cache = new Map<number, number>();
  const nearest = (r: number, g: number, b: number) => {
    const key = (r << 16) | (g << 8) | b;
    let k = cache.get(key);
    if (k !== undefined) return k;
    let best = Infinity; k = 0;
    for (let j = 0; j < palette.length; j++) {
      const [pr, pg, pb] = palette[j];
      const d = 0.2126 * (r - pr) ** 2 + 0.7152 * (g - pg) ** 2 + 0.0722 * (b - pb) ** 2 + 0.15 * ((r - pr) ** 2 + (b - pb) ** 2);
      if (d < best) { best = d; k = j; }
    }
    cache.set(key, k);
    return k;
  };
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (data[i + 3] >= 128) labels[p] = nearest(data[i], data[i + 1], data[i + 2]);
  }
  // 3×3 majority filter on opaque pixels (2 passes): removes noise speckles and ragged AA seams.
  for (let pass = 0; pass < 2; pass++) {
    const src = labels.slice();
    const cnt = new Int32Array(palette.length);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        const c = src[p];
        if (c < 0) continue;
        cnt.fill(0);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const l = src[p + dy * w + dx]; if (l >= 0) cnt[l]++; }
        let bestL = c; let bestN = cnt[c];
        for (let j = 0; j < cnt.length; j++) if (cnt[j] > bestN) { bestN = cnt[j]; bestL = j; }
        if (bestL !== c && cnt[c] <= 2) labels[p] = bestL;
      }
    }
  }
  const counts = new Array(palette.length).fill(0);
  for (let p = 0; p < n; p++) if (labels[p] >= 0) counts[labels[p]]++;
  return { labels, palette, counts };
}

const hex = (c: [number, number, number]) => `#${c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
const lumOf = (c: [number, number, number]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

// ── SVG output ──────────────────────────────────────────────────────────────
function rid(): string { return Math.random().toString(36).slice(2, 8); }

/** In user space, so it spans the whole drawing (not each separate shape). */
function goldGradient(id: string, w: number, h: number): string {
  return `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${w}" y2="${h}">${GOLD_STOPS.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join('')}</linearGradient>`;
}

/** svgo only runs convertPathData here: no mergePaths (it would glue the per-shape paths back together). */
function optimisePaths(svg: string, w: number, h: number): string {
  const long = Math.max(w, h);
  const floatPrecision = long <= 600 ? 2 : 1;
  return optimize(svg, {
    multipass: false,
    plugins: [
      { name: 'convertPathData', params: { floatPrecision, makeArcs: undefined, utilizeAbsolute: true } },
    ],
  }).data;
}

/** `<path …attrs d="…"/>` per shape when separating, else one compound path. */
function pathTags(d: string, attrs: string, separate: boolean): string {
  const ds = separate ? splitShapes(d) : [d];
  const list = ds.length ? ds : [d];
  return list.map((sd) => `<path ${attrs} d="${sd}"/>`).join('');
}

export interface VectorizeInput { sourcePath: string; kind: ArtKind; options: TraceOptions }

export async function vectorize(input: VectorizeInput, onStatus?: StatusFn): Promise<TraceResult> {
  const t0 = Date.now();
  const o = input.options;
  const { img, dataUrl } = await cleanedRaster(input.sourcePath, o, onStatus, true, input.kind);
  const w = img.width; const h = img.height;
  const parts: string[] = [];
  const defs: string[] = [];
  let layers = 1;
  const goldId = `gold-${rid()}`;
  const separate = o.separateShapes !== false;

  if (o.mode === 'line') {
    const s = supersampleFor(w, h);
    let lum = luminanceOverWhite(img);
    const t = o.threshold >= 0 && o.threshold <= 255 ? o.threshold : otsu(lum);
    let alpha: Float32Array | undefined;
    if (o.invert) alpha = alphaField(img);
    if (s > 1) { lum = upsample(lum, w, h, s); if (alpha) alpha = upsample(alpha, w, h, s); }
    const mask = thresholdField(lum, t, !o.invert, alpha);
    const d = traceMask(mask, w * s, h * s, potraceParams(o, s), 1 / s);
    let fill = INK;
    if (o.recolor === 'gold') { fill = `url(#${goldId})`; defs.push(goldGradient(goldId, w, h)); }
    else if (o.recolor === 'solid') fill = o.solidColor || INK;
    if (d) parts.push(`<g id="ink">${pathTags(d, `fill="${fill}" fill-rule="evenodd"`, separate)}</g>`);
  } else {
    const q = quantise(img, o.colors);
    // Layers with pixels, largest first (bottom of the stack).
    const order = q.palette.map((_, i) => i).filter((i) => q.counts[i] > 0).sort((a, b) => q.counts[b] - q.counts[a]);
    layers = order.length;
    const rank = new Int16Array(q.palette.length).fill(-1);
    order.forEach((li, r) => { rank[li] = r; });
    // Colours per layer.
    const fills = new Map<number, string>();
    if (o.recolor === 'gold') {
      const byLum = [...order].sort((a, b) => lumOf(q.palette[a]) - lumOf(q.palette[b]));
      byLum.forEach((li, k) => {
        const idx = byLum.length === 1 ? 3 : Math.round((k / (byLum.length - 1)) * (GOLD_RAMP.length - 1));
        fills.set(li, GOLD_RAMP[idx]);
      });
    } else if (o.recolor === 'solid') order.forEach((li) => fills.set(li, o.solidColor || INK));
    else order.forEach((li) => fills.set(li, hex(q.palette[li])));
    // Colour layers trace at 1× (label masks are binary: supersampling them only turns 1-px
    // steps into 2-px "features"; potrace smooths 1-px staircases well).
    const pp = potraceParams(o, 1);
    const n = w * h;
    // Silhouette band: opaque pixels touching transparency (8-neighbourhood). Lower layers
    // retreat from it under upper layers, so their fills never peek out along the outline.
    const band = new Uint8Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (q.labels[p] < 0) continue;
      for (let dy = -1; dy <= 1 && !band[p]; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx; const yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h || q.labels[yy * w + xx] < 0) { band[p] = 1; break; }
      }
    }
    const mask = new Uint8Array(n);
    for (let r = 0; r < order.length; r++) {
      // Cumulative mask: this layer + every layer stacked above it (except on the silhouette band).
      for (let p = 0; p < n; p++) {
        const l = q.labels[p];
        mask[p] = l >= 0 && (rank[l] === r || (rank[l] > r && !band[p])) ? 1 : 0;
      }
      const d = traceMask(mask, w, h, pp, 1);
      if (!d) continue;
      parts.push(`<g id="layer-${r + 1}">${pathTags(d, `fill="${fills.get(order[r])}" fill-rule="evenodd"`, separate)}</g>`);
    }
  }

  const raw = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + (defs.length ? `<defs>${defs.join('')}</defs>` : '')
    + parts.join('')
    + '</svg>';
  const svg = optimisePaths(raw, w, h);
  return {
    svg,
    width: w,
    height: h,
    paths: (svg.match(/<path\b/g) || []).length,
    layers,
    bytes: Buffer.byteLength(svg),
    ms: Date.now() - t0,
    cleanedDataUrl: dataUrl ?? undefined,
  };
}
