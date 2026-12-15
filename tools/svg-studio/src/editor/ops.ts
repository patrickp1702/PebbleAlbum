/**
 * ops.ts — document operations behind the toolbar, menu and shortcuts
 * (delete, duplicate, group, arrange, align, transform, link …).
 * Each one changes the DOM, re-selects, and commits ONE history step.
 */
import { markRaw } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import { convertShapeToPath, docOrder, localMatrix, reId, setMatrix } from './geometry';
import { parsePath, serializePath, transformModel, pointsAttr, fmt, SHAPE_TAGS } from './pathData';

type Doc = ReturnType<typeof useDocStore>;
const D = (): Doc => useDocStore();

const T = (x: number, y: number) => new DOMMatrix().translate(x, y);

/** Selection limited to graphics (what transforms apply to). */
export function graphicSel(doc: Doc = D()): Element[] { return doc.selection.filter((e) => isGraphic(e) || e.localName === 'g'); }

export function deleteSelection(): void {
  const doc = D();
  if (!doc.selection.length) return;
  doc.remove([...doc.selection]);
}

export function nudge(dx: number, dy: number): void {
  const doc = D();
  const els = graphicSel(doc);
  if (!els.length) return;
  for (const el of els) doc.applyRootTransform(el, T(dx, dy));
  doc.commit('Move');
}

/** Lock (not selectable on the canvas) / hide the selected elements; a mixed selection locks/hides all. */
export function toggleLockSel(): void {
  const doc = D();
  const els = doc.selection.filter((e) => e !== doc.root);
  if (!els.length) return;
  const on = !els.every((e) => e.hasAttribute('data-studio-locked'));
  for (const e of els) { if (on) e.setAttribute('data-studio-locked', '1'); else e.removeAttribute('data-studio-locked'); }
  if (on) doc.clearSelection();
  doc.commit(on ? 'Lock' : 'Unlock');
}
export function toggleHideSel(): void {
  const doc = D();
  const els = doc.selection.filter((e) => e !== doc.root);
  if (!els.length) return;
  for (const e of els) e.setAttribute('display', 'none');
  doc.clearSelection();
  doc.commit('Hide');
}
/** Unhide every hidden element and unlock everything. */
export function showAll(): void {
  const doc = D();
  const hid = Array.from(doc.root.querySelectorAll('[display="none"],[data-studio-locked]'));
  if (!hid.length) return;
  for (const e of hid) { if (e.getAttribute('display') === 'none') e.removeAttribute('display'); e.removeAttribute('data-studio-locked'); }
  doc.commit('Show all');
}
/** Select the next / previous sibling (Tab / ⇧Tab), wrapping around. */
export function selectSibling(dir: 1 | -1): void {
  const doc = D();
  const cur = doc.selection[doc.selection.length - 1];
  const parent = cur ? cur.parentElement : doc.focus ?? doc.root;
  if (!parent) return;
  const sibs = Array.from(parent.children).filter((e) => (isGraphic(e) || e.localName === 'g') && !doc.isLocked(e) && !doc.isHidden(e));
  if (!sibs.length) return;
  const i = cur ? sibs.indexOf(cur) : -1;
  const n = sibs[i < 0 ? (dir > 0 ? 0 : sibs.length - 1) : (i + dir + sibs.length) % sibs.length];
  doc.select(markRaw(n));
}

export function duplicate(offset = 10): void {
  const doc = D();
  const els = docOrder(doc.selection);
  if (!els.length) return;
  const out: Element[] = [];
  for (const el of els) {
    const c = el.cloneNode(true) as Element;
    reId([c], doc);
    el.after(c);
    if (isGraphic(c) && offset) doc.applyRootTransform(c, T(offset, offset));
    out.push(markRaw(c));
  }
  doc.select(out);
  doc.commit('Duplicate');
}

// ── Group / ungroup ──────────────────────────────────────────────────────────

export function canGroup(doc: Doc = D()): boolean { return doc.selection.length > 0 && doc.selection.every((e) => isGraphic(e)); }
export function canUngroup(doc: Doc = D()): boolean { return doc.selection.some((e) => e.localName === 'g' || e.localName === 'a'); }

