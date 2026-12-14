/**
 * Pen (bezier) and freehand tools.
 * Pen: click = corner node, drag = smooth node (mirrored handles), click the
 * first node to close, Enter / Esc / double-click to finish.
 * Freehand: drag a stroke → simplified smooth path (paper.js), stroke only.
 */
import { markRaw } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { ed, toScreen, type PenPoint } from '../state';
import { scope } from '../geometry';
import { snapPoint, snapTargets, clearGuides, type SnapTargets } from '../snap';
import { parsePath, serializePath, transformModel, type PathModel } from '../pathData';
import { simplifyStroke } from '../boolean';
import type { Tool } from './types';

let targets: SnapTargets | null = null;
let lastDown = 0;

function insertPath(rootModel: PathModel, closed: boolean, label: string, strokeOnly = false): void {
  const doc = useDocStore();
  const parent = scope(doc);
  const model = parent === doc.root ? rootModel : transformModel(rootModel, doc.toRootMatrix(parent).inverse());
  const ds = doc.defaultStyle;
  const el = doc.createEl('path', {
    d: serializePath(model),
    fill: closed && !strokeOnly ? ds.fill : 'none',
    stroke: ds.stroke,
    'stroke-width': ds.strokeWidth,
  });
  if (strokeOnly) { el.setAttribute('stroke-linecap', 'round'); el.setAttribute('stroke-linejoin', 'round'); }
  doc.insert(el, parent, null, { commit: false });
  doc.select(markRaw(el));
  doc.commit(label);
}

export function finishPen(close = false): void {
  const pen = ed.pen;
  ed.pen = null;
  clearGuides();
  if (!pen) return;
  // drop duplicate trailing points (the clicks of a finishing double-click)
  const z = useDocStore().zoom;
  const pts = pen.points.filter((p, i, a) => i === 0 || Math.hypot(p.x - a[i - 1].x, p.y - a[i - 1].y) * z > 2 || p.ox !== p.x || p.oy !== p.y);
  if (pts.length < 2) { useDocStore().touch(); return; }
  insertPath([{ closed: close, nodes: pts.map((p) => ({ ...p })) }], close, 'Pen');
}

export const penTool: Tool = {
  cursor: () => 'crosshair',
  down(c) {
    if (!targets || !ed.pen) targets = snapTargets([]);
    const pen = ed.pen ?? (ed.pen = { points: [], cursor: null, dragging: false });
    if (pen.points.length >= 2) {
      const f = toScreen(pen.points[0].x, pen.points[0].y);
      if (Math.hypot(f.x - c.s.x, f.y - c.s.y) < 8) { finishPen(true); return; }
    }
    // second press of a double-click on the last point: the dblclick handler finishes
    const last = pen.points[pen.points.length - 1];
    if (last && performance.now() - lastDown < 450) {
      const ls = toScreen(last.x, last.y);
      if (Math.hypot(ls.x - c.s.x, ls.y - c.s.y) < 5) { lastDown = 0; return; }
    }
    lastDown = performance.now();
    const p = snapPoint(c.u, targets);
    const pt: PenPoint = { x: p.x, y: p.y, ix: p.x, iy: p.y, ox: p.x, oy: p.y };
    pen.points.push(pt);
    pen.dragging = true;
    pen.cursor = p;
  },
  drag(c) {
    const pen = ed.pen;
    if (!pen || !pen.dragging) return;
    const last = pen.points[pen.points.length - 1];
    const s = toScreen(last.x, last.y);
    if (Math.hypot(s.x - c.s.x, s.y - c.s.y) < 3) return;
    last.ox = c.u.x; last.oy = c.u.y;
    last.ix = 2 * last.x - c.u.x; last.iy = 2 * last.y - c.u.y;
  },
  hover(c) {
    if (!ed.pen) return;
    ed.pen.cursor = snapPoint(c.u, targets ?? (targets = snapTargets([])));
  },
  up() { if (ed.pen) ed.pen.dragging = false; },
  dblclick() { finishPen(false); },
  key(e) {
    if (!ed.pen) return false;
    if (e.key === 'Enter' || e.key === 'Escape') { finishPen(false); return true; }
    if (e.key === 'Backspace' || e.key === 'Delete') { ed.pen.points.pop(); if (!ed.pen.points.length) ed.pen = null; return true; }
    return false;
  },
  cancel() { finishPen(false); targets = null; },
};

export const freehandTool: Tool = {
  cursor: () => 'crosshair',
  down(c) { ed.freehand = [c.u]; ed.dragging = true; },
  drag(c) {
    const f = ed.freehand;
    if (!f) return;
    const last = f[f.length - 1];
    const z = useDocStore().zoom;
    if (Math.hypot(last.x - c.u.x, last.y - c.u.y) * z >= 1.5) f.push(c.u);
  },
  async up() {
    const pts = ed.freehand;
    ed.dragging = false;
    if (!pts || pts.length < 2) { ed.freehand = null; return; }
    const doc = useDocStore();
    const d = await simplifyStroke(pts.map((p) => ({ x: p.x, y: p.y })), 2.5 / doc.zoom);
    ed.freehand = null;
    insertPath(parsePath(d), false, 'Freehand', true);
  },
  cancel() { ed.freehand = null; ed.dragging = false; },
};
