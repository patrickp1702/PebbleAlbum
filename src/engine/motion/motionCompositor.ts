/**
 * motionCompositor.ts — the ANIMATED page as frames (add-on; contract src/types/motion.types.ts).
 * -----------------------------------------------------------------------------
 * A resting photo page with motion (overlays and/or animated stickers) is drawn per frame
 * into a 2D canvas — the same idea as a video page in PageTurnScene (startLive/composite):
 *
 *     static page WITHOUT its animated stickers and texts   (renderPageStatic, once)
 *   + the animated stickers at their pose for t              (rasterised once, stickerAnim.ts)
 *   + the texts                                              (renderPageStatic of the texts, once)
 *   + the overlays at t, cut by their erase masks            (overlayDraw.ts)
 *
 * Without animated stickers the base is simply the whole static page (texts included).
 * Preview and "Save video" both use it (Save video records Preview's canvas), so the file
 * shows exactly what Preview shows. Also the print / thumbnail helpers: the static render
 * with the overlays at frame 0 (`withOverlaysFrame0`).
 */
import type { AlbumMeta, AlbumPage, Decoration } from '@shared/pebble.types';
import type { Theme } from '@shared/theme.types';
import type { OverlaySpec } from '@shared/motion.types';
import { renderPageStatic, loadEraseMask, buildStickerObjectAsync, type ImageLoader } from '@/engine/pageRenderer';
import { OverlayRenderer, overlaysShown } from './overlayDraw';
import { normalizeAnim, stickerAnimAt } from './stickerAnim';
import { pageCamera } from './camera';

/** The page's animated stickers (visible stickers with a known anim preset). */
export function animatedStickers(page: AlbumPage | undefined): Decoration[] {
  if (!page || page.type === 'video') return [];
  return page.decorations.filter((d) => d.visible && d.type === 'sticker' && !!normalizeAnim(d.anim));
}
/** The page's overlays that draw something (photo pages only). */
export function pageOverlays(page: AlbumPage | undefined): OverlaySpec[] {
  if (!page || page.type === 'video') return [];
  return overlaysShown(page.motion?.overlays);
}
/** Something on this page moves by itself (overlays or animated stickers). Camera motion not counted. */
export function pageHasMotion(page: AlbumPage | undefined): boolean {
  return pageOverlays(page).length > 0 || animatedStickers(page).length > 0;
}
/** Any motion setting at all (incl. a camera move: the page's own, else the album default) — the page strip's badge. */
export function pageUsesMotion(page: AlbumPage | undefined, meta?: Pick<AlbumMeta, 'motionDefaults'> | null): boolean {
  if (!page || page.type === 'video') return false;
  return pageHasMotion(page) || pageCamera(page, meta).move !== 'none';
}
/** Changes when anything a composite depends on changes (the whole page, cheap enough). */
export function motionKey(page: AlbumPage): string { return JSON.stringify(page); }

function loadImg(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('image decode'));
    img.src = url;
  });
}

/** Decoded erase masks of `overlays` (id → image); unreadable / absent → not in the map. */
export async function loadOverlayMasks(meta: AlbumMeta, overlays: readonly OverlaySpec[]): Promise<Map<string, HTMLImageElement>> {
  const out = new Map<string, HTMLImageElement>();
  await Promise.all(overlays.filter((o) => o.mask).map(async (o) => {
    try {
      const url = await loadEraseMask(meta.sourceFolder, o.mask);
      if (url) out.set(o.id, await loadImg(url));
    } catch { /* no mask = the whole overlay */ }
  }));
  return out;
}

interface StickerRaster { d: Decoration; img: HTMLCanvasElement; w: number; h: number }

/** A page drawn as frames at a fixed output size (w × h px). */
export class MotionCompositor {
  private readonly renderer = new OverlayRenderer();
  private constructor(
    readonly page: AlbumPage, readonly meta: AlbumMeta, readonly w: number, readonly h: number,
    private readonly base: HTMLImageElement, private readonly text: HTMLImageElement | null,
    private readonly stickers: StickerRaster[], private readonly overlays: OverlaySpec[],
    private readonly masks: Map<string, HTMLImageElement>,
  ) {}

