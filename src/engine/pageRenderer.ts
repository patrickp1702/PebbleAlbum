/**
 * pageRenderer.ts
 * -----------------------------------------------------------------------------
 * Shared Fabric.js object construction used by BOTH the interactive editor
 * canvas and the static full-DPI exporter. Keeping object building in one place
 * guarantees the preview and the export match pixel-for-pixel.
 */
import { StaticCanvas, FabricImage, Textbox, Rect, Path, Polygon, Shadow, Gradient, Color, config, util, getFilterBackend, setFilterBackend, Canvas2dFilterBackend, type FabricObject } from 'fabric';
import type { AlbumPage, AlbumMeta, PageImage, TextBlock } from '@shared/pebble.types';
import type { Theme } from '@shared/theme.types';
import { displayFile } from './aiVersions';
import { drawPattern, getPattern, resolveColor, type RenderEnv } from './decoEngine';
import { buildEffectsFilters } from './fabricFilters';
import { buildMaskPath, maskPathData } from './maskShapes';
import { applyFadeToClip, normalizeFade } from './photoFade';
import { buildShapeObject, shapesOf } from './shapeDecorations';
import { buildCurvedTextGroup } from './curvedText';
import { getThemeFilterCSS } from './themeEngine';
import { overlayDataUrl, overlayImageUrl } from '@/config/overlays';
import { stickerUrl } from '@/config/stickers';
import { ART_GOLD, stickerTint, themeArtColor, type ArtFinish } from '@/config/artColor';
import { borderFrameArt, getBorderFrame } from './borderFrames';
import { blendThroughMask } from './maskBlend';
import { ensureFontsLoaded } from './fontLoader';
// Video pages (add-on): the still uses the playback compositor.
import { firstFrame, videoLook } from './videoPages';
import { stillCanvas } from './videoCompositor';

/** Loader that turns a project-relative filename into a data URL. */
export type ImageLoader = (filename: string) => Promise<string>;

/** Build a procedural decoration background as a data URL (or null if none). */
export function buildBackgroundDataUrl(page: AlbumPage, meta: AlbumMeta, theme: Theme): string | null {
  if (typeof document === 'undefined') return null;
  const drawables = page.decorations.filter((d) => d.visible && d.renderer && getPattern(d.renderer)?.type === 'canvas_draw');
  if (!drawables.length) return null;
  const scale = Math.min(1, 1400 / meta.albumWidth);
  const cv = document.createElement('canvas');
  cv.width = Math.round(meta.albumWidth * scale);
  cv.height = Math.round(meta.albumHeight * scale);
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  const env: RenderEnv = { w: cv.width, h: cv.height, theme, seed: hashId(page.id) };
  for (const d of drawables) if (d.renderer) drawPattern(d.renderer, ctx, env);
  return cv.toDataURL('image/png');
}

/**
 * Build the theme's distinct page background (gradient or faint pattern) as a
 * data URL, or null for a plain solid background. This is what makes each
 * template look different — not just recoloured. Drawn as the very first layer.
 */
export function buildThemeBackground(meta: AlbumMeta, theme: Theme): string | null {
  if (typeof document === 'undefined') return null;
  const bg = theme.background;
  if (!bg || bg.type === 'solid') return null;
  const scale = Math.min(1, 1400 / meta.albumWidth);
  const cv = document.createElement('canvas');
  cv.width = Math.round(meta.albumWidth * scale);
  cv.height = Math.round(meta.albumHeight * scale);
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  const base = bg.base ?? theme.colors.background;

  if (bg.type === 'gradient') {
    const angle = ((bg.angle ?? 135) * Math.PI) / 180;
    const x = Math.cos(angle); const y = Math.sin(angle);
    const g = ctx.createLinearGradient(
      cv.width / 2 - (x * cv.width) / 2, cv.height / 2 - (y * cv.height) / 2,
      cv.width / 2 + (x * cv.width) / 2, cv.height / 2 + (y * cv.height) / 2,
    );
    g.addColorStop(0, bg.from ?? base);
    g.addColorStop(1, bg.to ?? theme.colors.surface);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, cv.width, cv.height);
  } else {
    // pattern: solid base + a faint procedural pattern on top.
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, cv.width, cv.height);
    if (bg.pattern) drawPattern(bg.pattern, ctx, { w: cv.width, h: cv.height, theme, seed: 1 });
  }
  return cv.toDataURL('image/png');
}

/**
 * Per-page background (gradient or faint pattern texture), overriding the theme
 * background. Returns a data URL or null when the page uses a plain/solid bg.
 */
export function buildPageBackgroundDataUrl(page: AlbumPage, meta: AlbumMeta, theme: Theme): string | null {
  if (typeof document === 'undefined') return null;
  if (!page.backgroundGradient && !page.backgroundPattern) return null;
  const scale = Math.min(1, 1400 / meta.albumWidth);
  const cv = document.createElement('canvas');
  cv.width = Math.round(meta.albumWidth * scale);
  cv.height = Math.round(meta.albumHeight * scale);
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  const base = page.backgroundColor || theme.colors.background;
  if (page.backgroundGradient) {
    const angle = ((page.backgroundGradient.angle ?? 135) * Math.PI) / 180;
    const x = Math.cos(angle); const y = Math.sin(angle);
    const g = ctx.createLinearGradient(
      cv.width / 2 - (x * cv.width) / 2, cv.height / 2 - (y * cv.height) / 2,
      cv.width / 2 + (x * cv.width) / 2, cv.height / 2 + (y * cv.height) / 2,
    );
    g.addColorStop(0, page.backgroundGradient.from);
    g.addColorStop(1, page.backgroundGradient.to);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, cv.width, cv.height);
  } else {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, cv.width, cv.height);
  }
  if (page.backgroundPattern) drawPattern(page.backgroundPattern, ctx, { w: cv.width, h: cv.height, theme, seed: 2 });
  return cv.toDataURL('image/png');
}

function hashId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) | 0;
  return Math.abs(h) % 100000;
}

/**
 * Re-run an image's current filter stack, guarding against the WebGL backend's
 * texture-size limit. Fabric's GL helper canvas is `config.textureSize` square;
 * filtering an image LARGER than that silently truncates the output (a 6000px
 * tall photo lost its bottom third in the preview/export). Oversized images are
 * routed through the pixel-correct (CPU) Canvas2D backend instead.
 */
export function applyFiltersSafe(img: FabricImage): void {
  const limit = config.textureSize || 4096;
  const oversized = (img.width || 0) > limit || (img.height || 0) > limit;
  if (!oversized) {
    try { img.applyFilters(); } catch { /* filter backend unavailable */ }
    return;
  }
  let prev: ReturnType<typeof getFilterBackend> | null = null;
  try { prev = getFilterBackend(); } catch { prev = null; }
  try {
    setFilterBackend(new Canvas2dFilterBackend());
    img.applyFilters();
  } catch { /* filter backend unavailable */ } finally {
    if (prev) setFilterBackend(prev);
  }
}

/**
 * (Re)apply the FULL effects pipeline — named preset + adjust sliders — to a
 * live Fabric image. Used by the initial build and by the editor's in-place
 * effects updates (no canvas rebuild ⇒ no flicker while dragging a slider).
 */
export function applyEffects(img: FabricImage, pi: PageImage): void {
  const stack = buildEffectsFilters(pi.effects);
  // @ts-expect-error fabric filter typing is loose across the union
  img.filters = stack;
  if (stack.length || (img as unknown as { __hadFilters?: boolean }).__hadFilters) applyFiltersSafe(img);
  (img as unknown as { __hadFilters?: boolean }).__hadFilters = stack.length > 0;
  applyFilterMask(img);
}

/** The decoded Filter-brush mask attached to a Fabric photo by buildImageObject. */
type WithFilterMask = { pebbleFilterMask?: CanvasImageSource | null };

