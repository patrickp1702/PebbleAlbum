/**
 * fileActions.ts — New / Open / Save / Save As / Export, shared by the header, the
 * native menu commands and the Export panel. The main process sanitises every SVG.
 */
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import { ai, errText } from './aiState';

function confirmDiscard(what: string): boolean {
  const doc = useDocStore();
  return !doc.dirty || window.confirm(`${what}? The drawing has unsaved changes that will be lost.`);
}

function report(msg: string): void { useDocStore().setStatus(msg); }

export function newDocument(): void {
  if (!confirmDiscard('Start a new drawing')) return;
  const doc = useDocStore();
  doc.newDocument();
  report('New drawing.');
}

export async function openDocument(): Promise<void> {
  if (!confirmDiscard('Open another file')) return;
  const doc = useDocStore();
  try {
    const f = await studio.openSvg();
    if (!f) return;
    doc.load(f.svg, { name: f.name, path: f.path, label: 'Open' });
    doc.reference = null;
    report(f.note ? `Opened ${f.name}. ${f.note}` : `Opened ${f.name}.`);
  } catch (e) { window.alert(`Could not open the SVG.\n\n${errText(e)}`); }
}

export async function saveDocument(as = false): Promise<boolean> {
  const doc = useDocStore();
  try {
    const f = await studio.saveSvg(doc.serialize(true), doc.fileName, as ? null : doc.filePath);
    if (!f) return false;
    doc.markSaved(f.path, f.name);
    ai.lastSaved = { path: f.path, name: f.name, what: 'SVG' };
    report(`Saved ${f.path}`);
    return true;
  } catch (e) { window.alert(`Could not save.\n\n${errText(e)}`); return false; }
}

/** Export a copy as SVG (does not change the document's file). */
export async function exportSvg(): Promise<void> {
  const doc = useDocStore();
  try {
    const f = await studio.saveSvg(doc.serialize(true), doc.fileName, null);
    if (!f) return;
    ai.lastSaved = { path: f.path, name: f.name, what: 'SVG' };
    report(`Exported ${f.path}`);
  } catch (e) { window.alert(`Could not export.\n\n${errText(e)}`); }
}

export async function exportRaster(format: 'png' | 'jpeg'): Promise<void> {
  const doc = useDocStore();
  const s = ai.export;
  try {
    const f = await studio.exportRaster({
      svg: doc.serialize(),
      format,
      width: format === 'png' ? s.pngWidth : s.jpegWidth,
      background: format === 'png' ? (s.pngTransparent ? null : s.pngBackground) : s.jpegBackground,
      suggestedName: doc.fileName,
    });
    if (!f) return;
    ai.lastSaved = { path: f.path, name: f.name, what: format === 'png' ? 'PNG' : 'JPEG' };
    report(`Exported ${f.path}`);
  } catch (e) { window.alert(`Could not export.\n\n${errText(e)}`); }
}

export function openAddToPebble(): void {
  ai.addDialog = { open: true, svg: null, target: null };
}
