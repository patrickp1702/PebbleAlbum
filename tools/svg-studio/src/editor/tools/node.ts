/**
 * Node tool (direct selection): edit the anchors and bezier handles of one path.
 * Basic shapes are converted to <path> on the first edit (status says so).
 * Drag nodes / handles (snapping), marquee- or lasso-select nodes (alt-drag or
 * the lasso toggle), click a piece of the path's fill or outline to select that
 * whole shape (outline + holes), alt-click or double-click a segment to add a
 * node, double-click a node to toggle smooth/corner, Delete removes the
 * selected nodes, ⇧⌘E makes the selection a separate element (separate.ts).
 */
import { markRaw } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { ed, toUser } from '../state';
import { convertShapeToPath, hitTest } from '../geometry';
import { snapPoint, snapTargets, clearGuides, type SnapTargets } from '../snap';
import { cloneModel, insertNode, nearestOnModel, serializePath, shapeModel, SHAPE_TAGS, type PathModel, type PNode, type Pt } from '../pathData';
import { shapeAt, shapeOf, pointInPolygon } from '@shared-studio/shapeSplit';
import { DRAG_PX, type PointerCtx, type Tool } from './types';

type Doc = ReturnType<typeof useDocStore>;

/** Sync ed.node with the selection (single shape). Call on tool entry / selection / undo. */
export function syncNodeTarget(doc: Doc = useDocStore()): void {
  if (st.mode !== 'none') return;
  const el = doc.selection.length === 1 && SHAPE_TAGS.has(doc.selection[0].localName) ? doc.selection[0] : null;
  if (!el) { ed.node.el = null; ed.node.model = null; ed.node.sel = []; ed.node.region = null; ed.tick++; return; }
  const same = ed.node.el === el;
  ed.node.el = markRaw(el);
  ed.node.model = shapeModel(el);
  if (!same) { ed.node.sel = []; ed.node.region = null; }
  else ed.node.sel = ed.node.sel.filter((k) => nodeAt(k));
  ed.tick++;
}

function nodeAt(key: string): PNode | null {
  const [s, i] = key.split(':').map(Number);
  return ed.node.model?.[s]?.nodes[i] ?? null;
}

/** root → element-local matrix for the edited element. */
function toLocal(doc: Doc): DOMMatrix { return doc.toRootMatrix(ed.node.el!).inverse(); }
function localPt(u: Pt, doc: Doc): Pt { const p = new DOMPoint(u.x, u.y).matrixTransform(toLocal(doc)); return { x: p.x, y: p.y }; }

/** Make sure the target is a <path> before writing geometry. */
export function ensurePath(doc: Doc): boolean {
  const el = ed.node.el;
  if (!el) return false;
  if (el.localName === 'path') return true;
  const tag = el.localName;
  const p = convertShapeToPath(el, doc);
  if (!p) return false;
  ed.node.el = p;
  doc.setStatus(`Converted <${tag}> to a <path> for node editing`);
  return true;
}

function write(doc: Doc): void {
  if (!ed.node.el || !ed.node.model) return;
  ed.node.el.setAttribute('d', serializePath(ed.node.model));
  ed.tick++;
  doc.touch();
}

type Mode = 'none' | 'node' | 'handle' | 'marquee' | 'lasso' | 'pending-node';

const st = {
  mode: 'none' as Mode,
  startS: { x: 0, y: 0 } as Pt,
  startL: { x: 0, y: 0 } as Pt,
  orig: null as PathModel | null,
  key: '',
  side: '' as 'in' | 'out' | '',
  targets: null as SnapTargets | null,
  changed: false,
  additive: false,
};

