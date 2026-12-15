/**
 * snap.ts — snapping for move / resize / draw / node drags (doc.snapping).
 * Targets: grid lines, viewBox edges + centre, other elements' bbox edges +
 * centres; "pixel" rounds to whole units. Tolerance is 6 screen px. The snap
 * lines that won are put in `ed.guides` for the overlay to draw.
 */
import { useDocStore } from '@studio/stores/doc';
import { ed, type Rect } from './state';
import { scope } from './geometry';
import type { Pt } from './pathData';

export interface SnapTargets { xs: number[]; ys: number[] }

/** Collect snap targets once per gesture. `exclude` = the elements being dragged. */
export function snapTargets(exclude: Element[] = []): SnapTargets {
  const doc = useDocStore();
  const s = doc.snapping;
  const xs: number[] = [], ys: number[] = [];
  if (!s.enabled) return { xs, ys };
  if (s.guides) {
    const vb = doc.viewBox();
    xs.push(vb.x, vb.x + vb.width / 2, vb.x + vb.width);
    ys.push(vb.y, vb.y + vb.height / 2, vb.y + vb.height);
  }
  for (const g of ed.userGuides) { if (g.x !== undefined) xs.push(g.x); else if (g.y !== undefined) ys.push(g.y); }
  if (s.objects) {
    const sc = scope(doc);
    const els = Array.from(sc.children).filter((e) => !exclude.some((x) => x === e || x.contains(e) || e.contains(x)));
    for (const el of els.slice(0, 400)) {
      if (doc.isHidden(el)) continue;
      const b = doc.bboxOf(el);
      if (!b || (!b.width && !b.height)) continue;
      xs.push(b.x, b.x + b.width / 2, b.x + b.width);
      ys.push(b.y, b.y + b.height / 2, b.y + b.height);
    }
  }
  return { xs, ys };
}

function tol(): number { return 6 / useDocStore().zoom; }

function best(values: number[], cands: number[], grid: number | null): { delta: number; at: number } | null {
  let r: { delta: number; at: number } | null = null;
  const t = tol();
  for (const v of values) {
    for (const c of cands) {
      const d = c - v;
      if (Math.abs(d) <= t && (!r || Math.abs(d) < Math.abs(r.delta))) r = { delta: d, at: c };
    }
    if (grid) {
      const c = Math.round(v / grid) * grid;
      const d = c - v;
      if (Math.abs(d) <= t && (!r || Math.abs(d) < Math.abs(r.delta) - 1e-9)) r = { delta: d, at: c };
    }
  }
  return r;
}

/** Snap a point. Writes guides. */
export function snapPoint(p: Pt, t: SnapTargets): Pt {
  const s = useDocStore().snapping;
  ed.guides = [];
  if (!s.enabled) return p;
  const grid = s.grid ? s.gridSize : null;
  const bx = best([p.x], t.xs, grid), by = best([p.y], t.ys, grid);
  let x = p.x + (bx?.delta ?? 0), y = p.y + (by?.delta ?? 0);
  if (bx) ed.guides.push({ x: bx.at });
  if (by) ed.guides.push({ y: by.at });
  if (s.pixel) { x = Math.round(x); y = Math.round(y); }
  return { x, y };
}

/** Snap a moved box (box = original bbox, dx/dy = raw delta). Returns the snapped delta. Writes guides. */
export function snapMove(box: Rect, dx: number, dy: number, t: SnapTargets): { dx: number; dy: number } {
  const s = useDocStore().snapping;
  ed.guides = [];
  if (!s.enabled) return { dx, dy };
  const grid = s.grid ? s.gridSize : null;
  const xs = [box.x + dx, box.x + box.w / 2 + dx, box.x + box.w + dx];
  const ys = [box.y + dy, box.y + box.h / 2 + dy, box.y + box.h + dy];
  const bx = best(xs, t.xs, grid), by = best(ys, t.ys, grid);
  if (bx) { dx += bx.delta; ed.guides.push({ x: bx.at }); }
  if (by) { dy += by.delta; ed.guides.push({ y: by.at }); }
  if (s.pixel) { dx = Math.round(box.x + dx) - box.x; dy = Math.round(box.y + dy) - box.y; }
  return { dx, dy };
}

export function clearGuides(): void { ed.guides = []; }
