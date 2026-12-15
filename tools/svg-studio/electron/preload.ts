/**
 * preload.ts — the ONLY bridge between SVG Studio's renderer and Node.
 * Exposes `window.studio` (StudioApi, shared/ipc.ts). No Node APIs leak through.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { CH, type StudioApi, type MenuCommand } from '@shared-studio/ipc';

const api: StudioApi = {
  providerInfo: () => ipcRenderer.invoke(CH.providerInfo),
  generate: (req) => ipcRenderer.invoke(CH.generate, req),
  onStatus: (cb) => {
    const h = (_e: IpcRendererEvent, msg: string) => cb(msg);
    ipcRenderer.on(CH.status, h);
    return () => { ipcRenderer.removeListener(CH.status, h); };
  },
  uploadImage: () => ipcRenderer.invoke(CH.uploadImage),
  uploadImageData: (name, data) => ipcRenderer.invoke(CH.uploadImageData, name, data),
  sampleImage: (which) => ipcRenderer.invoke(CH.sampleImage, which),
  trace: (req) => ipcRenderer.invoke(CH.trace, req),
  sanitize: (svg) => ipcRenderer.invoke(CH.sanitize, svg),
  openSvg: () => ipcRenderer.invoke(CH.openSvg),
  openFile: () => ipcRenderer.invoke(CH.openFile),
  saveProject: (tab, suggestedName, path) => ipcRenderer.invoke(CH.saveProject, tab, suggestedName, path ?? null),
  sourcePreview: (id) => ipcRenderer.invoke(CH.sourcePreview, id),
  sessionLoad: () => ipcRenderer.invoke(CH.sessionLoad),
  sessionSave: (session) => ipcRenderer.invoke(CH.sessionSave, session),
  sessionSaveSync: (session) => { ipcRenderer.sendSync(CH.sessionSaveSync, session); },
  saveSvg: (svg, suggestedName, path) => ipcRenderer.invoke(CH.saveSvg, svg, suggestedName, path ?? null),
  exportRaster: (req) => ipcRenderer.invoke(CH.exportRaster, req),
  addToPebble: (req) => ipcRenderer.invoke(CH.addToPebble, req),
  listPebble: (target) => ipcRenderer.invoke(CH.listPebble, target),
  revealPath: (p) => ipcRenderer.invoke(CH.revealPath, p),
  libraryList: () => ipcRenderer.invoke(CH.libraryList),
  librarySave: (name, svg) => ipcRenderer.invoke(CH.librarySave, name, svg),
  libraryDelete: (id) => ipcRenderer.invoke(CH.libraryDelete, id),
  onMenu: (cb) => {
    const h = (_e: IpcRendererEvent, cmd: MenuCommand) => cb(cmd);
    ipcRenderer.on(CH.menu, h);
    return () => { ipcRenderer.removeListener(CH.menu, h); };
  },
  setDirty: (dirty, title) => ipcRenderer.send(CH.setDirty, dirty, title),
};

contextBridge.exposeInMainWorld('studio', api);