export const nodeTool: Tool = {
  cursor: () => 'default',

  down(c) {
    const doc = useDocStore();
    syncNodeTarget(doc);
    st.startS = c.s; st.changed = false; st.mode = 'none';
    const nodeKey = c.target?.closest('[data-node]')?.getAttribute('data-node');
    const ctrl = c.target?.closest('[data-ctrl]')?.getAttribute('data-ctrl');
    if (ed.node.el && ed.node.model) {
      st.startL = localPt(c.u, doc);
      if (nodeKey) {
        if (c.e.shiftKey) ed.node.sel = ed.node.sel.includes(nodeKey) ? ed.node.sel.filter((k) => k !== nodeKey) : [...ed.node.sel, nodeKey];
        else if (!ed.node.sel.includes(nodeKey)) ed.node.sel = [nodeKey];
        st.key = nodeKey; st.mode = 'pending-node';
        ed.node.region = null;
        return;
      }
      if (ctrl) {
        const [s, i, side] = ctrl.split(':');
        st.key = `${s}:${i}`; st.side = side as 'in' | 'out'; st.mode = 'handle';
        st.orig = cloneModel(ed.node.model); st.targets = snapTargets([ed.node.el]);
        ed.dragging = true;
        return;
      }
      // on the outline?
      const near = nearestOnModel(ed.node.model, st.startL);
      const m = doc.toRootMatrix(ed.node.el);
      const scale = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) * doc.zoom;
      if (near && near.d * scale < 6) {
        if (c.e.altKey) { addNodeAt(near.s, near.i, near.t, doc); return; }
        // click on the outline: select that whole shape (outline + its holes)
        selectShape(shapeOf(ed.node.model, near.s), c.e.shiftKey);
        st.mode = 'none';
        return;
      }
    }
    const hit = hitTest((c.e as MouseEvent).clientX, (c.e as MouseEvent).clientY, { deep: true });
    if (hit && hit.el !== ed.node.el && SHAPE_TAGS.has(hit.el.localName)) {
      doc.select(hit.el);
      syncNodeTarget(doc);
      return;
    }
    st.additive = c.e.shiftKey;
    if (ed.nodeLasso || c.e.altKey) { st.mode = 'lasso'; ed.lasso = [c.s]; return; }
    st.mode = 'marquee';
  },

  drag(c) {
    const doc = useDocStore();
    if (st.mode === 'pending-node' && Math.hypot(c.s.x - st.startS.x, c.s.y - st.startS.y) > DRAG_PX) {
      if (!ensurePath(doc)) { st.mode = 'none'; return; }
      st.orig = cloneModel(ed.node.model!);
      st.targets = snapTargets([ed.node.el!]);
      st.mode = 'node';
      ed.dragging = true;
    }
    if (st.mode === 'node' && st.orig && ed.node.model) {
      const [s, i] = st.key.split(':').map(Number);
      const o = st.orig[s].nodes[i];
      const m = doc.toRootMatrix(ed.node.el!);
      // snap the grabbed node in root space
      let pl = localPt(c.u, doc);
      const raw = { x: o.x + pl.x - st.startL.x, y: o.y + pl.y - st.startL.y };
      const r = new DOMPoint(raw.x, raw.y).matrixTransform(m);
      const sn = snapPoint({ x: r.x, y: r.y }, st.targets!);
      pl = localPt(sn, doc);
      const dx = pl.x - o.x, dy = pl.y - o.y;
      for (const key of ed.node.sel) {
        const [ss, ii] = key.split(':').map(Number);
        const src = st.orig[ss]?.nodes[ii]; const dst = ed.node.model[ss]?.nodes[ii];
        if (!src || !dst) continue;
        dst.x = src.x + dx; dst.y = src.y + dy; dst.ix = src.ix + dx; dst.iy = src.iy + dy; dst.ox = src.ox + dx; dst.oy = src.oy + dy;
      }
      st.changed = true;
      write(doc);
    } else if (st.mode === 'handle' && ed.node.model) {
      if (!ensurePath(doc)) { st.mode = 'none'; return; }
      const n = nodeAt(st.key);
      if (!n) return;
      const sn = snapPoint(c.u, st.targets!);
      const p = localPt(sn, doc);
      if (st.side === 'in') { n.ix = p.x; n.iy = p.y; } else { n.ox = p.x; n.oy = p.y; }
      if (n.smooth && !c.e.altKey) {
        const [ax, ay] = st.side === 'in' ? [n.ox, n.oy] : [n.ix, n.iy];
        const len = Math.hypot(ax - n.x, ay - n.y);
        const dl = Math.hypot(p.x - n.x, p.y - n.y) || 1;
        const ux = (n.x - p.x) / dl, uy = (n.y - p.y) / dl;
        if (st.side === 'in') { n.ox = n.x + ux * len; n.oy = n.y + uy * len; } else { n.ix = n.x + ux * len; n.iy = n.y + uy * len; }
      }
      st.changed = true;
      write(doc);
    } else if (st.mode === 'lasso' && ed.lasso) {
      const last = ed.lasso[ed.lasso.length - 1];
      if (Math.hypot(c.s.x - last.x, c.s.y - last.y) >= 3) ed.lasso = [...ed.lasso, c.s];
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
    if ((mode === 'node' || mode === 'handle') && st.changed) { ed.node.region = null; doc.commit('Edit nodes'); }
    else if (mode === 'marquee' || mode === 'lasso') {
      const m = ed.marquee;
      const lasso = ed.lasso;
      ed.marquee = null; ed.lasso = null;
      const tiny = mode === 'marquee' ? !m || (m.w < DRAG_PX && m.h < DRAG_PX) : !lasso || lasso.length < 3;
      if (tiny) {
        // a click inside the edited path's fill selects that piece (outline + holes)
        if (ed.node.el && ed.node.model) {
          const g = shapeAt(ed.node.model, localPt(c.u, doc));
          if (g) { selectShape(g, st.additive); return; }
        }
        // plain click on empty canvas: drop the node selection, then the element
        if (st.additive) return;
        if (ed.node.sel.length) { ed.node.sel = []; ed.node.region = null; }
        else { doc.clearSelection(); syncNodeTarget(doc); }
        return;
      }
      if (!ed.node.el || !ed.node.model) return;
      // region in root user units
      let region: Pt[];
      if (mode === 'marquee') {
        const a = toUser(m!.x, m!.y), b = toUser(m!.x + m!.w, m!.y + m!.h);
        region = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
      } else region = lasso!.map((p) => toUser(p.x, p.y));
      const M = doc.toRootMatrix(ed.node.el);
      const keys: string[] = [];
      ed.node.model.forEach((sp, s) => sp.nodes.forEach((n, i) => {
        const r = new DOMPoint(n.x, n.y).matrixTransform(M);
        if (pointInPolygon({ x: r.x, y: r.y }, region)) keys.push(`${s}:${i}`);
      }));
      ed.node.sel = st.additive ? [...new Set([...ed.node.sel, ...keys])] : keys;
      ed.node.region = st.additive ? null : region;
      if (keys.length) doc.setStatus(`${ed.node.sel.length} point${ed.node.sel.length === 1 ? '' : 's'} selected — ⇧⌘E makes them a separate element`);
    }
  },

  dblclick(c: PointerCtx) {
    const doc = useDocStore();
    const nodeKey = c.target?.closest('[data-node]')?.getAttribute('data-node');
    if (nodeKey && ed.node.model) { ed.node.sel = [nodeKey]; toggleSmooth(); return; }
    if (ed.node.el && ed.node.model) {
      const lp = localPt(c.u, doc);
      const near = nearestOnModel(ed.node.model, lp);
      const m = doc.toRootMatrix(ed.node.el);
      const scale = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) * doc.zoom;
      if (near && near.d * scale < 6) { addNodeAt(near.s, near.i, near.t, doc); return; }
    }
    if (!hitTest((c.e as MouseEvent).clientX, (c.e as MouseEvent).clientY)) doc.tool = 'select';
  },

  key(e) {
    if (e.key === 'Escape') { if (st.mode !== 'none') { st.mode = 'none'; ed.marquee = null; ed.lasso = null; return true; } useDocStore().tool = 'select'; return true; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && ed.node.sel.length) { deleteNodes(); return true; }
    return false;
  },

  cancel() { st.mode = 'none'; ed.marquee = null; ed.lasso = null; ed.dragging = false; },
};

