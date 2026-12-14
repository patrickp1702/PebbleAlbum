/**
 * Shape tools (rect, ellipse, circle, triangle, polygon, star): drag a box;
 * shift = square, alt = from centre. Styled with doc.defaultStyle, selected,
 * one commit.
 */
import { markRaw } from 'vue';
import { useDocStore, matrixAttr, type ToolId } from '@studio/stores/doc';
import { ed, type Rect } from '../state';
import { scope } from '../geometry';
import { snapPoint, snapTargets, clearGuides, type SnapTargets } from '../snap';
import { fmt, type Pt } from '../pathData';
import { DRAG_PX, type Tool } from './types';

type ShapeKind = 'rect' | 'ellipse' | 'circle' | 'triangle' | 'polygon' | 'star';

/** Unit-box points (0..1) of the polygon family. */
export function polyPoints(kind: 'triangle' | 'polygon' | 'star'): Pt[] {
  let pts: Pt[];
  if (kind === 'triangle') return [{ x: 0.5, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  if (kind === 'polygon') {
    const n = Math.max(3, Math.min(64, Math.round(ed.polygonSides)));
    pts = Array.from({ length: n }, (_, i) => { const a = -Math.PI / 2 + (i * 2 * Math.PI) / n; return { x: Math.cos(a), y: Math.sin(a) }; });
  } else {
    const n = Math.max(3, Math.min(64, Math.round(ed.starPoints)));
    const r = Math.max(0.05, Math.min(0.95, ed.starRatio));
    pts = Array.from({ length: 2 * n }, (_, i) => { const a = -Math.PI / 2 + (i * Math.PI) / n; const k = i % 2 ? r : 1; return { x: Math.cos(a) * k, y: Math.sin(a) * k }; });
  }
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0, h = Math.max(...ys) - y0;
  return pts.map((p) => ({ x: (p.x - x0) / w, y: (p.y - y0) / h }));
}

function applyBox(el: Element, kind: ShapeKind, b: Rect): void {
  const s = (k: string, v: number) => el.setAttribute(k, fmt(v));
  if (kind === 'rect') { s('x', b.x); s('y', b.y); s('width', b.w); s('height', b.h); }
  else if (kind === 'ellipse') { s('cx', b.x + b.w / 2); s('cy', b.y + b.h / 2); s('rx', b.w / 2); s('ry', b.h / 2); }
  else if (kind === 'circle') { s('cx', b.x + b.w / 2); s('cy', b.y + b.h / 2); s('r', Math.min(b.w, b.h) / 2); }
  else el.setAttribute('points', polyPoints(kind).map((p) => `${fmt(b.x + p.x * b.w)},${fmt(b.y + p.y * b.h)}`).join(' '));
}

export function makeShapeTool(kind: ShapeKind): Tool {
  let start: Pt | null = null;
  let startS: Pt = { x: 0, y: 0 };
  let el: Element | null = null;
  let targets: SnapTargets | null = null;

  return {
    cursor: () => 'crosshair',
    down(c) {
      targets = snapTargets([]);
      start = snapPoint(c.u, targets);
      startS = c.s;
      el = null;
      ed.dragging = true;
    },
    drag(c) {
      const doc = useDocStore();
      if (!start || !targets) return;
      if (!el && Math.hypot(c.s.x - startS.x, c.s.y - startS.y) < DRAG_PX) return;
      const p = snapPoint(c.u, targets);
      let w = p.x - start.x, h = p.y - start.y;
      if (c.e.shiftKey || kind === 'circle') { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
      let box: Rect;
      if (c.e.altKey) box = { x: start.x - Math.abs(w), y: start.y - Math.abs(h), w: 2 * Math.abs(w), h: 2 * Math.abs(h) };
      else box = { x: Math.min(start.x, start.x + w), y: Math.min(start.y, start.y + h), w: Math.abs(w), h: Math.abs(h) };
      if (!el) {
        const tag = kind === 'triangle' || kind === 'star' ? 'polygon' : kind;
        const ds = doc.defaultStyle;
        el = doc.createEl(tag as 'rect', { fill: ds.fill, stroke: ds.stroke, 'stroke-width': ds.strokeWidth });
        const parent = scope(doc);
        if (parent !== doc.root) { const a = matrixAttr(doc.toRootMatrix(parent).inverse()); if (a) el.setAttribute('transform', a); }
        doc.insert(el, parent, null, { commit: false });
      }
      applyBox(el, kind, box);
      doc.setStatus(`${Math.round(box.w * 100) / 100} × ${Math.round(box.h * 100) / 100}`);
      doc.touch();
    },
    up() {
      const doc = useDocStore();
      ed.dragging = false;
      clearGuides();
      if (el) {
        doc.select(markRaw(el));
        doc.commit(`Draw ${kind}`);
      }
      el = null; start = null;
    },
    key(e) {
      if (e.key === 'Escape' && el) { el.remove(); el = null; start = null; ed.dragging = false; clearGuides(); useDocStore().touch(); return true; }
      return false;
    },
    cancel() { if (el) { useDocStore().commit(`Draw ${kind}`); } el = null; start = null; ed.dragging = false; },
  };
}

export const SHAPE_TOOLS: Partial<Record<ToolId, ShapeKind>> = { rect: 'rect', ellipse: 'ellipse', circle: 'circle', triangle: 'triangle', polygon: 'polygon', star: 'star' };
