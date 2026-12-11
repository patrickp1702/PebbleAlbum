/**
 * photoFade.ts
 * -----------------------------------------------------------------------------
 * Photo EDGE FADE (`effects.fade = { side, size }`): the photo's visible box
 * gets a gradient alpha so a big portrait dissolves softly into the page.
 *
 * How: Fabric renders a clipPath into its own layer and composites it with
 * `destination-in`, so a clip with PARTIAL alpha gives a soft edge. Clips are
 * always painted solid black for clipping, so we replace the clip's
 * `_renderFill`: fill the clip shape (polygon / mask / frame / box) solid, then
 * multiply it by the fade gradient(s) with `destination-in`. One clip object →
 * the fade combines with every shape (precedence: clipPolygon > mask > frame >
 * free box; the fade is applied ON TOP of whichever clip the photo has).
 *
 * The ramp is smoothstep-eased (5 stops) — mirrored in mcp/render-fidelity.mjs
 * (`fadeMaskSvg`) so the MCP preview matches.
 */
import type { FabricObject } from 'fabric';
import type { FadeSide, PhotoFade } from '@shared/pebble.types';

export const FADE_SIDES: { value: FadeSide; label: string }[] = [
  { value: 'left', label: 'Left edge' }, { value: 'right', label: 'Right edge' },
  { value: 'top', label: 'Top edge' }, { value: 'bottom', label: 'Bottom edge' },
  { value: 'all', label: 'All edges' }, { value: 'radial', label: 'Radial (oval)' },
];

/** A usable fade, or null (absent / size 0 / unknown side). */
export function normalizeFade(f: PhotoFade | null | undefined): PhotoFade | null {
  if (!f || typeof f !== 'object') return null;
  const side = FADE_SIDES.some((s) => s.value === f.side) ? f.side : null;
  const size = typeof f.size === 'number' && Number.isFinite(f.size) ? Math.max(0, Math.min(1, f.size)) : 0;
  return side && size > 0 ? { side, size } : null;
}

/** Smoothstep stops (offset, alpha) for a 0→1 ramp. */
export const FADE_RAMP: [number, number][] = [0, 0.25, 0.5, 0.75, 1].map((t) => [t, t * t * (3 - 2 * t)]);

/** Swap sides for a mirrored local frame (free photos' clips flip with them). */
function flipSide(side: FadeSide, flipX: boolean, flipY: boolean): FadeSide {
  if (flipX && side === 'left') return 'right';
  if (flipX && side === 'right') return 'left';
  if (flipY && side === 'top') return 'bottom';
  if (flipY && side === 'bottom') return 'top';
  return side;
}

type Box = { x: number; y: number; width: number; height: number };

/** Paint the fade alpha (multiply) onto a context whose current content is the clip shape. */
function multiplyFade(ctx: CanvasRenderingContext2D, box: Box, fade: PhotoFade): void {
  const BIG = 1e6;
  const s = fade.size;
  const ramp = (g: CanvasGradient, from: number, to: number, reverse = false) => {
    for (const [t, a] of FADE_RAMP) g.addColorStop(from + (to - from) * t, `rgba(0,0,0,${(reverse ? 1 - a : a).toFixed(4)})`);
  };
  const linear = (x1: number, y1: number, x2: number, y2: number) => {
    const g = ctx.createLinearGradient(x1, y1, x2, y2);
    ramp(g, 0, 1);
    ctx.fillStyle = g; ctx.fillRect(-BIG, -BIG, 2 * BIG, 2 * BIG);
  };
  const { x, y, width: w, height: h } = box;
  ctx.globalCompositeOperation = 'destination-in';
  if (fade.side === 'left') linear(x, 0, x + w * s, 0);
  else if (fade.side === 'right') linear(x + w, 0, x + w - w * s, 0);
  else if (fade.side === 'top') linear(0, y, 0, y + h * s);
  else if (fade.side === 'bottom') linear(0, y + h, 0, y + h - h * s);
  else if (fade.side === 'all') {
    const k = Math.min(0.5, s);
    for (const horiz of [true, false]) {
      const g = horiz ? ctx.createLinearGradient(x, 0, x + w, 0) : ctx.createLinearGradient(0, y, 0, y + h);
      ramp(g, 0, k); ramp(g, 1 - k, 1, true);
      ctx.fillStyle = g; ctx.fillRect(-BIG, -BIG, 2 * BIG, 2 * BIG);
    }
  } else {
    // radial: an oval inscribed in the box fades to 0; opaque inside (1 − size) of it.
    const cx = x + w / 2; const cy = y + h / 2; const r = Math.max(1, w / 2);
    ctx.save();
    ctx.translate(cx, cy); ctx.scale(1, h / Math.max(1, w));
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
    const inner = Math.max(0, 1 - s);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    for (const [t, a] of FADE_RAMP) g.addColorStop(inner + (1 - inner) * t, `rgba(0,0,0,${(1 - a).toFixed(4)})`);
    ctx.fillStyle = g; ctx.fillRect(-BIG, -BIG, 2 * BIG, 2 * BIG);
    ctx.restore();
  }
  ctx.globalCompositeOperation = 'source-over';
}

/**
 * Turn a clip object into a FADING clip. `box` is the visible photo box in the
 * clip's coordinate space: page px for absolutePositioned clips, the image's
 * own (unscaled, centred) px for relative clips — pass `local: true` then, and
 * the photo's flips so a "left" fade stays on the left of a mirrored photo.
 */
export function applyFadeToClip(clip: FabricObject, fade: PhotoFade, box: Box, opts: { local?: boolean; flipX?: boolean; flipY?: boolean } = {}): void {
  const f = opts.local ? { ...fade, side: flipSide(fade.side, !!opts.flipX, !!opts.flipY) } : fade;
  const self = clip as unknown as { _renderFill: (ctx: CanvasRenderingContext2D) => void; fillRule?: string; getCenterPoint: () => { x: number; y: number }; pebbleFade?: PhotoFade };
  self.pebbleFade = f;
  self._renderFill = (ctx: CanvasRenderingContext2D) => {
    ctx.save();
    ctx.fillStyle = '#000';
    if (self.fillRule === 'evenodd') ctx.fill('evenodd'); else ctx.fill();
    // The clip draws in its own CENTRED frame; express the box there.
    const c = opts.local ? { x: 0, y: 0 } : self.getCenterPoint();
    multiplyFade(ctx, { x: box.x - c.x, y: box.y - c.y, width: box.width, height: box.height }, f);
    ctx.restore();
  };
}
