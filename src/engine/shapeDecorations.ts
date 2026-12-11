/**
 * shapeDecorations.ts
 * -----------------------------------------------------------------------------
 * `type: 'shape'` decorations — the studio-album "cross lines": hairlines,
 * dashed dividers, diagonal bands (solid or 2-stop gradient), stripe frames
 * (rect_outline) and circles. Shared by the editor canvas and the exporter so
 * both draw the same pixels; mcp/render-fidelity.mjs (`shapeSvg`) mirrors this.
 *
 * Geometry is the decoration's `position` box (top-left origin, rotation
 * clockwise about the top-left, like stickers). See `ShapeParams` in
 * pebble.types.ts for the per-kind meaning. Everything is drawn in the box's
 * local frame, so a rotated band/line needs no extra maths.
 */
import { Rect } from 'fabric';
import type { Decoration, ShapeKind, ShapeParams } from '@shared/pebble.types';

export const SHAPE_KINDS: ShapeKind[] = ['line', 'band', 'rect_outline', 'circle'];

/** The shape params with safe defaults (never throws on a hand-edited file). */
export function shapeParams(d: Pick<Decoration, 'params'>): Required<Pick<ShapeParams, 'kind' | 'color' | 'strokeWidth'>> & ShapeParams {
  const p = (d.params ?? {}) as Partial<ShapeParams>;
  const kind: ShapeKind = SHAPE_KINDS.includes(p.kind as ShapeKind) ? (p.kind as ShapeKind) : 'band';
  const sw = typeof p.strokeWidth === 'number' && Number.isFinite(p.strokeWidth) && p.strokeWidth > 0 ? p.strokeWidth : 6;
  return { ...p, kind, color: typeof p.color === 'string' && p.color ? p.color : '#ffffff', strokeWidth: sw };
}

/** Resolve a dash preset / array to album-px segments (null = solid). */
export function shapeDash(dash: ShapeParams['dash'], sw: number): { dash: number[] | null; round: boolean } {
  if (Array.isArray(dash)) {
    const v = dash.map(Number).filter((n) => Number.isFinite(n) && n >= 0);
    return { dash: v.length >= 2 && v.some((n) => n > 0) ? v : null, round: false };
  }
  if (dash === 'dashed') return { dash: [sw * 3, sw * 2], round: false };
  if (dash === 'dotted') return { dash: [0.01, sw * 2], round: true };
  return { dash: null, round: false };
}

/** Thickness of a line shape (its box height mirrors it). */
export function lineThickness(d: Decoration): number {
  const p = shapeParams(d);
  return Math.max(0.5, p.strokeWidth || d.position.height || 4);
}

/** Endpoints → a line's position box (top-left + rotation), thickness `sw`. */
export function lineBoxFromPoints(x1: number, y1: number, x2: number, y2: number, sw: number): Decoration['position'] {
  const dx = x2 - x1; const dy = y2 - y1;
  const len = Math.max(1, Math.hypot(dx, dy));
  const a = Math.atan2(dy, dx);
  // The line runs along the box's horizontal centre: shift the top-left by half
  // the thickness along the box's local −y axis (−sin a, cos a).
  return { x: x1 + (sw / 2) * Math.sin(a), y: y1 - (sw / 2) * Math.cos(a), width: len, height: sw, rotation: (a * 180) / Math.PI };
}

/** A line's endpoints from its box (inverse of lineBoxFromPoints). */
export function linePointsFromBox(pos: Decoration['position']): { x1: number; y1: number; x2: number; y2: number } {
  const a = (pos.rotation * Math.PI) / 180; const h = pos.height;
  const x1 = pos.x - (h / 2) * Math.sin(a); const y1 = pos.y + (h / 2) * Math.cos(a);
  return { x1, y1, x2: x1 + pos.width * Math.cos(a), y2: y1 + pos.width * Math.sin(a) };
}

