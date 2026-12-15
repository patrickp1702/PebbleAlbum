/**
 * pasteSvg.ts — paste a whole SVG copied from another app, a web page or a code editor.
 * -----------------------------------------------------------------------------
 * The markup goes through the main process's sanitiser first (scripts, event
 * attributes and external references removed; Illustrator entities expanded), then:
 *   • into an EMPTY drawing → it becomes the document (its own size and viewBox);
 *   • otherwise → one group, scaled from the pasted viewBox to its own width/height
 *     (or smaller, to fit the artboard) and centred; presentation attributes of the
 *     pasted <svg> (fill="none", stroke="currentColor", …) move onto the group so
 *     icons look the same; gradients/styles go into <defs> with unique ids.
 * Copies made inside SVG Studio keep using the plain paste (clipboard.ts).
 */
import { markRaw } from 'vue';
import { studio } from '@studio/lib/api';
import { useDocStore, parseSvg, isGraphic, SVG_NS } from '@studio/stores/doc';
import { reId } from './geometry';
import { fitView } from './state';

const INHERITED = ['fill', 'fill-rule', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-opacity',
  'opacity', 'color', 'style', 'class', 'font-family', 'font-size', 'font-weight', 'transform'];
const DEFS_LIKE = new Set(['style', 'linearGradient', 'radialGradient', 'pattern', 'clipPath', 'mask', 'filter', 'symbol', 'marker']);

/** A complete <svg> document (as opposed to a bare fragment or our own copy). */
export function looksLikeSvgDocument(text: string): boolean {
  return /<svg[\s>]/i.test(text) && /<\/svg\s*>\s*$/i.test(text.trim());
}

function len(v: string | null): number {
  const n = parseFloat(v || '');
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Keep the pasted SVG's CSS to itself: class names get a unique prefix (Illustrator's
 * `.cls-1` would otherwise restyle the existing drawing) and, for plain style sheets,
 * every selector is limited to the pasted group.
 */
function scopeCss(g: Element, defsLike: Element[]): void {
  const sheets = [...defsLike.filter((e) => e.localName === 'style'), ...Array.from(g.querySelectorAll('style'))];
  if (!sheets.length) return;
  const tag = `p${Math.random().toString(36).slice(2, 7)}`;
  const names = new Map<string, string>();
  for (const el of [g, ...Array.from(g.querySelectorAll('[class]'))]) {
    const cls = el.getAttribute('class');
    if (!cls) continue;
    el.setAttribute('class', cls.split(/\s+/).filter(Boolean).map((c) => { if (!names.has(c)) names.set(c, `${tag}-${c}`); return names.get(c)!; }).join(' '));
  }
  const scope = `${tag}-scope`;
  g.setAttribute('class', `${g.getAttribute('class') ? `${g.getAttribute('class')} ` : ''}${scope}`);
  for (const st of sheets) {
    let css = (st.textContent || '').replace(/\.(-?[_a-zA-Z][\w-]*)/g, (m, c: string) => (names.has(c) ? `.${names.get(c)}` : m));
    // simple sheets (no @-rules): limit every selector to the pasted group
    if (!css.includes('@')) css = css.replace(/([^{}]+)\{/g, (_m, sel: string) => `${sel.split(',').map((x) => `.${scope} ${x.trim()}`).join(', ')} {`);
    st.textContent = css;
  }
}

/**
 * `from` names an uploaded file (status + undo label say "Upload rose.svg" instead of "Paste").
 * Returns how it was placed: 'drawing' (it became the document), 'group', or null (nothing usable).
 */
export async function pasteSvgDocument(text: string, from?: string): Promise<'drawing' | 'group' | null> {
  const what = from ? `Upload ${from}` : 'Paste SVG';
  const doc = useDocStore();
  let clean: string;
  try { clean = await studio.sanitize(text); } catch (e) { doc.setStatus(`${what}: ${(e as Error).message}`); return null; }
  if (!/xmlns=/.test(clean.slice(0, clean.indexOf('>')))) clean = clean.replace(/<svg/i, `<svg xmlns="${SVG_NS}"`);
  let svg: SVGSVGElement;
  try { svg = parseSvg(clean); } catch (e) { doc.setStatus(`${what}: ${(e as Error).message}`); return null; }

  const vbAttr = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const w0 = len(svg.getAttribute('width')), h0 = len(svg.getAttribute('height'));
  const vb = vbAttr.length === 4 && vbAttr.every(Number.isFinite) && vbAttr[2] > 0 && vbAttr[3] > 0
    ? { x: vbAttr[0], y: vbAttr[1], w: vbAttr[2], h: vbAttr[3] }
    : { x: 0, y: 0, w: w0 || 100, h: h0 || 100 };

  // An empty drawing simply becomes the pasted SVG.
  const empty = !Array.from(doc.root.children).some((c) => isGraphic(c));
  if (empty) {
    if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
    doc.applyXml(new XMLSerializer().serializeToString(svg), what);
    fitView();
    doc.setStatus(from ? `Opened ${from} as the drawing` : 'Pasted the SVG as the drawing');
    return 'drawing';
  }

  const graphics: Element[] = [];
  const defsLike: Element[] = [];
  for (const c of Array.from(svg.children)) {
    if (c.localName === 'defs') defsLike.push(...Array.from(c.children));
    else if (DEFS_LIKE.has(c.localName)) defsLike.push(c);
    else if (isGraphic(c)) graphics.push(c);
  }
  if (!graphics.length) { doc.setStatus(from ? `${from} has nothing to draw` : 'The pasted SVG has nothing to draw'); return null; }

  // Scale: the pasted SVG's own size, shrunk to fit 80 % of the artboard if it is bigger.
  const art = doc.viewBox();
  let s = Math.min((w0 || vb.w) / vb.w, (h0 || vb.h) / vb.h);
  if (vb.w * s > art.width * 0.9 || vb.h * s > art.height * 0.9) s *= Math.min((art.width * 0.8) / (vb.w * s), (art.height * 0.8) / (vb.h * s));
  // An uploaded file that would be tiny (e.g. a 24 px icon on a 1200 px drawing) is scaled up to half the artboard.
  else if (from && Math.max(vb.w * s / art.width, vb.h * s / art.height) < 0.15) s *= Math.min((art.width * 0.5) / (vb.w * s), (art.height * 0.5) / (vb.h * s));
  const cx = art.x + art.width / 2, cy = art.y + art.height / 2;
  const tx = cx - (vb.x + vb.w / 2) * s, ty = cy - (vb.y + vb.h / 2) * s;
  const r = (n: number) => Math.round(n * 1e4) / 1e4;

  const g = document.createElementNS(SVG_NS, 'g');
  for (const a of INHERITED) {
    const v = svg.getAttribute(a);
    if (v != null && a !== 'transform') g.setAttribute(a, v);
  }
  const own = svg.getAttribute('transform');
  g.setAttribute('transform', `translate(${r(tx)} ${r(ty)}) scale(${r(s)})${own ? ` ${own}` : ''}`);
  for (const c of graphics) g.appendChild(c);

  scopeCss(g, defsLike);
  reId([...defsLike, g], doc);
  if (defsLike.length) { const d = doc.defs(); for (const x of defsLike) d.appendChild(x); }
  doc.insert(g, null, null, { commit: false });
  doc.select(markRaw(g));
  doc.commit(what);
  doc.setStatus(`${from ? `Added ${from}` : 'Pasted the SVG'} (${graphics.length} element${graphics.length === 1 ? '' : 's'}) as a group — ⇧⌘G ungroups it`);
  return 'group';
}
