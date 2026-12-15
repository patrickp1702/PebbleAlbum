/**
 * clipboard.ts — copy / cut / paste of SVG markup.
 *
 * The native menu uses roles, so ⌘C/⌘X/⌘V arrive as DOM `copy`/`cut`/`paste`
 * events. When focus is not in a text field we put the selection on the
 * clipboard as a standalone SVG (`image/svg+xml` + `text/plain`, referenced
 * defs included, every element in root user space), and paste SVG markup from
 * any app (sanitised with stripUnsafe, ids de-duplicated, offset by 10).
 * A pasted PNG/JPEG becomes an <image>.
 */
import { markRaw } from 'vue';
import { useDocStore, parseSvg, isGraphic, SVG_NS } from '@studio/stores/doc';
import { docOrder, localMatrix, parentToRoot, referencedIds, reId, setMatrix } from './geometry';
import { insertFragment } from './ops';
import { looksLikeSvgDocument, pasteSvgDocument } from './pasteSvg';

let internal = '';
/** Time of the last DOM clipboard event / menu fallback, to drop the duplicate when both fire. */
const lastAt = { dom: { copy: 0, paste: 0 }, menu: { copy: 0, paste: 0 } };
const recent = (t: number) => performance.now() - t < 500;

export function isTextField(el: Element | null): boolean {
  if (!el) return false;
  const h = el as HTMLElement;
  return h.isContentEditable || el.localName === 'textarea' || (el.localName === 'input' && !['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit'].includes((el as HTMLInputElement).type)) || el.localName === 'select';
}

