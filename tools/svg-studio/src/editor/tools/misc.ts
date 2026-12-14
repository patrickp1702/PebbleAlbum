/**
 * Crop (viewBox), scissors (cut path), hand (pan) and zoom tools.
 */
import { markRaw } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { ed, toUser, zoomAt, fitView, type Rect } from '../state';
import { elementsAt, convertShapeToPath, rootModel, reId } from '../geometry';
import { snapPoint, snapTargets, clearGuides, type SnapTargets } from '../snap';
import { cutModel, nearestOnModel, serializePath, shapeModel, fmt, SHAPE_TAGS, type Pt } from '../pathData';
import { DRAG_PX, type Tool } from './types';
import { HANDLES } from './select';

// ── Crop / viewBox ───────────────────────────────────────────────────────────

const crop = { mode: '' as '' | 'new' | 'move' | 'handle', start: { x: 0, y: 0 } as Pt, startS: { x: 0, y: 0 } as Pt, orig: null as Rect | null, handle: '', targets: null as SnapTargets | null };

function vbRect(): Rect { const v = useDocStore().viewBox(); return { x: v.x, y: v.y, w: v.width, h: v.height }; }

function scaleLength(attr: string | null, oldVb: number, newVb: number): string | null {
  if (!attr) return null;
  const m = /^\s*([\d.]+(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(attr);
  if (!m || m[2] === '%') return null;
  const v = parseFloat(m[1]);
  return `${fmt((v / oldVb) * newVb)}${m[2]}`;
}

export function applyViewBox(r: Rect): void {
  const doc = useDocStore();
  const old = doc.viewBox();
  const root = doc.root;
  const w = scaleLength(root.getAttribute('width'), old.width, r.w);
  const h = scaleLength(root.getAttribute('height'), old.height, r.h);
  root.setAttribute('viewBox', `${fmt(r.x)} ${fmt(r.y)} ${fmt(r.w)} ${fmt(r.h)}`);
  if (w) root.setAttribute('width', w);
  if (h) root.setAttribute('height', h);
  doc.commit('Crop');
  doc.setStatus(`viewBox ${fmt(r.x)} ${fmt(r.y)} ${fmt(r.w)} ${fmt(r.h)}`);
}

export const cropTool: Tool = {
  cursor: () => 'crosshair',
  down(c) {
    const r = ed.crop ?? vbRect();
    crop.targets = snapTargets([]);
    crop.start = c.u; crop.startS = c.s; crop.orig = { ...r };
    const h = c.target?.closest('[data-crop]')?.getAttribute('data-crop');
    if (h) { crop.mode = 'handle'; crop.handle = h; }
    else if (c.u.x >= r.x && c.u.x <= r.x + r.w && c.u.y >= r.y && c.u.y <= r.y + r.h && !c.e.altKey) crop.mode = 'move';
    else { crop.mode = 'new'; crop.start = snapPoint(c.u, crop.targets); }
    ed.dragging = true;
  },
  drag(c) {
    const o = crop.orig!;
    if (crop.mode === 'new') {
      if (Math.hypot(c.s.x - crop.startS.x, c.s.y - crop.startS.y) < DRAG_PX) return;
      const p = snapPoint(c.u, crop.targets!);
      ed.crop = { x: Math.min(crop.start.x, p.x), y: Math.min(crop.start.y, p.y), w: Math.abs(p.x - crop.start.x), h: Math.abs(p.y - crop.start.y) };
    } else if (crop.mode === 'move') {
      const dx = c.u.x - crop.start.x, dy = c.u.y - crop.start.y;
      ed.crop = { ...o, x: o.x + dx, y: o.y + dy };
    } else if (crop.mode === 'handle') {
      const [hx, hy] = HANDLES[crop.handle] ?? [1, 1];
      const p = snapPoint(c.u, crop.targets!);
      let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
      if (hx === 0) x0 = p.x; else if (hx === 1) x1 = p.x;
      if (hy === 0) y0 = p.y; else if (hy === 1) y1 = p.y;
      ed.crop = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
    }
    if (ed.crop) useDocStore().setStatus(`Crop ${fmt(ed.crop.w)} × ${fmt(ed.crop.h)}`);
  },
  up() {
    ed.dragging = false;
    clearGuides();
    const r = ed.crop;
    ed.crop = null;
    crop.mode = '';
    if (r && r.w > 0.5 && r.h > 0.5) applyViewBox({ x: r.x, y: r.y, w: r.w, h: r.h });
  },
  key(e) {
    if (e.key === 'Escape' && ed.crop) { ed.crop = null; crop.mode = ''; return true; }
    return false;
  },
  cancel() { ed.crop = null; crop.mode = ''; ed.dragging = false; },
};

// ── Scissors ─────────────────────────────────────────────────────────────────

interface CutHit { el: Element; pt: Pt }

function findCut(cx: number, cy: number, u: Pt): CutHit | null {
  const doc = useDocStore();
  const cands = new Set<Element>();
  for (const [dx, dy] of [[0, 0], [4, 0], [-4, 0], [0, 4], [0, -4]]) for (const e of elementsAt(cx + dx, cy + dy, doc)) if (SHAPE_TAGS.has(e.localName) && !doc.isLocked(e)) cands.add(e);
  for (const e of doc.selection) if (SHAPE_TAGS.has(e.localName)) cands.add(e);
  let best: (CutHit & { d: number }) | null = null;
  for (const el of cands) {
    const m = rootModel(el, doc);
    if (!m) continue;
    const n = nearestOnModel(m, u);
    if (n && n.d * doc.zoom < 8 && (!best || n.d < best.d)) best = { el, pt: n.pt, d: n.d };
  }
  return best;
}

export const scissorsTool: Tool = {
  cursor: () => 'crosshair',
  hover(c) {
    const h = findCut((c.e as MouseEvent).clientX, (c.e as MouseEvent).clientY, c.u);
    ed.cutPoint = h ? h.pt : null;
  },
  down(c) {
    const doc = useDocStore();
    const h = findCut((c.e as MouseEvent).clientX, (c.e as MouseEvent).clientY, c.u);
    if (!h) { doc.setStatus('Scissors: click on a path outline'); return; }
    const path = convertShapeToPath(h.el, doc);
    if (!path) return;
    const model = shapeModel(path);
    if (!model) return;
    const lp = new DOMPoint(h.pt.x, h.pt.y).matrixTransform(doc.toRootMatrix(path).inverse());
    const n = nearestOnModel(model, { x: lp.x, y: lp.y });
    if (!n) return;
    const [a, b] = cutModel(model, n.s, n.i, n.t);
    path.setAttribute('d', serializePath(a));
    const out: Element[] = [path];
    if (b.length) {
      const second = path.cloneNode(true) as Element;
      second.removeAttribute('id');
      reId([second], doc);
      second.setAttribute('d', serializePath(b));
      path.after(second);
      out.push(markRaw(second));
    }
    doc.select(out);
    doc.commit('Cut path');
    doc.setStatus(b.length ? 'Path split in two' : 'Closed path opened at the cut');
    ed.cutPoint = null;
  },
  cancel() { ed.cutPoint = null; },
};

// ── Hand / zoom ──────────────────────────────────────────────────────────────

const pan = { s: { x: 0, y: 0 } as Pt, px: 0, py: 0 };

export const panTool: Tool = {
  cursor: () => (ed.panning ? 'grabbing' : 'grab'),
  down(c) { const d = useDocStore(); pan.s = c.s; pan.px = d.panX; pan.py = d.panY; ed.panning = true; },
  drag(c) { const d = useDocStore(); d.panX = pan.px + c.s.x - pan.s.x; d.panY = pan.py + c.s.y - pan.s.y; },
  up() { ed.panning = false; },
  cancel() { ed.panning = false; },
};

const zm = { s: { x: 0, y: 0 } as Pt };

export const zoomTool: Tool = {
  cursor: () => 'zoom-in',
  down(c) { zm.s = c.s; ed.zoomRect = null; },
  drag(c) {
    if (Math.hypot(c.s.x - zm.s.x, c.s.y - zm.s.y) < DRAG_PX) return;
    ed.zoomRect = { x: Math.min(zm.s.x, c.s.x), y: Math.min(zm.s.y, c.s.y), w: Math.abs(c.s.x - zm.s.x), h: Math.abs(c.s.y - zm.s.y) };
  },
  up(c) {
    const r = ed.zoomRect;
    ed.zoomRect = null;
    if (r && r.w > 6 && r.h > 6) {
      const a = toUser(r.x, r.y), b = toUser(r.x + r.w, r.y + r.h);
      fitView({ x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y }, 10);
    } else zoomAt(c.e.altKey ? 0.5 : 2, c.s.x, c.s.y);
  },
  cancel() { ed.zoomRect = null; },
};