/**
 * ONE scratch canvas for applyFilterMask, reused across calls so a slider drag
 * does not allocate a photo-sized canvas per tick. Resized as needed; dropped
 * after a blend larger than SCRATCH_KEEP_PX (full-DPI export pages) so a huge
 * backing store is never retained.
 */
const SCRATCH_KEEP_PX = 2600 * 2600;
let blendScratch: HTMLCanvasElement | null = null;

/**
 * Filter brush (`PageImage.filterMask`): after Fabric has filtered the photo,
 * blend the ORIGINAL pixels back in through the mask, in place on Fabric's
 * filtered canvas (see maskBlend.ts) — result = original·(1−m) + filtered·m.
 * Runs after EVERY (re)filter, so the in-place slider updates, the initial
 * build and the restore after hold-to-compare all agree. When the filter stack
 * is empty Fabric draws the original element itself → nothing to blend
 * (hold-to-compare clears the stack, so it shows the original as before).
 * Pure 2D compositing on the 2D canvas Fabric hands back from BOTH backends
 * (WebGL copies its output into it), so no GL texture is created or leaked.
 */
export function applyFilterMask(img: FabricImage): void {
  const mask = (img as unknown as WithFilterMask).pebbleFilterMask;
  if (!mask) return;
  const el = img.getElement() as unknown;
  const orig = (img as unknown as { _originalElement?: unknown })._originalElement;
  if (!orig || el === orig || !(el instanceof HTMLCanvasElement)) return; // unfiltered → original shows
  try {
    if (!blendScratch) blendScratch = document.createElement('canvas');
    blendThroughMask(el, orig as CanvasImageSource, mask, null, blendScratch);
    img.set('dirty', true);
  } catch { /* 2D canvas unavailable → leave the fully filtered photo */ }
  if (blendScratch && blendScratch.width * blendScratch.height > SCRATCH_KEEP_PX) {
    blendScratch.width = 0; blendScratch.height = 0; blendScratch = null;
  }
}

/**
 * Build a Fabric image object. The source image is scaled UNIFORMLY (no stretch)
 * using its stored display box, and — when the image belongs to a slot — clipped
 * to the slot frame so it fills the frame and crops cleanly. Free images are not
 * clipped and remain fully movable.
 */
/**
 * The single source of truth for where a photo sits and how big it is, given the
 * photo's TRUE pixel size. Shared by the initial render and by in-place edits so
 * they can never disagree. ⚠⚠ Returns a UNIFORM scale → the photo never stretches.
 */
export function computeImagePlacement(pi: PageImage, imgW: number, imgH: number): { scale: number; left: number; top: number } {
  const iw = imgW || 1; const ih = imgH || 1;
  if (pi.slotRect && !pi.manual) {
    const f = pi.slotRect;
    const fCover = Math.max(f.width / iw, f.height / ih);
    const fContain = Math.min(f.width / iw, f.height / ih);
    // 'auto': fill the cell, but fit the WHOLE photo when filling would crop more
    // than ~1.7× (big photo in a small cell) — so it's never over-zoomed.
    const baseFit = pi.fit === 'cover' ? fCover
      : pi.fit === 'contain' ? fContain
        : (fCover / fContain > 1.7 ? fContain : fCover);
    const zoom = pi.coverZoom && pi.coverZoom > 0 ? pi.coverZoom : 1;
    const scale = baseFit * zoom;
    const dispW = iw * scale; const dispH = ih * scale;
    const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
    const fx = pi.focus ? clamp01(pi.focus.x) : 0.5;
    const fy = pi.focus ? clamp01(pi.focus.y) : 0.5;
    // Put the focal point at the frame centre, then clamp so the frame stays
    // covered (when the photo is larger than the frame on that axis); when the
    // photo is smaller than the frame on an axis (contain), centre it.
    let left = f.x + f.width / 2 - fx * dispW;
    let top = f.y + f.height / 2 - fy * dispH;
    left = dispW >= f.width ? Math.min(f.x, Math.max(f.x + f.width - dispW, left)) : f.x + (f.width - dispW) / 2;
    top = dispH >= f.height ? Math.min(f.y, Math.max(f.y + f.height - dispH, top)) : f.y + (f.height - dispH) / 2;
    return { scale, left, top };
  }
  // MANUAL slot photo, or FREE photo: the stored display box drives a uniform scale.
  const rw = pi.position.width / iw; const rh = pi.position.height / ih;
  const scale = pi.fit === 'contain' ? Math.min(rw, rh) : Math.max(rw, rh);
  return { scale, left: pi.position.x, top: pi.position.y };
}

/**
 * Erase-mask loader (PicsArt-style non-destructive eraser, see
 * `PageImage.eraseMask`). ⚠ Masks are read as the RAW PNG — NEVER through
 * `loadImageDataUrl` / `generateThumbnail`: that pipeline may emit JPEG, which
 * has no alpha channel and would turn the mask into "keep everything".
 * Cached by absolute path; safe because every mask save writes a NEW uniquely
 * named file (a changed mask is a changed path, so a hit is never stale).
 * The cache is a small LRU (each entry is a multi-MB base64 PNG and every Apply
 * creates a new path, so an unbounded map only ever grew). Erase and filter
 * masks have SEPARATE caches, so a page of photos with both never thrashes.
 * Resolves `null` for "no mask" — including a missing/unreadable file, which
 * must degrade to the plain photo, not a missing-photo placeholder. Failures
 * are not cached, so a mask written moments later is still picked up.
 * ⚠ A path that could escape the album folder (absolute, drive letter, `..`
 * segment, NUL) is refused as "no mask": a hand-edited .pebble must not be able
 * to make the renderer read arbitrary files.
 */
const MASK_CACHE_MAX = 12; // per cache
const eraseMaskCache = new Map<string, Promise<string | null>>();
const filterMaskCache = new Map<string, Promise<string | null>>();

/** True for a project-relative path that stays inside the album folder. */
function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.includes('\0')) return false;
  if (/^[\\/]/.test(rel) || /^[a-zA-Z]:/.test(rel)) return false; // absolute / UNC / drive
  return !rel.split(/[\\/]+/).some((seg) => seg === '..');
}

