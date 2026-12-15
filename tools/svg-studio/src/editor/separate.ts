/**
 * separate.ts — turn part of one path into its own element.
 * -----------------------------------------------------------------------------
 * Separate (⇧⌘E, node tool): the selected points of the edited path become a
 * new <path> right above the original (same fill, stroke, transform), which
 * keeps the rest. The new element is then selected with the Select tool, ready
 * to move, delete, duplicate (⌘D) or clone.
 *
 *   • Whole shapes selected (every point of an outline; its holes come along)
 *     → those shapes move out unchanged.
 *   • A filled path cut by a dragged region (rectangle or lasso) → exact cut:
 *     the part inside the region becomes the new element, the rest stays
 *     (paper.js intersect / subtract, fill-rule kept).
 *   • A filled path with points picked by clicking → every shape the picked
 *     points touch moves out whole.
 *   • An unfilled path (line art) → the selected runs of segments move out as
 *     open paths; the rest stays.
 *
 * Break apart (⇧⌘E with the Select tool): every shape of the selected paths
 * (outline + its holes) becomes its own <path>.
 */
import { markRaw } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { ed } from './state';
import { getPaper } from './boolean';
import { ensurePath, syncNodeTarget } from './tools/node';
import { cloneModel, parsePath, serializePath, type PathModel, type PNode, type Pt, type SubPath } from './pathData';
import { shapeGroups } from '@shared-studio/shapeSplit';

type Doc = ReturnType<typeof useDocStore>;

export function canSeparate(doc: Doc = useDocStore()): boolean {
  return doc.tool === 'node' && !!ed.node.el && ed.node.sel.length > 0;
}

export function canBreakApart(doc: Doc = useDocStore()): boolean {
  return doc.selection.some((e) => e.localName === 'path' && parsePath(e.getAttribute('d')).length > 1);
}

/** ⇧⌘E: separate in the node tool, break apart otherwise. */
export function separateOrBreak(): void {
  const doc = useDocStore();
  if (canSeparate(doc)) void separateSelection();
  else breakApart();
}

function isFilled(doc: Doc, el: Element): boolean {
  const f = (doc.getStyle(el, 'fill') || '').trim();
  return f !== 'none' && f !== 'transparent';
}

/** A copy of `el` (same attributes, no id) carrying path data `d`, inserted right above it. */
function partOf(el: Element, d: string): Element {
  const p = el.cloneNode(false) as Element;
  p.removeAttribute('id');
  for (const a of Array.from(p.attributes)) if (a.name.startsWith('data-studio-')) p.removeAttribute(a.name);
  p.setAttribute('d', d);
  el.parentNode!.insertBefore(p, el.nextSibling);
  return markRaw(p);
}

/** Runs of consecutive segments whose `flag` matches, as open sub-paths. */
function runs(sp: SubPath, segSel: boolean[], want: boolean): SubPath[] {
  const n = sp.nodes.length;
  const m = segSel.length;
  if (!m) return [];
  if (segSel.every((f) => f === want)) return [{ closed: sp.closed, nodes: sp.nodes.map((x) => ({ ...x })) }];
  if (segSel.every((f) => f !== want)) return [];
  // start where the flag changes (handles the wrap-around of closed paths)
  let start = 0;
  if (sp.closed) start = segSel.findIndex((f, k) => f !== segSel[(k - 1 + m) % m]);
  const out: SubPath[] = [];
  let cur: PNode[] | null = null;
  for (let j = 0; j < m; j++) {
    const k = (start + j) % m;
    if (segSel[k] === want) {
      if (!cur) cur = [{ ...sp.nodes[k] }];
      cur.push({ ...sp.nodes[(k + 1) % n] });
    } else if (cur) { out.push({ closed: false, nodes: cur }); cur = null; }
  }
  if (cur) out.push({ closed: false, nodes: cur });
  for (const r of out) {
    const a = r.nodes[0], b = r.nodes[r.nodes.length - 1];
    a.ix = a.x; a.iy = a.y; b.ox = b.x; b.oy = b.y;
  }
  return out;
}

/** Split by node selection without booleans. Returns [extracted, remainder]. */
function splitByNodes(model: PathModel, picked: Map<number, Set<number>>, filled: boolean): [PathModel, PathModel] {
  const take = new Set<number>();
  if (filled) {
    // every shape touched by the selection moves out whole (holes follow their outline)
    for (const g of shapeGroups(model, true)) {
      if (g.some((s) => picked.has(s))) g.forEach((s) => take.add(s));
    }
    return [model.filter((_, s) => take.has(s)), model.filter((_, s) => !take.has(s))];
  }
  const out: PathModel = [], rest: PathModel = [];
  model.forEach((sp, s) => {
    const sel = picked.get(s);
    if (!sel) { rest.push(sp); return; }
    const n = sp.nodes.length;
    if (sel.size >= n) { out.push(sp); return; }
    const m = sp.closed ? n : n - 1;
    const segSel = Array.from({ length: m }, (_, k) => sel.has(k) && sel.has((k + 1) % n));
    out.push(...runs(sp, segSel, true));
    rest.push(...runs(sp, segSel, false));
  });
  return [out, rest];
}

