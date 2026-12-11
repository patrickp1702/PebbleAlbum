/**
 * artColor.ts — colour of decoration ART (line-art stickers, frames & corners).
 *
 * Resolution order for one decoration (see `resolveArtTint`):
 *   1. `params.color` (hex) — a manual per-decoration override;
 *   2. the theme's art colour `colors.decor` (optional per theme);
 *   3. the art's own default (stickers: their native gold; overlays: catalog
 *      colour, else the theme accent — unchanged legacy behaviour).
 * Themes WITHOUT `colors.decor` (the gold themes) therefore render exactly as
 * before; themes with it (rose, navy, green, minimal…) recolour all un-overridden
 * art. `params.finish: 'flat'` paints the art in one solid colour instead of the
 * shaded gold-foil look.
 *
 * Gold-foil look for ANY colour: the line-art stickers are drawn in a fixed gold
 * gradient (artColors.json `goldFamily`). Each of those colours is re-expressed
 * relative to the reference gold (hue offset, saturation ratio, lightness offset
 * compressed into the room the target colour has toward black / white) and
 * re-applied to the target — so the highlights and shadows keep their character
 * (champagne highlights become silver highlights, etc.). The reference gold maps
 * to itself, and choosing it returns the SVG untouched.
 *
 * Kept in sync with mcp/render-fidelity.mjs (`recolorGoldSvg`) — same maths.
 */
import data from './artColors.json';
import type { Theme } from '@shared/theme.types';

export type ArtFinish = 'foil' | 'flat';
export interface ArtSwatch { id: string; label: string; hex: string }

/** The gold the line-art stickers are drawn in. */
export const ART_GOLD: string = data.gold;
/** Predefined colours offered by the editor (elegant metallics + inks + soft tones). */
export const ART_PALETTE: ArtSwatch[] = data.palette;
const GOLD_FAMILY = new Set(data.goldFamily.map((c) => c.toLowerCase()));
/** Sticker ids whose gold line art can be recoloured. */
export const TINTABLE_STICKERS = new Set<string>(data.tintableStickers);

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
export function isHexColor(c: unknown): c is string { return typeof c === 'string' && HEX.test(c.trim()); }

/** #rgb / #rrggbb → lower-case #rrggbb (null for anything else). */
export function normHex(c: unknown): string | null {
  if (!isHexColor(c)) return null;
  const h = c.trim().slice(1).toLowerCase();
  return `#${h.length === 3 ? h.split('').map((x) => x + x).join('') : h}`;
}

type Hsl = [number, number, number];
function toHsl(hex: string): Hsl {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255; const g = ((n >> 8) & 255) / 255; const b = (n & 255) / 255;
  const max = Math.max(r, g, b); const min = Math.min(r, g, b); const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h /= 6;
  return [h * 360, s, l];
}
function fromHsl([h, s, l]: Hsl): string {
  const hue = ((h % 360) + 360) % 360 / 360;
  const f = (t0: number) => {
    let t = t0; if (t < 0) t += 1; if (t > 1) t -= 1;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s; const p = 2 * l - q;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const rgb = s === 0 ? [l, l, l] : [f(hue + 1 / 3), f(hue), f(hue - 1 / 3)];
  return `#${rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
}

const REF = toHsl(ART_GOLD.toLowerCase());
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** One gold-family colour re-expressed for `target` (foil shading preserved). */
export function shadeLike(goldHex: string, target: string): string {
  const [gh, gs, gl] = toHsl(goldHex);
  const [th, ts, tl] = toHsl(target);
  const dl = gl - REF[2];
  // Lightness offset compressed into the room the target has toward white / black.
  const l = dl >= 0 ? tl + dl * ((1 - tl) / (1 - REF[2])) : tl + dl * (tl / REF[2]);
  const s = REF[1] > 0 ? clamp01(ts * (gs / REF[1])) : ts;
  return fromHsl([th + (gh - REF[0]), s, clamp01(l)]);
}

/**
 * Recolour the gold foil of an SVG (only `goldFamily` colours; everything else is
 * kept). The native gold with a foil finish returns the input unchanged.
 */
export function recolorGoldSvg(svg: string, target: string, finish: ArtFinish = 'foil'): string {
  const t = normHex(target);
  if (!t || (finish !== 'flat' && t === ART_GOLD.toLowerCase())) return svg;
  const memo = new Map<string, string>();
  return svg.replace(/#[0-9a-f]{6}\b/gi, (m) => {
    const k = m.toLowerCase();
    if (!GOLD_FAMILY.has(k)) return m;
    if (!memo.has(k)) memo.set(k, finish === 'flat' ? t : shadeLike(k, t));
    return memo.get(k)!;
  });
}

/** The theme's art colour (`colors.decor`), or null when the theme keeps the art's own default. */
export function themeArtColor(theme: Theme | null | undefined): string | null {
  const c = (theme?.colors as { decor?: string } | undefined)?.decor;
  return isHexColor(c) ? c : null;
}

/** A decoration's manual colour override (hex) and finish, from its params. */
export function artOverride(params: Record<string, unknown> | undefined): { color: string | null; finish: ArtFinish } {
  const p = params ?? {};
  return { color: isHexColor(p.color) ? (p.color as string).trim() : null, finish: p.finish === 'flat' ? 'flat' : 'foil' };
}

/**
 * Tint for a tintable STICKER: override > theme art colour > native gold.
 * Returns undefined when the sticker should render with its own colours.
 */
export function stickerTint(params: Record<string, unknown> | undefined, theme: Theme | null | undefined): { color: string; finish: ArtFinish } | undefined {
  const o = artOverride(params);
  const color = o.color ?? themeArtColor(theme);
  if (!color && o.finish !== 'flat') return undefined;
  return { color: color ?? ART_GOLD, finish: o.finish };
}
