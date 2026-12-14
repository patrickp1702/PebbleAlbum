/**
 * Shared helpers for the inspector panels: colour maths, the "targets" of an edit
 * (selection, or the default style when nothing is selected), reference scanning,
 * and the paint-server (gradient / pattern / filter) ownership rule: before editing
 * a server that other elements also use, clone it so the edit stays local.
 */
import { computed, ref, watch, type Ref } from 'vue';
import { useDocStore } from '@studio/stores/doc';

// ── Shared class strings ────────────────────────────────────────────────────
export const INPUT = 'h-6 px-1.5 rounded bg-pebble-bg border border-pebble-border text-xs text-pebble-text focus:outline-none focus:border-pebble-accent min-w-0';
export const BTN = 'h-6 px-2 rounded border border-pebble-border text-xs text-pebble-text-dim hover:bg-pebble-hover hover:text-pebble-text disabled:opacity-40 disabled:pointer-events-none inline-flex items-center justify-center gap-1';
export const BTN_ACCENT = 'h-6 px-2 rounded bg-pebble-accent text-pebble-on-accent text-xs hover:bg-pebble-accent-hover disabled:opacity-40 disabled:pointer-events-none inline-flex items-center justify-center gap-1';

// ── Colours ─────────────────────────────────────────────────────────────────
export interface RGBA { r: number; g: number; b: number; a: number }

let cctx: CanvasRenderingContext2D | null = null;
export function parseColor(input: string | null | undefined): RGBA | null {
  if (!input) return null;
  const s = input.trim();
  if (!s || s === 'none' || s.startsWith('url(')) return null;
  const m = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
    if (h.length === 6 || h.length === 8) {
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
    }
    return null;
  }
  if (!cctx) cctx = document.createElement('canvas').getContext('2d');
  if (!cctx) return null;
  cctx.fillStyle = '#fe01fd';
  cctx.fillStyle = s;
  const v = cctx.fillStyle as string;
  if (v === '#fe01fd' && s.toLowerCase() !== '#fe01fd') return null;
  if (v.startsWith('#')) return parseColor(v);
  const r = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/.exec(v);
  return r ? { r: +r[1], g: +r[2], b: +r[3], a: r[4] === undefined ? 1 : +r[4] } : null;
}
const h2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
export const toHex = (c: { r: number; g: number; b: number }): string => `#${h2(c.r)}${h2(c.g)}${h2(c.b)}`;
export const normHex = (s: string, fallback = '#000000'): string => { const c = parseColor(s); return c ? toHex(c) : fallback; };

export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b); const mn = Math.min(r, g, b); const d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return { h, s: mx ? d / mx : 0, v: mx };
}
export function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
  const c = v * s; const x = c * (1 - Math.abs(((h / 60) % 2) - 1)); const m = v - c;
  let r = 0; let g = 0; let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0]; else if (h < 120) [r, g, b] = [x, c, 0]; else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c]; else if (h < 300) [r, g, b] = [x, 0, c]; else [r, g, b] = [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}
