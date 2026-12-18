/**
 * project.ipc.ts
 * -----------------------------------------------------------------------------
 * Load/save/autosave `.pebble` JSON files, the recent-projects list, and the
 * `.pebble.bak` crash-recovery backup. The `.pebble` file is the ground truth
 * for an entire album.
 */
import { ipcMain, dialog, app } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { PebbleProject } from '../../src/types/pebble.types';
import type { RecentProject } from '../../src/types/editor.types';
import { isAgentRunning } from '../../mcp/agent/runner';
import { rememberAlbumFolder } from './video.ipc';

/**
 * Projects live in the user's Documents folder: ~/Documents/Pebble.
 * `.pebble` files sit directly here; exports/ and the recents index are kept
 * alongside. This is a visible, predictable location (not a hidden home dir).
 */
export function pebbleRoot(): string {
  // PEBBLE_HOME (the same variable the MCP server reads) lets a test instance use a
  // scratch folder instead of the real ~/Documents/Pebble.
  const override = process.env.PEBBLE_HOME?.trim();
  return override ? path.resolve(override) : path.join(app.getPath('documents'), 'Pebble');
}
function recentsFile(): string { return path.join(pebbleRoot(), '.recent-projects.json'); }

async function ensureRoot(): Promise<void> {
  await fs.mkdir(pebbleRoot(), { recursive: true });
  await fs.mkdir(path.join(pebbleRoot(), 'exports'), { recursive: true });
}

export async function saveProject(project: PebbleProject, savePath?: string): Promise<string> {
  await ensureRoot();
  const target = savePath
    ?? path.join(pebbleRoot(), `${sanitize(project.meta.name)}.pebble`);
  const json = JSON.stringify(project, null, 2);
  await writeAtomic(target, json);
  await writeAtomic(`${target}.bak`, json); // crash-recovery copy
  return target;
}

/**
 * Write via a temp file + rename so a reader (the app, or the MCP server that
 * edits the same file) never sees a half-written, truncated project.
 */
async function writeAtomic(target: string, data: string): Promise<void> {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, data, 'utf-8');
  await fs.rename(tmp, target);
}

/**
 * Load a project. The file can be mid-write by another process (e.g. the MCP
 * agent saving an edit), which yields truncated JSON — retry briefly, then fall
 * back to the `.bak` crash-recovery copy before giving up.
 */
export async function loadProject(filePath: string): Promise<PebbleProject> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return JSON.parse(await fs.readFile(filePath, 'utf-8')) as PebbleProject;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
  try {
    return JSON.parse(await fs.readFile(`${filePath}.bak`, 'utf-8')) as PebbleProject;
  } catch {
    throw lastErr;
  }
}

function sanitize(name: string): string {
  return name.replace(/[^a-z0-9_\- ]/gi, '').trim() || 'album';
}

async function readRecents(): Promise<RecentProject[]> {
  try { return JSON.parse(await fs.readFile(recentsFile(), 'utf-8')); } catch { return []; }
}
async function writeRecents(list: RecentProject[]): Promise<void> {
  await ensureRoot();
  await fs.writeFile(recentsFile(), JSON.stringify(list, null, 2), 'utf-8');
}


/* ---------------------------------------------------------------------------
 * Album thumbnails for the Welcome screen: a small JPEG of each album's FIRST
 * page, cached in <pebbleRoot>/.thumbs and keyed by the .pebble file's mtime,
 * so an album saved again (in the app or by the MCP server) gets a fresh one.
 * The page is drawn by the renderer (it owns the page renderer); main only stores it.
 */
function thumbsDir(): string { return path.join(pebbleRoot(), '.thumbs'); }
function thumbStem(p: string): string { return createHash('sha1').update(path.resolve(p)).digest('hex').slice(0, 16); }
function thumbFile(p: string, mtimeMs: number): string {
  return path.join(thumbsDir(), `${thumbStem(p)}-${Math.floor(mtimeMs)}.jpg`);
}
/** Only .pebble files directly inside the albums folder may get a thumbnail. */
function isAlbumPath(p: unknown): p is string {
  return typeof p === 'string' && p.endsWith('.pebble')
    && path.dirname(path.resolve(p)) === path.resolve(pebbleRoot());
}
async function readThumb(p: string, mtimeMs: number): Promise<string | undefined> {
  try { return `data:image/jpeg;base64,${(await fs.readFile(thumbFile(p, mtimeMs))).toString('base64')}`; } catch { return undefined; }
}
/** Remove a project's cached thumbnails (all mtimes). */
async function dropThumbs(p: string): Promise<void> {
  const stem = `${thumbStem(p)}-`;
  let names: string[] = [];
  try { names = await fs.readdir(thumbsDir()); } catch { return; }
  await Promise.all(names.filter((n) => n.startsWith(stem)).map((n) => fs.rm(path.join(thumbsDir(), n), { force: true })));
}

