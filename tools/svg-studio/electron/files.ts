/**
 * files.ts — open / save SVG, raster export, and the tool's own symbol library
 * (<userData>/svg-studio/library/<id>.svg + index.json). Everything is sanitised.
 */
import { dialog, type BrowserWindow, type OpenDialogOptions, type SaveDialogOptions } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ExportRasterRequest, LibraryItem, OpenedSvg, SavedFile } from '../shared/ipc';
import { sanitizeSvg } from './sanitize';
import { intrinsicSize, renderToWidth } from './svgRender';
import { mainWindow } from './state';
import { studioDir } from './ai';
import { isKnownPath, rememberPath } from './paths';

const MAX_SVG_BYTES = 50 * 1024 * 1024;

async function openDialog(opts: OpenDialogOptions) {
  const w: BrowserWindow | null = mainWindow();
  return w ? dialog.showOpenDialog(w, opts) : dialog.showOpenDialog(opts);
}
async function saveDialog(opts: SaveDialogOptions) {
  const w: BrowserWindow | null = mainWindow();
  return w ? dialog.showSaveDialog(w, opts) : dialog.showSaveDialog(opts);
}

function withExt(name: string, ext: string): string {
  const base = path.basename(String(name || 'Untitled')).replace(/\.(svg|png|jpe?g)$/i, '') || 'Untitled';
  return `${base}.${ext}`;
}

