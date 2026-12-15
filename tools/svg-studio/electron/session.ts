/**
 * session.ts — open tabs that survive a restart, and project files.
 * -----------------------------------------------------------------------------
 * Session: <userData>/svg-studio/session.json holds every open tab (drawing,
 * history, view, reference layer, its own AI chat). The renderer saves it
 * (debounced, and synchronously while the window closes); it is restored on start.
 *
 * Project (.svgstudio): one tab saved to a file of the user's choice — the
 * drawing, its chat and the chat's source images (embedded as PNG), so it can be
 * closed and reopened any time, also on another machine. A project read from
 * disk is untrusted: the drawing is sanitised, history is not taken over, the
 * chat is reduced to plain fields, and images are re-encoded.
 */
import { app, dialog, type BrowserWindow } from 'electron';
import { promises as fs, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { ArtKind, ArtStyle, OpenedFile, SavedFile, StudioSession, TabSnapshot } from '../shared/ipc';
import { ID_RE, preview, sourcePathOf, studioDir } from './ai';
import { openSvgFile } from './files';
import { sanitizeSvg } from './sanitize';
import { mainWindow } from './state';
import { isKnownPath, rememberPath } from './paths';

const MAX_PROJECT_BYTES = 200 * 1024 * 1024;
const PROJECT_FORMAT = 'svg-studio-project';
const KINDS: ArtKind[] = ['sticker', 'corner', 'frame', 'sketch', 'icon'];
const STYLES: ArtStyle[] = ['gold', 'line', 'filled', 'flat'];

function sessionFile(): string { return studioDir('session.json'); }

// ── Session ──────────────────────────────────────────────────────────────────

export async function sessionLoad(): Promise<StudioSession | null> {
  const file = sessionFile();
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); } catch { return null; } // first start
  try {
    const s = JSON.parse(text) as StudioSession;
    if (!s || s.version !== 1 || !Array.isArray(s.tabs)) throw new Error('unknown format');
    // Project files these tabs were saved as may be saved over again without a dialog.
    for (const t of s.tabs) if (typeof t?.projectPath === 'string' && path.isAbsolute(t.projectPath) && /\.svgstudio$/i.test(t.projectPath)) rememberPath(t.projectPath);
    return s;
  } catch {
    // Never overwrite an unreadable session: keep it aside and say so.
    const aside = studioDir(`session.bad-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    try { await fs.rename(file, aside); } catch { /* ignore */ }
    return { version: 1, active: null, tabs: [], note: `The last session could not be read; it was kept as ${path.basename(aside)} in the SVG Studio data folder.` };
  }
}

function sessionJson(s: StudioSession): string {
  if (!s || s.version !== 1 || !Array.isArray(s.tabs)) throw new Error('Bad session.');
  const json = JSON.stringify(s);
  if (json.length > MAX_PROJECT_BYTES) throw new Error('The session is too large to save.');
  return json;
}

/**
 * Saves are numbered as they arrive; an older one that finishes late is dropped, and the
 * final rename is synchronous so a close-time save can never be overtaken by an earlier one.
 */
let seq = 0;
let committed = 0;

export async function sessionSave(s: StudioSession): Promise<void> {
  const my = ++seq;
  const json = sessionJson(s);
  const file = sessionFile();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${my}.tmp`;
  await fs.writeFile(tmp, json, 'utf8');
  if (my < committed) { await fs.rm(tmp, { force: true }); return; }
  committed = my;
  renameSync(tmp, file);
}

export function sessionSaveSync(s: StudioSession): void {
  const my = ++seq;
  const json = sessionJson(s);
  const file = sessionFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${my}.tmp`;
  writeFileSync(tmp, json, 'utf8');
  committed = my;
  renameSync(tmp, file);
}

// ── Source previews ──────────────────────────────────────────────────────────

export async function sourcePreview(id: string): Promise<string | null> {
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  try { return await preview(await fs.readFile(sourcePathOf(id))); } catch { return null; }
}

// ── Projects ─────────────────────────────────────────────────────────────────

/** Source-image ids a chat refers to. */
function sourceIds(entries: unknown[]): string[] {
  const ids = new Set<string>();
  for (const e of entries) {
    const id = (e as { source?: { id?: unknown } })?.source?.id;
    if (typeof id === 'string' && ID_RE.test(id)) ids.add(id);
  }
  return [...ids];
}

const str = (v: unknown, max = 4000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** Plain, bounded copy of one chat entry (untrusted input). */
function cleanEntry(e: unknown): Record<string, unknown> | null {
  const o = e as Record<string, unknown>;
  if (!o || typeof o !== 'object') return null;
  const kind = KINDS.includes(o.kind as ArtKind) ? o.kind : 'sticker';
  const style = STYLES.includes(o.style as ArtStyle) ? o.style : 'line';
  if (o.role === 'user') return { id: num(o.id), role: 'user', text: str(o.text), kind, style, mock: !!o.mock };
  if (o.role !== 'result') return null;
  const s = o.source as Record<string, unknown> | null;
  const source = s && typeof s === 'object' && typeof s.id === 'string' && ID_RE.test(s.id)
    ? { id: s.id, path: sourcePathOf(s.id), dataUrl: '', width: num(s.width), height: num(s.height), model: str(s.model, 200), prompt: str(s.prompt), note: str(s.note, 1000),
      kind: KINDS.includes(s.kind as ArtKind) ? s.kind : undefined, style: STYLES.includes(s.style as ArtStyle) ? s.style : undefined }
    : null;
  const options = o.options && typeof o.options === 'object' ? JSON.parse(JSON.stringify(o.options)) : undefined;
  return { id: num(o.id), role: 'result', pending: false, kind, style, prompt: str(o.prompt), source, error: o.error == null ? null : str(o.error, 2000), ...(options ? { options } : {}) };
}

const DATA_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

/** Validate a tab read from a project file; the drawing is sanitised. */
function cleanProjectTab(t: unknown, file: string): TabSnapshot {
  const o = t as Record<string, unknown>;
  if (!o || typeof o !== 'object' || typeof o.xml !== 'string') throw new Error('This project file has no drawing.');
  const chat = (o.chat ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(chat.entries) ? chat.entries.map(cleanEntry).filter((e): e is Record<string, unknown> => !!e) : [];
  const ref = o.reference as Record<string, unknown> | null;
  const reference = ref && typeof ref === 'object' && typeof ref.dataUrl === 'string' && DATA_IMAGE.test(ref.dataUrl)
    ? { dataUrl: ref.dataUrl, x: num(ref.x), y: num(ref.y), width: num(ref.width, 100), height: num(ref.height, 100), visible: !!ref.visible, opacity: Math.min(1, Math.max(0, num(ref.opacity, 0.5))) }
    : null;
  const v = o.view as Record<string, unknown> | null;
  const chatId = typeof chat.chatId === 'string' && /^[\w.:-]{1,200}$/.test(chat.chatId) ? chat.chatId : null;
  return {
    id: '',
    xml: sanitizeSvg(o.xml),
    fileName: `${path.basename(file).replace(/\.svgstudio$/i, '')}.svg`,
    filePath: null,
    projectPath: file,
    dirty: false,
    history: null,
    view: v && typeof v === 'object' ? { zoom: Math.min(64, Math.max(0.01, num(v.zoom, 1))), panX: num(v.panX), panY: num(v.panY) } : null,
    reference,
    chat: { entries, chatId, lastKind: KINDS.includes(chat.lastKind as ArtKind) ? chat.lastKind as ArtKind : 'sticker', lastPrompt: str(chat.lastPrompt, 400) },
  };
}

/**
 * QA only (never set in normal use): STUDIO_QA_OPEN_FILE answers the Open dialog and
 * STUDIO_QA_SAVE_DIR the Save dialog (file = that folder + the suggested name), so the
 * scripted end-to-end test can drive Open / Save without clicking native dialogs.
 */
const QA = !app.isPackaged && !!process.env.STUDIO_DEBUG_PORT;
const QA_OPEN = QA ? process.env.STUDIO_QA_OPEN_FILE || '' : '';
const QA_SAVE = QA ? process.env.STUDIO_QA_SAVE_DIR || '' : '';

async function openDialogFor(): Promise<string | null> {
  if (QA_OPEN) return QA_OPEN;
  const w: BrowserWindow | null = mainWindow();
  const opts = {
    title: 'Open', properties: ['openFile'] as Array<'openFile'>,
    filters: [{ name: 'SVG or SVG Studio project', extensions: ['svg', 'svgstudio'] }, { name: 'SVG', extensions: ['svg'] }, { name: 'SVG Studio project', extensions: ['svgstudio'] }],
  };
  const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

export async function openFile(): Promise<OpenedFile | null> {
  const file = await openDialogFor();
  if (!file) return null;
  if (/\.svg$/i.test(file)) return { kind: 'svg', ...(await openSvgFile(file)) };
  if (!/\.svgstudio$/i.test(file)) throw new Error('Choose an .svg or .svgstudio file.');
  rememberPath(file);
  const st = await fs.stat(file);
  if (st.size > MAX_PROJECT_BYTES) throw new Error('That project is larger than 200 MB.');
  let data: Record<string, unknown>;
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw new Error('That file is not an SVG Studio project.'); }
  if (data?.format !== PROJECT_FORMAT) throw new Error('That file is not an SVG Studio project.');
  const tab = cleanProjectTab(data.tab, file);
  // Put the embedded source images back into the work folder (re-encoded; existing ones are kept).
  let missing = 0;
  const sources = (data.sources ?? {}) as Record<string, unknown>;
  for (const id of sourceIds(tab.chat.entries)) {
    const dest = sourcePathOf(id);
    try { await fs.access(dest); continue; } catch { /* not there yet */ }
    const b64 = sources[id];
    if (typeof b64 !== 'string') { missing++; continue; }
    try {
      // eslint-disable-next-line no-await-in-loop
      const png = await sharp(Buffer.from(b64, 'base64'), { limitInputPixels: 64e6 }).png().toBuffer();
      // eslint-disable-next-line no-await-in-loop
      await fs.mkdir(path.dirname(dest), { recursive: true });
      // eslint-disable-next-line no-await-in-loop
      await fs.writeFile(dest, png);
    } catch { missing++; }
  }
  return { kind: 'project', path: file, name: path.basename(file), tab, ...(missing ? { note: `${missing} chat image${missing === 1 ? ' is' : 's are'} missing from the project.` } : {}) };
}

export async function saveProject(tab: TabSnapshot, suggestedName: string, target?: string | null): Promise<SavedFile | null> {
  if (!tab || typeof tab.xml !== 'string') throw new Error('Nothing to save.');
  let file = typeof target === 'string' && path.isAbsolute(target) && /\.svgstudio$/i.test(target) && isKnownPath(target) ? path.resolve(target) : null;
  if (!file) {
    const base = path.basename(String(suggestedName || 'Untitled')).replace(/\.(svg|svgstudio)$/i, '') || 'Untitled';
    const w: BrowserWindow | null = mainWindow();
    const opts = { title: 'Save project', defaultPath: `${base}.svgstudio`, filters: [{ name: 'SVG Studio project', extensions: ['svgstudio'] }] };
    const r = QA_SAVE ? { canceled: false, filePath: path.join(QA_SAVE, `${base}.svgstudio`) } : w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    file = /\.svgstudio$/i.test(r.filePath) ? r.filePath : `${r.filePath}.svgstudio`;
  }
  const entries = Array.isArray(tab.chat?.entries) ? tab.chat.entries : [];
  const sources: Record<string, string> = {};
  for (const id of sourceIds(entries)) {
    // eslint-disable-next-line no-await-in-loop
    try { sources[id] = (await fs.readFile(sourcePathOf(id))).toString('base64'); } catch { /* gone */ }
  }
  const out = {
    format: PROJECT_FORMAT,
    version: 1,
    savedAt: new Date().toISOString(),
    tab: { ...tab, id: '', xml: sanitizeSvg(tab.xml), history: null, filePath: null, projectPath: null, dirty: false },
    sources,
  };
  const json = JSON.stringify(out);
  if (json.length > MAX_PROJECT_BYTES) throw new Error('The project is too large to save (over 200 MB).');
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, json, 'utf8');
  await fs.rename(tmp, file);
  rememberPath(file);
  return { path: file, name: path.basename(file) };
}
