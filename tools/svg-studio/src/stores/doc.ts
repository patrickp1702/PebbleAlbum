/**
 * doc.ts — SVG Studio's document store: THE contract every editor/panel component uses.
 * -----------------------------------------------------------------------------
 * The document is a real SVG DOM (`root`, an SVGSVGElement created with
 * DOMParser) that CanvasView mounts directly into the page. Components never
 * copy it into reactive state; they read it and watch `rev`, which bumps on
 * every change (`touch()` / `commit()`).
 *
 * Mutating the document — the rule every component follows:
 *   1. change the DOM (directly, or with setAttr / setStyle / insert / remove …)
 *   2. call `commit('Label')` once the gesture is FINISHED (mouseup, slider
 *      `change`, input blur …). During a drag call `touch()` instead (re-render,
 *      no history entry). `commit` pushes an undo snapshot and marks dirty.
 * Helpers take `{ commit: false }` to batch several changes under one label.
 *
 * Undo/redo: whole-document XML snapshots (robust, simple; drawings are small).
 * After undo the DOM is rebuilt, so element references die: selection is kept as
 * index paths and re-resolved. Never hold an Element across an undo — look it up
 * again from `selection` / `root`.
 *
 * Internal attributes (`data-studio-*`) are stripped by `serialize()`.
 * The reference PNG (generated image) is NOT part of the document: it is the
 * `reference` state, drawn by the canvas underneath the SVG, never exported.
 */
import { defineStore } from 'pinia';
import { computed, markRaw, ref, shallowRef } from 'vue';

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const XLINK_NS = 'http://www.w3.org/1999/xlink';

export type ToolId =
  | 'select' | 'node' | 'pen' | 'freehand' | 'ellipse' | 'rect' | 'circle' | 'polygon' | 'star' | 'triangle'
  | 'text' | 'textPath' | 'crop' | 'scissors' | 'pan' | 'zoom';

export type RightPanel =
  | 'fill' | 'stroke' | 'compositing' | 'typography' | 'geometry' | 'comments' | 'outline'
  | 'layers' | 'export' | 'history' | 'library' | 'generators';

export type BottomTab = 'elements' | 'animations' | null;

export interface HistoryEntry { label: string; xml: string; selection: number[][] }

/** A document's complete state, for tabs / the session / project files. */
export interface DocState {
  xml: string;
  fileName: string;
  filePath: string | null;
  dirty: boolean;
  history: { undo: HistoryEntry[]; redo: HistoryEntry[]; base: HistoryEntry } | null;
  view: { zoom: number; panX: number; panY: number } | null;
  reference: ReferenceImage | null;
}

export interface ReferenceImage {
  dataUrl: string;
  /** Placement in document user units (defaults to the viewBox). */
  x: number; y: number; width: number; height: number;
  visible: boolean;
  opacity: number;
}

export interface Snapping {
  enabled: boolean;
  grid: boolean;
  gridSize: number;
  objects: boolean;   // edges/centres of other elements
  guides: boolean;    // viewBox edges/centre
  pixel: boolean;     // round to whole units
}

const HISTORY_LIMIT = 200;

const BLANK = `<svg xmlns="${SVG_NS}" width="800" height="800" viewBox="0 0 800 800"></svg>`;