function loadMaskPng(cache: Map<string, Promise<string | null>>, sourceFolder: string | undefined, maskPath: string | undefined): Promise<string | null> {
  if (!maskPath || typeof window === 'undefined' || !window.pebble) return Promise.resolve(null);
  if (!isSafeRelativePath(maskPath)) return Promise.resolve(null);
  const abs = `${sourceFolder ?? ''}/${maskPath}`;
  const hit = cache.get(abs);
  if (hit) {
    // LRU touch: re-insert so it becomes the most recently used entry.
    cache.delete(abs);
    cache.set(abs, hit);
    return hit;
  }
  const p = window.pebble.readImageBase64(abs).catch(() => {
    if (cache.get(abs) === p) cache.delete(abs);
    return null;
  });
  cache.set(abs, p);
  while (cache.size > MASK_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return p;
}

export function loadEraseMask(sourceFolder: string | undefined, maskPath: string | undefined): Promise<string | null> {
  return loadMaskPng(eraseMaskCache, sourceFolder, maskPath);
}

/** Filter-brush mask loader (`PageImage.filterMask`): the same raw-PNG, LRU-cached,
 *  path-guarded loader as the erase mask (same storage rules), with its own cache. */
export function loadFilterMask(sourceFolder: string | undefined, maskPath: string | undefined): Promise<string | null> {
  return loadMaskPng(filterMaskCache, sourceFolder, maskPath);
}

/**
 * Bake an erase mask INTO the photo's pixels before Fabric ever sees it: the
 * photo is drawn at its natural size, then the mask (alpha = keep) is drawn
 * stretched over the whole canvas with `destination-in`, so erased areas become
 * transparent. Because the result is just "a photo with alpha" of the SAME
 * pixel size, everything downstream keeps working unchanged: the placement math
 * (`computeImagePlacement` sees identical width/height), filters + in-place
 * effects updates + hold-to-compare (they filter this baked element), the drop
 * shadow (follows the erased silhouette), clipPaths and shape masks.
 */
async function bakeEraseMask(dataUrl: string, maskUrl: string, crossOrigin: 'anonymous' | null): Promise<HTMLCanvasElement> {
  const [photo, mask] = await Promise.all([
    util.loadImage(dataUrl, { crossOrigin }),
    util.loadImage(maskUrl),
  ]);
  const w = photo.naturalWidth || photo.width;
  const h = photo.naturalHeight || photo.height;
  if (!w || !h || !(mask.naturalWidth || mask.width)) throw new Error('Undecodable photo or erase mask');
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.drawImage(photo, 0, 0, w, h);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(mask, 0, 0, w, h); // stretched over the WHOLE source photo
  ctx.globalCompositeOperation = 'source-over';
  return cv;
}

/**
 * Build a Fabric image object for a page photo. `maskUrl` (from
 * `loadEraseMask`) is the optional erase mask; it is baked into the pixels
 * first (see bakeEraseMask). An undecodable mask falls back to the plain photo.
 * With no mask the photo loads exactly as it always has.
 * `filterMaskUrl` (from `loadFilterMask`) is the optional Filter-brush mask: it
 * is decoded once and kept on the object, and `applyEffects` blends the
 * original back in through it after every filter pass (see applyFilterMask).
 * An undecodable filter mask falls back to "filter everywhere".
 */
export async function buildImageObject(pi: PageImage, dataUrl: string, maskUrl?: string | null, filterMaskUrl?: string | null): Promise<FabricImage> {
  // Only set crossOrigin for remote URLs; doing so for file:// or data: URLs can
  // make Chromium fail the load.
  const remote = /^https?:/i.test(dataUrl);
  let img: FabricImage | null = null;
  if (maskUrl) {
    try { img = new FabricImage(await bakeEraseMask(dataUrl, maskUrl, remote ? 'anonymous' : null)); } catch { img = null; /* bad mask → plain photo */ }
  }
  if (!img) img = await FabricImage.fromURL(dataUrl, remote ? { crossOrigin: 'anonymous' } : {});
  if (filterMaskUrl) {
    try {
      const fm = await util.loadImage(filterMaskUrl);
      if (fm.naturalWidth || fm.width) (img as unknown as WithFilterMask).pebbleFilterMask = fm;
    } catch { /* bad filter mask → filter everywhere */ }
  }
  const { position } = pi;
  const imgW = img.width || 1;
  const imgH = img.height || 1;
  const { scale, left, top } = computeImagePlacement(pi, imgW, imgH);

  // ⚠ Flips are set EXPLICITLY (flipX/flipY + positive scale), never as a
  // negative scale: Fabric v6's `_set` TOGGLES flipX/flipY every time it is given
  // a negative scale, so re-applying the same "negative scale" on an in-place
  // update un-flipped (then re-flipped…) the photo. The flip mirrors the content
  // about the object's CENTRE; left/top/box stay where they are.
  img.set({
    left, top,
    scaleX: Math.abs(scale), scaleY: Math.abs(scale),
    flipX: !!position.flipX, flipY: !!position.flipY,
    angle: position.rotation,
    opacity: pi.opacity,
    // Blend tab: how the photo mixes with what is below ('source-over' = normal).
    globalCompositeOperation: pi.blendMode && pi.blendMode !== 'normal' ? pi.blendMode : 'source-over',
    originX: 'left',
    originY: 'top',
  });

  const clip = buildImageClip(pi, imgW, imgH, scale);
  if (clip) img.clipPath = clip;

  applyEffects(img, pi);
  if (pi.shadow) {
    img.set('shadow', new Shadow({
      color: colorWithOpacity(pi.shadow.color, pi.shadow.opacity), blur: pi.shadow.blur,
      offsetX: pi.shadow.offsetX, offsetY: pi.shadow.offsetY,
    }));
  }
  (img as unknown as { pebbleId: string; pebbleType: string }).pebbleId = pi.id;
  (img as unknown as { pebbleType: string }).pebbleType = 'image';
  return img;
}

/**
 * The photo's clip (absolute canvas coords unless noted) — ONE builder for the
 * initial render and the editor's in-place updates, so they never disagree.
 * Precedence: angled slots use a polygon clip (diagonal/creative cuts) > shape
 * masks (circle/heart/slant…) fitted to the VISIBLE bounds > slots use a
 * rounded rect > free photos use a RELATIVE rounded clip so the rounding rotates
 * with the photo. An edge fade (`effects.fade`) is applied ON TOP of whichever
 * clip results (a fading free photo with no radius gets a plain relative box).
 * Returns undefined when the photo is unclipped.
 */
export function buildImageClip(pi: PageImage, imgW: number, imgH: number, scale?: number): FabricObject | undefined {
  const iw = imgW || 1; const ih = imgH || 1;
  const sc = Math.abs(scale ?? computeImagePlacement(pi, iw, ih).scale) || 1;
  const fade = normalizeFade(pi.effects?.fade);
  let clip: FabricObject | undefined;
  let local = false;
  if (pi.clipPolygon && pi.clipPolygon.length >= 3) {
    clip = new Polygon(pi.clipPolygon.map((p) => ({ x: p.x, y: p.y })), { absolutePositioned: true });
  } else if (pi.maskId) {
    // The mask is fitted to the photo's VISIBLE bounds (not the raw slot), so a
    // contain-fit photo in a big slot gets the shape on the photo itself.
    clip = buildMaskPath(pi.maskId, displayRectOf(pi, iw, ih), pi.maskSkew);
  } else if (pi.slotRect) {
    const r = pi.slotRect;
    const radius = pi.border?.radius ?? 0;
    clip = new Rect({
      left: r.x, top: r.y, width: r.width, height: r.height,
      rx: radius, ry: radius, absolutePositioned: true,
    });
  } else if (pi.border && pi.border.radius > 0) {
    // Free/rotated photo: relative rounded clip (inherits the image's rotation),
    // so corner radius is respected even on a tilted photo.
    const r = pi.border.radius / sc;
    clip = new Rect({ width: iw, height: ih, rx: r, ry: r, originX: 'center', originY: 'center' });
    local = true;
  } else if (fade) {
    clip = new Rect({ width: iw, height: ih, originX: 'center', originY: 'center' });
    local = true;
  }
  if (clip && fade) {
    if (local) applyFadeToClip(clip, fade, { x: -iw / 2, y: -ih / 2, width: iw, height: ih }, { local: true, flipX: !!pi.position.flipX, flipY: !!pi.position.flipY });
    else applyFadeToClip(clip, fade, displayRectOf(pi, iw, ih));
  }
  return clip;
}

/** Frame rect for an image: the slot frame if present, else the image box. */
function frameOf(pi: PageImage) {
  return pi.slotRect ?? { x: pi.position.x, y: pi.position.y, width: pi.position.width, height: pi.position.height };
}

export interface ChromeRect { x: number; y: number; width: number; height: number }

/**
 * The photo's VISIBLE bounds: where the pixels actually are on the page —
 * the true display box (from the same placement math as the photo itself)
 * intersected with the slot frame when there is one. Borders, decorative
 * frames and the vignette are drawn on THIS rect, so they hug the image
 * exactly like the shadow does — a contain-fit photo inside a full-page cover
 * slot gets its frame on the photo, not around the whole page.
 */
export function displayRectOf(pi: PageImage, imgW: number, imgH: number): ChromeRect {
  const { scale, left, top } = computeImagePlacement(pi, imgW || 1, imgH || 1);
  const disp = { x: left, y: top, width: (imgW || 1) * Math.abs(scale), height: (imgH || 1) * Math.abs(scale) };
  const f = pi.slotRect;
  if (!f) return disp;
  const x1 = Math.max(f.x, disp.x); const y1 = Math.max(f.y, disp.y);
  const x2 = Math.min(f.x + f.width, disp.x + disp.width);
  const y2 = Math.min(f.y + f.height, disp.y + disp.height);
  if (x2 <= x1 || y2 <= y1) return { x: f.x, y: f.y, width: f.width, height: f.height };
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/**
 * A stroked outline that TRACES the shape mask (dotted ellipse, dashed heart…).
 * Used for both line borders and — as a stylised fallback — decorative frames
 * on masked photos, so the frame follows the shape instead of staying a
 * rectangle around the old frame.
 */
function buildMaskOutline(pi: PageImage, rect: ChromeRect, opts: { color: string; width: number; dash?: number[] | null; round?: boolean }): Path {
  const p = new Path(maskPathData(pi.maskId!, rect.width, rect.height, pi.maskSkew), {
    left: rect.x, top: rect.y, originX: 'left', originY: 'top',
    angle: pi.slotRect ? 0 : pi.position.rotation,
    fill: 'transparent', stroke: opts.color, strokeWidth: opts.width,
    selectable: false, evented: false, objectCaching: false,
  });
  if (opts.dash) p.strokeDashArray = opts.dash;
  if (opts.round) p.strokeLineCap = 'round';
  (p as unknown as { pebbleId: string; pebbleType: string }).pebbleId = pi.id;
  (p as unknown as { pebbleType: string }).pebbleType = 'border';
  return p;
}

/**
 * Build the border. It hugs the photo's VISIBLE bounds (pass `rect` from
 * displayRectOf — falls back to the slot/box), follows the photo's rotation
 * (free photos), respects corner radius, and supports solid / dashed / dotted
 * styles. When a shape mask is active the border TRACES the mask outline.
 */
export function buildBorderRect(pi: PageImage, rect?: ChromeRect): FabricObject | null {
  // 'pattern' borders are decorative SVG frames (see buildBorderFrameImage).
  if (!pi.border || pi.border.style === 'none' || pi.border.style === 'pattern' || pi.border.width <= 0) return null;
  const useFrame = !!pi.slotRect;
  const f = rect ?? frameOf(pi);
  const w = pi.border.width;
  if (pi.clipPolygon && pi.clipPolygon.length >= 3) {
    // Diagonal / angled cell: the line traces the polygon cut (a rectangle
    // around a slanted cell would float off its edges).
    const dash = pi.border.style === 'dashed' ? [w * 2.2, w * 1.6]
      : pi.border.style === 'dotted' ? [0.1, w * 1.8] : undefined;
    const poly = new Polygon(pi.clipPolygon.map((q) => ({ x: q.x, y: q.y })), {
      fill: 'transparent', stroke: pi.border.color, strokeWidth: w, strokeLineJoin: 'miter',
      strokeDashArray: dash, strokeLineCap: pi.border.style === 'dotted' ? 'round' : 'butt',
      selectable: false, evented: false, objectCaching: false,
    });
    (poly as unknown as { pebbleId: string; pebbleType: string }).pebbleId = pi.id;
    (poly as unknown as { pebbleType: string }).pebbleType = 'border';
    return poly;
  }
  if (pi.maskId) {
    // Follow the mask shape: same stroke styling, drawn along the mask path.
    const dash = pi.border.style === 'dashed' ? [w * 2.2, w * 1.6]
      : pi.border.style === 'dotted' ? [0.1, w * 1.8] : null;
    return buildMaskOutline(pi, f, { color: pi.border.color, width: w, dash, round: pi.border.style === 'dotted' });
  }
  // Gradient or solid stroke.
  let stroke: NonNullable<ConstructorParameters<typeof Rect>[0]>['stroke'] = pi.border.color;
  if (pi.border.gradient) {
    const a = ((pi.border.gradient.angle ?? 0) * Math.PI) / 180;
    const dx = Math.cos(a) / 2; const dy = Math.sin(a) / 2;
    stroke = new Gradient({
      type: 'linear', gradientUnits: 'percentage',
      coords: { x1: 0.5 - dx, y1: 0.5 - dy, x2: 0.5 + dx, y2: 0.5 + dy },
      colorStops: [
        { offset: 0, color: pi.border.gradient.from },
        { offset: 1, color: pi.border.gradient.to },
      ],
    });
  }
  const opts: ConstructorParameters<typeof Rect>[0] = {
    left: f.x, top: f.y, width: f.width, height: f.height,
    angle: useFrame ? 0 : pi.position.rotation,
    originX: 'left', originY: 'top',
    fill: 'transparent', stroke, strokeWidth: w,
    rx: pi.border.radius, ry: pi.border.radius,
    selectable: false, evented: false,
  };
  if (pi.border.style === 'dashed') opts.strokeDashArray = [w * 2.2, w * 1.6];
  else if (pi.border.style === 'dotted') { opts.strokeDashArray = [0.1, w * 1.8]; opts.strokeLineCap = 'round'; }
  const r = new Rect(opts);
  if (pi.border.style === 'double') makeDoubleLine(r, w, pi.border.radius || 0);
  return r;
}

/** Trace a (rounded) rectangle sub-path. */
function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr); ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr); ctx.arcTo(x, y, x + w, y, rr); ctx.closePath();
}

