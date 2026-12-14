/**
 * overlays.ts — Themeable SVG decoration art, loaded from real files.
 *
 * The SVG sources live in `assets/overlays/*.svg` and are inlined at BUILD TIME
 * via Vite's `import.meta.glob(..., { query: '?raw' })`. This means:
 *   • the files physically exist on disk (and are referenced by patterns.json's
 *     `asset` field), and
 *   • they still work in dev and in the packaged app with no runtime fs / file://
 *     access (Vite bakes the string into the bundle).
 *
 * Each file may use the tokens `{{C}}` (theme accent colour), `{{C2}}`
 * (secondary colour) and `{{CD}}` / `{{CL}}` (darker / lighter shades of `{{C}}`,
 * for gold-foil gradients), substituted at render time by `overlayDataUrl`.
 * "fit" overlays (patterns.json `fit: true`) also use `{{W}}` / `{{H}}` — see
 * `OverlayFill.box`. Overlays with `tint: false` keep their own colours.
 *
 * A `pattern` of type `svg_overlay` in patterns.json maps to a file by id:
 * the pattern id equals the SVG file's basename (e.g. `floral_corner` ⇄
 * `assets/overlays/floral_corner.svg`).
 */

import { recolorGoldSvg, type ArtFinish } from './artColor';

// Eagerly inline every overlay SVG as a raw string, keyed by file path.
const RAW = import.meta.glob('../../assets/overlays/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** id (file basename, no extension) → raw SVG markup (with {{C}} tokens). */
export const OVERLAY_SVGS: Record<string, string> = Object.fromEntries(
  Object.entries(RAW).map(([path, svg]) => {
    const base = path.split('/').pop()!.replace(/\.svg$/i, '');
    return [base, svg];
  }),
);

/** Ids of the user-made overlays currently registered (so a re-scan can drop removed ones). */
let userOverlayIds: string[] = [];

/** Replace the registered user overlays (SVG Studio corners/frames) in the runtime overlay map. */
export function registerUserOverlays(items: { id: string; svg: string }[]): void {
  for (const id of userOverlayIds) delete OVERLAY_SVGS[id];
  userOverlayIds = [];
  for (const it of items) { OVERLAY_SVGS[it.id] = it.svg; userOverlayIds.push(it.id); }
}

/** Sorted list of available overlay ids (handy for panels / debugging). */
export const OVERLAY_IDS: string[] = Object.keys(OVERLAY_SVGS).sort();

/** Parse #rgb / #rrggbb → [r,g,b] (null for anything else, e.g. rgb()/names). */
function hexRgb(c: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split('').map((x) => x + x).join('') : m[1];
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Mix a hex colour toward another hex colour by k (0..1). Non-hex → unchanged. */
export function mixHex(color: string, toward: string, k: number): string {
  const a = hexRgb(color); const b = hexRgb(toward);
  if (!a || !b) return color;
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, '0')).join('')}`;
}

export interface OverlayFill {
  /** Secondary colour → `{{C2}}` (defaults to the primary colour). */
  color2?: string;
  /**
   * Target box in px for "fit" overlays. The SVG is authored in box units where
   * the box's SHORT side = 1000, and `{{W}}` / `{{H}}` (optionally with one
   * arithmetic op, e.g. `{{W-80}}`, `{{H/2}}`) are substituted, so the art is
   * drawn at the box's true aspect ratio and never stretched.
   */
  box?: { w: number; h: number };
  /** Keep the SVG's own colours (no `{{C…}}` substitution). */
  raw?: boolean;
  /** 'flat': `{{CD}}` / `{{CL}}` = `{{C}}` (one solid colour instead of foil shading). */
  finish?: ArtFinish;
  /**
   * For `raw` overlays drawn in the fixed gold palette (patterns.json
   * `recolor: "gold"`): recolour their gold foil to this colour (see artColor.ts).
   */
  gold?: string;
}

/** Substitute the colour + geometry tokens of an overlay SVG. */
export function overlaySvg(id: string, color: string, opts: OverlayFill = {}): string | null {
  const svg = OVERLAY_SVGS[id];
  if (!svg) return null;
  let out = svg;
  const flat = opts.finish === 'flat';
  if (!opts.raw) {
    out = out
      .replace(/\{\{CD\}\}/g, flat ? color : mixHex(color, '#000000', 0.28))
      .replace(/\{\{CL\}\}/g, flat ? color : mixHex(color, '#ffffff', 0.5))
      .replace(/\{\{C2\}\}/g, opts.color2 ?? color)
      .replace(/\{\{C\}\}/g, color);
  } else if (opts.gold) {
    out = recolorGoldSvg(out, opts.gold, opts.finish);
  }
  if (opts.box && opts.box.w > 0 && opts.box.h > 0) {
    const m = Math.min(opts.box.w, opts.box.h);
    const W = (1000 * opts.box.w) / m; const H = (1000 * opts.box.h) / m;
    out = out.replace(/\{\{([WH])(?:([-+*/])(\d+(?:\.\d+)?))?\}\}/g, (_x, k: string, op?: string, n?: string) => {
      let v = k === 'W' ? W : H; const q = Number(n);
      if (op === '+') v += q; else if (op === '-') v -= q; else if (op === '*') v *= q; else if (op === '/' && q) v /= q;
      return String(Math.round(v * 100) / 100);
    });
  }
  return out.trim();
}

/**
 * Resolve an overlay SVG to a data URL with theme colours substituted.
 * @param id     overlay id (= file basename)
 * @param color  primary colour → replaces `{{C}}` (`{{CD}}`/`{{CL}}` = darker/lighter shade, for foil gradients)
 * @param color2 secondary colour → replaces `{{C2}}` (defaults to `color`), or an options object
 */
export function overlayDataUrl(id: string, color: string, color2?: string | OverlayFill): string | null {
  const opts: OverlayFill = typeof color2 === 'string' ? { color2 } : (color2 ?? {});
  const filled = overlaySvg(id, color, opts);
  if (filled == null) return null;
  return `data:image/svg+xml;utf8,${encodeURIComponent(filled)}`;
}

// ---------------------------------------------------------------------------
// Raster overlays (patterns.json `type: "image_overlay"`, `asset: "overlays/x.png"`)
// Loaded lazily as base64 data URLs (`?inline`): keeps big PNGs out of the main
// bundle and keeps the export canvas untainted. No colour tokens / tinting.
// ---------------------------------------------------------------------------
const RASTER_OVERLAYS = import.meta.glob('../../assets/overlays/*.png', {
  query: '?inline',
  import: 'default',
}) as Record<string, () => Promise<string>>;

const RASTER_BY_NAME = new Map<string, () => Promise<string>>(
  Object.entries(RASTER_OVERLAYS).map(([p, load]) => [p.split('/').pop()!.toLowerCase(), load]),
);
const rasterOverlayCache = new Map<string, Promise<string>>();

/** Data URL of a raster overlay from its patterns.json `asset` path (null when the file is missing). */
export async function overlayImageUrl(asset: string | undefined): Promise<string | null> {
  const name = String(asset ?? '').split('/').pop()?.toLowerCase();
  const load = name ? RASTER_BY_NAME.get(name) : undefined;
  if (!name || !load) return null;
  if (!rasterOverlayCache.has(name)) rasterOverlayCache.set(name, load());
  try { return await rasterOverlayCache.get(name)!; } catch { rasterOverlayCache.delete(name); return null; }
}
