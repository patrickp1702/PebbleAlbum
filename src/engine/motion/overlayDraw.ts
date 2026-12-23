/**
 * overlayDraw.ts — draws PAGE MOTION overlays on a 2D canvas (add-on; contract
 * src/types/motion.types.ts). The particle math is pure (overlays.ts); this file only paints.
 * -----------------------------------------------------------------------------
 * `OverlayRenderer.draw(ctx, overlays, w, h, t, masks)` paints every visible overlay of a
 * page into a w×h target (the page frame, in device px) at time t. An overlay with an
 * erase MASK (alpha = keep, stretched over the page) is painted into a scratch canvas,
 * cut by the mask (destination-in) and then put on the target — the same rule as the
 * photo eraser. Soft particles use small cached sprites, so a frame stays cheap.
 */
import type { OverlaySpec } from '@shared/motion.types';
import { OVERLAY_KINDS, overlayParticles, particleAt, type Particle } from './overlays';

type Ctx = CanvasRenderingContext2D;
export type MaskSource = CanvasImageSource | null | undefined;

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
}

/** rgba() of a hex colour with alpha a. */
function rgba(hex: string, a: number): string {
  let h = hex.replace('#', '');
  if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// ── Sprites (soft particles), cached per kind + colour ─────────────────────────
const SPRITE = 64;
const sprites = new Map<string, HTMLCanvasElement>();
function sprite(kind: string, color: string): HTMLCanvasElement {
  const key = `${kind}|${color}`;
  const hit = sprites.get(key);
  if (hit) return hit;
  const c = makeCanvas(SPRITE, SPRITE);
  const g = c.getContext('2d')!;
  const R = SPRITE / 2;
  const radial = (stops: [number, string][]) => {
    const gr = g.createRadialGradient(R, R, 0, R, R, R);
    for (const [o, col] of stops) gr.addColorStop(o, col);
    g.fillStyle = gr; g.fillRect(0, 0, SPRITE, SPRITE);
  };
  switch (kind) {
    case 'snow': radial([[0, rgba(color, 1)], [0.45, rgba(color, 0.85)], [0.75, rgba(color, 0.25)], [1, rgba(color, 0)]]); break;
    case 'fog': radial([[0, rgba(color, 0.9)], [0.5, rgba(color, 0.45)], [1, rgba(color, 0)]]); break;
    case 'bokeh': radial([[0, rgba(color, 0.55)], [0.7, rgba(color, 0.6)], [0.86, rgba(color, 0.85)], [0.94, rgba(color, 0.35)], [1, rgba(color, 0)]]); break;
    case 'fireflies': radial([[0, 'rgba(255,255,240,1)'], [0.12, rgba(color, 1)], [0.35, rgba(color, 0.35)], [1, rgba(color, 0)]]); break;
    case 'sparkles': {
      radial([[0, 'rgba(255,255,255,1)'], [0.12, rgba(color, 0.9)], [0.3, rgba(color, 0.18)], [1, rgba(color, 0)]]);
      g.fillStyle = rgba(color, 0.95);
      for (const [w, h] of [[0.09, 1], [1, 0.09]]) { // a four-point star
        g.beginPath(); g.moveTo(R, R - R * h); g.lineTo(R + R * w, R); g.lineTo(R, R + R * h); g.lineTo(R - R * w, R); g.closePath(); g.fill();
      }
      break;
    }
    case 'bubbles': {
      radial([[0, rgba(color, 0.06)], [0.78, rgba(color, 0.12)], [0.9, rgba(color, 0.7)], [0.97, rgba(color, 0.35)], [1, rgba(color, 0)]]);
      g.fillStyle = 'rgba(255,255,255,0.85)';
      g.beginPath(); g.ellipse(R * 0.62, R * 0.58, R * 0.18, R * 0.1, -0.6, 0, Math.PI * 2); g.fill();
      break;
    }
    default: radial([[0, rgba(color, 1)], [1, rgba(color, 0)]]);
  }
  if (sprites.size > 96) sprites.clear();
  sprites.set(key, c);
  return c;
}

function heartPath(g: Ctx, r: number) {
  g.beginPath();
  g.moveTo(0, r * 0.35);
  g.bezierCurveTo(-r * 1.1, -r * 0.35, -r * 0.55, -r * 1.05, 0, -r * 0.45);
  g.bezierCurveTo(r * 0.55, -r * 1.05, r * 1.1, -r * 0.35, 0, r * 0.35);
  g.closePath();
}
function leafPath(g: Ctx, r: number) {
  g.beginPath();
  g.moveTo(-r, 0);
  g.quadraticCurveTo(0, -r * 0.62, r, 0);
  g.quadraticCurveTo(0, r * 0.62, -r, 0);
  g.closePath();
}

/** Paint one overlay's particles (no mask) into `g` (target px w×h) at time t. */
function paintParticles(g: Ctx, ov: OverlaySpec, ps: Particle[], w: number, h: number, t: number, mul = 1) {
  const unit = Math.min(w, h);
  const aspect = w / Math.max(1, h);
  for (const p of ps) {
    const st = particleAt(ov, p, t, aspect);
    if (st.alpha <= 0.003) continue;
    const x = st.x * w; const y = st.y * h; const r = Math.max(0.3, st.r * unit);
    g.globalAlpha = st.alpha * mul;
    switch (ov.kind) {
      case 'rain': {
        const dx = Math.sin(st.rot) * r; const dy = Math.cos(st.rot) * r;
        g.strokeStyle = st.color; g.lineWidth = Math.max(0.8, r * 0.045); g.lineCap = 'round';
        g.beginPath(); g.moveTo(x - dx, y - dy); g.lineTo(x, y); g.stroke();
        break;
      }
      case 'confetti': {
        g.save(); g.translate(x, y); g.rotate(st.rot); g.scale(1, Math.max(0.08, Math.abs(st.flip)));
        g.fillStyle = st.color; g.fillRect(-r, -r * 0.55, 2 * r, 1.1 * r);
        g.restore();
        break;
      }
      case 'hearts': {
        g.save(); g.translate(x, y); g.rotate(st.rot);
        g.fillStyle = st.color; heartPath(g, r); g.fill();
        g.restore();
        break;
      }
      case 'petals': {
        g.save(); g.translate(x, y); g.rotate(st.rot); g.scale(1, 0.25 + 0.75 * Math.abs(st.flip));
        g.fillStyle = st.color;
        g.beginPath(); g.ellipse(0, 0, r, r * 0.6, 0, 0, Math.PI * 2); g.fill();
        g.globalAlpha = st.alpha * 0.35 * mul; g.fillStyle = '#ffffff';
        g.beginPath(); g.ellipse(-r * 0.25, -r * 0.15, r * 0.45, r * 0.2, 0, 0, Math.PI * 2); g.fill();
        g.restore();
        break;
      }
      case 'leaves': {
        g.save(); g.translate(x, y); g.rotate(st.rot); g.scale(1, 0.3 + 0.7 * Math.abs(st.flip));
        g.fillStyle = st.color; leafPath(g, r); g.fill();
        g.strokeStyle = 'rgba(70,35,10,0.55)'; g.lineWidth = Math.max(0.6, r * 0.07);
        g.beginPath(); g.moveTo(-r * 1.15, 0); g.lineTo(r * 0.85, 0); g.stroke();
        g.restore();
        break;
      }
      case 'lightleak': {
        const gr = g.createRadialGradient(x, y, 0, x, y, r);
        gr.addColorStop(0, rgba(st.color, 0.9)); gr.addColorStop(0.45, rgba(st.color, 0.4)); gr.addColorStop(1, rgba(st.color, 0));
        g.fillStyle = gr; g.fillRect(x - r, y - r, 2 * r, 2 * r);
        break;
      }
      case 'fog': {
        g.drawImage(sprite('fog', st.color), x - r * 2.6, y - r, r * 5.2, r * 2);
        break;
      }
      case 'sparkles': {
        g.save(); g.translate(x, y); g.rotate(st.rot);
        g.drawImage(sprite('sparkles', st.color), -r * 2, -r * 2, r * 4, r * 4);
        g.restore();
        break;
      }
      case 'fireflies': g.drawImage(sprite('fireflies', st.color), x - r * 3, y - r * 3, r * 6, r * 6); break;
      case 'bokeh': g.drawImage(sprite('bokeh', st.color), x - r, y - r, 2 * r, 2 * r); break;
      case 'bubbles': g.drawImage(sprite('bubbles', st.color), x - r, y - r, 2 * r, 2 * r); break;
      case 'snow': default: g.drawImage(sprite('snow', st.color), x - r * 1.6, y - r * 1.6, r * 3.2, r * 3.2); break;
    }
  }
  g.globalAlpha = 1;
}

/** Paints a page's overlays; keeps the particle sets and one scratch canvas between frames. */
export class OverlayRenderer {
  private parts = new Map<string, { key: string; ps: Particle[] }>();
  private scratch: HTMLCanvasElement | null = null;

  private particles(ov: OverlaySpec): Particle[] {
    const key = `${ov.kind}|${ov.seed}|${ov.density}`;
    const hit = this.parts.get(ov.id);
    if (hit && hit.key === key) return hit.ps;
    const ps = overlayParticles(ov);
    this.parts.set(ov.id, { key, ps });
    return ps;
  }

  /**
   * Draw `overlays` (in order) onto `ctx`, whose current transform maps the page frame to
   * (0,0)–(w,h). `maskOf(ov)` = the overlay's decoded mask (null = none / not loaded).
   */
  draw(ctx: Ctx, overlays: readonly OverlaySpec[] | undefined, w: number, h: number, t: number, maskOf: (ov: OverlaySpec) => MaskSource): void {
    if (!overlays?.length || w < 1 || h < 1) return;
    for (const ov of overlays) {
      if (ov.hidden || !(ov.opacity > 0)) continue;
      const def = OVERLAY_KINDS[ov.kind];
      if (!def) continue;
      const ps = this.particles(ov);
      const mask = maskOf(ov);
      ctx.save();
      if (mask) {
        const W = Math.round(w); const H = Math.round(h);
        if (!this.scratch || this.scratch.width !== W || this.scratch.height !== H) this.scratch = makeCanvas(W, H);
        const g = this.scratch.getContext('2d')!;
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.globalCompositeOperation = 'source-over';
        g.clearRect(0, 0, W, H);
        if (def.blend) g.globalCompositeOperation = def.blend;
        paintParticles(g, ov, ps, W, H, t);
        g.globalCompositeOperation = 'destination-in';
        g.globalAlpha = 1;
        g.drawImage(mask, 0, 0, W, H);
        g.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = ov.opacity;
        if (def.blend) ctx.globalCompositeOperation = def.blend;
        ctx.drawImage(this.scratch, 0, 0, w, h);
      } else {
        if (def.blend) ctx.globalCompositeOperation = def.blend;
        paintParticles(ctx, ov, ps, w, h, t, ov.opacity); // overlay opacity × each particle's alpha
      }
      ctx.restore();
    }
  }
}

/** True when the page has something animated to draw (overlays shown, or animated stickers). */
export function overlaysShown(overlays: readonly OverlaySpec[] | undefined): OverlaySpec[] {
  return (overlays ?? []).filter((o) => !o.hidden && o.opacity > 0 && OVERLAY_KINDS[o.kind]);
}