/** Exact cut of the whole path by a region (element-local coordinates). Returns [inside, outside] path data. */
async function cutByRegion(d: string, region: Pt[], evenodd: boolean): Promise<[string, string]> {
  const P = await getPaper();
  try {
    const item = P.PathItem.create(d);
    item.remove();
    item.fillRule = evenodd ? 'evenodd' : 'nonzero';
    const reg = new P.Path({ segments: region.map((p) => [p.x, p.y]), closed: true, insert: false });
    const inside = item.intersect(reg, { insert: false });
    const outside = item.subtract(reg, { insert: false });
    const area = (x: paper.PathItem) => Math.abs((x as unknown as { area: number }).area || 0);
    return [inside.isEmpty() || area(inside) < 1e-6 ? '' : inside.pathData, outside.isEmpty() || area(outside) < 1e-6 ? '' : outside.pathData];
  } finally {
    P.project.clear();
  }
}

export async function separateSelection(): Promise<void> {
  const doc = useDocStore();
  if (!canSeparate(doc) || !ensurePath(doc)) return;
  const el = ed.node.el!;
  const model = cloneModel(ed.node.model!);
  const picked = new Map<number, Set<number>>();
  for (const k of ed.node.sel) {
    const [s, i] = k.split(':').map(Number);
    if (!model[s]?.nodes[i]) continue;
    if (!picked.has(s)) picked.set(s, new Set());
    picked.get(s)!.add(i);
  }
  if (!picked.size) return;
  const filled = isFilled(doc, el);
  const partial = [...picked].some(([s, set]) => set.size < model[s].nodes.length);

  let outD = '', restD = '';
  let how = '';
  if (filled && partial && ed.node.region && ed.node.region.length >= 3) {
    const inv = doc.toRootMatrix(el).inverse();
    const region = ed.node.region.map((p) => { const q = new DOMPoint(p.x, p.y).matrixTransform(inv); return { x: q.x, y: q.y }; });
    try {
      [outD, restD] = await cutByRegion(serializePath(model), region, doc.getStyle(el, 'fill-rule') === 'evenodd');
      // normalise paper's output to the editor's M/L/C/Z form
      outD = outD && serializePath(parsePath(outD));
      restD = restD && serializePath(parsePath(restD));
      how = 'cut along the selection';
    } catch (err) {
      doc.setStatus(`Separate failed: ${(err as Error).message}`);
      return;
    }
  } else {
    const [out, rest] = splitByNodes(model, picked, filled);
    outD = out.length ? serializePath(out) : '';
    restD = rest.length ? serializePath(rest) : '';
    how = filled ? 'whole shapes' : 'selected segments';
  }
  if (!outD) { doc.setStatus('Nothing to separate: select two or more neighbouring points, a whole shape, or drag a region across a filled path'); return; }

  const part = partOf(el, outD);
  if (restD) el.setAttribute('d', restD);
  else el.remove();
  ed.node.sel = []; ed.node.region = null; ed.node.el = null; ed.node.model = null;
  doc.tool = 'select';
  doc.select(part);
  doc.commit('Separate');
  syncNodeTarget(doc);
  doc.setStatus(`Separated (${how}) into a new element — move it, ⌫ delete, ⌘D duplicate or clone it`);
}

/** Every shape of each selected path becomes its own <path>. */
export function breakApart(): void {
  const doc = useDocStore();
  const made: Element[] = [];
  let changed = 0;
  for (const el of doc.selection.filter((e) => e.localName === 'path')) {
    const model = parsePath(el.getAttribute('d'));
    const groups = shapeGroups(model, isFilled(doc, el));
    if (groups.length < 2) { made.push(el); continue; }
    changed++;
    el.setAttribute('d', serializePath(groups[0].map((s) => model[s])));
    made.push(el);
    let after = el;
    for (const g of groups.slice(1)) {
      const p = el.cloneNode(false) as Element;
      p.removeAttribute('id');
      p.setAttribute('d', serializePath(g.map((s) => model[s])));
      after.parentNode!.insertBefore(p, after.nextSibling);
      after = p;
      made.push(markRaw(p));
    }
  }
  if (!changed) { doc.setStatus('Break apart: select a path made of several shapes'); return; }
  doc.select(made);
  doc.commit('Break apart');
  doc.setStatus(`Broke apart into ${made.length} elements`);
}