/**
 * While the Album agent edits an album (electron/ipc/agent.ipc.ts), its tool server is the
 * only writer: a save / autosave / delete from the renderer would overwrite or remove its
 * edits. Only the IPC handlers are guarded (main-process callers of saveProject are not).
 */
function refuseWhileAgentRuns(target: string): void {
  if (isAgentRunning(target)) throw new Error('The AI agent is editing this album — stop it first.');
}
const saveTarget = (project: PebbleProject, savePath?: string): string =>
  savePath ?? path.join(pebbleRoot(), `${sanitize(project.meta.name)}.pebble`);

export function registerProjectIpc(): void {
  ipcMain.handle('project:save', (_e, project: PebbleProject, savePath?: string) => {
    refuseWhileAgentRuns(saveTarget(project, savePath));
    rememberAlbumFolder(project?.meta?.sourceFolder); // video pages may stream from it
    return saveProject(project, savePath);
  });
  ipcMain.handle('project:load', async (_e, filePath: string) => {
    const p = await loadProject(filePath);
    rememberAlbumFolder(p?.meta?.sourceFolder); // video pages may stream from it
    return p;
  });
  ipcMain.handle('project:autosave', (_e, project: PebbleProject) => {
    refuseWhileAgentRuns(saveTarget(project));
    rememberAlbumFolder(project?.meta?.sourceFolder);
    return saveProject(project);
  });

  ipcMain.handle('project:openDialog', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openFile'], filters: [{ name: 'PebbleAlbum', extensions: ['pebble'] }],
    });
    return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
  });

  ipcMain.handle('project:saveDialog', async (_e, project: PebbleProject) => {
    const res = await dialog.showSaveDialog({
      defaultPath: path.join(pebbleRoot(), `${sanitize(project.meta.name)}.pebble`),
      filters: [{ name: 'PebbleAlbum', extensions: ['pebble'] }],
    });
    if (res.canceled || !res.filePath) return null;
    refuseWhileAgentRuns(res.filePath);
    await saveProject(project, res.filePath);
    return res.filePath;
  });

  ipcMain.handle('project:recents:get', () => readRecents());
  ipcMain.handle('project:recents:add', async (_e, p: string, name: string) => {
    const list = (await readRecents()).filter((r) => r.path !== p);
    list.unshift({ path: p, name, lastOpened: new Date().toISOString(), imageCount: 0, pageCount: 0 });
    await writeRecents(list.slice(0, 50));
  });
  ipcMain.handle('project:recents:delete', async (_e, p: string) => {
    await writeRecents((await readRecents()).filter((r) => r.path !== p));
  });

  // List every saved .pebble project in ~/Documents/Pebble with metadata.
  ipcMain.handle('project:list', async () => {
    await ensureRoot();
    const dir = pebbleRoot();
    let files: string[] = [];
    try { files = (await fs.readdir(dir)).filter((f) => f.endsWith('.pebble')); } catch { files = []; }
    const out = [];
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        // eslint-disable-next-line no-await-in-loop
        const [stat, raw] = await Promise.all([fs.stat(full), fs.readFile(full, 'utf-8')]);
        const proj = JSON.parse(raw) as PebbleProject;
        out.push({
          path: full,
          name: proj.meta?.name ?? f.replace(/\.pebble$/, ''),
          lastOpened: stat.mtime.toISOString(),
          imageCount: proj.imageRegistry?.length ?? 0,
          pageCount: proj.pages?.length ?? 0,
          coverThumbnail: await readThumb(full, stat.mtime.getTime()),
        });
      } catch { /* skip unreadable/corrupt file */ }
    }
    out.sort((a, b) => b.lastOpened.localeCompare(a.lastOpened));
    return out;
  });

  // Store the first-page thumbnail the Welcome screen drew for an album.
  // `lastOpened` is the mtime project:list reported, so a save in between
  // never pins an old picture to the new file.
  ipcMain.handle('project:thumbSet', async (_e, p: unknown, lastOpened: unknown, dataUrl: unknown) => {
    if (!isAlbumPath(p) || typeof lastOpened !== 'string' || typeof dataUrl !== 'string') return false;
    const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    const mtimeMs = Date.parse(lastOpened);
    if (!m || !Number.isFinite(mtimeMs) || m[2].length > 20_000_000) return false;
    try {
      const jpg = await sharp(Buffer.from(m[2], 'base64'))
        .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality: 82 }).toBuffer();
      await fs.mkdir(thumbsDir(), { recursive: true });
      await dropThumbs(p);
      await fs.writeFile(thumbFile(p, mtimeMs), jpg);
      return true;
    } catch { return false; }
  });

  // Delete a saved project file (+ its .bak) and drop it from recents.
  ipcMain.handle('project:delete', async (_e, p: string) => {
    refuseWhileAgentRuns(p);
    await fs.rm(p, { force: true });
    await fs.rm(`${p}.bak`, { force: true });
    if (isAlbumPath(p)) await dropThumbs(p);
    await writeRecents((await readRecents()).filter((r) => r.path !== p));
  });
}