/**
 * 'double' border: two parallel lines, each ~width/3 thick — the outer on the
 * border edge, the inner inset by 2×width. Done as a render override on the Rect
 * so live resizing (set width/height) keeps working; gradient strokes still apply.
 */
function makeDoubleLine(rect: Rect, w: number, radius: number) {
  const self = rect as unknown as { width: number; height: number; strokeWidth: number; _render: (ctx: CanvasRenderingContext2D) => void; _renderPaintInOrder: (ctx: CanvasRenderingContext2D) => void };
  const lw = Math.max(1, w / 3); const inset = 2 * w;
  self._render = (ctx) => {
    const W = self.width; const H = self.height;
    ctx.beginPath();
    roundRectPath(ctx, -W / 2, -H / 2, W, H, radius);
    if (W > inset * 2 + lw && H > inset * 2 + lw) roundRectPath(ctx, -W / 2 + inset, -H / 2 + inset, W - inset * 2, H - inset * 2, Math.max(0, radius - inset));
    const sw = self.strokeWidth; self.strokeWidth = lw;
    self._renderPaintInOrder(ctx);
    self.strokeWidth = sw;
  };
}

/**
 * Build a decorative border-FRAME for `style: 'pattern'` borders, on the
 * photo's VISIBLE bounds (pass `rect` from displayRectOf). The SVG is generated
 * at the rect's exact pixel size so the motif tiles without stretching. On a
 * shape-masked photo the motif can't bend around the shape, so the frame
 * renders as a dotted outline TRACING the mask instead (same colour/weight).
 */