export async function openSvg(): Promise<OpenedSvg | null> {
  const r = await openDialog({ title: 'Open SVG', properties: ['openFile'], filters: [{ name: 'SVG', extensions: ['svg'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return openSvgFile(r.filePaths[0]);
}

/** Read + sanitise an .svg the user picked in a dialog. */
export async function openSvgFile(file: string): Promise<OpenedSvg> {
  rememberPath(file);
  const st = await fs.stat(file);
  if (st.size > MAX_SVG_BYTES) throw new Error('That SVG is larger than 50 MB.');
  const raw = await fs.readFile(file, 'utf8');
  return { path: file, ...svgFromText(raw, path.basename(file)) };
}

/** Sanitise SVG text and say what the safety pass removed that the user may notice. */
export function svgFromText(raw: string, name: string): { name: string; svg: string; note?: string } {
  const svg = sanitizeSvg(raw);
  const images = (t: string) => (t.match(/<(\w+:)?image\b[^>]*\bhref\s*=/gi) || []).length;
  const external = (t: string) => (t.match(/\bhref\s*=\s*["']\s*(?!#)[^"']/gi) || []).length;
  const lost = images(raw) - images(svg);
  const lostLinks = external(raw) - external(svg) - Math.max(0, lost);
  const parts = [
    lost > 0 ? `${lost} embedded image${lost === 1 ? '' : 's'} removed (only PNG/JPEG/GIF/WebP data images are kept)` : '',
    lostLinks > 0 ? `${lostLinks} external link${lostLinks === 1 ? '' : 's'} removed` : '',
  ].filter(Boolean);
  return { name, svg, ...(parts.length ? { note: `Safety pass: ${parts.join('; ')}.` } : {}) };
}

export async function saveSvg(svg: string, suggestedName: string, target?: string | null): Promise<SavedFile | null> {
  const clean = sanitizeSvg(svg, { pretty: true });
  // Overwrite only a path this process got from a dialog earlier (absolute, .svg); anything
  // else — a renderer-made path, a .pebble, a relative path — goes through the Save dialog.
  let file = typeof target === 'string' && path.isAbsolute(target) && /\.svg$/i.test(target) && isKnownPath(target) ? path.resolve(target) : null;
  if (!file) {
    const r = await saveDialog({ title: 'Save SVG', defaultPath: withExt(suggestedName, 'svg'), filters: [{ name: 'SVG', extensions: ['svg'] }] });
    if (r.canceled || !r.filePath) return null;
    file = r.filePath.toLowerCase().endsWith('.svg') ? r.filePath : `${r.filePath}.svg`;
  }
  if (!/\.svg$/i.test(file)) throw new Error('SVG Studio only writes .svg files here.');
  await fs.writeFile(file, clean.endsWith('\n') ? clean : `${clean}\n`, 'utf8');
  rememberPath(file);
  return { path: file, name: path.basename(file) };
}

export async function exportRaster(req: ExportRasterRequest): Promise<SavedFile | null> {
  const clean = sanitizeSvg(req.svg);
  const fmt = req.format === 'jpeg' ? 'jpeg' : 'png';
  const width = Math.max(16, Math.min(12000, Math.round(Number(req.width) || 2048)));
  const ext = fmt === 'jpeg' ? 'jpg' : 'png';
  const r = await saveDialog({
    title: fmt === 'jpeg' ? 'Export JPEG' : 'Export PNG',
    defaultPath: withExt(req.suggestedName, ext),
    filters: [fmt === 'jpeg' ? { name: 'JPEG', extensions: ['jpg', 'jpeg'] } : { name: 'PNG', extensions: ['png'] }],
  });
  if (r.canceled || !r.filePath) return null;
  const file = /\.(png|jpe?g)$/i.test(r.filePath) ? r.filePath : `${r.filePath}.${ext}`;
  const size = await intrinsicSize(clean);
  let img = renderToWidth(clean, width, size);
  const bg = typeof req.background === 'string' && /^#[0-9a-f]{3,8}$/i.test(req.background) ? req.background : null;
  if (fmt === 'jpeg') img = img.flatten({ background: bg || '#ffffff' }).jpeg({ quality: 92, mozjpeg: true });
  else img = (bg ? img.flatten({ background: bg }) : img).png({ compressionLevel: 9 });
  await img.toFile(file);
  rememberPath(file);
  return { path: file, name: path.basename(file) };
}

// ── Library ──────────────────────────────────────────────────────────────────
interface IndexEntry { id: string; name: string; savedAt: string }
const libDir = () => studioDir('library');
const indexFile = () => path.join(libDir(), 'index.json');
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i;

async function readIndex(): Promise<IndexEntry[]> {
  try {
    const j = JSON.parse(await fs.readFile(indexFile(), 'utf8'));
    return Array.isArray(j?.items) ? j.items.filter((e: IndexEntry) => e && ID_RE.test(e.id)) : [];
  } catch { return []; }
}
async function writeIndex(items: IndexEntry[]): Promise<void> {
  await fs.mkdir(libDir(), { recursive: true });
  const tmp = `${indexFile()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ items }, null, 2));
  await fs.rename(tmp, indexFile());
}

export async function libraryList(): Promise<LibraryItem[]> {
  const items = await readIndex();
  const out: LibraryItem[] = [];
  for (const e of items) {
    try {
      // eslint-disable-next-line no-await-in-loop
      out.push({ ...e, svg: await fs.readFile(path.join(libDir(), `${e.id}.svg`), 'utf8') });
    } catch { /* missing file: skip */ }
  }
  return out;
}

export async function librarySave(name: string, svg: string): Promise<LibraryItem> {
  const clean = sanitizeSvg(svg);
  const items = await readIndex();
  const id = `sym-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const entry: IndexEntry = { id, name: String(name || 'Symbol').trim().slice(0, 80) || 'Symbol', savedAt: new Date().toISOString() };
  await fs.mkdir(libDir(), { recursive: true });
  await fs.writeFile(path.join(libDir(), `${id}.svg`), clean, 'utf8');
  items.unshift(entry);
  await writeIndex(items);
  return { ...entry, svg: clean };
}

export async function libraryDelete(id: string): Promise<void> {
  if (!ID_RE.test(id)) throw new Error('Bad library id.');
  const items = (await readIndex()).filter((e) => e.id !== id);
  await writeIndex(items);
  await fs.rm(path.join(libDir(), `${id}.svg`), { force: true });
}
