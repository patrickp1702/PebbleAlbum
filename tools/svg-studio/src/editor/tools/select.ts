/**
 * Select tool: click / shift-click / marquee selection, move, 8-handle resize
 * (shift = keep aspect, alt = from centre), rotate (shift = 15° steps),
 * double-click to enter groups / node-edit paths / edit text.
 */
import { markRaw } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import { ed, toScreen, type Rect } from '../state';
import { hitTest, scope, reId, docOrder } from '../geometry';
import { snapMove, snapPoint, snapTargets, clearGuides, type SnapTargets } from '../snap';
import { DRAG_PX, type PointerCtx, type Tool } from './types';
import { SHAPE_TAGS, type Pt } from '../pathData';
import { editText } from './text';

export interface Frame { F: DOMMatrix; box: Rect }

/** Selection frame: one element → its own (possibly rotated) box; several → axis-aligned union. */
export function selectionFrame(els?: Element[]): Frame | null {
  const doc = useDocStore();
  const list = (els ?? doc.selection).filter((e) => isGraphic(e) || e.localName === 'g');
  if (!list.length) return null;
  if (list.length === 1) {
    const el = list[0] as SVGGraphicsElement;
    try {
      const b = el.getBBox();
      const F = doc.toRootMatrix(el);
      if (Number.isFinite(b.x) && (b.width || b.height)) return { F, box: { x: b.x, y: b.y, w: b.width, h: b.height } };
    } catch { /* not rendered */ }
  }
  const b = doc.selectionBBox(list);
  if (!b) return null;
  return { F: new DOMMatrix(), box: { x: b.x, y: b.y, w: b.width, h: b.height } };
}

export const HANDLES: Record<string, [number, number]> = {
  nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5],
};

type Mode = 'none' | 'pending' | 'move' | 'resize' | 'rotate' | 'marquee' | 'click-empty';

const st = {
  mode: 'none' as Mode,
  start: { x: 0, y: 0 } as Pt,        // user
  startS: { x: 0, y: 0 } as Pt,       // screen
  els: [] as Element[],
  orig: new Map<Element, string | null>(),
  frame: null as Frame | null,
  handle: '',
  targets: null as SnapTargets | null,
  box: null as Rect | null,
  additive: false,
  angle0: 0,
  dup: false,
  /** ⌥-drag: the originals the copies were made from (reselected on cancel). */
  dupFrom: [] as Element[],
};

function restore(): void {
  for (const [el, t] of st.orig) { if (t === null) el.removeAttribute('transform'); else el.setAttribute('transform', t); }
}
function capture(els: Element[]): void {
  st.els = els;
  st.orig = new Map(els.map((e) => [e, e.getAttribute('transform')]));
}

function pointInFrame(u: Pt, f: Frame): boolean {
  const p = new DOMPoint(u.x, u.y).matrixTransform(f.F.inverse());
  return p.x >= f.box.x && p.x <= f.box.x + f.box.w && p.y >= f.box.y && p.y <= f.box.y + f.box.h;
}

function beginMove(dup = false): void {
  const doc = useDocStore();
  st.dup = false;
  if (dup) {
    // ⌥-drag: leave the originals in place and drag fresh copies
    const out: Element[] = [];
    for (const el of docOrder(doc.selection)) {
      const c = el.cloneNode(true) as Element;
      reId([c], doc);
      el.after(c);
      out.push(markRaw(c));
    }
    if (out.length) { st.dupFrom = [...doc.selection]; doc.select(out); st.dup = true; }
  }
  const els = doc.selection.filter((e) => isGraphic(e));
  if (!els.length) { st.mode = 'none'; return; }
  capture(els);
  const b = doc.selectionBBox(els);
  st.box = b ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
  st.targets = snapTargets(els);
  st.mode = 'move';
  ed.dragging = true;
}

