/**
 * main.ts — Electron main process entry. Creates the BrowserWindow, wires up
 * all IPC handlers, and manages app lifecycle. Renderer security is locked down:
 * context isolation on, node integration off, and a strict preload bridge.
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerFolderIpc } from './ipc/folder.ipc';
import { registerImageIpc } from './ipc/image.ipc';
import { registerThumbnailIpc } from './ipc/thumbnail.ipc';
import { registerProjectIpc, pebbleRoot } from './ipc/project.ipc';
import { registerExportIpc } from './ipc/export.ipc';
import { registerAiIpc } from './ipc/ai.ipc';
import { registerAnalyzeIpc } from './ipc/analyze.ipc';
import { registerFilesIpc } from './ipc/files.ipc';
import { registerCutoutIpc } from './ipc/cutout.ipc';
import { registerOverlaysIpc } from './ipc/overlays.ipc';
import { registerMusicIpc } from './ipc/music.ipc';
import { registerYouTubeAudioIpc } from './ipc/youtubeAudio.ipc';
import { registerFolderDupIpc } from './ipc/folderdup.ipc';
import { registerEnhanceIpc } from './ipc/enhance.ipc';
import { registerEnhanceJobIpc } from './ipc/enhanceJobs';
import { registerPromptsIpc } from './ipc/prompts.ipc';
import { registerBlendIpc } from './ipc/blend.ipc';
import { registerSvgStudioIpc } from './ipc/svgStudio.ipc';
import { registerAgentIpc } from './ipc/agent.ipc';
import { registerVideoIpc, registerMediaScheme } from './ipc/video.ipc';

const __dirnameLocal = path.dirname(fileURLToPath(import.meta.url));
// Video pages: <video> streams album videos through pebble-media:// (Range requests
// for seeking). A privileged scheme must be declared before the app is ready.
registerMediaScheme();
let mainWindow: BrowserWindow | null = null;

// Dev/test only: PEBBLE_DEBUG_PORT=9223 exposes the Chrome DevTools protocol so
// automated tests (Playwright over CDP) can drive the app. Never set in prod.
if (process.env.PEBBLE_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.PEBBLE_DEBUG_PORT);
}

// Slideshow music + video export use WebAudio; without this Chromium can keep
// the AudioContext suspended (autoplay policy), which silences playback and
// stalls MediaRecorder while it waits for audio frames.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Keep the render loop + timers running at full speed when the window is not
// focused / is occluded. Without this, Chromium throttles requestAnimationFrame
// and clamps timers for background windows — which froze the slideshow VIDEO
// EXPORT (captureStream repeated the last frame and the ~28s show stretched to
// minutes) the moment the user switched away. These switches + the per-window
// backgroundThrottling:false make export (and preview playback) focus-independent.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const webPreferences = () => ({
  preload: path.join(__dirnameLocal, '../preload/index.cjs'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: false,
  // Don't pause/slow rAF + timers when the window is backgrounded — the video
  // export records the live canvas in real time and must not freeze on blur.
  backgroundThrottling: false,
});

/** Load the renderer (optionally at a hash route) — electron-vite injects ELECTRON_RENDERER_URL in dev. */
function loadRenderer(win: BrowserWindow, hash = ''): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) win.loadURL(hash ? `${devUrl}#${hash}` : devUrl);
  else win.loadFile(path.join(__dirnameLocal, '../renderer/index.html'), hash ? { hash } : undefined);
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: '#1A1A2E',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    show: false,
    webPreferences: webPreferences(),
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  loadRenderer(mainWindow);
}

// ── Blend Studio: the AI-version + original-faces editor in its OWN window ─────────
// Opened from AI Enhance and from the album's photo version bar (same module, Pixart's
// AI mode, route /pixart?…&detached=1). One window per (folder, photo, AI version):
// asking again focuses it. A save there is broadcast so the album / AI Enhance refresh.
interface BlendWindowRequest { folder: string; source: string; base?: string | null; album?: string }
const blendWindows = new Map<string, BrowserWindow>();
function openBlendWindow(req: BlendWindowRequest): { reused: boolean } {
  if (!req?.folder || !req?.source) throw new Error('folder and source are required.');
  const key = `${req.folder}|${req.source}|${req.base ?? ''}`;
  const open = blendWindows.get(key);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.focus();
    return { reused: true };
  }
  const win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#1A1A2E',
    title: `Blend Studio — ${req.source.split('/').pop()}`,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    show: false,
    webPreferences: webPreferences(),
  });
  blendWindows.set(key, win);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { if (blendWindows.get(key) === win) blendWindows.delete(key); });
  // The page sets onbeforeunload while it has unsaved edits → ask before closing.
  win.webContents.on('will-prevent-unload', (e) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['Close without saving', 'Keep editing'], defaultId: 1, cancelId: 1,
      message: 'Close Blend Studio without saving?', detail: 'Your blend has not been saved to ai-edited yet.',
    });
    if (choice === 0) e.preventDefault(); // preventDefault here = ignore the unload guard and close
  });
  const q = new URLSearchParams({ folder: req.folder, source: req.source, detached: '1' });
  if (req.base) q.set('base', req.base);
  if (req.album) q.set('album', req.album);
  loadRenderer(win, `/pixart?${q.toString()}`);
  return { reused: false };
}

/** App-level IPC handlers (version, shell helpers, paths, updates). */
function registerAppIpc(): void {
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('app:openExternal', (_e, url: string) => shell.openExternal(url));
  ipcMain.handle('app:reveal', (_e, p: string) => shell.showItemInFolder(p));
  // Open a folder (or file) in the OS file manager and bring it to the front.
  // shell.openPath uses `open`/`explorer`, which activates Finder/Explorer —
  // unlike showItemInFolder, which only selects in the parent and often stays
  // behind the app window. Returns '' on success or an error string.
  ipcMain.handle('app:openPath', (_e, p: string) => shell.openPath(p));
  ipcMain.handle('app:home', () => app.getPath('home'));
  ipcMain.handle('app:pebbleFolder', () => pebbleRoot());
  ipcMain.handle('app:checkUpdates', () => null); // hook for an updater later
  ipcMain.handle('blend:openWindow', (_e, req: BlendWindowRequest) => openBlendWindow(req));
  // A Blend Studio save → tell every OTHER window (album / AI Enhance refresh their versions).
  ipcMain.handle('blend:saved', (e, info: unknown) => {
    for (const w of BrowserWindow.getAllWindows()) if (w.webContents !== e.sender && !w.isDestroyed()) w.webContents.send('blend:saved', info);
  });
  ipcMain.handle('blend:focusMain', () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus(); else createWindow(); });
}

app.whenReady().then(() => {
  registerFolderIpc();
  registerImageIpc();
  registerThumbnailIpc();
  registerProjectIpc();
  registerExportIpc();
  registerAppIpc();
  registerAiIpc();
  registerAnalyzeIpc();
  registerFilesIpc();
  registerCutoutIpc();
  registerOverlaysIpc();
  registerMusicIpc();
  registerYouTubeAudioIpc();
  registerFolderDupIpc();
  registerEnhanceIpc();
  registerEnhanceJobIpc();
  registerPromptsIpc();
  registerBlendIpc();
  registerSvgStudioIpc();
  registerAgentIpc();
  registerVideoIpc(); // video pages (add-on): pick / convert / stream
  createWindow();

  app.on('activate', () => {
    // A Blend Studio window alone doesn't count — the dock click brings the main window back.
    if (!mainWindow) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