/** Linear gradient endpoints across a W×H box centred at 0, along `angleDeg`. */
export function gradientEnds(W: number, H: number, angleDeg: number): { x1: number; y1: number; x2: number; y2: number } {
  const a = (angleDeg * Math.PI) / 180; const c = Math.cos(a); const s = Math.sin(a);
  const half = (Math.abs(W * c) + Math.abs(H * s)) / 2;
  return { x1: -c * half, y1: -s * half, x2: c * half, y2: s * half };
}

/** Draw a shape in its LOCAL frame (box centred on 0,0, size W×H). */
export function drawShape(ctx: CanvasRenderingContext2D, W: number, H: number, d: Pick<Decoration, 'params'>): void {
  const p = shapeParams(d);
  ctx.save();
  if (p.kind === 'line') {
    const { dash, round } = shapeDash(p.dash, H);
    ctx.beginPath();
    ctx.moveTo(-W / 2, 0); ctx.lineTo(W / 2, 0);
    ctx.lineWidth = H; ctx.strokeStyle = p.color; ctx.lineCap = round ? 'round' : 'butt';
    if (dash) ctx.setLineDash(dash);
    ctx.stroke();
  } else if (p.kind === 'rect_outline') {
    const sw = Math.min(p.strokeWidth, W / 2, H / 2);
    const { dash, round } = shapeDash(p.dash, sw);
    ctx.lineWidth = sw; ctx.strokeStyle = p.color; ctx.lineJoin = 'miter';
    if (round) ctx.lineCap = 'round';
    if (dash) ctx.setLineDash(dash);
    ctx.strokeRect(-W / 2 + sw / 2, -H / 2 + sw / 2, Math.max(0, W - sw), Math.max(0, H - sw));
  } else if (p.kind === 'circle') {
    ctx.beginPath();
    if (p.fill === false) {
      const sw = Math.min(p.strokeWidth, W / 2, H / 2);
      const { dash, round } = shapeDash(p.dash, sw);
      ctx.ellipse(0, 0, Math.max(0.5, W / 2 - sw / 2), Math.max(0.5, H / 2 - sw / 2), 0, 0, Math.PI * 2);
      ctx.lineWidth = sw; ctx.strokeStyle = p.color;
      if (round) ctx.lineCap = 'round';
      if (dash) ctx.setLineDash(dash);
      ctx.stroke();
    } else {
      ctx.ellipse(0, 0, W / 2, H / 2, 0, 0, Math.PI * 2);
      ctx.fillStyle = p.color; ctx.fill();
    }
  } else {
    // band
    if (p.gradient && p.gradient.from && p.gradient.to) {
      const e = gradientEnds(W, H, p.gradient.angle ?? 0);
      const g = ctx.createLinearGradient(e.x1, e.y1, e.x2, e.y2);
      g.addColorStop(0, p.gradient.from); g.addColorStop(1, p.gradient.to);
      ctx.fillStyle = g;
    } else ctx.fillStyle = p.color;
    ctx.fillRect(-W / 2, -H / 2, W, H);
  }
  ctx.restore();
}

/** True when the shape should be hit-tested on its painted pixels (thin outlines). */
function hollow(d: Decoration): boolean {
  const p = shapeParams(d);
  return p.kind === 'rect_outline' || (p.kind === 'circle' && p.fill === false);
}

/**
 * Build the Fabric object for a shape decoration: a Rect sized to the box whose
 * paint is replaced by `drawShape` (so resizing via scaleX/scaleY just works and
 * the exporter draws the identical thing). Hollow shapes hit-test per pixel so a
 * stripe frame around a photo doesn't steal clicks meant for that photo.
 */