export async function buildBorderFrameImage(pi: PageImage, rect?: ChromeRect): Promise<FabricObject | null> {
  if (!pi.border || pi.border.style !== 'pattern' || !pi.border.frameId) return null;
  const f = rect ?? frameOf(pi);
  const def = getBorderFrame(pi.border.frameId);
  const t = Math.max(8, (pi.border.width || 18) * (def?.thicknessFactor ?? 1));
  const maskId = pi.maskId;
  // Frames that trace masks themselves (hairlines, foil, pearls…) get the mask
  // outline; offset frames get a gap = border padding (or the border width).
  const art = borderFrameArt(pi.border.frameId, f.width, f.height, pi.border.color, t, {
    gap: (pi.border.padding ?? 0) > 0 ? pi.border.padding : (pi.border.width || 18),
    maskPath: maskId ? (w, h) => maskPathData(maskId, w, h, pi.maskSkew) : undefined,
  });
  if (!art) {
    if (!maskId) return null;
    const w = Math.max(4, Math.round(t * 0.45));
    const p = buildMaskOutline(pi, f, { color: pi.border.color, width: w, dash: [0.1, w * 1.9], round: true });
    (p as unknown as { pebbleType: string }).pebbleType = 'borderframe';
    return p;
  }
  const img = await FabricImage.fromURL(`data:image/svg+xml;utf8,${encodeURIComponent(art.svg)}`);
  const angle = pi.slotRect ? 0 : pi.position.rotation;
  // An outset frame's top-left sits at (-o, -o) in the photo's (rotated) frame.
  const o = art.outset; const a = (angle * Math.PI) / 180;
  img.set({
    left: f.x - o * Math.cos(a) + o * Math.sin(a), top: f.y - o * Math.sin(a) - o * Math.cos(a),
    originX: 'left', originY: 'top', angle,
    scaleX: 1, scaleY: 1, selectable: false, evented: false,
  });
  (img as unknown as { pebbleId: string; pebbleType: string }).pebbleId = pi.id;
  (img as unknown as { pebbleType: string }).pebbleType = 'borderframe';
  // Live-drag code that re-fits frames to the photo box can read this to keep the gap.
  (img as unknown as { pebbleOutset: number }).pebbleOutset = o;
  return img;
}

/**
 * Per-image VIGNETTE overlay: a radial-gradient rect over the photo's frame
 * (transparent centre → darkened edges). Fabric has no vignette filter, so this
 * object — built identically by the editor and the exporter — provides it.
 */
export function buildVignetteOverlay(pi: PageImage, rect?: ChromeRect): Rect | null {
  const amount = Math.max(0, Math.min(1, pi.effects?.vignette ?? 0));
  if (!amount) return null;
  const f = rect ?? frameOf(pi);
  const cx = f.width / 2; const cy = f.height / 2;
  const r = Math.sqrt(cx * cx + cy * cy);
  const overlay = new Rect({
    left: f.x, top: f.y, width: f.width, height: f.height,
    originX: 'left', originY: 'top',
    angle: pi.slotRect ? 0 : pi.position.rotation,
    rx: pi.border?.radius ?? 0, ry: pi.border?.radius ?? 0,
    selectable: false, evented: false,
    fill: new Gradient({
      type: 'radial',
      coords: { x1: cx, y1: cy, r1: r * 0.45, x2: cx, y2: cy, r2: r },
      colorStops: [
        { offset: 0, color: 'rgba(0,0,0,0)' },
        { offset: 1, color: `rgba(0,0,0,${(0.85 * amount).toFixed(3)})` },
      ],
    }),
  });
  if (pi.maskId) overlay.clipPath = buildMaskPath(pi.maskId, f, pi.maskSkew);
  // A fading photo's vignette fades with it (else dark corners hang on the page).
  const fade = normalizeFade(pi.effects?.fade);
  if (fade) {
    const vc = (overlay.clipPath ?? new Rect({ left: f.x, top: f.y, width: f.width, height: f.height, absolutePositioned: true })) as FabricObject;
    if (!pi.slotRect && pi.position.rotation) {
      // Rotated free photo: fade in the overlay's own (rotated) frame.
      const lc = new Rect({ width: f.width, height: f.height, originX: 'center', originY: 'center' });
      applyFadeToClip(lc, fade, { x: -f.width / 2, y: -f.height / 2, width: f.width, height: f.height }, { local: true, flipX: !!pi.position.flipX, flipY: !!pi.position.flipY });
      overlay.clipPath = lc;
    } else {
      applyFadeToClip(vc, fade, f);
      overlay.clipPath = vc;
    }
  }
  (overlay as unknown as { pebbleId: string; pebbleType: string }).pebbleId = pi.id;
  (overlay as unknown as { pebbleType: string }).pebbleType = 'vignette';
  return overlay;
}

/** True for full-page wash decorations that must sit BEHIND photos. */
function isWashOverlay(id: string, mode?: string): boolean {
  return mode === 'center_background' || (!id.startsWith('user_') && id.includes('wash'));
}

async function placeOverlay(
  out: FabricImage[], url: string, left: number, top: number, w: number, h: number,
  opacity: number, angle = 0, originX: 'left' | 'center' | 'right' = 'left', originY: 'top' | 'center' | 'bottom' = 'top',
  crisp = false,
) {
  const img = await FabricImage.fromURL(url);
  img.set({ left, top, angle, originX, originY, opacity, selectable: false, evented: false,
    scaleX: w / (img.width || 1), scaleY: h / (img.height || 1) });
  // Full-page hairline art: skip Fabric's (size-capped) object cache so fine
  // lines are drawn straight from the vector at export resolution.
  if (crisp) img.objectCaching = false;
  out.push(img);
}

const OVERLAY_POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'top', 'bottom'];

/**
 * Per-decoration overrides for svg_overlay patterns, read from `decoration.params`
 * (contract shared with the MCP `add_pattern` tool). Every key is optional;
 * missing / invalid keys fall back to the catalog (patterns.json) behaviour.
 *   opacity   — 0..1, replaces the catalog opacity
 *   color     — hex (or a `theme.*` token): replaces the theme art colour / catalog
 *               tint / accent (ignored by `tint: false` overlays, which keep their own
 *               colours — except `recolor: "gold"` art, whose gold foil is recoloured)
 *   finish    — 'flat' paints the art in one solid colour (default: shaded foil)
 *   scale     — multiplier on the catalog `scaleFactor` (corners) / band height (top/bottom)
 *   positions — subset of top-left|top-right|bottom-left|bottom-right|top|bottom,
 *               replaces the catalog positions (only for positioned overlays)
 */
export interface OverlayOverrides { opacity?: number; color?: string; scale?: number; positions?: string[]; finish?: ArtFinish }
export function overlayOverrides(params: Record<string, unknown> | undefined, theme: Theme): OverlayOverrides {
  const p = params ?? {};
  const o: OverlayOverrides = {};
  if (typeof p.opacity === 'number' && Number.isFinite(p.opacity)) o.opacity = Math.max(0, Math.min(1, p.opacity));
  if (typeof p.color === 'string') {
    const c = p.color.trim();
    if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c)) o.color = c;
    else if (c.startsWith('theme.')) o.color = resolveColor(c, theme);
  }
  if (typeof p.scale === 'number' && Number.isFinite(p.scale) && p.scale > 0) o.scale = Math.min(5, p.scale);
  if (p.finish === 'flat') o.finish = 'flat';
  if (Array.isArray(p.positions)) {
    const v = [...new Set(p.positions.filter((x): x is string => typeof x === 'string' && OVERLAY_POSITIONS.includes(x)))];
    if (v.length) o.positions = v;
  }
  return o;
}

type OverlayDef = NonNullable<ReturnType<typeof getPattern>>;

/**
 * Data URL for an svg_overlay, honouring the colour chain (decoration override >
 * theme art colour `colors.decor` > catalog colour > theme accent), the finish,
 * `recolor: "gold"` art and fit boxes.
 */
function overlayUrlFor(def: OverlayDef, theme: Theme, ov: OverlayOverrides, box: { w: number; h: number }): string | null {
  const decor = themeArtColor(theme);
  const color = ov.color ?? decor ?? def.color ?? resolveColor('theme.accent', theme);
  const raw = def.tint === false;
  // Fixed-gold art: recolour only when something asks for a colour / flat finish.
  const gold = raw && def.recolor === 'gold' && (ov.color || decor || ov.finish === 'flat') ? (ov.color ?? decor ?? ART_GOLD) : undefined;
  return overlayDataUrl(def.id, color, { raw, box: def.fit ? box : undefined, finish: ov.finish, gold });
}

