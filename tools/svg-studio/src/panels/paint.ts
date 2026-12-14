/** Paint model helpers: read an element's fill/stroke, build gradients & patterns in <defs>. */
import { useDocStore } from '@studio/stores/doc';
import { byId, hsvToRgb, num, parseColor, r4, rawPaint, rgbToHsv, toHex, urlId } from './util';

type Doc = ReturnType<typeof useDocStore>;
export type PaintType = 'none' | 'solid' | 'linear' | 'radial' | 'pattern';
export interface PaintInfo { type: PaintType; color: string; alpha: number; server: Element | null }

export function readPaint(doc: Doc, el: Element, prop: 'fill' | 'stroke'): PaintInfo {
  let v = rawPaint(el, prop);
  if (!v) {
    try { v = getComputedStyle(el).getPropertyValue(prop).trim(); } catch { v = ''; }
    if (!v) v = prop === 'fill' ? '#000000' : 'none';
  }
  if (v === 'none') return { type: 'none', color: '#000000', alpha: 1, server: null };
  const id = urlId(v);
  if (id) {
    const s = byId(doc.root, id);
    const ln = s?.localName;
    if (s && (ln === 'linearGradient' || ln === 'radialGradient')) return { type: ln === 'linearGradient' ? 'linear' : 'radial', color: '#000000', alpha: 1, server: s };
    if (s && ln === 'pattern') return { type: 'pattern', color: '#000000', alpha: 1, server: s };
    return { type: 'none', color: '#000000', alpha: 1, server: null };
  }
  const c = parseColor(v) ?? { r: 0, g: 0, b: 0, a: 1 };
  const op = num(doc.getStyle(el, `${prop}-opacity`), 1);
  return { type: 'solid', color: toHex(c), alpha: Math.min(1, Math.max(0, c.a * op)), server: null };
}

// ── Gradients ───────────────────────────────────────────────────────────────
export const isGradient = (e: Element | null): boolean => !!e && (e.localName === 'linearGradient' || e.localName === 'radialGradient');

/** Stops of a gradient (own, else those of the href chain). */
export function stopsOf(doc: Doc, g: Element): Element[] {
  const seen = new Set<Element>();
  let cur: Element | null = g;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const own = Array.from(cur.children).filter((c) => c.localName === 'stop');
    if (own.length) return own;
    const href: string | null = cur.getAttribute('href') || cur.getAttribute('xlink:href');
    cur = href?.startsWith('#') ? byId(doc.root, href.slice(1)) : null;
  }
  return [];
}
/** Give a gradient its own stops (copied from its href template) so they can be edited. */
export function ensureOwnStops(doc: Doc, g: Element): Element[] {
  if (Array.from(g.children).some((c) => c.localName === 'stop')) return Array.from(g.children).filter((c) => c.localName === 'stop');
  const src = stopsOf(doc, g);
  for (const s of src) g.appendChild(s.cloneNode(true));
  return Array.from(g.children).filter((c) => c.localName === 'stop');
}
export function stopColor(s: Element): { color: string; alpha: number } {
  const c = parseColor(rawPaint(s, 'stop-color') || '#000000') ?? { r: 0, g: 0, b: 0, a: 1 };
  const o = num(rawPaint(s, 'stop-opacity'), 1);
  return { color: toHex(c), alpha: Math.min(1, Math.max(0, c.a * o)) };
}
export function stopOffset(s: Element): number {
  const raw = (s.getAttribute('offset') || '0').trim();
  const v = parseFloat(raw) || 0;
  return Math.min(1, Math.max(0, raw.endsWith('%') ? v / 100 : v));
}
export function writeStop(s: Element, color: string, alpha: number): void {
  (s as SVGElement).style?.removeProperty('stop-color');
  (s as SVGElement).style?.removeProperty('stop-opacity');
  if (!(s as SVGElement).style?.length) s.removeAttribute('style');
  s.setAttribute('stop-color', color);
  if (alpha < 1) s.setAttribute('stop-opacity', String(r4(alpha))); else s.removeAttribute('stop-opacity');
}
/** Re-insert stops in offset order (stable). */
export function sortStops(g: Element): void {
  const stops = Array.from(g.children).filter((c) => c.localName === 'stop');
  const sorted = [...stops].sort((a, b) => stopOffset(a) - stopOffset(b));
  if (sorted.every((s, i) => s === stops[i])) return;
  for (const s of sorted) g.appendChild(s);
}

