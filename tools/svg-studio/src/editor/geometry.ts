/**
 * geometry.ts — DOM-aware geometry for the editor: hit-testing, selection scope,
 * appearance-preserving re-parenting, and shape ↔ path helpers.
 */
import { markRaw } from 'vue';
import { useDocStore, isGraphic, matrixAttr, SVG_NS } from '@studio/stores/doc';
import { ed } from './state';
import { shapeModel, transformModel, serializePath, GEOMETRY_ATTRS, SHAPE_TAGS, type PathModel } from './pathData';

type Doc = ReturnType<typeof useDocStore>;

/** The container whose children are "top level" for clicks (focus group or root). */
export function scope(doc: Doc = useDocStore()): Element {
  const f = doc.focus;
  return f && doc.root.contains(f) ? f : doc.root;
}

/** The ancestor-or-self of `el` that is a direct child of `container`, or null. */
export function childOf(el: Element, container: Element): Element | null {
  let cur: Element | null = el;
  while (cur && cur.parentElement !== container) cur = cur.parentElement;
  return cur && cur.parentElement === container ? cur : null;
}

/** Document elements under a client point (topmost first), excluding the root. */
export function elementsAt(cx: number, cy: number, doc: Doc = useDocStore()): Element[] {
  const out: Element[] = [];
  // The document lives in a shadow root: document.elementsFromPoint would only return its host.
  const scopeRoot: DocumentOrShadowRoot = ed.shadow ?? document;
  for (const e of scopeRoot.elementsFromPoint(cx, cy)) {
    if (e !== doc.root && doc.root.contains(e) && !out.includes(e)) out.push(e);
  }
  return out;
}

/**
 * The selectable element under a client point: the top-level child (of the focus
 * group, or of the root when the hit is outside the focus) of the topmost
 * unlocked visible graphic. Tries a small ring around the point for thin strokes.
 * Returns { el, outsideFocus }.
 */