export function group(): void {
  const doc = D();
  if (!canGroup(doc)) return;
  const els = docOrder(doc.selection);
  const top = els[els.length - 1];
  const parent = top.parentElement ?? doc.root;
  // record appearance before moving
  const mats = els.map((e) => doc.toRootMatrix(e));
  const g = doc.createEl('g');
  parent.insertBefore(g, top.nextSibling);
  const pm = parent === doc.root ? new DOMMatrix() : doc.toRootMatrix(parent);
  els.forEach((el, i) => {
    const sameParent = el.parentElement === parent;
    g.appendChild(el);
    if (!sameParent) setMatrix(el, pm.inverse().multiply(mats[i]));
  });
  doc.select(g);
  doc.commit('Group');
  doc.setStatus(`Grouped ${els.length} element${els.length > 1 ? 's' : ''}`);
}

const INHERITED = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit',
  'stroke-opacity', 'fill-opacity', 'fill-rule', 'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'color', 'visibility', 'paint-order'];
const DROP_ON_UNGROUP = new Set(['animate', 'animateTransform', 'animateMotion', 'set', 'title', 'desc']);

export function ungroup(): void {
  const doc = D();
  const groups = doc.selection.filter((e) => e.localName === 'g' || e.localName === 'a');
  if (!groups.length) return;
  const out: Element[] = doc.selection.filter((e) => !groups.includes(e));
  for (const g of groups) {
    const parent = g.parentElement ?? doc.root;
    const gm = localMatrix(g);
    const gOpacity = parseFloat(g.getAttribute('opacity') || '1');
    for (const child of Array.from(g.children)) {
      if (DROP_ON_UNGROUP.has(child.localName)) continue;
      parent.insertBefore(child, g);
      if (isGraphic(child)) {
        if (!gm.isIdentity) setMatrix(child, gm.multiply(localMatrix(child)));
        for (const a of INHERITED) {
          const v = g.getAttribute(a);
          if (v !== null && !child.hasAttribute(a)) child.setAttribute(a, v);
        }
        if (gOpacity !== 1) child.setAttribute('opacity', fmt(gOpacity * parseFloat(child.getAttribute('opacity') || '1')));
        out.push(markRaw(child));
      }
    }
    g.remove();
    if (doc.focus === g) doc.focus = null;
  }
  doc.select(out);
  doc.commit('Ungroup');
}

// ── Arrange ──────────────────────────────────────────────────────────────────

export type ArrangeDir = 'front' | 'forward' | 'backward' | 'back';

export function arrange(dir: ArrangeDir): void {
  const doc = D();
  const els = docOrder(doc.selection.filter((e) => e !== doc.root));
  if (!els.length) return;
  const sel = new Set(els);
  const graphicSib = (e: Element | null, next: boolean): Element | null => {
    let cur = e ? (next ? e.nextElementSibling : e.previousElementSibling) : null;
    while (cur && (!isGraphic(cur) || sel.has(cur))) cur = next ? cur.nextElementSibling : cur.previousElementSibling;
    return cur;
  };
  if (dir === 'front') for (const el of els) el.parentElement?.appendChild(el);
  else if (dir === 'back') {
    for (const el of [...els].reverse()) {
      const p = el.parentElement; if (!p) continue;
      const first = Array.from(p.children).find((c) => isGraphic(c) && c !== el) ?? null;
      if (first) p.insertBefore(el, first);
    }
  } else if (dir === 'forward') {
    for (const el of [...els].reverse()) { const n = graphicSib(el, true); if (n) n.after(el); }
  } else {
    for (const el of els) { const p = graphicSib(el, false); if (p) p.before(el); }
  }
  doc.touch();
  doc.commit({ front: 'Bring to front', forward: 'Bring forward', backward: 'Send backward', back: 'Send to back' }[dir]);
}

// ── Align / distribute ───────────────────────────────────────────────────────

