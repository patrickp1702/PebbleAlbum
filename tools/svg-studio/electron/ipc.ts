/**
 * ipc.ts — registers every handler of the StudioApi contract (shared/ipc.ts CH).
 * Errors thrown here reach the renderer as rejected promises (messages are scrubbed of
 * secrets by the AI layer; file paths are the user's own).
 */
import { app, ipcMain, shell } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { CH, type StudioSession, type TabSnapshot, type AddToPebbleRequest, type ExportRasterRequest, type GenerateArtRequest, type PebbleTarget, type TraceRequest } from '../shared/ipc';
import { generate, providerInfo, sampleImage, scrub, sendStatus, sourcePathOf } from './ai';
import { exportRaster, libraryDelete, libraryList, librarySave, openSvg, saveSvg } from './files';
import { addToPebble, listPebble, pebbleLibraryRoot } from './pebble';
import { uploadImage, uploadImageData } from './upload';
import { isInside, isKnownPath } from './paths';
import { sanitizeSvg } from './sanitize';
import { openFile, saveProject, sessionLoad, sessionSave, sessionSaveSync, sourcePreview } from './session';
import { setDocState } from './state';
import { traceImage } from './vectorize/service';

/** Wrap a handler so its error message is scrubbed and readable (no "Error invoking remote method" noise). */
function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => Promise<R> | R): void {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return await fn(...(args as A)); } catch (e) { throw new Error(scrub(e)); }
  });
}

export function registerStudioIpc(): void {
  handle(CH.providerInfo, () => providerInfo());
  handle(CH.generate, (req: GenerateArtRequest) => generate(req));
  handle(CH.uploadImage, () => uploadImage());
  handle(CH.uploadImageData, (name: string, data: Uint8Array) => uploadImageData(name, data));
  handle(CH.sampleImage, (which: 'line' | 'color') => sampleImage(which));
  handle(CH.trace, async (req: TraceRequest) => {
    const sourcePath = sourcePathOf(req.sourceId);
    if (!existsSync(sourcePath)) throw new Error('The source image is gone (generate or import it again).');
    return traceImage({ sourcePath, kind: req.kind, options: req.options }, (m) => sendStatus(m));
  });
  handle(CH.sanitize, (svg: string) => sanitizeSvg(svg));
  handle(CH.openSvg, () => openSvg());
  handle(CH.openFile, () => openFile());
  handle(CH.saveProject, (tab: TabSnapshot, name: string, p?: string | null) => saveProject(tab, name, p));
  handle(CH.sourcePreview, (id: string) => sourcePreview(id));
  handle(CH.sessionLoad, () => sessionLoad());
  handle(CH.sessionSave, (s: StudioSession) => sessionSave(s));
  ipcMain.on(CH.sessionSaveSync, (e, s: StudioSession) => {
    try { sessionSaveSync(s); e.returnValue = true; } catch (err) { console.error('[svg-studio] session save failed:', scrub(err)); e.returnValue = false; }
  });
  handle(CH.saveSvg, (svg: string, name: string, p?: string | null) => saveSvg(svg, name, p));
  handle(CH.exportRaster, (req: ExportRasterRequest) => exportRaster(req));
  handle(CH.addToPebble, (req: AddToPebbleRequest) => addToPebble(req));
  handle(CH.listPebble, (target: PebbleTarget) => listPebble(target));
  handle(CH.revealPath, (p: string) => {
    // Only the library, the tool's own folder, or files this session opened/saved.
    if (typeof p !== 'string' || !path.isAbsolute(p)) return;
    if (isInside(p, pebbleLibraryRoot()) || isInside(p, app.getPath('userData')) || isKnownPath(p)) shell.showItemInFolder(p);
  });
  handle(CH.libraryList, () => libraryList());
  handle(CH.librarySave, (name: string, svg: string) => librarySave(name, svg));
  handle(CH.libraryDelete, (id: string) => libraryDelete(id));
  ipcMain.on(CH.setDirty, (_e, dirty: boolean, title: string) => setDocState(!!dirty, String(title || '')));
}
