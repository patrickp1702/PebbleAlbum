/**
 * SVG Studio — main process entry. A standalone tool: it never opens, reads or
 * writes Pebble album projects (.pebble). It shares Pebble's AI provider settings
 * (PEBBLE_HOME/ai-provider.json, read-only) and writes finished art into Pebble's
 * user libraries (~/PebbleAlbum/stickers | corners | frames).
 *
 * Env (tests): HOME (→ ~/PebbleAlbum), PEBBLE_HOME (→ provider settings),
 * STUDIO_USER_DATA (→ the tool's own work/library folder), STUDIO_DEBUG_PORT (CDP).
 */
import { app, BrowserWindow, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerStudioIpc } from './ipc';
import { buildMenu } from './menu';
import { setMainWindow } from './state';

const here = path.dirname(fileURLToPath(import.meta.url));

if (process.env.STUDIO_USER_DATA) app.setPath('userData', path.resolve(process.env.STUDIO_USER_DATA));
if (process.env.STUDIO_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', process.env.STUDIO_DEBUG_PORT);
app.setName('SVG Studio');

let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1480,
    height: 960,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#111113',
    title: 'SVG Studio',
    show: false,
    webPreferences: {
      preload: path.join(here, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  setMainWindow(win);
  win.once('ready-to-show', () => win?.show());
  // No "unsaved changes" prompt: every open tab is kept in the session (the renderer saves it
  // synchronously while the window unloads) and comes back on the next start.
  win.on('closed', () => { win = null; setMainWindow(null); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Never navigate the tool's window away from its own page (e.g. a dropped file).
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) win.loadURL(devUrl);
  else win.loadFile(path.join(here, '../renderer/index.html'));
}

// One SVG Studio at a time: a second launch (e.g. another click in Pebble) focuses the open window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

app.whenReady().then(() => {
  registerStudioIpc();
  buildMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});

app.on('window-all-closed', () => { app.quit(); });
