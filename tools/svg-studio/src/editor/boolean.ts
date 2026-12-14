/**
 * boolean.ts — path boolean operations (union, subtract, intersect, exclude,
 * divide) and freehand simplification via paper.js (loaded lazily, headless:
 * `paper.setup(new Size(1,1))`, items are never drawn).
 *
 * Operands are taken in ROOT user units (each element's transforms applied), so
 * shapes inside differently-transformed groups combine correctly; the result
 * is written back into the bottom-most operand's parent space and takes its
 * fill/stroke.
 */
import { markRaw } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import { copyPresentation, docOrder, parentToRoot, rootModel } from './geometry';
import { parsePath, serializePath, transformModel, SHAPE_TAGS, type Pt } from './pathData';

type Paper = paper.PaperScope;
let paperPromise: Promise<Paper> | null = null;

export function getPaper(): Promise<Paper> {
  if (!paperPromise) {
    paperPromise = import('paper/dist/paper-core').then((mod) => {
      const P = ((mod as unknown as { default?: Paper }).default ?? mod) as unknown as Paper;
      P.setup(new P.Size(1, 1));
      return P;
    });
  }
  return paperPromise;
}

export type BoolOp = 'union' | 'subtract' | 'intersect' | 'exclude' | 'divide';

export function canBoolean(): boolean {
  const doc = useDocStore();
  return doc.selection.filter((e) => SHAPE_TAGS.has(e.localName) || e.localName === 'g').length >= 2;
}

function operand(P: Paper, el: Element): paper.PathItem | null {
  const doc = useDocStore();
  if (el.localName === 'g') {
    const parts = Array.from(el.children).filter(isGraphic).map((c) => operand(P, c)).filter((x): x is paper.PathItem => !!x);
    if (!parts.length) return null;
    let acc = parts[0];
    for (const p of parts.slice(1)) acc = acc.unite(p, { insert: false });
    return acc;
  }
  if (!SHAPE_TAGS.has(el.localName)) return null;
  const m = rootModel(el, doc);
  if (!m || !m.length) return null;
  // treat open sub-paths as closed (fill area)
  const item = P.PathItem.create(serializePath(m.map((s) => ({ ...s, closed: true }))));
  item.remove();
  item.fillRule = doc.getStyle(el, 'fill-rule') === 'evenodd' ? 'evenodd' : 'nonzero';
  return item;
}

export async function booleanOp(op: BoolOp): Promise<void> {
  const doc = useDocStore();
  const els = docOrder(doc.selection.filter((e) => SHAPE_TAGS.has(e.localName) || e.localName === 'g'));
  if (els.length < 2) { doc.setStatus('Select two or more shapes or paths'); return; }
  const P = await getPaper();
  const items = els.map((e) => ({ el: e, item: operand(P, e) })).filter((x): x is { el: Element; item: paper.PathItem } => !!x.item);
  if (items.length < 2) { doc.setStatus('Boolean operations need two or more shapes (text and images are skipped)'); return; }
  const bottom = items[0];
  const results: { d: string; style: Element }[] = [];
  try {
    if (op === 'union') {
      let acc = bottom.item;
      for (const x of items.slice(1)) acc = acc.unite(x.item, { insert: false });
      results.push({ d: acc.pathData, style: bottom.el });
    } else if (op === 'subtract') {
      let acc = bottom.item;
      for (const x of items.slice(1)) acc = acc.subtract(x.item, { insert: false });
      results.push({ d: acc.pathData, style: bottom.el });
    } else if (op === 'intersect') {
      let acc = bottom.item;
      for (const x of items.slice(1)) acc = acc.intersect(x.item, { insert: false });
      results.push({ d: acc.pathData, style: bottom.el });
    } else if (op === 'exclude') {
      let acc = bottom.item;
      for (const x of items.slice(1)) acc = acc.exclude(x.item, { insert: false });
      results.push({ d: acc.pathData, style: bottom.el });
    } else {
      // divide: every region becomes its own path, styled like the topmost shape covering it
      let frags: { item: paper.PathItem; style: Element }[] = [{ item: bottom.item, style: bottom.el }];
      let covered: paper.PathItem = bottom.item;
      for (const x of items.slice(1)) {
        const next: { item: paper.PathItem; style: Element }[] = [];
        for (const f of frags) {
          next.push({ item: f.item.intersect(x.item, { insert: false }), style: x.el });
          next.push({ item: f.item.subtract(x.item, { insert: false }), style: f.style });
        }
        next.push({ item: x.item.subtract(covered, { insert: false }), style: x.el });
        covered = covered.unite(x.item, { insert: false });
        frags = next.filter((f) => !f.item.isEmpty() && Math.abs((f.item as unknown as { area: number }).area) > 1e-6);
      }
      for (const f of frags) results.push({ d: f.item.pathData, style: f.style });
    }
  } catch (err) {
    doc.setStatus(`Boolean operation failed: ${(err as Error).message}`);
    return;
  } finally {
    P.project.clear();
  }

  // write back into the bottom element's parent space
  const parent = bottom.el.parentElement ?? doc.root;
  const inv = parentToRoot(bottom.el, doc).inverse();
  const out: Element[] = [];
  for (const r of results) {
    if (!r.d) continue;
    const p = doc.createEl('path');
    copyPresentation(r.style, p);
    p.setAttribute('d', serializePath(transformModel(parsePath(r.d), inv)));
    parent.insertBefore(p, bottom.el);
    out.push(markRaw(p));
  }
  if (bottom.el.id && out[0]) out[0].id = bottom.el.id;
  for (const x of items) x.el.remove();
  doc.select(out);
  const label = { union: 'Union', subtract: 'Subtract', intersect: 'Intersect', exclude: 'Exclude', divide: 'Divide' }[op];
  doc.commit(label);
  doc.setStatus(out.length ? `${label}: ${out.length} path${out.length > 1 ? 's' : ''}` : `${label}: the result is empty`);
}

/** Smooth a freehand stroke (root user units) into path data, tolerance in user units. */
export async function simplifyStroke(points: Pt[], tolerance: number): Promise<string> {
  const P = await getPaper();
  const path = new P.Path({ segments: points.map((p) => [p.x, p.y]), insert: false });
  try {
    if (points.length > 2) path.simplify(tolerance);
    return path.pathData;
  } finally {
    path.remove();
    P.project.clear();
  }
}
