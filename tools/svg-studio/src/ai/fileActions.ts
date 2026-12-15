/**
 * fileActions.ts — New tab / Open (.svg or project) / Save project / Export, shared by
 * the header, the native menu commands and the Export panel. The main process
 * sanitises every SVG (also the drawing inside a project file).
 */
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import { ai, errText } from './aiState';
import type { DocState } from '@studio/stores/doc';
import { activate, activeIsPristine, activeSnapshot, activeTab, chatOf, newTab, replaceActive, stateOf, tabs } from '@studio/stores/tabs';

function report(msg: string): void { useDocStore().setStatus(msg); }

/** New tab (each tab has its own drawing and its own AI chat). */
export function newDocument(): void {
  newTab();
  report('New tab.');
}

/** Open an .svg or a project (.svgstudio) — in the current tab if it is untouched, else in a new tab. */
export async function openDocument(): Promise<void> {
  const doc = useDocStore();
  try {
    const f = await studio.openFile();
    if (!f) return;
    if (f.kind === 'project') {
      const already = tabs.list.find((t) => t.projectPath === f.path);
      if (already) { activate(already.id); report(`${f.name} is already open.`); return; }
      const init = { state: stateOf(f.tab), chat: chatOf(f.tab), projectPath: f.path };
      if (activeIsPristine()) replaceActive(init); else newTab(init);
      report(f.note ? `Opened ${f.name}. ${f.note}` : `Opened ${f.name}.`);
      return;
    }
    const state: DocState = { xml: f.svg, fileName: f.name, filePath: f.path, dirty: false, history: null, view: null, reference: null };
    if (activeIsPristine()) replaceActive({ state }); else newTab({ state });
    doc.reference = null;
    report(f.note ? `Opened ${f.name}. ${f.note}` : `Opened ${f.name}.`);
  } catch (e) { window.alert(`Could not open the file.\n\n${errText(e)}`); }
}

/** Save the live tab as a project (.svgstudio): the drawing, its AI chat and the chat's images. */
export async function saveDocument(as = false): Promise<boolean> {
  const doc = useDocStore();
  try {
    const t = activeTab();
    const snap = activeSnapshot(0);
    const f = await studio.saveProject(snap, t?.projectPath?.split(/[\\/]/).pop() || doc.fileName, as ? null : t?.projectPath ?? null);
    if (!f) return false;
    // The tab that was saved (the user may have switched tabs while a big project was written).
    if (t) {
      t.projectPath = f.path;
      if (t.id === tabs.active) doc.dirty = false;
      else { t.dirty = false; if (t.state) t.state.dirty = false; }
    }
    ai.lastSaved = { path: f.path, name: f.name, what: 'project' };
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
