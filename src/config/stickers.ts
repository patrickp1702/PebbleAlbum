/**
 * stickers.ts — SVG sticker registry, loaded from real files.
 *
 * Decorative SVG stickers live in `assets/sticker/*.svg` and are inlined at
 * build time (Vite `?raw`), exactly like the overlays. Most stickers are
 * full-colour art and are never recoloured; the single-colour gold LINE ART
 * (`tintable`, listed in artColors.json) follows the theme's art colour or a
 * per-sticker colour — see config/artColor.ts (`stickerDataUrl(id, tint)`).
 *
 * IMPORTANT — non-square stickers: a sticker may be any shape. Its intrinsic
 * width/height are read from the `<svg width="…" height="…">` attributes so the
 * editor can place it at the correct aspect ratio and never stretch it.
 */

import { TINTABLE_STICKERS, recolorGoldSvg, type ArtFinish } from './artColor';

const RAW = import.meta.glob('../../assets/sticker/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/**
 * PNG (raster) stickers: any `assets/sticker/<id>.png` is a catalog sticker too.
 * Loaded LAZILY as base64 data URLs (`?inline`) so a big PNG is never baked into
 * the main bundle AND never taints the export canvas (a file:// URL would).
 * Their true width/height are only known once decoded — see `loadStickerDims`.
 */
const RASTER = import.meta.glob('../../assets/sticker/*.png', {
  query: '?inline',
  import: 'default',
}) as Record<string, () => Promise<string>>;

const RASTER_LOADERS = new Map<string, () => Promise<string>>(
  Object.entries(RASTER).map(([path, load]) => [path.split('/').pop()!.replace(/\.png$/i, ''), load]),
);

export interface SvgSticker {
  /** Unique id = file basename without extension. */
  id: string;
  /** Human label for the picker. */
  label: string;
  /** Intrinsic width from the <svg> tag (px). */
  w: number;
  /** Intrinsic height from the <svg> tag (px). */
  h: number;
  /** Raw SVG markup ('' for raster stickers). */
  svg: string;
  /** True for PNG stickers (w/h are a 1:1 placeholder until `loadStickerDims`). */
  raster?: boolean;
  /** Picker group (see STICKER_CATEGORIES). */
  category: StickerCategory;
  /** Gold line art that can be recoloured (theme art colour / manual colour). */
  tintable?: boolean;
}

/** A colour to paint a tintable sticker in (see config/artColor.ts `stickerTint`). */
export interface StickerTint { color: string; finish?: ArtFinish }

/** Picker groups, in display order. Any sticker not listed below is "Everyday". */
export const STICKER_CATEGORIES = [
  'Elegant line art', 'Hand-drawn sketches', 'Faith & ceremony', 'Celebration', 'Everyday', 'Numbers',
] as const;
export type StickerCategory = (typeof STICKER_CATEGORIES)[number];

const CATEGORY_OF: Record<string, StickerCategory> = {
  arch_frame_line: 'Elegant line art', flourish_divider: 'Elegant line art', hairline_divider_dot: 'Elegant line art',
  laurel_wreath: 'Elegant line art', pearl_strand: 'Elegant line art', bow_satin: 'Elegant line art',
  sparkle_gold: 'Elegant line art', gold_leaf_sprig: 'Elegant line art', eucalyptus_sprig: 'Elegant line art',
  babys_breath_sprig: 'Elegant line art', olive_branch: 'Elegant line art', lily_stem: 'Elegant line art',
  butterfly_line: 'Elegant line art', hearts_linked: 'Elegant line art', script_underline: 'Elegant line art',
  name_cartouche: 'Elegant line art', rose_stem_line: 'Elegant line art', sparkle_cluster: 'Elegant line art',
  cross_fine: 'Faith & ceremony', cross_floral: 'Faith & ceremony', dove_line: 'Faith & ceremony',
  chalice_host: 'Faith & ceremony', rosary_drop: 'Faith & ceremony', ihs_monogram: 'Faith & ceremony',
  candle_taper: 'Faith & ceremony', wheat_grapes: 'Faith & ceremony',
  balloon: 'Celebration', balloon_cluster: 'Celebration', bunting: 'Celebration', cake: 'Celebration',
  confetti_burst: 'Celebration', gift: 'Celebration', happy_birthday: 'Celebration', party_hat: 'Celebration',
  pennant_banner: 'Celebration', candle: 'Celebration', ribbon_bow: 'Celebration', crown: 'Celebration',
};

/** Friendlier names where the file id reads oddly (ids never change: saved albums reference them). */
const LABEL_OF: Record<string, string> = {
  sketch_bouquet: 'Bouquet (sketch)', sketch_church: 'Church (sketch)', sketch_communion_cake: 'Tiered Cake (sketch)',
  sketch_floral_arch: 'Floral Arch (sketch)', sketch_praying_hands: 'Praying Hands (sketch)',
  sketch_rose_corner: 'Rose Corner (sketch)', sketch_sisters: 'Two Sisters (sketch)',
  ihs_monogram: 'IHS Monogram', hairline_divider_dot: 'Hairline Divider', arch_frame_line: 'Arch Frame',
  butterfly_line: 'Butterfly', hearts_linked: 'Linked Hearts', script_underline: 'Script Underline',
  name_cartouche: 'Name Cartouche', rose_stem_line: 'Long-stem Rose', sparkle_cluster: 'Sparkle Cluster',
};

function categoryOf(id: string): StickerCategory {
  if (CATEGORY_OF[id]) return CATEGORY_OF[id];
  if (id.startsWith('sketch_')) return 'Hand-drawn sketches';
  if (id.startsWith('number_')) return 'Numbers';
  return 'Everyday';
}

/** Read intrinsic width/height from the opening <svg> tag (falls back to viewBox, then 100×100). */
function dimsOf(svg: string): { w: number; h: number } {
  const open = svg.match(/<svg[^>]*>/i)?.[0] ?? '';
  const w = Number(open.match(/\bwidth\s*=\s*"([\d.]+)"/i)?.[1]);
  const h = Number(open.match(/\bheight\s*=\s*"([\d.]+)"/i)?.[1]);
  if (w > 0 && h > 0) return { w, h };
  const vb = open.match(/viewBox\s*=\s*"[\d.\s]*?([\d.]+)\s+([\d.]+)"/i);
  if (vb) return { w: Number(vb[1]) || 100, h: Number(vb[2]) || 100 };
  return { w: 100, h: 100 };
}

function labelOf(id: string): string {
  if (LABEL_OF[id]) return LABEL_OF[id];
  return id.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** All catalog stickers (SVG + PNG), sorted by label. An SVG wins an id clash. */
export const SVG_STICKERS: SvgSticker[] = [
  ...Object.entries(RAW).map(([path, svg]) => {
    const id = path.split('/').pop()!.replace(/\.svg$/i, '');
    const { w, h } = dimsOf(svg);
    return { id, label: labelOf(id), w, h, svg, category: categoryOf(id), tintable: TINTABLE_STICKERS.has(id) } as SvgSticker;
  }),
  ...[...RASTER_LOADERS.keys()].map((id) => ({ id, label: labelOf(id), w: 100, h: 100, svg: '', raster: true, category: categoryOf(id) } as SvgSticker)),
]
  .filter((s, i, a) => a.findIndex((x) => x.id === s.id) === i)
  .sort((a, b) => a.label.localeCompare(b.label));

const BY_ID = new Map(SVG_STICKERS.map((s) => [s.id, s]));

/** Catalog stickers grouped for the picker (empty groups dropped). */
export const STICKER_GROUPS: { name: StickerCategory; stickers: SvgSticker[] }[] = STICKER_CATEGORIES
  .map((name) => ({ name, stickers: SVG_STICKERS.filter((s) => s.category === name) }))
  .filter((g) => g.stickers.length > 0);

export function getSticker(id: string): SvgSticker | undefined {
  return BY_ID.get(id);
}

/** True when the sticker is gold line art that can be recoloured. */
export function isTintableSticker(id: unknown): boolean {
  return typeof id === 'string' && !!BY_ID.get(id)?.tintable;
}

/** Recoloured data URLs, keyed `id|color|finish` (small LRU-ish cap). */
const tintCache = new Map<string, string>();

/**
 * A data URL for a sticker (for <img> previews and Fabric image loading).
 * `tint` recolours a TINTABLE sticker's gold foil (ignored for full-colour art).
 */
export function stickerDataUrl(id: string, tint?: StickerTint): string | null {
  const s = BY_ID.get(id);
  if (!s || s.raster) return null; // raster stickers: use stickerUrl()
  if (tint && s.tintable) {
    const key = `${id}|${tint.color.toLowerCase()}|${tint.finish ?? 'foil'}`;
    const hit = tintCache.get(key);
    if (hit) return hit;
    const url = `data:image/svg+xml;utf8,${encodeURIComponent(recolorGoldSvg(s.svg.trim(), tint.color, tint.finish))}`;
    if (tintCache.size > 400) tintCache.delete(tintCache.keys().next().value as string);
    tintCache.set(key, url);
    return url;
  }
  return `data:image/svg+xml;utf8,${encodeURIComponent(s.svg.trim())}`;
}

const rasterCache = new Map<string, Promise<string>>();

/** Data URL for any catalog sticker, SVG or PNG (null when the id is unknown). `tint`: see stickerDataUrl. */
export async function stickerUrl(id: string, tint?: StickerTint): Promise<string | null> {
  const s = BY_ID.get(id);
  if (!s) return null;
  if (!s.raster) return stickerDataUrl(id, tint);
  const load = RASTER_LOADERS.get(id);
  if (!load) return null;
  if (!rasterCache.has(id)) rasterCache.set(id, load());
  try { return await rasterCache.get(id)!; } catch { rasterCache.delete(id); return null; }
}

/** True intrinsic size of a sticker; decodes a PNG once, then updates the catalog entry. */
export async function loadStickerDims(id: string): Promise<{ w: number; h: number }> {
  const s = BY_ID.get(id);
  if (!s) return { w: 100, h: 100 };
  if (s.raster && !(s as SvgSticker & { _dims?: boolean })._dims) {
    const url = await stickerUrl(id);
    if (url) {
      const dims = await new Promise<{ w: number; h: number } | null>((res) => {
        const im = new Image();
        im.onload = () => res({ w: im.naturalWidth || 100, h: im.naturalHeight || 100 });
        im.onerror = () => res(null);
        im.src = url;
      });
      if (dims) { s.w = dims.w; s.h = dims.h; (s as SvgSticker & { _dims?: boolean })._dims = true; }
    }
  }
  return { w: s.w, h: s.h };
}

/**
 * English names for emoji / glyph stickers, used ONLY by the Design-tab search
 * (an emoji has no label). Covers the general set and every theme's picks;
 * keys have the U+FE0F variation selector stripped — look up with `emojiName`.
 * An unnamed glyph is still found by typing the character itself.
 */
const EMOJI_NAMES: Record<string, string> = {
  '|': 'line bar divider', '§': 'section sign', '—': 'dash line divider', '•': 'dot bullet', '／': 'slash',
  '■': 'square solid', '▢': 'square outline', '▲': 'triangle solid', '△': 'triangle outline',
  '◆': 'diamond solid', '♦': 'diamond', '❖': 'diamond ornament', '○': 'circle ring outline',
  '●': 'circle dot solid', '◦': 'small circle dot', '◷': 'clock time', '✕': 'cross x', '✛': 'plus cross',
  '★': 'star solid', '⭐': 'star', '✦': 'four point star sparkle', '✶': 'six point star', '✨': 'sparkles glitter',
  '☀': 'sun sunny summer', '☼': 'sun', '☁': 'cloud sky', '🌙': 'moon crescent night', '🌈': 'rainbow',
  '⚡': 'lightning bolt', '⛰': 'mountain hiking', '🌊': 'wave sea ocean beach', '☕': 'coffee cup tea',
  '♛': 'crown queen', '👑': 'crown king queen royal', '✄': 'scissors', '✈': 'airplane plane travel flight',
  '✉': 'envelope letter mail', '❀': 'flower blossom', '❤': 'red heart love', '🤍': 'white heart love',
  '💗': 'pink heart love', '💛': 'yellow heart love', '💜': 'purple heart love',
  '🌰': 'chestnut autumn', '🌱': 'seedling sprout plant', '🌷': 'tulip flower', '🌸': 'cherry blossom flower',
  '🌹': 'rose flower', '🌻': 'sunflower flower', '🌾': 'wheat harvest', '🌿': 'herb leaves greenery',
  '🍁': 'maple leaf autumn fall', '🍂': 'fallen leaves autumn fall', '🍃': 'leaves wind greenery',
  '💐': 'bouquet flowers', '🦋': 'butterfly', '🕊': 'dove peace bird', '🎀': 'ribbon bow',
  '🎂': 'birthday cake', '🎈': 'balloon party', '🎉': 'party popper celebration confetti', '🎊': 'confetti ball party',
  '🥂': 'toast champagne glasses cheers', '🎓': 'graduation cap', '🏅': 'medal award', '💍': 'ring wedding engagement',
  '🎬': 'clapper film movie', '📷': 'camera photo', '📜': 'scroll paper', '🕰': 'mantel clock time',
  '🗺': 'map travel', '🧭': 'compass travel', '🏡': 'house home garden', '🤗': 'hug hugging smile',
};

/** English name of an emoji sticker for search ('' when unnamed). */
export function emojiName(emoji: string): string {
  return EMOJI_NAMES[emoji.replace(/️/g, '')] ?? '';
}