  /** Build the layers (null when the page has no motion or rendering failed). */
  static async build(page: AlbumPage, meta: AlbumMeta, theme: Theme, w: number, load: ImageLoader): Promise<MotionCompositor | null> {
    if (!pageHasMotion(page)) return null;
    const k = w / meta.albumWidth;
    const h = Math.max(2, Math.round(meta.albumHeight * k));
    const anim = animatedStickers(page);
    const animIds = new Set(anim.map((d) => d.id));
    const overlays = pageOverlays(page);
    try {
      const basePage: AlbumPage = anim.length
        ? { ...page, decorations: page.decorations.filter((d) => !animIds.has(d.id)), textBlocks: [], proverb: undefined }
        : page;
      const textPage: AlbumPage | null = anim.length && (page.textBlocks.some((t) => t.visible) || page.proverb)
        ? { ...page, type: 'single', images: [], decorations: [], backgroundColor: 'rgba(0,0,0,0)', backgroundGradient: undefined, backgroundPattern: undefined, backgroundTexture: undefined, video: undefined, motion: undefined }
        : null;
      const [baseUrl, textUrl, stickers, masks] = await Promise.all([
        renderPageStatic(basePage, meta, theme, load, k),
        textPage ? renderPageStatic(textPage, meta, theme, () => Promise.reject(new Error('no images')), k) : Promise.resolve(null),
        Promise.all(anim.map(async (d): Promise<StickerRaster | null> => {
          try {
            const obj = await buildStickerObjectAsync({ ...d, position: { ...d.position, rotation: 0 } }, theme);
            const w0 = obj.getScaledWidth(); const h0 = obj.getScaledHeight();
            const img = obj.toCanvasElement({ multiplier: Math.max(0.05, k * 1.25) });
            return { d, img, w: w0, h: h0 };
          } catch { return null; }
        })),
        loadOverlayMasks(meta, overlays),
      ]);
      const [base, text] = await Promise.all([loadImg(baseUrl), textUrl ? loadImg(textUrl) : Promise.resolve(null)]);
      return new MotionCompositor(page, meta, w, h, base, text, stickers.filter((s): s is StickerRaster => !!s), overlays, masks);
    } catch (e) {
      console.warn('[motion] compositor', e);
      return null;
    }
  }

  /** Draw the page at `t` seconds into its rest (the whole canvas is replaced). */
  draw(ctx: CanvasRenderingContext2D, t: number): void {
    const { w, h } = this;
    const k = w / this.meta.albumWidth;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this.base, 0, 0, w, h);
    for (const s of this.stickers) {
      const pose = stickerAnimAt(s.d.anim, t);
      if (pose.alpha <= 0 || pose.scale <= 0) continue;
      ctx.save();
      ctx.scale(k, k);
      drawStickerPose(ctx, s.d, s.w, s.h, pose, () => ctx.drawImage(s.img, 0, 0, s.w, s.h));
      ctx.restore();
    }
    if (this.text) ctx.drawImage(this.text, 0, 0, w, h);
    this.renderer.draw(ctx, this.overlays, w, h, t, (ov) => this.masks.get(ov.id));
  }
}

/**
 * Apply a sticker's box placement (top-left origin, rotation about the top-left — the app's
 * sticker convention) and its animation pose to `ctx` (page px), then call `paint` to draw
 * the sticker at (0,0)–(w,h). Shared by the compositor and the editor's motion layer.
 */
export function drawStickerPose(ctx: CanvasRenderingContext2D, d: Pick<Decoration, 'position'>, w: number, h: number,
  pose: { scale: number; dx: number; dy: number; rot: number; alpha: number; px: number; py: number }, paint: () => void): void {
  ctx.translate(d.position.x, d.position.y);
  ctx.rotate(((d.position.rotation || 0) * Math.PI) / 180);
  const px = pose.px * w; const py = pose.py * h;
  ctx.translate(px + pose.dx * w, py + pose.dy * h);
  ctx.rotate((pose.rot * Math.PI) / 180);
  ctx.scale(pose.scale, pose.scale);
  ctx.translate(-px, -py);
  ctx.globalAlpha *= pose.alpha;
  paint();
}

/**
 * Print / thumbnails ("first frame"): the static render `url` (the page at full size of
 * the render) with the page's overlays drawn on top at frame 0, cut by their masks.
 * Pages without overlays return `url` unchanged. Animated stickers stay at rest (the
 * static render draws them as normal stickers).
 */
export async function withOverlaysFrame0(url: string, page: AlbumPage, meta: AlbumMeta): Promise<string> {
  const overlays = pageOverlays(page);
  if (!overlays.length) return url;
  try {
    const [img, masks] = await Promise.all([loadImg(url), loadOverlayMasks(meta, overlays)]);
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d');
    if (!g) return url;
    g.drawImage(img, 0, 0);
    new OverlayRenderer().draw(g, overlays, c.width, c.height, 0, (ov) => masks.get(ov.id));
    const out = c.toDataURL('image/png');
    c.width = 1; c.height = 1; // free the big buffer now
    return out;
  } catch { return url; }
}

/**
 * The page as PRINTED (PDF / JPEG / PNG): `printMotion` = the album's "Videos & animations"
 * choice is "Print first frame" (meta.videoPagesInPrint === 'frame') → overlays at frame 0;
 * otherwise exactly renderPageStatic (overlays left out, animated stickers at rest).
 */
export async function renderPageForPrint(page: AlbumPage, meta: AlbumMeta, theme: Theme, load: ImageLoader, scale: number, printMotion: boolean): Promise<string> {
  const url = await renderPageStatic(page, meta, theme, load, scale);
  return printMotion ? withOverlaysFrame0(url, page, meta) : url;
}