/** Select every node of the given sub-paths (a whole shape). */
function selectShape(subpaths: number[], additive: boolean): void {
  const model = ed.node.model;
  if (!model) return;
  const keys = subpaths.flatMap((s) => model[s]?.nodes.map((_, i) => `${s}:${i}`) ?? []);
  ed.node.sel = additive ? [...new Set([...ed.node.sel, ...keys])] : keys;
  ed.node.region = null;
  const doc = useDocStore();
  doc.setStatus(`Shape selected (${keys.length} points) — ⇧⌘E makes it a separate element`);
}

/** Select every node of the edited path. */
export function selectAllNodes(): void {
  const model = ed.node.model;
  if (!model) return;
  ed.node.sel = model.flatMap((sp, s) => sp.nodes.map((_, i) => `${s}:${i}`));
  ed.node.region = null;
}

function addNodeAt(s: number, i: number, t: number, doc: Doc): void {
  if (!ensurePath(doc) || !ed.node.model) return;
  const k = insertNode(ed.node.model[s], i, t);
  // keys after the inserted index shift by one
  ed.node.sel = [`${s}:${k}`];
  write(doc);
  doc.commit('Add node');
}

export function nudgeNodes(dx: number, dy: number): void {
  const doc = useDocStore();
  if (!ed.node.model || !ed.node.sel.length || !ensurePath(doc)) return;
  const inv = toLocal(doc);
  const o = new DOMPoint(0, 0).matrixTransform(inv), d = new DOMPoint(dx, dy).matrixTransform(inv);
  const lx = d.x - o.x, ly = d.y - o.y;
  for (const key of ed.node.sel) {
    const n = nodeAt(key); if (!n) continue;
    n.x += lx; n.y += ly; n.ix += lx; n.iy += ly; n.ox += lx; n.oy += ly;
  }
  ed.node.region = null; // the points left the region they were picked with
  write(doc);
  doc.commit('Move nodes');
}

