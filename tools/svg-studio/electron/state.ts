/** Shared main-process state: the one editor window + its unsaved flag. */
import type { BrowserWindow } from 'electron';

let win: BrowserWindow | null = null;
let dirty = false;

export function mainWindow(): BrowserWindow | null { return win && !win.isDestroyed() ? win : null; }
export function setMainWindow(w: BrowserWindow | null): void { win = w; }
export function isDirty(): boolean { return dirty; }
export function setDocState(d: boolean, title: string): void {
  dirty = d;
  const w = mainWindow();
  if (w) {
    w.setTitle(`${d ? '• ' : ''}${title || 'Untitled'} — SVG Studio`);
    w.setDocumentEdited?.(d);
  }
}