export const selectTool: Tool = {
  cursor: () => 'default',

  down(c) {
    const doc = useDocStore();
    st.start = c.u; st.startS = c.s; st.mode = 'none';
    const handle = c.target?.closest('[data-handle]')?.getAttribute('data-handle');
    if (handle) {
      const f = selectionFrame();
      if (!f) return;
      st.frame = f; st.handle = handle;
      capture(doc.selection.filter((e) => isGraphic(e)));
      st.targets = snapTargets(st.els);
      if (handle === 'rot') {
        const cx = f.box.x + f.box.w / 2, cy = f.box.y + f.box.h / 2;
        const cr = new DOMPoint(cx, cy).matrixTransform(f.F);
        st.angle0 = Math.atan2(c.u.y - cr.y, c.u.x - cr.x);
        st.mode = 'rotate';
      } else st.mode = 'resize';
      ed.dragging = true;
      return;
    }
    const additive = c.e.shiftKey || c.e.metaKey || c.e.ctrlKey;
    const hit = hitTest((c.e as MouseEvent).clientX, (c.e as MouseEvent).clientY);
    if (hit) {
      if (hit.outsideFocus) doc.focus = null;
      if (additive) doc.select(hit.el, 'toggle');
      else if (!doc.selection.includes(hit.el)) doc.select(hit.el);
      st.mode = doc.selection.includes(hit.el) ? 'pending' : 'none';
      return;
    }
    const f = selectionFrame();
    if (f && !additive && pointInFrame(c.u, f)) { st.mode = 'pending'; return; }
    st.additive = additive;
    st.mode = 'click-empty';
  },

  drag(c) {
    const doc = useDocStore();
    const far = Math.hypot(c.s.x - st.startS.x, c.s.y - st.startS.y) > DRAG_PX;
    if (st.mode === 'pending' && far) beginMove(c.e.altKey);
    if (st.mode === 'click-empty' && far) st.mode = 'marquee';

    if (st.mode === 'move' && st.box && st.targets) {
      let dx = c.u.x - st.start.x, dy = c.u.y - st.start.y;
      if (c.e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      const r = snapMove(st.box, dx, dy, st.targets);
      restore();
      const m = new DOMMatrix().translate(r.dx, r.dy);
      for (const el of st.els) doc.applyRootTransform(el, m);
      doc.setStatus(`Move ${round(r.dx)}, ${round(r.dy)}`);
      doc.touch();
    } else if (st.mode === 'resize' && st.frame && st.targets) {
      resize(c);
    } else if (st.mode === 'rotate' && st.frame) {
      const f = st.frame;
      const cr = new DOMPoint(f.box.x + f.box.w / 2, f.box.y + f.box.h / 2).matrixTransform(f.F);
      let a = ((Math.atan2(c.u.y - cr.y, c.u.x - cr.x) - st.angle0) * 180) / Math.PI;
      if (c.e.shiftKey) a = Math.round(a / 15) * 15;
      restore();
      const m = new DOMMatrix().translate(cr.x, cr.y).rotate(a).translate(-cr.x, -cr.y);
      for (const el of st.els) doc.applyRootTransform(el, m);
      doc.setStatus(`Rotate ${round(((a % 360) + 540) % 360 - 180)}°`);
      doc.touch();
    } else if (st.mode === 'marquee') {
      const x = Math.min(st.startS.x, c.s.x), y = Math.min(st.startS.y, c.s.y);
      ed.marquee = { x, y, w: Math.abs(c.s.x - st.startS.x), h: Math.abs(c.s.y - st.startS.y) };
    }
  },

  up(c) {
    const doc = useDocStore();
    const mode = st.mode;
    st.mode = 'none';
    ed.dragging = false;
    clearGuides();
    if (mode === 'move') doc.commit(st.dup ? 'Duplicate' : 'Move');
    else if (mode === 'resize') doc.commit('Resize');
    else if (mode === 'rotate') doc.commit('Rotate');
    else if (mode === 'marquee' && ed.marquee) {
      const m = ed.marquee;
      const a = { x: (m.x - doc.panX) / doc.zoom, y: (m.y - doc.panY) / doc.zoom };
      const b = { x: (m.x + m.w - doc.panX) / doc.zoom, y: (m.y + m.h - doc.panY) / doc.zoom };
      const hits = doc.selectableChildren(scope(doc)).filter((el) => {
        if (doc.isLocked(el) || doc.isHidden(el)) return false;
        const bb = doc.bboxOf(el);
        return !!bb && bb.x <= b.x && bb.x + bb.width >= a.x && bb.y <= b.y && bb.y + bb.height >= a.y;
      });
      doc.select(hits, st.additive ? 'add' : 'replace');
      ed.marquee = null;
    } else if (mode === 'click-empty') {
      if (!st.additive) {
        if (!doc.selection.length && doc.focus) doc.focus = null;
        doc.clearSelection();
      }
    }
    st.orig.clear();
    void c;
  },

  hover(c) {
    if (ed.dragging) return;
    const hit = hitTest((c.e as MouseEvent).clientX, (c.e as MouseEvent).clientY);
    ed.hover = hit ? markRaw(hit.el) : null;
  },

  dblclick(c) {
    const doc = useDocStore();
    const ce = c.e as MouseEvent;
    const hit = hitTest(ce.clientX, ce.clientY);
    if (!hit) {
      if (doc.focus) { const f = doc.focus; doc.focus = null; doc.select(f); }
      return;
    }
    const el = hit.el;
    if (el.localName === 'g' || el.localName === 'a') {
      doc.focus = markRaw(el);
      const inner = hitTest(ce.clientX, ce.clientY);
      doc.select(inner && el.contains(inner.el) ? inner.el : null);
      doc.setStatus('Editing inside the group — Esc to leave');
    } else if (SHAPE_TAGS.has(el.localName)) {
      doc.select(el);
      doc.tool = 'node';
    } else if (el.localName === 'text') {
      editText(el);
    }
  },

  key(e) {
    if (e.key !== 'Escape') return false;
    const doc = useDocStore();
    if (st.mode !== 'none') { selectTool.cancel?.(); return true; }
    if (doc.selection.length) { doc.clearSelection(); return true; }
    if (doc.focus) { const f = doc.focus; doc.focus = null; doc.select(f); return true; }
    return false;
  },

  cancel() {
    const doc = useDocStore();
    if (st.mode === 'move' && st.dup) {
      // ⌥-drag cancelled: drop the copies, back to the originals
      for (const c of st.els) c.remove();
      doc.select(st.dupFrom.filter((e) => doc.root.contains(e)));
      st.dup = false; st.dupFrom = [];
      doc.touch();
    } else if (st.mode === 'move' || st.mode === 'resize' || st.mode === 'rotate') { restore(); doc.touch(); }
    st.mode = 'none'; ed.dragging = false; ed.marquee = null; clearGuides();
  },
};

function resize(c: PointerCtx): void {
  const doc = useDocStore();
  const f = st.frame!;
  const [hx, hy] = HANDLES[st.handle] ?? [1, 1];
  const inv = f.F.inverse();
  const snapped = snapPoint(c.u, st.targets!);
  const p = new DOMPoint(snapped.x, snapped.y).matrixTransform(inv);
  const fromCentre = c.e.altKey;
  const ax = fromCentre ? f.box.x + f.box.w / 2 : f.box.x + (1 - hx) * f.box.w;
  const ay = fromCentre ? f.box.y + f.box.h / 2 : f.box.y + (1 - hy) * f.box.h;
  const ox = f.box.x + hx * f.box.w, oy = f.box.y + hy * f.box.h;
  let sx = hx === 0.5 || Math.abs(ox - ax) < 1e-9 ? 1 : (p.x - ax) / (ox - ax);
  let sy = hy === 0.5 || Math.abs(oy - ay) < 1e-9 ? 1 : (p.y - ay) / (oy - ay);
  if (c.e.shiftKey) {
    if (hx !== 0.5 && hy !== 0.5) { const s = Math.max(Math.abs(sx), Math.abs(sy)); sx = Math.sign(sx || 1) * s; sy = Math.sign(sy || 1) * s; }
    else if (hx === 0.5) sx = Math.abs(sy);
    else sy = Math.abs(sx);
  }
  const clamp = (v: number) => (Math.abs(v) < 1e-4 ? (v < 0 ? -1e-4 : 1e-4) : v);
  sx = clamp(sx); sy = clamp(sy);
  restore();
  const m = f.F.multiply(new DOMMatrix().translate(ax, ay).scale(sx, sy).translate(-ax, -ay)).multiply(inv);
  for (const el of st.els) doc.applyRootTransform(el, m);
  doc.setStatus(`Size ${round(Math.abs(f.box.w * sx))} × ${round(Math.abs(f.box.h * sy))}`);
  doc.touch();
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Screen-space corners of a frame (nw, ne, se, sw). */
export function frameCorners(f: Frame): Pt[] {
  return [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
    const p = new DOMPoint(f.box.x + u * f.box.w, f.box.y + v * f.box.h).matrixTransform(f.F);
    return toScreen(p.x, p.y);
  });
}