/**
 * Raster (PNG) overlay — `image_overlay` patterns. Colours are never touched and
 * the aspect ratio is never distorted (except top/bottom bands, which stretch to
 * the page width × bandFactor):
 *   • wash / full_frame (no positions): fitted INSIDE the page box (contain),
 *     centred — a square PNG on a square album covers the page exactly;
 *   • corner positions: width = page width × scaleFactor × scale, height from the
 *     PNG's aspect, anchored at the corner and rotated 0/90/180/270 like svg corners;
 *   • top / bottom: stretched to page width × (page height × bandFactor × scale).
 * Opacity: params.opacity ?? catalog opacity ?? 1.
 */
async function placeImageOverlay(
  out: FabricImage[], def: OverlayDef, ov: OverlayOverrides, W: number, H: number, wash: boolean,
): Promise<void> {
  const url = await overlayImageUrl(def.asset);
  if (!url) return;
  const opacity = ov.opacity ?? def.opacity ?? 1;
  const probe = await FabricImage.fromURL(url);
  const iw = probe.width || 1; const ih = probe.height || 1;
  const put = (left: number, top: number, w: number, h: number, angle = 0, originX: 'left' | 'right' = 'left', originY: 'top' | 'bottom' = 'top') => {
    const img = new FabricImage(probe.getElement() as HTMLImageElement);
    img.set({ left, top, angle, originX, originY, opacity, selectable: false, evented: false, scaleX: w / iw, scaleY: h / ih });
    img.objectCaching = false;
    out.push(img);
  };
  const positions = !wash && def.positions?.length ? (ov.positions ?? def.positions) : undefined;
  const k = ov.scale ?? 1;
  if (positions) {
    const cw = W * (def.scaleFactor ?? 0.18) * k; const ch = cw * (ih / iw);
    const bh = H * (def.bandFactor ?? 0.06) * k;
    for (const pos of positions) {
      if (pos === 'top-left') put(0, 0, cw, ch, 0);
      else if (pos === 'top-right') put(W, 0, cw, ch, 90);
      else if (pos === 'bottom-right') put(W, H, cw, ch, 180);
      else if (pos === 'bottom-left') put(0, H, cw, ch, 270);
      else if (pos === 'top') put(0, 0, W, bh);
      else if (pos === 'bottom') {
        if (def.flipBottom) put(W, H, W, bh, 180);
        else put(0, H, W, bh, 0, 'left', 'bottom');
      }
    }
  } else if (wash || def.mode === 'full_frame') {
    const s = Math.min(W / iw, H / ih) * k;
    const w = iw * s; const h = ih * s;
    put((W - w) / 2, (H - h) / 2, w, h);
  }
}

/**
 * Background wash overlays (soft, low-opacity) — added BEFORE photos so they
 * never tint or cover the images.
 */
export async function buildSvgBackgroundObjects(page: AlbumPage, meta: AlbumMeta, theme: Theme): Promise<FabricImage[]> {
  const out: FabricImage[] = [];
  const W = meta.albumWidth; const H = meta.albumHeight;
  for (const d of page.decorations) {
    if (!d.visible) continue;
    const def = getPattern(d.renderer ?? '');
    if (def?.type === 'image_overlay') {
      if (isWashOverlay(def.id, def.mode as string)) await placeImageOverlay(out, def, overlayOverrides(d.params, theme), W, H, true);
      continue;
    }
    if (!def || def.type !== 'svg_overlay') continue;
    if (!isWashOverlay(def.id, def.mode as string)) continue;
    const ov = overlayOverrides(d.params, theme);
    const url = overlayUrlFor(def, theme, ov, { w: W, h: H });
    if (!url) continue;
    const catalog = def.opacity ?? 0.1;
    // Legacy accent-tinted washes are capped faint; fit art carries its own strength.
    const opacity = ov.opacity ?? (def.fit ? catalog : Math.min(0.12, catalog));
    await placeOverlay(out, url, 0, 0, W, H, opacity);
  }
  return out;
}

/**
 * Edge/frame SVG decorations (corners, frames, scallop bands, ribbons) — added
 * ON TOP of photos but only at the page edges, so they never cover the subject.
 */
export async function buildSvgOverlayObjects(page: AlbumPage, meta: AlbumMeta, theme: Theme): Promise<FabricImage[]> {
  const out: FabricImage[] = [];
  const W = meta.albumWidth; const H = meta.albumHeight;
  for (const d of page.decorations) {
    if (!d.visible) continue;
    const def = getPattern(d.renderer ?? '');
    if (def?.type === 'image_overlay') {
      if (!isWashOverlay(def.id, def.mode as string)) await placeImageOverlay(out, def, overlayOverrides(d.params, theme), W, H, false);
      continue;
    }
    if (!def || def.type !== 'svg_overlay') continue;
    if (isWashOverlay(def.id, def.mode as string)) continue; // handled as background
    const ov = overlayOverrides(d.params, theme);
    const url = overlayUrlFor(def, theme, ov, { w: W, h: H });
    if (!url) continue;
    const opacity = ov.opacity ?? (def.opacity as number) ?? d.opacity ?? 0.85;
    const positions = def.positions?.length ? (ov.positions ?? def.positions) : undefined;
    const mode = def.mode as string | undefined;
    const scale = ov.scale ?? 1;

    if (def.id === 'scallop_border') {
      // Thin decorative bands at the very top and bottom only (never stretched
      // across the whole page).
      const band = H * 0.05 * scale;
      await placeOverlay(out, url, 0, 0, W, band, opacity);
      await placeOverlay(out, url, 0, H, W, band, opacity, 180, 'right', 'top');
    } else if (positions && positions.length) {
      const s = (def.scaleFactor ?? 0.18) * scale;
      const cw = W * s; const ch = cw;
      const bh = H * (def.bandFactor ?? 0.06) * scale;
      // Fit bands are generated at the band's own aspect ratio (one URL per box).
      const bandUrl = def.fit ? overlayUrlFor(def, theme, ov, { w: W, h: bh }) ?? url : url;
      for (const pos of positions) {
        if (pos === 'top-left') await placeOverlay(out, url, 0, 0, cw, ch, opacity, 0);
        else if (pos === 'top-right') await placeOverlay(out, url, W, 0, cw, ch, opacity, 90);
        else if (pos === 'bottom-right') await placeOverlay(out, url, W, H, cw, ch, opacity, 180);
        else if (pos === 'bottom-left') await placeOverlay(out, url, 0, H, cw, ch, opacity, 270);
        else if (pos === 'top') await placeOverlay(out, bandUrl, 0, 0, W, bh, opacity);
        else if (pos === 'bottom') {
          if (def.flipBottom) await placeOverlay(out, bandUrl, 0, H, W, bh, opacity, 180, 'right', 'top');
          else await placeOverlay(out, bandUrl, 0, H, W, bh, opacity, 0, 'left', 'bottom');
        }
      }
    } else if (mode === 'full_frame') {
      // Ornate/lace frames are edge-only by design (transparent centre). Legacy
      // stretched frames are capped at 0.7; fit frames use their opacity as-is.
      await placeOverlay(out, url, 0, 0, W, H, ov.opacity ?? (def.fit ? opacity : Math.min(0.7, opacity)), 0, 'left', 'top', !!def.fit);
    }
  }
  return out;
}

/** A decoration with the shape the sticker builders need. */
type StickerDeco = { id: string; params: Record<string, unknown>; position: { x: number; y: number; width: number; height: number; rotation: number }; opacity: number };

/** Build a sticker/object decoration (emoji or unicode glyph) as a Fabric text. */
export function buildStickerObject(d: StickerDeco): Textbox {
  const glyph = String(d.params.emoji ?? d.params.glyph ?? '★');
  const t = new Textbox(glyph, {
    left: d.position.x, top: d.position.y,
    fontSize: d.position.width || 80, angle: d.position.rotation,
    opacity: d.opacity, editable: false, fill: '#000',
  });
  (t as unknown as { pebbleId: string; pebbleType: string }).pebbleId = d.id;
  (t as unknown as { pebbleType: string }).pebbleType = 'decoration';
  return t;
}