export type AlignKind = 'left' | 'hcenter' | 'right' | 'top' | 'vmiddle' | 'bottom';

export function align(kind: AlignKind): void {
  const doc = D();
  const els = graphicSel(doc);
  if (!els.length) return;
  let ref: { x: number; y: number; width: number; height: number } | null;
  if (els.length === 1) ref = doc.viewBox();
  else ref = doc.selectionBBox(els);
  if (!ref) return;
  for (const el of els) {
    const b = doc.bboxOf(el); if (!b) continue;
    let dx = 0, dy = 0;
    if (kind === 'left') dx = ref.x - b.x;
    else if (kind === 'hcenter') dx = ref.x + ref.width / 2 - (b.x + b.width / 2);
    else if (kind === 'right') dx = ref.x + ref.width - (b.x + b.width);
    else if (kind === 'top') dy = ref.y - b.y;
    else if (kind === 'vmiddle') dy = ref.y + ref.height / 2 - (b.y + b.height / 2);
    else dy = ref.y + ref.height - (b.y + b.height);
    if (dx || dy) doc.applyRootTransform(el, T(dx, dy));
  }
  doc.commit('Align');
  doc.setStatus(els.length === 1 ? 'Aligned to the artboard' : `Aligned ${els.length} elements`);
}

export function distribute(axis: 'h' | 'v'): void {
  const doc = D();
  const items = graphicSel(doc).map((el) => ({ el, b: doc.bboxOf(el) })).filter((i): i is { el: Element; b: DOMRect } => !!i.b);
  if (items.length < 3) { doc.setStatus('Select 3 or more elements to distribute'); return; }
  const h = axis === 'h';
  items.sort((a, b) => (h ? a.b.x - b.b.x : a.b.y - b.b.y));
  const start = h ? items[0].b.x : items[0].b.y;
  const last = items[items.length - 1].b;
  const end = h ? last.x + last.width : last.y + last.height;
  const total = items.reduce((s, i) => s + (h ? i.b.width : i.b.height), 0);
  const gap = (end - start - total) / (items.length - 1);
  let pos = start;
  for (const { el, b } of items) {
    const d = pos - (h ? b.x : b.y);
    if (Math.abs(d) > 1e-9) doc.applyRootTransform(el, h ? T(d, 0) : T(0, d));
    pos += (h ? b.width : b.height) + gap;
  }
  doc.commit('Distribute');
}

// ── Transforms ───────────────────────────────────────────────────────────────

function aboutCentre(m: DOMMatrix, doc: Doc): DOMMatrix | null {
  const b = doc.selectionBBox(graphicSel(doc));
  if (!b) return null;
  const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
  return T(cx, cy).multiply(m).multiply(T(-cx, -cy));
}

export function flip(axis: 'h' | 'v'): void {
  const doc = D();
  const m = aboutCentre(new DOMMatrix().scale(axis === 'h' ? -1 : 1, axis === 'v' ? -1 : 1), doc);
  if (!m) return;
  for (const el of graphicSel(doc)) doc.applyRootTransform(el, m);
  doc.commit(axis === 'h' ? 'Flip horizontally' : 'Flip vertically');
}

export function rotate90(dir: 1 | -1): void {
  const doc = D();
  const m = aboutCentre(new DOMMatrix().rotate(90 * dir), doc);
  if (!m) return;
  for (const el of graphicSel(doc)) doc.applyRootTransform(el, m);
  doc.commit(dir > 0 ? 'Rotate 90° clockwise' : 'Rotate 90° counter-clockwise');
}

export function resetTransform(): void {
  const doc = D();
  const els = doc.selection.filter((e) => e.hasAttribute('transform'));
  if (!els.length) return;
  els.forEach((e) => e.removeAttribute('transform'));
  doc.commit('Reset transform');
}

export function canConvertToPath(doc: Doc = D()): boolean {
  return doc.selection.some((e) => SHAPE_TAGS.has(e.localName) && e.localName !== 'path');
}