/** The selection as a standalone SVG document string, or '' when nothing is selected. */
export function selectionMarkup(): string {
  const doc = useDocStore();
  const els = docOrder(doc.selection.filter((e) => isGraphic(e)));
  if (!els.length) return '';
  const vb = doc.viewBox();
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.width} ${vb.height}`);
  svg.setAttribute('width', String(vb.width));
  svg.setAttribute('height', String(vb.height));
  const refs = referencedIds(els, doc);
  if (refs.length) {
    const defs = document.createElementNS(SVG_NS, 'defs');
    for (const r of refs) defs.appendChild(r.cloneNode(true));
    svg.appendChild(defs);
  }
  for (const el of els) {
    const c = el.cloneNode(true) as Element;
    setMatrix(c, parentToRoot(el, doc).multiply(localMatrix(el)));
    svg.appendChild(c);
  }
  svg.querySelectorAll('*').forEach((e) => { for (const a of Array.from(e.attributes)) if (a.name.startsWith('data-studio-')) e.removeAttribute(a.name); });
  return new XMLSerializer().serializeToString(svg);
}

export function copySelection(cut = false): boolean {
  const xml = selectionMarkup();
  if (!xml) return false;
  internal = xml;
  if (cut) {
    const doc = useDocStore();
    doc.remove([...doc.selection], { label: 'Cut' });
  }
  return true;
}

/** Paste SVG markup (or a bare fragment like `<path …/>`). Returns false when nothing usable. */
export function pasteMarkup(text: string, offset = 10): boolean {
  const doc = useDocStore();
  let src = text.trim();
  if (!src.includes('<')) return false;
  const svgStart = src.search(/<svg[\s>]/i);
  if (svgStart >= 0) src = src.slice(svgStart);
  else src = `<svg xmlns="${SVG_NS}">${src}</svg>`;
  if (!/xmlns=/.test(src.slice(0, src.indexOf('>')))) src = src.replace(/<svg/i, `<svg xmlns="${SVG_NS}"`);
  let svg: SVGSVGElement;
  try { svg = parseSvg(src); } catch (e) { doc.setStatus(`Paste: ${(e as Error).message}`); return false; }
  const defsLike: Element[] = [];
  const graphics: Element[] = [];
  for (const c of Array.from(svg.children)) {
    if (c.localName === 'defs') defsLike.push(...Array.from(c.children));
    else if (c.localName === 'style' || ['linearGradient', 'radialGradient', 'pattern', 'clipPath', 'mask', 'filter', 'symbol', 'marker'].includes(c.localName)) defsLike.push(c);
    else if (isGraphic(c) || c.localName === 'g') graphics.push(c);
  }
  if (!graphics.length) { doc.setStatus('Nothing to paste'); return false; }
  reId([...defsLike, ...graphics], doc);
  if (defsLike.length) { const d = doc.defs(); for (const x of defsLike) d.appendChild(x); }
  const out = insertFragment(graphics, offset);
  doc.select(out);
  doc.commit('Paste');
  doc.setStatus(`Pasted ${out.length} element${out.length > 1 ? 's' : ''}`);
  return true;
}

function pasteImage(file: File): void {
  const doc = useDocStore();
  const reader = new FileReader();
  reader.onload = () => {
    const url = String(reader.result);
    const img = new Image();
    img.onload = () => {
      const vb = doc.viewBox();
      const k = Math.min(1, (vb.width * 0.8) / img.width, (vb.height * 0.8) / img.height);
      const w = img.width * k, h = img.height * k;
      const el = doc.createEl('image', { href: url, x: vb.x + (vb.width - w) / 2, y: vb.y + (vb.height - h) / 2, width: w, height: h });
      doc.insert(el, null, null, { commit: false });
      doc.select(markRaw(el));
      doc.commit('Paste image');
    };
    img.src = url;
  };
  reader.readAsDataURL(file);
}

function onCopy(e: ClipboardEvent, cut: boolean): void {
  if (isTextField(document.activeElement)) return;
  lastAt.dom.copy = performance.now();
  const xml = selectionMarkup();
  if (!xml) return;
  e.preventDefault();
  e.clipboardData?.setData('image/svg+xml', xml);
  e.clipboardData?.setData('text/plain', xml);
  copySelection(cut);
}

function onPaste(e: ClipboardEvent): void {
  if (isTextField(document.activeElement)) return;
  const dt = e.clipboardData;
  if (!dt) return;
  e.preventDefault();
  lastAt.dom.paste = performance.now();
  if (recent(lastAt.menu.paste)) return;
  const svg = dt.getData('image/svg+xml') || dt.getData('text/plain');
  // A whole SVG from another app: sanitised, fitted, as one group (or as the drawing when it is empty).
  if (svg && svg.trim() !== internal.trim() && looksLikeSvgDocument(svg)) { void pasteSvgDocument(svg); return; }
  if (svg && pasteMarkup(svg)) return;
  const file = Array.from(dt.files).find((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
  if (file) { pasteImage(file); return; }
  if (!svg && internal) pasteMarkup(internal);
}

/** Menu-command fallbacks (when no DOM clipboard event fires). */
export async function menuCopy(cut: boolean): Promise<void> {
  if (recent(lastAt.dom.copy)) return;
  lastAt.menu.copy = performance.now();
  const xml = selectionMarkup();
  if (!xml) return;
  copySelection(cut);
  try { await navigator.clipboard.writeText(xml); } catch { /* internal clipboard still works */ }
}
export async function menuPaste(offset = 10): Promise<void> {
  if (recent(lastAt.dom.paste)) return;
  lastAt.menu.paste = performance.now();
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch { /* fall back */ }
  if (text && text.trim() !== internal.trim() && looksLikeSvgDocument(text)) { await pasteSvgDocument(text); return; }
  if (!(text && pasteMarkup(text, offset)) && internal) pasteMarkup(internal, offset);
}

export function installClipboard(): () => void {
  const c = (e: ClipboardEvent) => onCopy(e, false);
  const x = (e: ClipboardEvent) => onCopy(e, true);
  document.addEventListener('copy', c);
  document.addEventListener('cut', x);
  document.addEventListener('paste', onPaste);
  return () => {
    document.removeEventListener('copy', c);
    document.removeEventListener('cut', x);
    document.removeEventListener('paste', onPaste);
  };
}
