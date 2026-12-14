/**
 * Stackable per-element filter effects. Each effect is ONE primitive inside the element's own
 * <filter>; its kind is recognised from the primitive's `result` prefix (kept through
 * save/undo, unlike data-* attributes): blur1, shadow2, gray3, sepia4, sat5, hue6, bright7, contrast8.
 */
import { useDocStore } from '@studio/stores/doc';
import { byId, num, r4, urlId, rawPaint, ownServer, parseColor, toHex } from './util';

type Doc = ReturnType<typeof useDocStore>;
export type FxKind = 'blur' | 'shadow' | 'gray' | 'sepia' | 'sat' | 'hue' | 'bright' | 'contrast';
export interface FxInfo { kind: FxKind | 'custom'; el: Element; a: number; dx: number; dy: number; color: string; opacity: number }

export const FX_LABELS: Record<FxKind, string> = {
  blur: 'Blur', shadow: 'Drop shadow', gray: 'Grayscale', sepia: 'Sepia', sat: 'Saturate', hue: 'Hue rotate', bright: 'Brightness', contrast: 'Contrast',
};
/** Slider range + default amount per kind. */
export const FX_SPEC: Record<FxKind, { min: number; max: number; step: number; def: number; unit: string }> = {
  blur: { min: 0, max: 50, step: 0.5, def: 4, unit: 'px' },
  shadow: { min: 0, max: 50, step: 0.5, def: 4, unit: 'px' },
  gray: { min: 0, max: 1, step: 0.01, def: 1, unit: '' },
  sepia: { min: 0, max: 1, step: 0.01, def: 1, unit: '' },
  sat: { min: 0, max: 4, step: 0.05, def: 1.8, unit: '×' },
  hue: { min: -180, max: 180, step: 1, def: 60, unit: '°' },
  bright: { min: 0, max: 3, step: 0.05, def: 1.3, unit: '×' },
  contrast: { min: 0, max: 3, step: 0.05, def: 1.3, unit: '×' },
};

const kindOf = (p: Element): FxKind | 'custom' => {
  const m = /^(blur|shadow|gray|sepia|sat|hue|bright|contrast)\d*$/.exec(p.getAttribute('result') || '');
  return (m?.[1] as FxKind) ?? 'custom';
};
const isPrim = (e: Element) => e.localName.startsWith('fe');

export function readEffects(f: Element): FxInfo[] {
  return Array.from(f.children).filter(isPrim).map((p) => {
    const kind = kindOf(p);
    const info: FxInfo = { kind, el: p, a: 0, dx: 0, dy: 0, color: '#000000', opacity: 0.4 };
    if (kind === 'blur') info.a = num(p.getAttribute('stdDeviation'));
    else if (kind === 'shadow') {
      info.a = num(p.getAttribute('stdDeviation')); info.dx = num(p.getAttribute('dx')); info.dy = num(p.getAttribute('dy'));
      info.color = toHex(parseColor(p.getAttribute('flood-color') || '#000') ?? { r: 0, g: 0, b: 0, a: 1 }); info.opacity = num(p.getAttribute('flood-opacity'), 1);
    } else if (kind === 'gray') info.a = 1 - (num((p.getAttribute('values') || '').split(/\s+/)[0], 1) - 0.2126) / 0.7874;
    else if (kind === 'sepia') info.a = 1 - (num((p.getAttribute('values') || '').split(/\s+/)[0], 1) - 0.393) / 0.607;
    else if (kind === 'sat' || kind === 'hue') info.a = num(p.getAttribute('values'), kind === 'sat' ? 1 : 0);
    else if (kind === 'bright' || kind === 'contrast') info.a = num(p.querySelector('feFuncR')?.getAttribute('slope'), 1);
    info.a = Math.round(info.a * 1000) / 1000;
    return info;
  });
}

function grayMatrix(a: number): string {
  const k = 1 - a;
  return [0.2126 + 0.7874 * k, 0.7152 - 0.7152 * k, 0.0722 - 0.0722 * k, 0, 0, 0.2126 - 0.2126 * k, 0.7152 + 0.2848 * k, 0.0722 - 0.0722 * k, 0, 0, 0.2126 - 0.2126 * k, 0.7152 - 0.7152 * k, 0.0722 + 0.9278 * k, 0, 0, 0, 0, 0, 1, 0].map(r4).join(' ');
}
function sepiaMatrix(a: number): string {
  const k = 1 - a;
  return [0.393 + 0.607 * k, 0.769 - 0.769 * k, 0.189 - 0.189 * k, 0, 0, 0.349 - 0.349 * k, 0.686 + 0.314 * k, 0.168 - 0.168 * k, 0, 0, 0.272 - 0.272 * k, 0.534 - 0.534 * k, 0.131 + 0.869 * k, 0, 0, 0, 0, 0, 1, 0].map(r4).join(' ');
}