export function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const { h, s: sv, v } = rgbToHsv(r, g, b);
  const l = v * (1 - sv / 2);
  const s = l === 0 || l === 1 ? 0 : (v - l) / Math.min(l, 1 - l);
  return { h, s, l };
}
export function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const v = l + s * Math.min(l, 1 - l);
  return hsvToRgb(h, v ? 2 * (1 - l / v) : 0, v);
}
export type ColorFormat = 'hex' | 'rgb' | 'hsl';
export function formatColor(c: RGBA, fmt: ColorFormat): string {
  const a = c.a < 1 ? Math.round(c.a * 100) / 100 : 1;
  if (fmt === 'rgb') return a < 1 ? `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${a})` : `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
  if (fmt === 'hsl') {
    const { h, s, l } = rgbToHsl(c.r, c.g, c.b);
    const core = `${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%`;
    return a < 1 ? `hsla(${core}, ${a})` : `hsl(${core})`;
  }
  return toHex(c);
}

// ── Numbers ─────────────────────────────────────────────────────────────────
export const r4 = (n: number): number => Math.round(n * 1e4) / 1e4;
export const r2 = (n: number): number => Math.round(n * 1e2) / 1e2;
export const num = (s: string | null | undefined, d = 0): number => { const v = parseFloat(s ?? ''); return Number.isFinite(v) ? v : d; };
export const clamp = (n: number, a: number, b: number): number => Math.min(b, Math.max(a, n));

// ── Document access ─────────────────────────────────────────────────────────
/** Reactive access shared by panels: selection targets + a `rev`-dependent computed factory. */
export function useTargets() {
  const doc = useDocStore();
  const targets = computed<Element[]>(() => { void doc.rev; return doc.selection.filter((e) => doc.root.contains(e)); });
  const primary = computed<Element | null>(() => targets.value[0] ?? null);
  /** A computed that re-evaluates on selection and every document revision. */
  function live<T>(fn: () => T): Ref<T> {
    return computed(() => { void doc.rev; void doc.selection; return fn(); }) as Ref<T>;
  }
  return { doc, targets, primary, live };
}

export const URL_RE = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/;
export function urlId(v: string | null | undefined): string | null { const m = v ? URL_RE.exec(v) : null; return m ? m[1] : null; }
export function byId(root: Element, id: string): Element | null {
  return root.querySelector(`#${CSS.escape(id)}`);
}

const REF_ATTRS = ['fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end', 'href', 'xlink:href', 'style'];
/** Elements (anywhere in the doc) that reference `#id`, with the attribute that does. */
export function refsTo(root: Element, id: string): { el: Element; attr: string }[] {
  const out: { el: Element; attr: string }[] = [];
  const needle = `#${id}`;
  root.querySelectorAll('*').forEach((el) => {
    for (const a of REF_ATTRS) {
      const v = el.getAttribute(a);
      if (!v) continue;
      if ((a === 'href' || a === 'xlink:href') ? v === needle : (urlId(v) === id || (a === 'style' && new RegExp(`url\\(\\s*['"]?#${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*\\)`).test(v)))) out.push({ el, attr: a });
    }
  });
  return out;
}
/** Style-aware paint value of an element for fill / stroke (inline style wins over attribute). */
export function rawPaint(el: Element, prop: string): string {
  const inline = (el as SVGElement).style?.getPropertyValue(prop);
  return (inline || el.getAttribute(prop) || '').trim();
}

/** Every colour used by fills / strokes / stops / flood colours in the document. */
export function docColors(root: Element): string[] {
  const seen = new Set<string>();
  root.querySelectorAll('*').forEach((el) => {
    for (const p of ['fill', 'stroke', 'stop-color', 'flood-color']) {
      const v = rawPaint(el, p);
      if (!v || v === 'none' || v.startsWith('url(') || v === 'currentColor') continue;
      const c = parseColor(v);
      if (c) seen.add(toHex(c));
    }
  });
  return [...seen];
}

/**
 * Make sure `server` (gradient / pattern / filter) is used ONLY by the edit targets via
 * `attr` on `targets`. When other users exist it is cloned and the targets repointed.
 * Returns the element to edit.
 */
export function ownServer(doc: ReturnType<typeof useDocStore>, server: Element, targets: Element[], attr: string): Element {
  const id = server.id;
  if (!id) return server;
  const refs = refsTo(doc.root, id);
  const mine = refs.filter((r) => targets.includes(r.el) && r.attr === attr).length;
  const foreign = refs.length - mine;
  if (foreign <= 0) return server;
  const copy = server.cloneNode(true) as Element;
  copy.removeAttribute('id');
  server.parentNode?.insertBefore(copy, server.nextSibling);
  const newId = doc.ensureId(copy, server.localName);
  for (const t of targets) {
    const inline = (t as SVGElement).style?.getPropertyValue(attr);
    if (inline && urlId(inline) === id) (t as SVGElement).style.setProperty(attr, `url(#${newId})`);
    else if (urlId(t.getAttribute(attr)) === id) t.setAttribute(attr, `url(#${newId})`);
  }
  return copy;
}

// ── Persistence of collapsible sections ─────────────────────────────────────
export function usePersisted<T extends string | number | boolean>(key: string, def: T): Ref<T> {
  const k = `svgstudio.${key}`;
  let init = def;
  try { const raw = localStorage.getItem(k); if (raw !== null) init = JSON.parse(raw) as T; } catch { /* ignore */ }
  const r = ref(init) as Ref<T>;
  watch(r, (v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } });
  return r;
}

export function isTextEl(el: Element): boolean { return ['text', 'tspan', 'textPath'].includes(el.localName); }
