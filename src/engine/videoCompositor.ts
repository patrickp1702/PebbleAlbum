/**
 * videoCompositor.ts — draws ONE FRAME of a video page in 2D (add-on; contract
 * src/types/video.types.ts). The SAME drawing everywhere, so the editor canvas, the Preview /
 * "Save video" (PageTurnScene) and the static renders (thumbnails, page-turn textures, the
 * "print first frame" page) look alike:
 *   background colour → the frame(s) placed Fit (contain) / Fill (cover) with the page's
 *   rotation + mirror and the part's colour filter → (a transition: two frames blended).
 * Texts are NOT drawn here (Fabric draws them on top in the editor; PageTurnScene overlays the
 * page's text layer).
 *
 * Transitions between parts reuse the page-turn style names; here they are plain 2D moves
 * (a curl is approximated by a wipe with a folded flap and a soft shadow). `p` runs 0 → 1
 * across the transition (videoPages.transitionWindow). Each layer carries its own background,
 * so a slide / push moves the whole "page" of each part.
 */
import type { VideoFilter, VideoTransitionStyle } from '@shared/video.types';
import type { VideoLook } from './videoPages';

/** A frame source: a <video> (live), an <img> (still) or a canvas, with its pixel size. */
export interface FrameLayer {
  src: CanvasImageSource;
  w: number;
  h: number;
  filter?: VideoFilter;
}

export interface FrameState {
  /** The frame shown (the outgoing part during a transition). */
  a: FrameLayer | null;
  /** The incoming part during a transition. */
  b?: FrameLayer | null;
  transition?: { style: VideoTransitionStyle; p: number } | null;
}

const PRESET_CSS: Record<string, string> = {
  vivid: 'saturate(1.35) contrast(1.08)',
  warm: 'sepia(0.22) saturate(1.15) hue-rotate(-8deg)',
  cool: 'saturate(0.95) hue-rotate(14deg) brightness(1.02)',
  mono: 'grayscale(1) contrast(1.05)',
  sepia: 'sepia(0.8)',
  faded: 'contrast(0.82) saturate(0.75) brightness(1.06)',
};

/** The 2D canvas filter string of a part ('none' when it changes nothing). */
export function cssFilter(f: VideoFilter | undefined | null): string {
  if (!f) return 'none';
  const parts: string[] = [];
  if (f.preset && PRESET_CSS[f.preset]) parts.push(PRESET_CSS[f.preset]);
  if (f.brightness) parts.push(`brightness(${(1 + f.brightness).toFixed(3)})`);
  if (f.contrast) parts.push(`contrast(${(1 + f.contrast).toFixed(3)})`);
  if (f.saturation) parts.push(`saturate(${(1 + f.saturation).toFixed(3)})`);
  return parts.length ? parts.join(' ') : 'none';
}

interface Fx { alpha?: number; tx?: number; ty?: number; sx?: number; sy?: number; clipW?: number }

let scratch: HTMLCanvasElement | null = null;

/** One part's "page": its background + its frame, under a transition transform (fractions of W / H). */
function drawLayer(g: CanvasRenderingContext2D, W: number, H: number, look: VideoLook, layer: FrameLayer, fx: Fx = {}): void {
  const { alpha = 1, tx = 0, ty = 0, sx = 1, sy = 1 } = fx;
  if (alpha <= 0.001 || Math.abs(sx) < 1e-3 || Math.abs(sy) < 1e-3) return;
  if (alpha < 0.999) {
    // Translucent: draw the layer (background + frame) opaque on a scratch canvas first, then
    // blend it once — else its background would darken what is under it before the frame lands.
    if (typeof document === 'undefined') return;
    scratch ??= document.createElement('canvas');
    if (scratch.width !== g.canvas.width || scratch.height !== g.canvas.height) { scratch.width = g.canvas.width; scratch.height = g.canvas.height; }
    const sg = scratch.getContext('2d');
    if (!sg) return;
    sg.setTransform(1, 0, 0, 1, 0, 0);
    sg.clearRect(0, 0, scratch.width, scratch.height);
    drawLayer(sg, W, H, look, layer, { ...fx, alpha: 1 });
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = alpha;
    g.drawImage(scratch, 0, 0);
    g.restore();
    return;
  }
  g.save();
  if (fx.clipW !== undefined) { g.beginPath(); g.rect(0, 0, Math.max(0, fx.clipW), H); g.clip(); }
  g.translate(W / 2 + tx * W, H / 2 + ty * H);
  g.scale(sx, sy);
  g.fillStyle = look.background;
  g.fillRect(-W / 2, -H / 2, W, H);
  g.beginPath(); g.rect(-W / 2, -H / 2, W, H); g.clip(); // Fill crops at the page edge
  if (layer.w > 0 && layer.h > 0) {
    const quarter = look.rotate % 180 !== 0;
    const rw = quarter ? layer.h : layer.w; const rh = quarter ? layer.w : layer.h;
    const k = look.fit === 'fill' ? Math.max(W / rw, H / rh) : Math.min(W / rw, H / rh);
    if (look.flip) g.scale(-1, 1); // mirror as seen on the page (after the rotation)
    g.rotate((look.rotate * Math.PI) / 180);
    const f = cssFilter(layer.filter);
    if (f !== 'none') g.filter = f;
    const dw = layer.w * k; const dh = layer.h * k;
    try { g.drawImage(layer.src, -dw / 2, -dh / 2, dw, dh); } catch { /* not decodable yet */ }
  }
  g.restore();
}