export function convertToPath(): void {
  const doc = D();
  const els = doc.selection.filter((e) => SHAPE_TAGS.has(e.localName) && e.localName !== 'path');
  if (!els.length) {
    doc.setStatus(doc.selection.some((e) => e.localName === 'text') ? 'Text cannot be converted to a path here (no font outlines)' : 'Nothing to convert');
    return;
  }
  for (const el of els) convertShapeToPath(el, doc);
  doc.commit('Convert to path');
  doc.setStatus(`Converted ${els.length} shape${els.length > 1 ? 's' : ''} to path`);
}

function scaleStroke(el: Element, m: DOMMatrix, doc: Doc): void {
  const k = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
  if (Math.abs(k - 1) < 1e-6) return;
  const stroke = doc.getStyle(el, 'stroke');
  if (!stroke || stroke === 'none') return;
  const sw = parseFloat(doc.getStyle(el, 'stroke-width')) || 1;
  doc.setStyle(el, 'stroke-width', fmt(sw * k), { commit: false });
}

/** Bake an element's own transform into its geometry. Returns false when not possible. */
function flattenOne(el: Element, doc: Doc): boolean {
  const m = localMatrix(el);
  if (m.isIdentity) { el.removeAttribute('transform'); return true; }
  const tag = el.localName;
  const axis = Math.abs(m.b) < 1e-9 && Math.abs(m.c) < 1e-9;
  if (tag === 'g') {
    for (const c of Array.from(el.children)) if (isGraphic(c)) setMatrix(c, m.multiply(localMatrix(c)));
    el.removeAttribute('transform');
    return true;
  }
  if (tag === 'path') {
    el.setAttribute('d', serializePath(transformModel(parsePath(el.getAttribute('d')), m)));
  } else if (tag === 'polygon' || tag === 'polyline') {
    const pts = pointsAttr(el.getAttribute('points')).map((p) => new DOMPoint(p.x, p.y).matrixTransform(m));
    el.setAttribute('points', pts.map((p) => `${fmt(p.x)},${fmt(p.y)}`).join(' '));
  } else if (tag === 'line') {
    const a = new DOMPoint(+(el.getAttribute('x1') || 0), +(el.getAttribute('y1') || 0)).matrixTransform(m);
    const b = new DOMPoint(+(el.getAttribute('x2') || 0), +(el.getAttribute('y2') || 0)).matrixTransform(m);
    el.setAttribute('x1', fmt(a.x)); el.setAttribute('y1', fmt(a.y)); el.setAttribute('x2', fmt(b.x)); el.setAttribute('y2', fmt(b.y));
  } else if (tag === 'rect' && axis) {
    const x = +(el.getAttribute('x') || 0), y = +(el.getAttribute('y') || 0), w = +(el.getAttribute('width') || 0), h = +(el.getAttribute('height') || 0);
    const p = new DOMPoint(x, y).matrixTransform(m), q = new DOMPoint(x + w, y + h).matrixTransform(m);
    el.setAttribute('x', fmt(Math.min(p.x, q.x))); el.setAttribute('y', fmt(Math.min(p.y, q.y)));
    el.setAttribute('width', fmt(Math.abs(q.x - p.x))); el.setAttribute('height', fmt(Math.abs(q.y - p.y)));
    if (el.hasAttribute('rx')) el.setAttribute('rx', fmt(+(el.getAttribute('rx') || 0) * Math.abs(m.a)));
    if (el.hasAttribute('ry')) el.setAttribute('ry', fmt(+(el.getAttribute('ry') || 0) * Math.abs(m.d)));
  } else if ((tag === 'ellipse' || (tag === 'circle' && Math.abs(Math.abs(m.a) - Math.abs(m.d)) < 1e-9)) && axis) {
    const c = new DOMPoint(+(el.getAttribute('cx') || 0), +(el.getAttribute('cy') || 0)).matrixTransform(m);
    el.setAttribute('cx', fmt(c.x)); el.setAttribute('cy', fmt(c.y));
    if (tag === 'circle') el.setAttribute('r', fmt(+(el.getAttribute('r') || 0) * Math.abs(m.a)));
    else { el.setAttribute('rx', fmt(+(el.getAttribute('rx') || 0) * Math.abs(m.a))); el.setAttribute('ry', fmt(+(el.getAttribute('ry') || 0) * Math.abs(m.d))); }
  } else if (SHAPE_TAGS.has(tag)) {
    const p = convertShapeToPath(el, doc);
    return p ? flattenOne(p, doc) : false;
  } else return false;
  scaleStroke(el, m, doc);
  el.removeAttribute('transform');
  return true;
}