export function darker(hex: string, k = 0.45): string {
  const c = parseColor(hex) ?? { r: 0, g: 0, b: 0, a: 1 };
  const { h, s, v } = rgbToHsv(c.r, c.g, c.b);
  return toHex(hsvToRgb(h, Math.min(1, s * 1.05), v * k));
}

export function makeGradient(doc: Doc, kind: 'linear' | 'radial', c1: string, c2?: string): Element {
  const g = kind === 'linear'
    ? doc.createEl('linearGradient', { x1: 0, y1: 0, x2: 1, y2: 0 })
    : doc.createEl('radialGradient', { cx: 0.5, cy: 0.5, r: 0.5 });
  g.appendChild(doc.createEl('stop', { offset: 0, 'stop-color': c1 }));
  g.appendChild(doc.createEl('stop', { offset: 1, 'stop-color': c2 ?? darker(c1) }));
  doc.defs().appendChild(g);
  doc.ensureId(g, kind === 'linear' ? 'linearGradient' : 'radialGradient');
  return g;
}

// ── Patterns ────────────────────────────────────────────────────────────────
export type PatternKind = 'stripes' | 'dots' | 'checker' | 'hatch' | 'custom';
export interface PatternParams { kind: PatternKind; size: number; fg: string; bg: string | null; angle: number }

export function fillPattern(doc: Doc, pat: Element, p: PatternParams): void {
  const s = p.size;
  while (pat.firstChild) pat.removeChild(pat.firstChild);
  pat.setAttribute('patternUnits', 'userSpaceOnUse');
  pat.setAttribute('width', String(r4(s))); pat.setAttribute('height', String(r4(s)));
  if (p.angle) pat.setAttribute('patternTransform', `rotate(${r4(p.angle)})`); else pat.removeAttribute('patternTransform');
  const add = (tag: 'rect' | 'circle' | 'path', a: Record<string, string | number>) => pat.appendChild(doc.createEl(tag, a));
  if (p.bg) add('rect', { x: 0, y: 0, width: r4(s), height: r4(s), fill: p.bg });
  if (p.kind === 'stripes') add('rect', { x: 0, y: 0, width: r4(s / 2), height: r4(s), fill: p.fg });
  else if (p.kind === 'dots') add('circle', { cx: r4(s / 2), cy: r4(s / 2), r: r4(s * 0.22), fill: p.fg });
  else if (p.kind === 'checker') { add('rect', { x: 0, y: 0, width: r4(s / 2), height: r4(s / 2), fill: p.fg }); add('rect', { x: r4(s / 2), y: r4(s / 2), width: r4(s / 2), height: r4(s / 2), fill: p.fg }); }
  else if (p.kind === 'hatch') add('path', { d: `M0 0L${r4(s)} ${r4(s)}M0 ${r4(s)}L${r4(s)} 0`, fill: 'none', stroke: p.fg, 'stroke-width': r4(Math.max(0.5, s / 10)) });
}
export function readPattern(pat: Element): PatternParams {
  const size = num(pat.getAttribute('width'), 10);
  const kids = Array.from(pat.children);
  let bg: string | null = null;
  let rest = kids;
  const first = kids[0];
  if (first?.localName === 'rect' && num(first.getAttribute('width')) === size && num(first.getAttribute('height')) === size && kids.length > 1) { bg = first.getAttribute('fill'); rest = kids.slice(1); }
  const last = rest[rest.length - 1];
  let kind: PatternKind = 'custom';
  if (last) {
    if (last.localName === 'circle' && rest.length === 1) kind = 'dots';
    else if (last.localName === 'path' && rest.length === 1) kind = 'hatch';
    else if (rest.length === 2 && rest.every((k) => k.localName === 'rect')) kind = 'checker';
    else if (rest.length === 1 && last.localName === 'rect') kind = 'stripes';
  }
  const fg = (last?.getAttribute('stroke') && last.getAttribute('fill') === 'none' ? last.getAttribute('stroke') : last?.getAttribute('fill')) || '#000000';
  const m = /rotate\(\s*(-?[\d.]+)/.exec(pat.getAttribute('patternTransform') || '');
  return { kind, size, fg: toHex(parseColor(fg) ?? { r: 0, g: 0, b: 0, a: 1 }), bg: bg ? toHex(parseColor(bg) ?? { r: 255, g: 255, b: 255, a: 1 }) : null, angle: m ? +m[1] : 0 };
}
export function makePattern(doc: Doc, kind: PatternKind, fg: string): Element {
  const pat = doc.createEl('pattern');
  doc.defs().appendChild(pat);
  doc.ensureId(pat, 'pattern');
  fillPattern(doc, pat, { kind, size: 12, fg, bg: null, angle: 0 });
  return pat;
}