export function buildShapeObject(d: Decoration): Rect {
  const p = shapeParams(d);
  const H = p.kind === 'line' ? lineThickness(d) : Math.max(1, d.position.height);
  const r = new Rect({
    left: d.position.x, top: d.position.y,
    width: Math.max(1, d.position.width), height: H,
    angle: d.position.rotation || 0, originX: 'left', originY: 'top',
    opacity: d.opacity ?? 1, fill: 'transparent', stroke: '', strokeWidth: 0,
    objectCaching: false,
  });
  const self = r as unknown as { width: number; height: number; _render: (ctx: CanvasRenderingContext2D) => void; perPixelTargetFind: boolean };
  self._render = (ctx) => drawShape(ctx, self.width, self.height, d);
  if (hollow(d)) self.perPixelTargetFind = true;
  const tag = r as unknown as { pebbleId: string; pebbleType: string; pebbleShape: boolean };
  tag.pebbleId = d.id; tag.pebbleType = 'decoration'; tag.pebbleShape = true;
  return r;
}

/** Visible shape decorations of one layer, in array order. */
export function shapesOf(decorations: Decoration[], behind: boolean): Decoration[] {
  return decorations.filter((d) => d.visible && d.type === 'shape' && !!(d.params as { behind?: boolean })?.behind === behind);
}

export interface ShapePreset {
  id: string; label: string; hint: string;
  /** Builds the decoration (minus id) for an album of W×H px. */
  make: (W: number, H: number, accent: string) => Omit<Decoration, 'id'>;
}

const deco = (params: ShapeParams, position: Decoration['position'], opacity = 1): Omit<Decoration, 'id'> => ({
  type: 'shape', params: params as unknown as Record<string, unknown>, position, opacity,
  blendMode: 'normal', zIndex: 400, visible: true, locked: false,
});

/** One-click presets for the Design tab's "Lines & shapes" section. */
export const SHAPE_PRESETS: ShapePreset[] = [
  {
    id: 'hairline_diagonal', label: 'Diagonal hairline', hint: 'Thin white slanted line across the page',
    make: (W, H) => { const sw = Math.max(3, Math.round(W * 0.003)); return deco({ kind: 'line', color: '#ffffff', strokeWidth: sw }, lineBoxFromPoints(W * 0.62, 0, W * 0.38, H, sw)); },
  },
  {
    id: 'band_diagonal', label: 'Diagonal band', hint: 'Thick slanted colour bar (gradient)',
    make: (W, H, accent) => {
      const t = Math.round(W * 0.05);
      return deco({ kind: 'band', color: accent, gradient: { from: accent, to: '#ffffff', angle: 0 } }, lineBoxFromPoints(W * 0.66, -H * 0.03, W * 0.34, H * 1.03, t), 0.85);
    },
  },
  {
    id: 'dashed_divider', label: 'Dashed divider', hint: 'Horizontal dashed rule',
    make: (W, H, accent) => { const sw = Math.max(3, Math.round(W * 0.002)); return deco({ kind: 'line', color: accent, strokeWidth: sw, dash: 'dashed' }, lineBoxFromPoints(W * 0.15, H * 0.5, W * 0.85, H * 0.5, sw)); },
  },
  {
    id: 'vertical_bar', label: 'Vertical accent bar', hint: 'Solid bar behind lettering',
    make: (W, H, accent) => deco({ kind: 'band', color: accent }, { x: W * 0.47, y: 0, width: Math.round(W * 0.06), height: H, rotation: 0 }, 0.9),
  },
  {
    id: 'stripe_frame', label: 'Stripe frame', hint: 'Coloured line frame inset from the page edge',
    make: (W, H, accent) => { const sw = Math.max(6, Math.round(W * 0.006)); const m = Math.round(W * 0.04); return deco({ kind: 'rect_outline', color: accent, strokeWidth: sw }, { x: m, y: m, width: W - 2 * m, height: H - 2 * m, rotation: 0 }); },
  },
  {
    id: 'dotted_circle', label: 'Dotted ring', hint: 'Round dotted outline',
    make: (W, H, accent) => { const s = Math.round(Math.min(W, H) * 0.3); const sw = Math.max(4, Math.round(W * 0.004)); return deco({ kind: 'circle', color: accent, strokeWidth: sw, dash: 'dotted', fill: false }, { x: W / 2 - s / 2, y: H / 2 - s / 2, width: s, height: s, rotation: 0 }); },
  },
];
