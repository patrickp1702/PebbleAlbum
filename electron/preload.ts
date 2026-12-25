/**
 * preload.ts — Secure bridge. Exposes a typed `window.pebble` API to the
 * renderer via contextBridge. The renderer has NO direct Node/fs access; every
 * privileged operation goes through an IPC channel handled in the main process.
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { PebbleApi } from '../src/types/ipc.types';

const api: PebbleApi = {
  // Folder & images
  openFolderDialog: () => ipcRenderer.invoke('folder:open'),
  listImages: (folderPath) => ipcRenderer.invoke('folder:list', folderPath),
  readImageBase64: (absolutePath) => ipcRenderer.invoke('image:readBase64', absolutePath),
  watchFolder: (folderPath) => ipcRenderer.send('folder:watch', folderPath),
  stopWatchFolder: () => ipcRenderer.send('folder:stopWatch'),
  getImageExif: (absolutePath) => ipcRenderer.invoke('image:exif', absolutePath),
  analyzeFolder: (folderPath) => ipcRenderer.invoke('analyze:folder', folderPath),
  onAnalyzeProgress: (cb) => {
    ipcRenderer.removeAllListeners('analyze:progress');
    ipcRenderer.on('analyze:progress', (_e, p) => cb(p));
  },
  moveToDuplicates: (folder, files) => ipcRenderer.invoke('files:moveToDuplicates', folder, files),
  saveImage: (dataUrl, defaultName) => ipcRenderer.invoke('image:saveDataUrl', dataUrl, defaultName),
  collageSaveTemp: (session) => ipcRenderer.invoke('collage:saveTemp', session),
  collageLoadTemp: () => ipcRenderer.invoke('collage:loadTemp'),
  collageClearTemp: () => ipcRenderer.invoke('collage:clearTemp'),
  onFolderChanged: (cb) => {
    ipcRenderer.removeAllListeners('folder:changed');
    ipcRenderer.on('folder:changed', (_e, files: string[]) => cb(files));
  },

  // Project
  saveProject: (project, savePath) => ipcRenderer.invoke('project:save', project, savePath),
  loadProject: (filePath) => ipcRenderer.invoke('project:load', filePath),
  openProjectDialog: () => ipcRenderer.invoke('project:openDialog'),
  saveProjectDialog: (project) => ipcRenderer.invoke('project:saveDialog', project),
  getRecentProjects: () => ipcRenderer.invoke('project:recents:get'),
  addRecentProject: (path, name) => ipcRenderer.invoke('project:recents:add', path, name),
  deleteRecentProject: (path) => ipcRenderer.invoke('project:recents:delete', path),
  autosave: (project) => ipcRenderer.invoke('project:autosave', project),
  listSavedProjects: () => ipcRenderer.invoke('project:list'),
  deleteProject: (path) => ipcRenderer.invoke('project:delete', path),
  setAlbumThumbnail: (path, lastOpened, dataUrl) => ipcRenderer.invoke('project:thumbSet', path, lastOpened, dataUrl),

  // Thumbnails
  generateThumbnail: (imagePath, size) => ipcRenderer.invoke('thumb:generate', imagePath, size),
  getCachePath: (projectPath) => ipcRenderer.invoke('thumb:cachePath', projectPath),
  clearThumbnailCache: (projectPath) => ipcRenderer.invoke('thumb:clear', projectPath),

  // Export
  exportBegin: (format, options) => ipcRenderer.invoke('export:begin', format, options),
  exportAddPage: (sessionId, page) => ipcRenderer.invoke('export:addPage', sessionId, page),
  exportEnd: (sessionId) => ipcRenderer.invoke('export:end', sessionId),
  exportAbort: (sessionId) => ipcRenderer.invoke('export:abort', sessionId),
  onExportProgress: (callback) => {
    ipcRenderer.removeAllListeners('export:progress');
    ipcRenderer.on('export:progress', (_e, pct: number, step: string) => callback(pct, step));
  },

  // App
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  revealInExplorer: (p) => ipcRenderer.invoke('app:reveal', p),
  openPath: (p) => ipcRenderer.invoke('app:openPath', p),
  getHomePath: () => ipcRenderer.invoke('app:home'),
  getPebbleFolderPath: () => ipcRenderer.invoke('app:pebbleFolder'),
  checkForUpdates: () => ipcRenderer.invoke('app:checkUpdates'),

  // AI / MCP
  getMcpConnectInfo: () => ipcRenderer.invoke('ai:mcpConfig'),

  // AI Enhance — image provider settings (key stays in <Pebble>/ai-provider.json)
  getAiProviderStatus: () => ipcRenderer.invoke('enhance:providerStatus'),
  getAiProviderConfig: () => ipcRenderer.invoke('enhance:providerGet'),
  saveAiProviderConfig: (cfg) => ipcRenderer.invoke('enhance:providerSave', cfg),
  testAiProvider: (cfg) => ipcRenderer.invoke('enhance:providerTest', cfg),
  clearAiProviderConfig: () => ipcRenderer.invoke('enhance:providerClear'),
  listMcpServers: () => ipcRenderer.invoke('enhance:mcpServers'),
  addMcpServer: (text, name) => ipcRenderer.invoke('enhance:mcpAdd', text, name),
  removeMcpServer: (name) => ipcRenderer.invoke('enhance:mcpRemove', name),
  refreshMcpTools: (name) => ipcRenderer.invoke('enhance:mcpRefresh', name),
  suggestMcpServer: () => ipcRenderer.invoke('enhance:mcpSuggest'),
  mcpToolPreset: (tool) => ipcRenderer.invoke('enhance:mcpPreset', tool),
  sampleAiProvider: (cfg) => ipcRenderer.invoke('enhance:providerSample', cfg),
  enhanceJobStart: (req) => ipcRenderer.invoke('enhance:jobStart', req),
  enhanceJobState: () => ipcRenderer.invoke('enhance:jobState'),
  enhanceJobControl: (action) => ipcRenderer.invoke('enhance:jobControl', action),
  enhanceJobDismiss: () => ipcRenderer.invoke('enhance:jobDismiss'),
  onEnhanceJob: (cb) => {
    const h = (_e: unknown, s: Parameters<typeof cb>[0]) => cb(s);
    ipcRenderer.on('enhance:job', h);
    return () => { ipcRenderer.removeListener('enhance:job', h); };
  },
  savedPromptsList: () => ipcRenderer.invoke('prompts:list'),
  savedPromptsSave: (name, text, overwrite) => ipcRenderer.invoke('prompts:save', name, text, overwrite),
  savedPromptsRename: (id, name, overwrite) => ipcRenderer.invoke('prompts:rename', id, name, overwrite),
  savedPromptsDelete: (id) => ipcRenderer.invoke('prompts:delete', id),
  enhanceResults: (folder) => ipcRenderer.invoke('enhance:results', folder),
  enhanceTrashResult: (folder, abs) => ipcRenderer.invoke('enhance:trashResult', folder, abs),
  enhanceSaveEdited: (folder, sourceRel, dataUrl, meta) => ipcRenderer.invoke('enhance:saveEdited', folder, sourceRel, dataUrl, meta),
  enhanceRecords: (folder, rels) => ipcRenderer.invoke('enhance:records', folder, rels),
  editorFaceLayer: (req) => ipcRenderer.invoke('editor:faceLayer', req),
  editorFaceLayers: (req) => ipcRenderer.invoke('editor:faceLayers', req),
  editorFaceRelight: (req) => ipcRenderer.invoke('editor:faceRelight', req),
  editorPickFacePhotos: (folder) => ipcRenderer.invoke('editor:pickFacePhotos', folder),
  openBlendWindow: (req) => ipcRenderer.invoke('blend:openWindow', req),
  openSvgStudio: () => ipcRenderer.invoke('svgStudio:open'),
  onSvgStudioStatus: (cb) => {
    const h = (_e: unknown, s: { state: 'building' | 'opening' | 'opened' | 'error'; message?: string }) => cb(s);
    ipcRenderer.on('svgStudio:status', h);
    return () => { ipcRenderer.removeListener('svgStudio:status', h); };
  },
  blendSaved: (info) => ipcRenderer.invoke('blend:saved', info),
  focusMainWindow: () => ipcRenderer.invoke('blend:focusMain'),
  onBlendSaved: (cb) => {
    const h = (_e: unknown, info: Parameters<typeof cb>[0]) => cb(info);
    ipcRenderer.on('blend:saved', h);
    return () => { ipcRenderer.removeListener('blend:saved', h); };
  },
  editorAiEdit: (req) => ipcRenderer.invoke('editor:aiEdit', req),
  findProjectForFolder: (folder) => ipcRenderer.invoke('enhance:findProjectForFolder', folder),

  // Cutout Studio + custom stickers
  saveCutout: (sourceFolder, baseName, dataUrl) => ipcRenderer.invoke('cutout:save', sourceFolder, baseName, dataUrl),
  saveSticker: (dataUrl, name) => ipcRenderer.invoke('stickers:save', dataUrl, name),
  saveEraseMask: (sourceFolder, imageId, dataUrl, kind) => ipcRenderer.invoke('cutout:saveMask', sourceFolder, imageId, dataUrl, kind),
  addPhotos: (sourceFolder) => ipcRenderer.invoke('folder:addPhotos', sourceFolder),
  listCustomStickers: () => ipcRenderer.invoke('stickers:list'),
  deleteCustomSticker: (p) => ipcRenderer.invoke('stickers:delete', p),
  listUserOverlays: () => ipcRenderer.invoke('overlays:listUser'),

  // Slideshow music + video export
  listMusic: () => ipcRenderer.invoke('music:list'),
  addMusic: () => ipcRenderer.invoke('music:add'),
  readMusicBase64: (p) => ipcRenderer.invoke('music:readBase64', p),
  stretchMusic: (p, speed, from, to) => ipcRenderer.invoke('music:stretch', p, speed, from, to),
  saveVideo: (data, defaultName) => ipcRenderer.invoke('video:save', data, defaultName),
  ytDlpStatus: () => ipcRenderer.invoke('youtube:status'),
  youtubeAudioDownload: (url) => ipcRenderer.invoke('youtube:download', url),
  youtubeAudioCancel: () => ipcRenderer.invoke('youtube:cancel'),
  onYoutubeAudioProgress: (cb) => {
    const h = (_e: unknown, p: Parameters<typeof cb>[0]) => cb(p);
    ipcRenderer.on('youtube:progress', h);
    return () => { ipcRenderer.removeListener('youtube:progress', h); };
  },

  // Duplicate Folder Finder
  dupScan: (roots, opts) => ipcRenderer.invoke('folderdup:scan', roots, opts),
  dupSync: () => ipcRenderer.invoke('folderdup:sync'),
  dupSetMatchBy: (matchBy) => ipcRenderer.invoke('folderdup:setMatchBy', matchBy),
  onDupProgress: (cb) => {
    ipcRenderer.removeAllListeners('folderdup:progress');
    ipcRenderer.on('folderdup:progress', (_e, p) => cb(p));
  },

  // Video pages (VideoApi — src/types/video.types.ts, electron/ipc/video.ipc.ts)
  pickVideo: (sourceFolder) => ipcRenderer.invoke('video:pick', sourceFolder),
  convertVideo: (sourceFolder, file) => ipcRenderer.invoke('video:convert', sourceFolder, file),
  videoUrl: (sourceFolder, file) => ipcRenderer.invoke('video:url', sourceFolder, file),
  readVideoPoster: (sourceFolder, poster) => ipcRenderer.invoke('video:poster', sourceFolder, poster),
  onVideoConvertProgress: (cb) => {
    const h = (_e: unknown, p: { file: string; pct: number }) => cb(p);
    ipcRenderer.on('video:convertProgress', h);
    return () => { ipcRenderer.removeListener('video:convertProgress', h); };
  },
  stabilizeVideo: (sourceFolder, file) => ipcRenderer.invoke('video:stabilize', sourceFolder, file),
  cancelStabilize: (sourceFolder, file) => ipcRenderer.invoke('video:stabilizeCancel', sourceFolder, file),
  onVideoStabilizeProgress: (cb) => {
    const h = (_e: unknown, p: { file: string; pct: number }) => cb(p);
    ipcRenderer.on('video:stabilizeProgress', h);
    return () => { ipcRenderer.removeListener('video:stabilizeProgress', h); };
  },
  videoFrame: (sourceFolder, file, atSec) => ipcRenderer.invoke('video:frame', sourceFolder, file, atSec),

  // Album agent (AgentApi — src/types/agent.types.ts, electron/ipc/agent.ipc.ts)
  agentSettingsGet: () => ipcRenderer.invoke('agent:settingsGet'),
  agentSettingsSave: (s) => ipcRenderer.invoke('agent:settingsSave', s),
  agentSettingsTest: (s) => ipcRenderer.invoke('agent:settingsTest', s),
  agentPresets: () => ipcRenderer.invoke('agent:presets'),
  agentHistory: (projectPath) => ipcRenderer.invoke('agent:history', projectPath),
  agentSend: (projectPath, text, ctx) => ipcRenderer.invoke('agent:send', projectPath, text, ctx),
  agentStop: (projectPath) => ipcRenderer.invoke('agent:stop', projectPath),
  agentNewChat: (projectPath) => ipcRenderer.invoke('agent:newChat', projectPath),
  agentClearHistory: (projectPath) => ipcRenderer.invoke('agent:clearHistory', projectPath),
  agentUndoLastRun: (projectPath) => ipcRenderer.invoke('agent:undoLastRun', projectPath),
  agentBusy: () => ipcRenderer.invoke('agent:busy'),
  onAgentEvent: (cb) => {
    const h = (_e: unknown, ev: Parameters<typeof cb>[0]) => cb(ev);
    ipcRenderer.on('agent:event', h);
    return () => { ipcRenderer.removeListener('agent:event', h); };
  },
};

contextBridge.exposeInMainWorld('pebble', api);