export function flattenTransform(): void {
  const doc = D();
  const els = doc.selection.filter((e) => e.hasAttribute('transform'));
  if (!els.length) { doc.setStatus('No transform to apply'); return; }
  let ok = 0; let skipped = 0;
  for (const el of [...els]) { if (flattenOne(el, doc)) ok++; else skipped++; }
  doc.commit('Apply transform');
  doc.setStatus(skipped ? `Applied ${ok}; ${skipped} element(s) (text/use/image) keep their transform` : 'Transform applied to the geometry');
}

// ── Link (use) ───────────────────────────────────────────────────────────────

export function cloneLinked(): void {
  const doc = D();
  const els = docOrder(graphicSel(doc));
  if (!els.length) return;
  const out: Element[] = [];
  for (const el of els) {
    const id = doc.ensureId(el);
    const u = doc.createEl('use', { href: `#${id}` });
    el.after(u);
    doc.applyRootTransform(u, T(10, 10));
    out.push(u);
  }
  doc.select(out);
  doc.commit('Clone');
  doc.setStatus('Linked clone(s) created — edit the original and the clone follows');
}

export function canUnlink(doc: Doc = D()): boolean {
  return doc.selection.some((e) => e.localName === 'use' && /^#/.test(e.getAttribute('href') || e.getAttribute('xlink:href') || ''));
}

export function unlink(): void {
  const doc = D();
  const uses = doc.selection.filter((e) => e.localName === 'use');
  const out: Element[] = doc.selection.filter((e) => !uses.includes(e));
  for (const u of uses) {
    const href = u.getAttribute('href') || u.getAttribute('xlink:href') || '';
    if (!href.startsWith('#')) continue;
    const ref = doc.root.querySelector(`#${CSS.escape(href.slice(1))}`);
    if (!ref) continue;
    let copy: Element;
    if (ref.localName === 'symbol') {
      copy = doc.createEl('g');
      for (const c of Array.from(ref.childNodes)) copy.appendChild(c.cloneNode(true));
    } else {
      copy = ref.cloneNode(true) as Element;
    }
    copy.removeAttribute('id');
    reId([copy], doc);
    const um = localMatrix(u).multiply(T(+(u.getAttribute('x') || 0), +(u.getAttribute('y') || 0)));
    setMatrix(copy, um.multiply(localMatrix(copy)));
    // presentation set on the <use> inherits into the instance
    for (const a of Array.from(u.attributes)) {
      if (['href', 'xlink:href', 'x', 'y', 'width', 'height', 'transform', 'id'].includes(a.name) || a.name.startsWith('data-studio-')) continue;
      if (!copy.hasAttribute(a.name)) copy.setAttribute(a.name, a.value);
    }
    if (u.id) copy.id = u.id;
    u.replaceWith(copy);
    out.push(markRaw(copy));
  }
  doc.select(out);
  doc.commit('Unlink');
}

/** Wrap a pasted/imported fragment root's graphic children. */
export function insertFragment(els: Element[], offset: number): Element[] {
  const doc = D();
  const target = doc.focus && doc.root.contains(doc.focus) ? doc.focus : doc.root;
  const out: Element[] = [];
  for (const el of els) {
    target.appendChild(el);
    if (isGraphic(el)) {
      // the fragment is in root user space: undo the target's own root transform
      if (target !== doc.root) setMatrix(el, doc.toRootMatrix(target).inverse().multiply(localMatrix(el)));
      if (offset) doc.applyRootTransform(el, T(offset, offset));
    }
    out.push(markRaw(el));
  }
  return out;
}