/** Element types the outline / selection treat as "graphics" (not defs, metadata…). */
export const GRAPHIC_TAGS = new Set(['g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'image', 'use', 'svg', 'a', 'foreignObject']);
const NON_RENDERED = new Set(['defs', 'metadata', 'title', 'desc', 'style', 'script', 'linearGradient', 'radialGradient', 'pattern', 'clipPath', 'mask', 'filter', 'symbol', 'marker']);

/** Client-side safety net (the main process sanitises again with svgo before every save). */
export function stripUnsafe(root: Element): void {
  const kill: Element[] = [];
  const walk = (el: Element) => {
    const tag = el.localName.toLowerCase();
    if (tag === 'script' || tag === 'foreignobject' || tag === 'iframe' || tag === 'embed' || tag === 'object') { kill.push(el); return; }
    for (const a of Array.from(el.attributes)) {
      const n = a.name.toLowerCase();
      const v = a.value.trim().toLowerCase();
      if (n.startsWith('on')) el.removeAttribute(a.name);
      else if ((n === 'href' || n === 'xlink:href') && !(v.startsWith('#') || v.startsWith('data:image/'))) el.removeAttribute(a.name);
      else if (/javascript:/i.test(v) || (n === 'style' && /url\(\s*['"]?(?!#|data:image\/)/i.test(a.value))) el.removeAttribute(a.name);
    }
    for (const c of Array.from(el.children)) walk(c);
  };
  walk(root);
  for (const k of kill) k.remove();
}

export function parseSvg(text: string): SVGSVGElement {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const err = doc.querySelector('parsererror');
  if (err) throw new Error(`Not valid SVG: ${(err.textContent || '').trim().split('\n')[0].slice(0, 200)}`);
  const svg = doc.documentElement as unknown as SVGSVGElement;
  if (svg.localName !== 'svg') throw new Error('The file is not an SVG document.');
  stripUnsafe(svg);
  // Adopt into the page document so getBBox/getCTM work once mounted.
  return document.importNode(svg, true) as SVGSVGElement;
}

/** Index path of `el` under `root` ([] = root). */
export function pathOf(root: Element, el: Element): number[] | null {
  const out: number[] = [];
  let cur: Element | null = el;
  while (cur && cur !== root) {
    const parent: Element | null = cur.parentElement;
    if (!parent) return null;
    out.unshift(Array.prototype.indexOf.call(parent.children, cur));
    cur = parent;
  }
  return cur === root ? out : null;
}
export function atPath(root: Element, p: number[]): Element | null {
  let cur: Element | null = root;
  for (const i of p) { cur = cur?.children[i] ?? null; if (!cur) return null; }
  return cur;
}

export function isGraphic(el: Element): boolean {
  return GRAPHIC_TAGS.has(el.localName) && !el.closest('defs,clipPath,mask,pattern,symbol,marker');
}
export function isRendered(el: Element): boolean { return !NON_RENDERED.has(el.localName); }

let idCounter = 0;

export const useDocStore = defineStore('doc', () => {
  // ── Document ───────────────────────────────────────────────────────────────
  const root = shallowRef<SVGSVGElement>(markRaw(parseSvg(BLANK)));
  /** Bumps on every change. Watch this (not root) to re-read the DOM. */
  const rev = ref(0);
  const fileName = ref('Untitled.svg');
  const filePath = ref<string | null>(null);
  const dirty = ref(false);

  // ── Selection ──────────────────────────────────────────────────────────────
  const selection = shallowRef<Element[]>([]);
  /** The element "entered" for editing (node tool / group isolation); breadcrumbs end here. */
  const focus = shallowRef<Element | null>(null);

  // ── View / tools ───────────────────────────────────────────────────────────
  const tool = ref<ToolId>('select');
  const zoom = ref(1);          // screen px per user unit
  const panX = ref(0);          // screen offset of user (0,0) inside the canvas viewport
  const panY = ref(0);
  const rightPanel = ref<RightPanel>('fill');
  const rightOpen = ref(true);
  const bottomTab = ref<BottomTab>(null);
  const xmlOpen = ref(false);
  const chatOpen = ref(true);
  const snapping = ref<Snapping>({ enabled: true, grid: false, gridSize: 10, objects: true, guides: true, pixel: false });
  const reference = ref<ReferenceImage | null>(null);
  /** Shared style for new shapes (the Fill/Stroke panels edit the selection, or this when nothing is selected). */
  const defaultStyle = ref({ fill: '#4a7bd6', stroke: '#1d2b4f', strokeWidth: 2 });
  /** Last status line (shown in the status bar). */
  const status = ref('');

  // ── History ────────────────────────────────────────────────────────────────
  const undoStack = ref<HistoryEntry[]>([]);
  const redoStack = ref<HistoryEntry[]>([]);
  /** Snapshot of the state BEFORE the next commit (what undo returns to). */
  let base: HistoryEntry = { label: 'Open', xml: '', selection: [] };

  const canUndo = computed(() => undoStack.value.length > 0);
  const canRedo = computed(() => redoStack.value.length > 0);

  function selectionPaths(): number[][] {
    return selection.value.map((el) => pathOf(root.value, el)).filter((p): p is number[] => !!p);
  }

  /** Clean XML of the document (no internal attributes). */
  function serialize(pretty = false): string {
    const clone = root.value.cloneNode(true) as SVGSVGElement;
    clone.querySelectorAll('*').forEach((el) => {
      for (const a of Array.from(el.attributes)) if (a.name.startsWith('data-studio-')) el.removeAttribute(a.name);
    });
    for (const a of Array.from(clone.attributes)) if (a.name.startsWith('data-studio-')) clone.removeAttribute(a.name);
    // (the root's own `style` is the author's: the canvas sizes a wrapper, never the root)
    if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', SVG_NS);
    let xml = new XMLSerializer().serializeToString(clone);
    if (pretty) xml = prettyXml(xml);
    return xml;
  }

  /** History XML: like serialize() but keeps `data-studio-locked` so locks survive undo/redo. */
  function serializeForHistory(): string {
    const clone = root.value.cloneNode(true) as SVGSVGElement;
    clone.querySelectorAll('*').forEach((el) => {
      for (const a of Array.from(el.attributes)) if (a.name.startsWith('data-studio-') && a.name !== 'data-studio-locked') el.removeAttribute(a.name);
    });
    for (const a of Array.from(clone.attributes)) if (a.name.startsWith('data-studio-')) clone.removeAttribute(a.name);
    if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', SVG_NS);
    return new XMLSerializer().serializeToString(clone);
  }

  function snapshot(label: string): HistoryEntry {
    return { label, xml: serializeForHistory(), selection: selectionPaths() };
  }

  function replaceRoot(svg: SVGSVGElement): void {
    root.value = markRaw(svg);
    focus.value = null;
  }

  function restore(entry: HistoryEntry): void {
    replaceRoot(parseSvg(entry.xml));
    selection.value = entry.selection.map((p) => atPath(root.value, p)).filter((e): e is Element => !!e).map((e) => markRaw(e));
    rev.value++;
  }

  /** Re-render without a history entry (live drags, previews). */
  function touch(): void { rev.value++; }

  /** Record the finished change as one undoable step. */
  function commit(label: string): void {
    undoStack.value.push(base);
    if (undoStack.value.length > HISTORY_LIMIT) undoStack.value.shift();
    redoStack.value = [];
    base = snapshot(label);
    dirty.value = true;
    rev.value++;
  }

  function undo(): void {
    const prev = undoStack.value.pop();
    if (!prev) return;
    redoStack.value.push(base);
    base = prev;
    restore(prev);
    dirty.value = true;
  }
  function redo(): void {
    const next = redoStack.value.pop();
    if (!next) return;
    undoStack.value.push(base);
    base = next;
    restore(next);
    dirty.value = true;
  }
  /**
   * History panel: every state oldest → newest (labels = the step that produced it;
   * the first is "Open"/"New"), `current` = index of the live state; entries after
   * it are redoable.
   */
  const historyList = computed(() => {
    void rev.value;
    return {
      labels: [...undoStack.value.map((e) => e.label), base.label, ...[...redoStack.value].reverse().map((e) => e.label)],
      current: undoStack.value.length,
    };
  });
  /** Jump to history index (0 = oldest). Indices > current replay redo entries. */
  function jumpTo(index: number): void {
    while (undoStack.value.length > index && canUndo.value) undo();
    while (undoStack.value.length < index && canRedo.value) redo();
  }

  // ── Load / new ─────────────────────────────────────────────────────────────
  function load(svgText: string, opts: { name?: string; path?: string | null; label?: string } = {}): void {
    const svg = parseSvg(svgText);
    if (!svg.getAttribute('viewBox')) {
      const w = parseFloat(svg.getAttribute('width') || '') || 800;
      const h = parseFloat(svg.getAttribute('height') || '') || 800;
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    }
    replaceRoot(svg);
    selection.value = [];
    undoStack.value = [];
    redoStack.value = [];
    fileName.value = opts.name || 'Untitled.svg';
    filePath.value = opts.path ?? null;
    base = { label: opts.label || 'Open', xml: serializeForHistory(), selection: [] };
    dirty.value = false;
    rev.value++;
  }
  function newDocument(width = 800, height = 800): void {
    load(`<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"></svg>`, { label: 'New' });
    reference.value = null;
  }
  function markSaved(path: string, name: string): void { filePath.value = path; fileName.value = name; dirty.value = false; }

  // ── Tabs: the whole document state in and out (tabs.ts swaps tabs through these) ──
  /** Everything a tab needs to come back exactly as it was (history capped at `maxHistory` steps each way). */
  function exportState(maxHistory = Infinity): DocState {
    const cap = <T,>(a: T[]) => (a.length > maxHistory ? a.slice(a.length - maxHistory) : [...a]);
    return {
      xml: serializeForHistory(),
      fileName: fileName.value,
      filePath: filePath.value,
      dirty: dirty.value,
      history: { undo: cap(undoStack.value), redo: cap(redoStack.value), base: { ...base, xml: '', selection: selectionPaths() } },
      view: { zoom: zoom.value, panX: panX.value, panY: panY.value },
      reference: reference.value ? { ...reference.value } : null,
    };
  }
  /** Replace the whole document state (a tab switch / restore). */
  function importState(s: DocState): void {
    load(s.xml, { name: s.fileName, path: s.filePath, label: s.history?.base.label || 'Open' });
    if (s.history) {
      undoStack.value = [...s.history.undo];
      redoStack.value = [...s.history.redo];
      base = { ...s.history.base, xml: serializeForHistory() };
      selection.value = (s.history.base.selection || []).map((p) => atPath(root.value, p)).filter((e): e is Element => !!e).map((e) => markRaw(e));
    }
    dirty.value = !!s.dirty;
    if (s.view && s.view.zoom > 0) { zoom.value = s.view.zoom; panX.value = s.view.panX; panY.value = s.view.panY; }
    reference.value = s.reference ? { ...s.reference } : null;
    focus.value = null;
    rev.value++;
  }

  // ── Selection helpers ──────────────────────────────────────────────────────
  function select(els: Element[] | Element | null, mode: 'replace' | 'add' | 'toggle' = 'replace'): void {
    const list = els ? (Array.isArray(els) ? els : [els]) : [];
    let next = mode === 'replace' ? [] : [...selection.value];
    for (const el of list) {
      const i = next.indexOf(el);
      if (mode === 'toggle' && i >= 0) next.splice(i, 1);
      else if (i < 0) next.push(markRaw(el));
    }
    next = next.filter((e) => e !== root.value && root.value.contains(e));
    selection.value = next;
  }
  function clearSelection(): void { selection.value = []; }
  const selected = computed<Element | null>(() => selection.value[0] ?? null);

  /** Top-level selectable graphics (children of the focus/root that are graphics). */
  function selectableChildren(parent: Element = focus.value ?? root.value): Element[] {
    return Array.from(parent.children).filter(isGraphic);
  }
  function selectAll(): void { select(selectableChildren()); }

  // ── Mutation helpers (all accept { commit:false } to batch) ────────────────
  type C = { commit?: boolean; label?: string };
  const done = (o: C | undefined, label: string) => { if (o?.commit === false) touch(); else commit(o?.label ?? label); };

  function ensureId(el: Element, prefix = el.localName): string {
    if (el.id) return el.id;
    let id: string;
    do { id = `${prefix}${++idCounter}`; } while (root.value.ownerDocument.getElementById(id) || root.value.querySelector(`#${CSS.escape(id)}`));
    el.id = id;
    return id;
  }

  function setAttr(els: Element | Element[], name: string, value: string | number | null, o?: C): void {
    for (const el of Array.isArray(els) ? els : [els]) {
      if (value === null || value === '') el.removeAttribute(name);
      else if (name.startsWith('xlink:')) el.setAttributeNS(XLINK_NS, name, String(value));
      else el.setAttribute(name, String(value));
    }
    done(o, `Change ${name}`);
  }
  /** Set a presentation property. Writes the attribute and clears a conflicting inline style. */
  function setStyle(els: Element | Element[], prop: string, value: string | number | null, o?: C): void {
    for (const el of Array.isArray(els) ? els : [els]) {
      const st = (el as SVGElement).style;
      if (st && st.getPropertyValue(prop)) st.removeProperty(prop);
      if (value === null || value === '') el.removeAttribute(prop);
      else el.setAttribute(prop, String(value));
      if (st && !st.length) el.removeAttribute('style');
    }
    done(o, `Change ${prop}`);
  }
  /** Effective (computed) presentation value of an element, e.g. getStyle(el,'fill'). */
  function getStyle(el: Element, prop: string): string {
    const inline = (el as SVGElement).style?.getPropertyValue(prop);
    if (inline) return inline.trim();
    const attr = el.getAttribute(prop);
    if (attr) return attr.trim();
    try { return getComputedStyle(el).getPropertyValue(prop).trim(); } catch { return ''; }
  }

  function createEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
    const el = root.value.ownerDocument.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return markRaw(el);
  }
  /** Insert into `parent` (default: focus group or root), optionally before `before`. */
  function insert(el: Element, parent?: Element | null, before?: Element | null, o?: C): Element {
    (parent ?? focus.value ?? root.value).insertBefore(el, before ?? null);
    done(o, `Add ${el.localName}`);
    return el;
  }
  function remove(els: Element[] | Element, o?: C): void {
    const list = Array.isArray(els) ? els : [els];
    for (const el of list) if (el !== root.value) el.remove();
    selection.value = selection.value.filter((e) => !list.includes(e) && root.value.contains(e));
    if (focus.value && !root.value.contains(focus.value)) focus.value = null;
    done(o, list.length > 1 ? `Delete ${list.length} elements` : 'Delete');
  }
  /** Get-or-create <defs> (first child of root). */
  function defs(): SVGDefsElement {
    let d = root.value.querySelector(':scope > defs') as SVGDefsElement | null;
    if (!d) { d = createEl('defs'); root.value.insertBefore(d, root.value.firstChild); }
    return d;
  }

  // ── Geometry helpers (document user units) ─────────────────────────────────
  /** Matrix from an element's own user space to the ROOT's user space. */
  function toRootMatrix(el: Element): DOMMatrix {
    const g = el as SVGGraphicsElement;
    const ctm = g.getCTM?.();
    const rootCtm = root.value.getCTM();
    if (!ctm || !rootCtm) return new DOMMatrix();
    return DOMMatrix.fromMatrix(rootCtm).inverse().multiply(DOMMatrix.fromMatrix(ctm));
  }
  /** Axis-aligned bounding box of an element in root user units (transforms applied). */
  function bboxOf(el: Element): DOMRect | null {
    const g = el as SVGGraphicsElement;
    if (typeof g.getBBox !== 'function') return null;
    let b: DOMRect;
    try { b = g.getBBox(); } catch { return null; }
    const m = toRootMatrix(el);
    const pts = [new DOMPoint(b.x, b.y), new DOMPoint(b.x + b.width, b.y), new DOMPoint(b.x, b.y + b.height), new DOMPoint(b.x + b.width, b.y + b.height)].map((p) => p.matrixTransform(m));
    const xs = pts.map((p) => p.x); const ys = pts.map((p) => p.y);
    const x = Math.min(...xs); const y = Math.min(...ys);
    return new DOMRect(x, y, Math.max(...xs) - x, Math.max(...ys) - y);
  }
  function selectionBBox(els: Element[] = selection.value): DOMRect | null {
    const boxes = els.map(bboxOf).filter((b): b is DOMRect => !!b);
    if (!boxes.length) return null;
    const x = Math.min(...boxes.map((b) => b.x)); const y = Math.min(...boxes.map((b) => b.y));
    const r = Math.max(...boxes.map((b) => b.x + b.width)); const btm = Math.max(...boxes.map((b) => b.y + b.height));
    return new DOMRect(x, y, r - x, btm - y);
  }
  /**
   * Apply a matrix given in ROOT user units to an element (pre-multiplied onto its
   * transform, converted into its parent's space). Writes `transform` as matrix().
   */
  function applyRootTransform(el: Element, m: DOMMatrix): void {
    const parent = el.parentNode as Element | null;
    const toParentRoot = parent && parent !== root.value ? toRootMatrix(parent) : new DOMMatrix();
    const local = (el as SVGGraphicsElement).transform?.baseVal?.consolidate()?.matrix;
    const cur = local ? DOMMatrix.fromMatrix(local) : new DOMMatrix();
    const next = toParentRoot.inverse().multiply(m).multiply(toParentRoot).multiply(cur);
    el.setAttribute('transform', matrixAttr(next));
  }
  /** viewBox as numbers. */
  function viewBox(): { x: number; y: number; width: number; height: number } {
    const vb = root.value.viewBox?.baseVal;
    if (vb && vb.width && vb.height) return { x: vb.x, y: vb.y, width: vb.width, height: vb.height };
    return { x: 0, y: 0, width: parseFloat(root.value.getAttribute('width') || '800') || 800, height: parseFloat(root.value.getAttribute('height') || '800') || 800 };
  }

  /** Breadcrumb chain from root to the selection's first element (or focus). */
  const breadcrumbs = computed<Element[]>(() => {
    void rev.value;
    const tip = selection.value[0] ?? focus.value;
    const chain: Element[] = [];
    let cur: Element | null = tip;
    while (cur) { chain.unshift(cur); if (cur === root.value) break; cur = cur.parentNode as Element | null; }
    if (chain[0] !== root.value) chain.unshift(root.value);
    return chain;
  });

  function setStatus(msg: string): void { status.value = msg; }

  // ── Editor additions (additive) ────────────────────────────────────────────
  /**
   * Replace the whole document with `text` (XML source view) as ONE undo step.
   * Throws (document untouched) when the text is not valid SVG.
   */
  function applyXml(text: string, label = 'Edit XML'): void {
    const svg = parseSvg(text);
    if (!svg.getAttribute('viewBox')) {
      const w = parseFloat(svg.getAttribute('width') || '') || 800;
      const h = parseFloat(svg.getAttribute('height') || '') || 800;
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    }
    const paths = selectionPaths();
    replaceRoot(svg);
    selection.value = paths.map((p) => atPath(root.value, p)).filter((e): e is Element => !!e && e !== root.value).map((e) => markRaw(e));
    commit(label);
  }
  /** Locked = this element or an ancestor carries data-studio-locked (not selectable on the canvas). */
  function isLocked(el: Element): boolean {
    for (let cur: Element | null = el; cur && cur !== root.value; cur = cur.parentElement) if (cur.hasAttribute('data-studio-locked')) return true;
    return false;
  }
  /** Hidden = display="none" on the element itself. */
  function isHidden(el: Element): boolean { return el.getAttribute('display') === 'none' || (el as SVGElement).style?.display === 'none'; }

  return {
    // state
    root, rev, fileName, filePath, dirty, selection, focus, selected, tool, zoom, panX, panY,
    rightPanel, rightOpen, bottomTab, xmlOpen, chatOpen, snapping, reference, defaultStyle, status,
    undoStack, redoStack, canUndo, canRedo, historyList, breadcrumbs,
    // document
    serialize, load, newDocument, markSaved, touch, commit, undo, redo, jumpTo,
    // selection
    select, clearSelection, selectAll, selectableChildren,
    // mutation
    ensureId, setAttr, setStyle, getStyle, createEl, insert, remove, defs,
    // geometry
    toRootMatrix, bboxOf, selectionBBox, applyRootTransform, viewBox,
    setStatus,
    // editor additions
    applyXml, isLocked, isHidden,
    // tabs
    exportState, importState,
  };
});

export function matrixAttr(m: DOMMatrix): string {
  const r = (n: number) => String(Math.round(n * 1e4) / 1e4);
  if (m.isIdentity) return '';
  if (m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1) return `translate(${r(m.e)} ${r(m.f)})`;
  return `matrix(${[m.a, m.b, m.c, m.d, m.e, m.f].map(r).join(' ')})`;
}

/** Minimal XML pretty-printer for the source view / saved files. */
export function prettyXml(xml: string): string {
  const out: string[] = [];
  let depth = 0;
  const tokens = xml.replace(/>\s*</g, '><').split(/(?=<)|(?<=>)/g).filter((t) => t.length);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('</')) { depth = Math.max(0, depth - 1); out.push('  '.repeat(depth) + t); continue; }
    if (t.startsWith('<') && !t.startsWith('<?') && !t.startsWith('<!') && !t.endsWith('/>')) {
      // <tag>text</tag> on one line
      if (tokens[i + 1] && !tokens[i + 1].startsWith('<') && tokens[i + 2]?.startsWith('</')) {
        out.push('  '.repeat(depth) + t + tokens[i + 1] + tokens[i + 2]); i += 2; continue;
      }
      out.push('  '.repeat(depth) + t); depth++; continue;
    }
    out.push('  '.repeat(depth) + t);
  }
  return out.join('\n');
}