/** Write the effect's parameters into its primitive. */
export function writeEffect(doc: Doc, p: Element, kind: FxKind, v: { a: number; dx?: number; dy?: number; color?: string; opacity?: number }): void {
  const a = v.a;
  if (kind === 'blur') p.setAttribute('stdDeviation', String(r4(a)));
  else if (kind === 'shadow') {
    p.setAttribute('dx', String(r4(v.dx ?? 2))); p.setAttribute('dy', String(r4(v.dy ?? 2)));
    p.setAttribute('stdDeviation', String(r4(a)));
    p.setAttribute('flood-color', v.color ?? '#000000'); p.setAttribute('flood-opacity', String(r4(v.opacity ?? 0.4)));
  } else if (kind === 'gray') { p.setAttribute('type', 'matrix'); p.setAttribute('values', grayMatrix(a)); }
  else if (kind === 'sepia') { p.setAttribute('type', 'matrix'); p.setAttribute('values', sepiaMatrix(a)); }
  else if (kind === 'sat') { p.setAttribute('type', 'saturate'); p.setAttribute('values', String(r4(a))); }
  else if (kind === 'hue') { p.setAttribute('type', 'hueRotate'); p.setAttribute('values', String(r4(a))); }
  else {
    for (const f of Array.from(p.children)) f.remove();
    for (const ch of ['feFuncR', 'feFuncG', 'feFuncB']) {
      p.appendChild(doc.createEl(ch as 'feFuncR', kind === 'bright' ? { type: 'linear', slope: r4(a), intercept: 0 } : { type: 'linear', slope: r4(a), intercept: r4(0.5 - 0.5 * a) }));
    }
  }
}

function newPrimitive(doc: Doc, kind: FxKind, n: number): Element {
  const tag = ({ blur: 'feGaussianBlur', shadow: 'feDropShadow', gray: 'feColorMatrix', sepia: 'feColorMatrix', sat: 'feColorMatrix', hue: 'feColorMatrix', bright: 'feComponentTransfer', contrast: 'feComponentTransfer' } as const)[kind];
  const p = doc.createEl(tag as 'feGaussianBlur');
  p.setAttribute('result', `${kind}${n}`);
  writeEffect(doc, p, kind, { a: FX_SPEC[kind].def, dx: 3, dy: 3, color: '#000000', opacity: 0.4 });
  return p;
}

/** The element's own <filter> (created / cloned from a shared one as needed). */
export function ownFilter(doc: Doc, el: Element, targets: Element[], create: boolean): Element | null {
  const id = urlId(rawPaint(el, 'filter'));
  const f = id ? byId(doc.root, id) : null;
  if (f && f.localName === 'filter') return ownServer(doc, f, targets, 'filter');
  if (!create) return null;
  const nf = doc.createEl('filter', { x: '-50%', y: '-50%', width: '200%', height: '200%', 'color-interpolation-filters': 'sRGB' });
  doc.defs().appendChild(nf);
  doc.ensureId(nf, 'filter');
  doc.setStyle(el, 'filter', `url(#${nf.id})`, { commit: false });
  return nf;
}

export function addEffect(doc: Doc, f: Element, kind: FxKind): void {
  const prims = Array.from(f.children).filter(isPrim);
  const last = prims[prims.length - 1];
  const n = prims.reduce((m, p) => Math.max(m, num((p.getAttribute('result') || '').replace(/\D/g, ''))), 0) + 1;
  const p = newPrimitive(doc, kind, n);
  if (last) {
    if (!last.getAttribute('result')) last.setAttribute('result', `custom${n}`);
    p.setAttribute('in', last.getAttribute('result')!);
  } else p.setAttribute('in', 'SourceGraphic');
  f.appendChild(p);
}
/** After removing / reordering, re-chain every primitive to the one before it. */
export function rechain(f: Element): void {
  const prims = Array.from(f.children).filter(isPrim);
  prims.forEach((p, i) => {
    if (i === 0) p.setAttribute('in', 'SourceGraphic');
    else p.setAttribute('in', prims[i - 1].getAttribute('result') || (() => { prims[i - 1].setAttribute('result', `custom${i}`); return `custom${i}`; })());
  });
}
