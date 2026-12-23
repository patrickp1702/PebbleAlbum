/**
 * svgStudio.ipc.ts — opens SVG Studio (tools/svg-studio, a separate Electron app) in its
 * own window from Pebble's launcher. The studio runs as its own process; it holds a
 * single-instance lock, so a second click just focuses the window that is already open.
 * If its build is missing or older than its sources it is built first (once at a time),
 * with progress sent to the caller as 'svgStudio:status'.
 */
import { app, ipcMain } from 'electron';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface SvgStudioStatus { state: 'building' | 'opening' | 'opened' | 'error'; message?: string }

let building: Promise<void> | null = null;

function newestMtime(p: string): number {
  let st: fs.Stats;
  try { st = fs.statSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.mtimeMs;
  let m = 0;
  for (const name of fs.readdirSync(p)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    m = Math.max(m, newestMtime(path.join(p, name)));
  }
  return m;
}

function isStale(studio: string, entry: string): boolean {
  // A build that stopped half-way (main + preload written, renderer missing) must be redone:
  // otherwise the studio starts with no page and nothing appears.
  const parts = [entry, path.join(studio, 'out', 'preload', 'index.cjs'), path.join(studio, 'out', 'renderer', 'index.html')];
  if (parts.some((p) => !fs.existsSync(p))) return true;
  const built = fs.statSync(entry).mtimeMs;
  const src = ['electron', 'src', 'shared', 'index.html'].map((s) => newestMtime(path.join(studio, s)));
  // Pebble's AI provider modules are bundled into the studio too.
  src.push(newestMtime(path.join(studio, '..', '..', 'mcp', 'enhance')));
  return Math.max(...src) > built;
}

/**
 * The environment for the studio: Pebble's own, minus what belongs to Pebble's process
 * (in `npm run dev` electron-vite sets ELECTRON_RENDERER_URL to Pebble's dev server — the
 * studio would load Pebble's page) and the studio's test-only switches.
 */
function studioEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'ELECTRON_RENDERER_URL' || k === 'NODE_ENV' || k.startsWith('VITE_') || k.startsWith('STUDIO_')) delete env[k];
  }
  return env;
}

function build(root: string): Promise<void> {
  if (building) return building;
  const bin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-vite.cmd' : 'electron-vite');
  building = new Promise<void>((resolve, reject) => {
    execFile(bin, ['build', '-c', 'tools/svg-studio/electron.vite.config.ts'], { cwd: root, maxBuffer: 16 * 1024 * 1024, env: { ...studioEnv(), NODE_ENV: 'production' } },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`SVG Studio build failed: ${(stderr || stdout || err.message).toString().trim().split('\n').slice(-8).join('\n')}`));
        else resolve();
      });
  }).finally(() => { building = null; });
  return building;
}

/** The repo root: app.getAppPath() is the root under `electron .` but out/main when run as `electron out/main/index.js`. */
function findRoot(): string | null {
  let dir = app.getAppPath();
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(dir, 'tools', 'svg-studio', 'electron.vite.config.ts'))) return dir;
    dir = path.dirname(dir);
  }
  return null;
}

export function registerSvgStudioIpc(): void {
  ipcMain.handle('svgStudio:open', async (e) => {
    const say = (s: SvgStudioStatus) => { if (!e.sender.isDestroyed()) e.sender.send('svgStudio:status', s); };
    try {
      const root = findRoot();
      if (!root) throw new Error('SVG Studio is not part of this install (it runs from the project folder).');
      const studio = path.join(root, 'tools', 'svg-studio');
      const entry = path.join(studio, 'out', 'main', 'index.js');
      if (building || isStale(studio, entry)) {
        say({ state: 'building', message: 'Building SVG Studio…' });
        await build(root);
      }
      say({ state: 'opening', message: 'Opening SVG Studio…' });
      const child = spawn(process.execPath, [entry], { detached: true, stdio: 'ignore', env: studioEnv(), cwd: root });
      child.on('error', (err) => say({ state: 'error', message: `Could not start SVG Studio: ${err.message}` }));
      child.unref();
      say({ state: 'opened' });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      say({ state: 'error', message });
      return { ok: false, error: message };
    }
  });
}