/**
 * Build a sticker object. When the decoration references an SVG sticker
 * (`params.svg = '<id>'`) it is loaded as an image and scaled UNIFORMLY to fit
 * its box — so a non-square sticker keeps its true aspect ratio and never
 * stretches. Otherwise it falls back to the emoji/glyph text sticker.
 * Tintable line art is painted in its colour (override > theme art colour >
 * native gold) — pass the album `theme` so un-overridden art follows it.
 */
export async function buildStickerObjectAsync(d: StickerDeco, theme?: Theme | null): Promise<FabricImage | Textbox> {
  // Custom (cutout) sticker: an absolute PNG path from the My Stickers library.
  const file = typeof d.params.file === 'string' ? d.params.file : undefined;
  if (file) {
    try {
      const dataUrl = await window.pebble.readImageBase64(file);
      const img = await FabricImage.fromURL(dataUrl);
      const iw = img.width || 1; const ih = img.height || 1;
      const scale = Math.min((d.position.width || iw) / iw, (d.position.height || ih) / ih);
      img.set({
        left: d.position.x, top: d.position.y, originX: 'left', originY: 'top',
        scaleX: scale, scaleY: scale, angle: d.position.rotation, opacity: d.opacity,
      });
      (img as unknown as { pebbleId: string; pebbleType: string }).pebbleId = d.id;
      (img as unknown as { pebbleType: string }).pebbleType = 'decoration';
      return img;
    } catch { /* missing file → fall through to the glyph fallback */ }
  }
  const svgId = typeof d.params.svg === 'string' ? d.params.svg : undefined;
  if (svgId) {
    const url = await stickerUrl(svgId, stickerTint(d.params, theme));
    if (url) {
      const img = await FabricImage.fromURL(url);
      const iw = img.width || 1; const ih = img.height || 1;
      const scale = Math.min((d.position.width || iw) / iw, (d.position.height || ih) / ih);
      img.set({
        left: d.position.x, top: d.position.y, originX: 'left', originY: 'top',
        scaleX: scale, scaleY: scale, angle: d.position.rotation, opacity: d.opacity,
      });
      (img as unknown as { pebbleId: string; pebbleType: string }).pebbleId = d.id;
      (img as unknown as { pebbleType: string }).pebbleType = 'decoration';
      return img;
    }
  }
  return buildStickerObject(d);
}

/** Fold a 0..1 opacity into a colour's alpha (keeps any alpha it already has). */
function colorWithOpacity(color: string, opacity?: number): string {
  if (typeof opacity !== 'number' || opacity >= 1) return color;
  const c = new Color(color);
  return c.setAlpha(c.getAlpha() * Math.max(0, opacity)).toRgba();
}

/** Apply a CSS-like text-transform to the DISPLAYED text (stored content untouched). */
export function displayText(content: string, tt?: TextBlock['style']['textTransform']): string {
  if (tt === 'uppercase') return content.toUpperCase();
  if (tt === 'lowercase') return content.toLowerCase();
  if (tt === 'capitalize') return content.replace(/(^|\s)(\S)/g, (_m, sp: string, ch: string) => sp + ch.toUpperCase());
  return content;
}

/** Build a Fabric Textbox for a text block. */
export function buildTextObject(tb: TextBlock): FabricObject {
  const s = tb.style;
  const shown = displayText(tb.content, s.textTransform);
  // PicsArt-style "Bend": non-zero curve renders each character along an arc.
  if (s.curve) return buildCurvedTextGroup(shown === tb.content ? tb : { ...tb, content: shown });
  const opts: ConstructorParameters<typeof Textbox>[1] = {
    left: tb.position.x, top: tb.position.y, width: tb.position.width,
    angle: tb.position.rotation,
    fontFamily: s.fontFamily, fontSize: s.fontSize,
    fontWeight: s.fontWeight, fontStyle: s.fontStyle,
    fill: s.color, textAlign: s.align,
    lineHeight: s.lineHeight, charSpacing: s.letterSpacing * 10,
    opacity: s.opacity,
  };
  // Legibility kit: background plate, outline (stroke behind fill), drop shadow.
  if (s.background) opts.backgroundColor = s.background;
  if (s.textStroke && s.textStroke.width > 0) {
    opts.stroke = s.textStroke.color; opts.strokeWidth = s.textStroke.width; opts.paintFirst = 'stroke';
  }
  const t = new Textbox(shown, opts);
  if (s.textShadow) {
    t.set('shadow', new Shadow({ color: s.textShadow.color, blur: s.textShadow.blur, offsetX: s.textShadow.offsetX, offsetY: s.textShadow.offsetY }));
  }
  (t as unknown as { pebbleId: string; pebbleType: string }).pebbleId = tb.id;
  (t as unknown as { pebbleType: string }).pebbleType = 'text';
  return t;
}

/**
 * Render a page to a full-resolution PNG data URL on an offscreen StaticCanvas.
 * Used by the exporter; `dpiScale` multiplies album px to reach target DPI.
 */
export async function renderPageStatic(
  page: AlbumPage, meta: AlbumMeta, theme: Theme, load: ImageLoader, dpiScale = 1,
): Promise<string> {
  // Video pages (add-on): their own, separate drawing — page look + first frame + texts.
  if (page.type === 'video') return renderVideoPageStatic(page, meta, theme, load, dpiScale);
  await ensureFontsLoaded();
  // ⚠ Scale via the VIEWPORT TRANSFORM (exactly like the interactive editor),
  // NOT via a toDataURL `multiplier`. A fractional multiplier does not scale
  // `absolutePositioned` clipPaths, so clipped photos were truncated to their top
  // portion in the low-res page-turn preview (cream page showing below). Sizing
  // the canvas + zooming the viewport keeps clips correct at any scale (down or up).
  const s = dpiScale > 0 ? dpiScale : 1;
  const canvas = new StaticCanvas(undefined, {
    width: Math.max(1, Math.round(meta.albumWidth * s)),
    height: Math.max(1, Math.round(meta.albumHeight * s)),
    backgroundColor: page.backgroundColor || theme.colors.background,
  });
  if (s !== 1) canvas.setViewportTransform([s, 0, 0, s, 0, 0]);

  // Page background: a per-page gradient/texture overrides the theme background;
  // otherwise the theme's distinct background shows when no solid colour is set.
  {
    const pageBg = buildPageBackgroundDataUrl(page, meta, theme)
      || (!page.backgroundColor ? buildThemeBackground(meta, theme) : null);
    if (pageBg) {
      const tImg = await FabricImage.fromURL(pageBg);
      tImg.set({ left: 0, top: 0, scaleX: meta.albumWidth / (tImg.width || 1), scaleY: meta.albumHeight / (tImg.height || 1), selectable: false, evented: false });
      canvas.add(tImg);
    }
  }

  const bg = buildBackgroundDataUrl(page, meta, theme);
  if (bg) {
    const bgImg = await FabricImage.fromURL(bg);
    bgImg.set({ left: 0, top: 0, scaleX: meta.albumWidth / (bgImg.width || 1), scaleY: meta.albumHeight / (bgImg.height || 1), selectable: false });
    canvas.add(bgImg);
  }
  // ALL decoration art (washes + corners/frames/scallop borders) sits BEHIND the
  // photos so patterns never cover the images. Only stickers go in front.
  for (const wb of await buildSvgBackgroundObjects(page, meta, theme)) canvas.add(wb);
  for (const ov of await buildSvgOverlayObjects(page, meta, theme)) canvas.add(ov);
  // Lines & shapes flagged `behind` sit on the page art, under the photos.
  for (const d of shapesOf(page.decorations, true)) canvas.add(buildShapeObject(d));

  const ordered = [...page.images].sort((a, b) => a.zIndex - b.zIndex);
  for (const pi of ordered) {
    if (!pi.visible) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const url = await load(displayFile(pi)); // the chosen AI version, else the original
      // Erase mask (raw PNG, never the thumbnail pipeline) — null when absent/unreadable.
      // eslint-disable-next-line no-await-in-loop
      const maskUrl = await loadEraseMask(meta.sourceFolder, pi.eraseMask);
      // Filter-brush mask (same rules) — null → filter everywhere.
      // eslint-disable-next-line no-await-in-loop
      const fxMaskUrl = await loadFilterMask(meta.sourceFolder, pi.filterMask);
      // eslint-disable-next-line no-await-in-loop
      const obj = await buildImageObject(pi, url, maskUrl, fxMaskUrl);
      canvas.add(obj);
      const chromeRect = displayRectOf(pi, obj.width || 1, obj.height || 1);
      const vig = buildVignetteOverlay(pi, chromeRect);
      if (vig) canvas.add(vig);
      const border = buildBorderRect(pi, chromeRect);
      if (border) canvas.add(border);
      // eslint-disable-next-line no-await-in-loop
      const frame = await buildBorderFrameImage(pi, chromeRect);
      if (frame) canvas.add(frame);
    } catch { /* missing image — skip in export */ }
  }

  // Lines & shapes (default layer): in front of the photos, under stickers/text.
  for (const d of shapesOf(page.decorations, false)) canvas.add(buildShapeObject(d));

  // Sticker / object decorations (emoji glyphs + SVG art) — in front of the photos.
  for (const d of page.decorations) {
    if (d.visible && d.type === 'sticker') {
      // eslint-disable-next-line no-await-in-loop
      canvas.add(await buildStickerObjectAsync(d, theme));
    }
  }

  for (const tb of page.textBlocks) if (tb.visible) canvas.add(buildTextObject(tb));
  if (page.proverb) {
    canvas.add(buildTextObject({
      id: `${page.id}-prov`, content: page.proverb, type: 'proverb',
      position: { x: meta.albumWidth * 0.1, y: meta.albumHeight * 0.86, width: meta.albumWidth * 0.8, height: 80, rotation: 0 },
      style: {
        fontFamily: theme.fonts.display, fontSize: Math.round(meta.albumHeight * 0.03),
        fontWeight: 'normal', fontStyle: 'italic', color: theme.colors.text, align: 'center',
        letterSpacing: 0, lineHeight: 1.3, textTransform: 'none', opacity: 0.9,
      },
      zIndex: 200, visible: true, locked: false,
    }));
  }

  canvas.renderAll();
  // Canvas is already at the target pixel size via the viewport transform, so no
  // multiplier here (which would re-introduce the clipPath-scaling bug).
  const url = canvas.toDataURL({ format: 'png', multiplier: 1 });
  canvas.dispose();
  return url;
}