export function hitTest(cx: number, cy: number, opts: { deep?: boolean } = {}): { el: Element; outsideFocus: boolean } | null {
  const doc = useDocStore();
  const sc = scope(doc);
  const probe = (x: number, y: number) => {
    for (const hit of elementsAt(x, y, doc)) {
      if (doc.isLocked(hit)) continue;
      if (opts.deep) return { el: hit, outsideFocus: !sc.contains(hit) };
      let top = sc.contains(hit) ? childOf(hit, sc) : null;
      let outside = false;
      if (!top) { top = childOf(hit, doc.root); outside = true; }
      if (top && isGraphic(top) && !doc.isLocked(top)) return { el: top, outsideFocus: outside };
    }
    return null;
  };
  const r = probe(cx, cy);
  if (r) return r;
  for (const [dx, dy] of [[3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [-2, 2], [2, -2], [-2, -2]]) {
    const q = probe(cx + dx, cy + dy);
    if (q) return q;
  }
  return null;
}

/** The element's own transform (its `transform` attribute) as a matrix. */
export function localMatrix(el: Element): DOMMatrix {
  const m = (el as SVGGraphicsElement).transform?.baseVal?.consolidate()?.matrix;
  return m ? DOMMatrix.fromMatrix(m) : new DOMMatrix();
}

export function setMatrix(el: Element, m: DOMMatrix): void {
  const s = matrixAttr(m);
  if (s) el.setAttribute('transform', s); else el.removeAttribute('transform');
}

/** Matrix from the element's PARENT space to root user space. */
export function parentToRoot(el: Element, doc: Doc = useDocStore()): DOMMatrix {
  const p = el.parentElement as Element | null;
  if (!p || p === doc.root) return new DOMMatrix();
  return doc.toRootMatrix(p);
}

/**
 * Move `el` into `parent` before `before`, keeping its on-screen appearance
 * (re-computes its transform for the new parent space).
 */
export function reparent(el: Element, parent: Element, before: Element | null, doc: Doc = useDocStore()): void {
  const graphic = typeof (el as SVGGraphicsElement).getCTM === 'function' && el.isConnected;
  const before2root = graphic ? doc.toRootMatrix(el) : null;
  parent.insertBefore(el, before);
  if (!before2root || !isGraphic(el)) return;
  const pm = parent === doc.root ? new DOMMatrix() : doc.toRootMatrix(parent);
  setMatrix(el, pm.inverse().multiply(before2root));
}

/** Path model of a shape in ROOT user units (null when not a shape). */
export function rootModel(el: Element, doc: Doc = useDocStore()): PathModel | null {
  const m = shapeModel(el);
  return m ? transformModel(m, doc.toRootMatrix(el)) : null;
}

/** Replace a basic shape by an equivalent <path> in place (keeps id, style, transform). */
export function convertShapeToPath(el: Element, doc: Doc = useDocStore()): SVGPathElement | null {
  if (el.localName === 'path') return el as SVGPathElement;
  if (!SHAPE_TAGS.has(el.localName)) return null;
  const model = shapeModel(el);
  if (!model) return null;
  const p = document.createElementNS(SVG_NS, 'path') as SVGPathElement;
  for (const a of Array.from(el.attributes)) if (!GEOMETRY_ATTRS.includes(a.name)) p.setAttribute(a.name, a.value);
  if (el.localName === 'line' || el.localName === 'polyline') { if (!p.hasAttribute('fill')) p.setAttribute('fill', 'none'); }
  p.setAttribute('d', serializePath(model));
  for (const c of Array.from(el.childNodes)) p.appendChild(c); // keep <title>, animations
  el.replaceWith(p);
  const sel = doc.selection.map((s) => (s === el ? p : s));
  doc.select(sel);
  if (doc.focus === el) doc.focus = markRaw(p);
  return markRaw(p);
}

/** Copy presentation attributes (not geometry/id/transform) from one element to another. */
export function copyPresentation(from: Element, to: Element): void {
  for (const a of Array.from(from.attributes)) {
    if (GEOMETRY_ATTRS.includes(a.name) || a.name === 'id' || a.name === 'transform' || a.name.startsWith('data-studio-')) continue;
    to.setAttribute(a.name, a.value);
  }
}

/** All non-root elements in document order. */
export function allElements(doc: Doc = useDocStore()): Element[] {
  return Array.from(doc.root.querySelectorAll('*'));
}

/** Sort elements in document order. */
export function docOrder(els: Element[]): Element[] {
  return [...els].sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}

/** Rewrite ids inside `frag` that collide with ids in the document; fixes url(#…) / href refs inside frag. */
export function reId(frag: Element[], doc: Doc = useDocStore()): void {
  const map = new Map<string, string>();
  const used = new Set<string>(Array.from(doc.root.querySelectorAll('[id]')).map((e) => e.id));
  const visit = (el: Element) => {
    if (el.id && used.has(el.id)) {
      let n = 2; let id = `${el.id.replace(/-\d+$/, '')}-${n}`;
      while (used.has(id)) id = `${el.id.replace(/-\d+$/, '')}-${++n}`;
      map.set(el.id, id); el.id = id;
    }
    if (el.id) used.add(el.id);
    for (const c of Array.from(el.children)) visit(c);
  };
  frag.forEach(visit);
  if (!map.size) return;
  const fix = (el: Element) => {
    for (const a of Array.from(el.attributes)) {
      let v = a.value;
      if ((a.name === 'href' || a.name === 'xlink:href') && v.startsWith('#') && map.has(v.slice(1))) v = `#${map.get(v.slice(1))}`;
      v = v.replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g, (m, q: string, id: string) => (map.has(id) ? `url(${q}#${map.get(id)}${q})` : m));
      if (v !== a.value) el.setAttributeNS(a.namespaceURI, a.name, v);
    }
    for (const c of Array.from(el.children)) fix(c);
  };
  frag.forEach(fix);
}

/** Internal ids referenced (url(#id), href="#id") by the elements, recursively through the referenced ones. */
export function referencedIds(els: Element[], doc: Doc = useDocStore()): Element[] {
  const found = new Map<string, Element>();
  const scan = (el: Element) => {
    for (const a of Array.from(el.attributes)) {
      const ids: string[] = [];
      if ((a.name === 'href' || a.name === 'xlink:href') && a.value.startsWith('#')) ids.push(a.value.slice(1));
      for (const m of a.value.matchAll(/url\(\s*['"]?#([^'")\s]+)/g)) ids.push(m[1]);
      for (const id of ids) {
        if (found.has(id)) continue;
        const target = doc.root.querySelector(`#${CSS.escape(id)}`);
        if (target && !els.some((e) => e.contains(target))) { found.set(id, target); scan(target); }
      }
    }
    for (const c of Array.from(el.children)) scan(c);
  };
  els.forEach(scan);
  return [...found.values()];
}