const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - ((-2 * p + 2) ** 2) / 2);

/** Draw a frame of the page into `g` (W × H = the canvas, the page aspect). */
export function drawVideoFrame(g: CanvasRenderingContext2D, W: number, H: number, look: VideoLook, st: FrameState): void {
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.filter = 'none';
  g.fillStyle = look.background;
  g.fillRect(0, 0, W, H);
  g.restore();
  const { a, b, transition } = st;
  if (!transition || !b || !a) { if (a) drawLayer(g, W, H, look, a); else if (b) drawLayer(g, W, H, look, b); return; }
  const p = Math.max(0, Math.min(1, transition.p));
  const e = ease(p);
  switch (transition.style) {
    case 'fade':
      drawLayer(g, W, H, look, a);
      drawLayer(g, W, H, look, b, { alpha: p });
      break;
    case 'slide': // the next part slides in over this one
      drawLayer(g, W, H, look, a);
      drawLayer(g, W, H, look, b, { tx: 1 - e });
      break;
    case 'push': // the next part pushes this one out
      drawLayer(g, W, H, look, a, { tx: -e });
      drawLayer(g, W, H, look, b, { tx: 1 - e });
      break;
    case 'zoom':
      drawLayer(g, W, H, look, a, { sx: 1 + 0.25 * e, sy: 1 + 0.25 * e });
      drawLayer(g, W, H, look, b, { sx: 0.85 + 0.15 * e, sy: 0.85 + 0.15 * e, alpha: e });
      break;
    case 'flip_up': // folds away vertically, the next unfolds
      // (hinged at the top edge, then up from the bottom edge)
      if (p < 0.5) drawLayer(g, W, H, look, a, { sy: 1 - 2 * p, ty: -p });
      else drawLayer(g, W, H, look, b, { sy: 2 * p - 1, ty: 1 - p });
      break;
    case 'hard': // a stiff page flip, horizontally
      if (p < 0.5) drawLayer(g, W, H, look, a, { sx: 1 - 2 * p });
      else drawLayer(g, W, H, look, b, { sx: 2 * p - 1 });
      break;
    case 'curl':
    default: { // the page peels off right → left, revealing the next part under it
      const x = (1 - e) * W; // the fold line
      drawLayer(g, W, H, look, b);
      // shadow of the lifted page on the next part
      const sh = g.createLinearGradient(x, 0, x + W * 0.06, 0);
      sh.addColorStop(0, 'rgba(0,0,0,0.35)'); sh.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = sh; g.fillRect(x, 0, W * 0.06, H);
      drawLayer(g, W, H, look, a, { clipW: x });
      // the folded-back flap (its paper side), left of the fold
      const flap = Math.min(x, (W - x) * 0.5);
      if (flap > 1) {
        const fg = g.createLinearGradient(x - flap, 0, x, 0);
        fg.addColorStop(0, 'rgba(235,235,235,0.95)'); fg.addColorStop(0.7, 'rgba(250,250,250,0.98)'); fg.addColorStop(1, 'rgba(200,200,200,0.98)');
        g.fillStyle = fg; g.fillRect(x - flap, 0, flap, H);
        const edge = g.createLinearGradient(x - flap - W * 0.02, 0, x - flap, 0);
        edge.addColorStop(0, 'rgba(0,0,0,0)'); edge.addColorStop(1, 'rgba(0,0,0,0.25)');
        g.fillStyle = edge; g.fillRect(x - flap - W * 0.02, 0, W * 0.02, H);
      }
      break;
    }
  }
}

/** A canvas of the page aspect, `maxW` wide at most (≥ 2 px). */
export function pageCanvas(albumW: number, albumH: number, maxW: number): HTMLCanvasElement {
  const w = Math.max(2, Math.round(Math.min(maxW, albumW)));
  const c = document.createElement('canvas');
  c.width = w; c.height = Math.max(2, Math.round((w * albumH) / Math.max(1, albumW)));
  return c;
}

/** A still (img) composited onto a new page canvas — the static look of a video page. */
export function stillCanvas(albumW: number, albumH: number, maxW: number, look: VideoLook, img: HTMLImageElement | null, filter?: VideoFilter): HTMLCanvasElement {
  const c = pageCanvas(albumW, albumH, maxW);
  const g = c.getContext('2d');
  if (g) drawVideoFrame(g, c.width, c.height, look, { a: img && img.naturalWidth ? { src: img, w: img.naturalWidth, h: img.naturalHeight, filter } : null });
  return c;
}