export function deleteNodes(): void {
  const doc = useDocStore();
  const model = ed.node.model;
  if (!model || !ed.node.sel.length || !ensurePath(doc)) return;
  const kill = new Set(ed.node.sel);
  const next: PathModel = [];
  model.forEach((sp, s) => {
    const nodes = sp.nodes.filter((_, i) => !kill.has(`${s}:${i}`));
    if (nodes.length >= 2) next.push({ closed: sp.closed && nodes.length >= 3, nodes });
  });
  ed.node.sel = []; ed.node.region = null;
  if (!next.length) {
    const el = ed.node.el!;
    ed.node.el = null; ed.node.model = null;
    doc.remove(el, { label: 'Delete nodes' });
    return;
  }
  ed.node.model = next;
  write(doc);
  doc.commit('Delete nodes');
}

function neighbours(s: number, i: number): { prev: PNode | null; next: PNode | null } {
  const sp = ed.node.model![s];
  const n = sp.nodes.length;
  const prev = i > 0 ? sp.nodes[i - 1] : sp.closed ? sp.nodes[n - 1] : null;
  const next = i < n - 1 ? sp.nodes[i + 1] : sp.closed ? sp.nodes[0] : null;
  return { prev, next };
}

export function setNodeType(smooth: boolean): void {
  const doc = useDocStore();
  if (!ed.node.model || !ed.node.sel.length || !ensurePath(doc)) return;
  for (const key of ed.node.sel) {
    const [s, i] = key.split(':').map(Number);
    const n = nodeAt(key); if (!n) continue;
    const { prev, next } = neighbours(s, i);
    if (smooth) {
      const a = prev ?? n, b = next ?? n;
      let dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
      const li = prev ? Math.hypot(n.x - prev.x, n.y - prev.y) / 3 : 0;
      const lo = next ? Math.hypot(next.x - n.x, next.y - n.y) / 3 : 0;
      n.ix = n.x - dx * li; n.iy = n.y - dy * li; n.ox = n.x + dx * lo; n.oy = n.y + dy * lo;
      n.smooth = true;
    } else {
      n.ix = n.ox = n.x; n.iy = n.oy = n.y; n.smooth = false;
    }
  }
  write(doc);
  doc.commit(smooth ? 'Smooth node' : 'Corner node');
}

export function toggleSmooth(): void {
  const first = ed.node.sel[0] ? nodeAt(ed.node.sel[0]) : null;
  setNodeType(!first?.smooth);
}