// ── Video pages (add-on; contract src/types/video.types.ts) ──────────────────────
// A video page's still = the FIRST FRAME of its first kept part (its stabilized copy when that
// part uses it), drawn by the same 2D compositor as playback (videoCompositor.ts: background
// colour, Fit / Fill, rotation, mirror, the part's filter) over the whole page. The frame comes
// from the main process (window.pebble.videoFrame: a cached JPEG); the poster stands in when it
// can't be made.
const stillPaths = new Map<string, Promise<string>>();
/** The still's path (relative to the photo folder): the first part's first frame, else the poster. */
export function videoStillPath(page: AlbumPage, meta: AlbumMeta): Promise<string> {
  const v = page.video;
  if (!v) return Promise.resolve('');
  const ff = firstFrame(v);
  const api = typeof window !== 'undefined' ? window.pebble : undefined;
  if (!api?.videoFrame || !meta.sourceFolder) return Promise.resolve(v.poster);
  const key = `${meta.sourceFolder}|${ff.file}|${ff.at.toFixed(3)}`;
  let p = stillPaths.get(key);
  if (!p) {
    p = api.videoFrame(meta.sourceFolder, ff.file, ff.at).catch(() => { stillPaths.delete(key); return v.poster; });
    stillPaths.set(key, p);
  }
  return p;
}

/**
 * The video page's look as ONE non-interactive image covering the whole page (background +
 * the still placed by the compositor). `url` = the still (data URL). Null without a video.
 */
export async function buildVideoPosterObject(page: AlbumPage, meta: AlbumMeta, url: string, maxW = 1600): Promise<FabricImage | null> {
  const v = page.video;
  if (!v) return null;
  let img: HTMLImageElement | null = null;
  if (url) {
    img = new Image();
    try { await new Promise<void>((res, rej) => { img!.onload = () => res(); img!.onerror = () => rej(new Error('still')); img!.src = url; }); } catch { img = null; }
  }
  const c = stillCanvas(meta.albumWidth, meta.albumHeight, maxW, videoLook(v), img, firstFrame(v).part?.filter);
  const fi = new FabricImage(c);
  fi.set({
    left: 0, top: 0, scaleX: meta.albumWidth / c.width, scaleY: meta.albumHeight / c.height,
    selectable: false, evented: false, hoverCursor: 'default', objectCaching: false,
  });
  (fi as unknown as { pebbleType: string }).pebbleType = 'video-poster';
  return fi;
}

/** Legacy single proverb (older projects) as text — same look as on photo pages. */
function legacyProverbBlock(page: AlbumPage, meta: AlbumMeta, theme: Theme): TextBlock | null {
  if (!page.proverb || page.textBlocks.some((t) => t.type === 'proverb' && t.visible)) return null;
  return {
    id: `${page.id}-prov`, content: page.proverb, type: 'proverb',
    position: { x: meta.albumWidth * 0.1, y: meta.albumHeight * 0.86, width: meta.albumWidth * 0.8, height: 80, rotation: 0 },
    style: {
      fontFamily: theme.fonts.display, fontSize: Math.round(meta.albumHeight * 0.03),
      fontWeight: 'normal', fontStyle: 'italic', color: theme.colors.text, align: 'center',
      letterSpacing: 0, lineHeight: 1.3, textTransform: 'none', opacity: 0.9,
    },
    zIndex: 200, visible: true, locked: false,
  };
}

/**
 * A video page as a still (page thumbnails, page-turn textures, Welcome card, and the printed
 * page when meta.videoPagesInPrint = 'frame'): the page look with the first part's first frame
 * (see videoStillPath), then the texts. The still is read through the caller's loader (a path
 * relative to the photo folder, like a photo).
 */
async function renderVideoPageStatic(page: AlbumPage, meta: AlbumMeta, theme: Theme, load: ImageLoader, dpiScale: number): Promise<string> {
  await ensureFontsLoaded();
  const s = dpiScale > 0 ? dpiScale : 1;
  const W = Math.max(1, Math.round(meta.albumWidth * s)); const H = Math.max(1, Math.round(meta.albumHeight * s));
  const canvas = new StaticCanvas(undefined, { width: W, height: H, backgroundColor: videoLook(page.video).background });
  if (s !== 1) canvas.setViewportTransform([s, 0, 0, s, 0, 0]);
  if (page.video) {
    let url = '';
    try { url = await load(await videoStillPath(page, meta)); } catch {
      try { url = await load(page.video.poster); } catch { /* none — background only */ }
    }
    try {
      const still = await buildVideoPosterObject(page, meta, url, Math.max(W, 2)); // at output resolution
      if (still) canvas.add(still);
    } catch { /* background only */ }
  }
  for (const tb of page.textBlocks) if (tb.visible) canvas.add(buildTextObject(tb));
  const prov = legacyProverbBlock(page, meta, theme);
  if (prov) canvas.add(buildTextObject(prov));
  canvas.renderAll();
  const url = canvas.toDataURL({ format: 'png', multiplier: 1 });
  canvas.dispose();
  return url;
}

/** CSS filter for quick DOM previews (e.g. wizard / thumbnails). */
export { getThemeFilterCSS };
