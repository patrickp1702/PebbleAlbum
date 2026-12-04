/**
 * decoPreview.ts — small preview images for the Design-tab / Frame-tab hover
 * cards (see components/ui/HoverPreview.vue). Pure view helper: nothing here
 * touches the album, the .pebble format or the MCP server.
 *
 *  - Page patterns and Frames & corners are rendered by the REAL page renderer
 *    (renderPageStatic) on a throwaway, photo-less page, so the preview is
 *    exactly what the decoration will look like with the current theme.
 *  - Photo border frames are drawn from the real frame art (borderFrameArt)
 *    around a neutral placeholder "photo" — a cheap synchronous SVG.
 *
 * Everything is rendered lazily (first hover) and memoised in memory; cache
 * keys include the theme (id + key colours) and frame colour so a theme change
 * re-renders. A failed render is dropped from the cache (retried next hover)
 * and resolves to null, so the card just shows the name.
 */
import type { AlbumMeta, AlbumPage } from '@shared/pebble.types';
import type { Theme } from '@shared/theme.types';
import { renderPageStatic } from './pageRenderer';
import { borderFrameArt, getBorderFrame } from './borderFrames';

/** CSS width of the preview image in the hover card. */
export const PREVIEW_W = 220;
const MAX_ENTRIES = 160;

const pageCache = new Map<string, Promise<string | null>>();
const frameCache = new Map<string, string | null>();

function remember<V>(map: Map<string, V>, key: string, value: V): V {
  if (map.size >= MAX_ENTRIES) map.delete(map.keys().next().value as string); // drop the oldest
  map.set(key, value);
  return value;
}

function themeKey(theme: Theme): string {
  const c = theme.colors;
  return `${theme.id}:${c.background}:${c.accent}:${c.overlay}:${theme.background?.type ?? ''}`;
}

/**
 * PNG data URL of a page pattern / frames-&-corners overlay alone on a blank
 * page of the album's size (≈220 CSS px wide, sharp on HiDPI).
 */
export function patternPreview(patternId: string, meta: AlbumMeta, theme: Theme): Promise<string | null> {
  const key = `${patternId}|${themeKey(theme)}|${meta.albumWidth}x${meta.albumHeight}`;
  const hit = pageCache.get(key);
  if (hit) return hit;
  const page: AlbumPage = {
    id: `preview-${patternId}`, index: 0, type: 'spread', layoutId: 'x', images: [], textBlocks: [], locked: false,
    decorations: [{
      id: `preview-${patternId}`, type: 'pattern_tile', renderer: patternId, params: {},
      position: { x: 0, y: 0, width: 1, height: 1, rotation: 0 },
      opacity: 1, blendMode: 'normal', zIndex: -5, visible: true, locked: false,
    }],
  };
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const scale = (PREVIEW_W * dpr) / Math.max(1, meta.albumWidth);
  const job = renderPageStatic(page, meta, theme, async () => '', scale)
    .then((url) => url || null)
    .catch(() => { pageCache.delete(key); return null; });
  return remember(pageCache, key, job);
}

// Placeholder photo (photo box PW×PH) on a page-coloured margin M (room for outset frames).
const PW = 280; const PH = 200; const M = 22;
/** width / height of a border-frame preview image. */
export const FRAME_PREVIEW_ASPECT = (PW + 2 * M) / (PH + 2 * M);

/**
 * SVG data URL of a decorative photo border (`frameId`) in `color` around a
 * neutral placeholder photo. Thickness approximates the editor default
 * (≈2.2% of album height on a photo ≈⅓ of the page tall).
 */
export function borderFramePreview(frameId: string, color: string, pageColor: string): string | null {
  const key = `${frameId}|${color}|${pageColor}`;
  if (frameCache.has(key)) return frameCache.get(key) ?? null;
  let url: string | null = null;
  try {
    const def = getBorderFrame(frameId);
    const t = 14 * (def?.thicknessFactor ?? 1);
    const art = def ? borderFrameArt(frameId, PW, PH, color, t, { gap: 14 }) : null;
    if (art) {
      const W = PW + 2 * M; const H = PH + 2 * M; const o = M - art.outset;
      const frame = art.svg.replace(/^\s*<svg\b/, `<svg x="${o}" y="${o}"`);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
        + '<defs><linearGradient id="pv-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#C9D3D8"/><stop offset="1" stop-color="#EEF0EE"/></linearGradient></defs>'
        + `<rect width="${W}" height="${H}" fill="${pageColor}"/>`
        + `<g transform="translate(${M} ${M})"><rect width="${PW}" height="${PH}" fill="url(#pv-sky)"/>`
        + `<circle cx="${PW * 0.72}" cy="${PH * 0.3}" r="${PH * 0.1}" fill="#F3E2B8"/>`
        + `<path d="M0 ${PH}V${PH * 0.72}L${PW * 0.3} ${PH * 0.46}L${PW * 0.55} ${PH * 0.68}L${PW * 0.76} ${PH * 0.52}L${PW} ${PH * 0.74}V${PH}Z" fill="#A3B2A9"/></g>`
        + `${frame}</svg>`;
      url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    }
  } catch { url = null; }
  return remember(frameCache, key, url);
}
