/**
 * Text and text-on-path tools. Typing happens in an inline HTML input placed
 * over the canvas (CanvasArea renders it from `ed.text`); Enter / blur commits,
 * Esc cancels.
 */
import { markRaw } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { ed, toScreen } from '../state';
import { elementsAt, scope, convertShapeToPath } from '../geometry';
import { SHAPE_TAGS, shapeModel } from '../pathData';
import type { Tool } from './types';

const hidden = new Map<Element, string | null>();

function hide(el: Element): void {
  hidden.set(el, el.getAttribute('style'));
  (el as SVGElement).style.visibility = 'hidden';
}
function unhide(): void {
  for (const [el, s] of hidden) { if (!s) el.removeAttribute('style'); else el.setAttribute('style', s); }
  hidden.clear();
}

function fontPx(el: Element): number {
  const doc = useDocStore();
  const fs = parseFloat(doc.getStyle(el, 'font-size')) || 16;
  const m = doc.toRootMatrix(el);
  return fs * Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) * doc.zoom;
}

function defaultFontSize(): number {
  const vb = useDocStore().viewBox();
  return Math.max(8, Math.round(Math.min(vb.width, vb.height) / 16));
}

/** Open the inline editor on an existing <text> (or its <textPath>). */
export function editText(textEl: Element): void {
  const doc = useDocStore();
  const tp = textEl.querySelector('textPath');
  const target = tp ?? textEl;
  let bb: DOMRect | null = null;
  try { bb = (textEl as SVGGraphicsElement).getBoundingClientRect() as DOMRect; } catch { bb = null; }
  const vr = ed.viewport?.getBoundingClientRect();
  const px = fontPx(textEl);
  const x = bb && vr ? bb.left - vr.left : 0;
  const y = bb && vr ? bb.bottom - vr.top - px * 0.2 : 0;
  doc.select(textEl);
  hide(textEl);
  ed.text = {
    x, y, fontPx: px, value: target.textContent || '', color: doc.getStyle(textEl, 'fill') || '#000',
    target: markRaw(target), ux: 0, uy: 0,
  };
}

export function commitText(): void {
  const doc = useDocStore();
  const t = ed.text;
  if (!t) return;
  ed.text = null;
  unhide();
  const value = t.value;
  if (t.target) {
    const textEl = t.target.localName === 'text' ? t.target : t.target.closest('text');
    if (!value.trim()) {
      if (textEl) doc.remove(textEl, { label: 'Delete text' });
      return;
    }
    if ((t.target.textContent || '') === value) { doc.touch(); return; }
    if (t.target.localName === 'text' && t.target.children.length === 1 && t.target.children[0].localName === 'tspan') t.target.children[0].textContent = value;
    else t.target.textContent = value;
    doc.commit('Edit text');
    return;
  }
  if (!value.trim()) return;
  const parent = scope(doc);
  const fs = defaultFontSize();
  const el = doc.createEl('text', { x: round(t.ux), y: round(t.uy), 'font-size': fs, 'font-family': 'sans-serif', fill: doc.defaultStyle.fill });
  el.textContent = value;
  if (parent !== doc.root) {
    const inv = doc.toRootMatrix(parent).inverse();
    el.setAttribute('transform', `matrix(${[inv.a, inv.b, inv.c, inv.d, inv.e, inv.f].map(round).join(' ')})`);
  }
  doc.insert(el, parent, null, { commit: false });
  doc.select(el);
  doc.commit('Add text');
}

export function cancelText(): void {
  const t = ed.text;
  ed.text = null;
  unhide();
  // a fresh text-on-path with no edits stays (it has default content)
  if (t) useDocStore().touch();
}

const round = (n: number) => Math.round(n * 100) / 100;

export const textTool: Tool = {
  cursor: () => 'text',
  down(c) {
    const doc = useDocStore();
    if (ed.text) { commitText(); return; }
    const ce = c.e as MouseEvent;
    const hitText = elementsAt(ce.clientX, ce.clientY, doc).map((e) => e.closest('text')).find((e): e is SVGTextElement => !!e && !doc.isLocked(e));
    if (hitText) { editText(hitText); return; }
    const fs = defaultFontSize();
    ed.text = {
      x: c.s.x, y: c.s.y, fontPx: fs * doc.zoom, value: '', color: doc.defaultStyle.fill,
      target: null, ux: c.u.x, uy: c.u.y,
    };
  },
  key(e) {
    if (e.key === 'Escape' && ed.text) { cancelText(); return true; }
    return false;
  },
  cancel() { if (ed.text) commitText(); },
};

export const textPathTool: Tool = {
  cursor: () => 'text',
  down(c) {
    const doc = useDocStore();
    if (ed.text) { commitText(); return; }
    const ce = c.e as MouseEvent;
    const hits = elementsAt(ce.clientX, ce.clientY, doc);
    const existing = hits.map((e) => e.closest('text')).find((e) => !!e);
    if (existing) { editText(existing); return; }
    let shape = hits.find((e) => SHAPE_TAGS.has(e.localName) && !doc.isLocked(e));
    if (!shape) { doc.setStatus('Text on path: click a path or shape outline'); return; }
    if (shape.localName !== 'path') {
      const p = convertShapeToPath(shape, doc);
      if (!p) return;
      shape = p;
    }
    const id = doc.ensureId(shape, 'path');
    const fs = defaultFontSize();
    const text = doc.createEl('text', { 'font-size': fs, 'font-family': 'sans-serif', fill: doc.defaultStyle.fill });
    const tp = doc.createEl('textPath', { href: `#${id}`, startOffset: '0' });
    tp.textContent = 'Text on path';
    text.appendChild(tp);
    shape.after(text);
    doc.select(text);
    doc.commit('Text on path');
    doc.setStatus('Type the text, Enter to finish');
    // open the editor at the path's start
    const m = shapeModel(shape);
    const start = m?.[0]?.nodes[0];
    let pos = { x: c.s.x, y: c.s.y };
    if (start) { const r = new DOMPoint(start.x, start.y).matrixTransform(doc.toRootMatrix(shape)); pos = toScreen(r.x, r.y); }
    hide(text);
    ed.text = { x: pos.x, y: pos.y, fontPx: fs * doc.zoom, value: tp.textContent, color: doc.defaultStyle.fill, target: markRaw(tp), ux: 0, uy: 0, pathId: id };
  },
  key(e) {
    if (e.key === 'Escape' && ed.text) { cancelText(); return true; }
    return false;
  },
  cancel() { if (ed.text) commitText(); },
};
