/**
 * aiFiles.mjs — where AI Enhance results live inside a photo folder, and how they are named.
 * -----------------------------------------------------------------------------
 *   <folder>/ai-generated/<stem>__ai01.png   every generated variation (many per photo)
 *   <folder>/ai-edited/<stem>__edit01.png    what the Image Editor saves (blend, face restore…)
 *
 * <stem> = the photo's relative path without extension, with folder separators turned
 * into "_" (so `trip/IMG_1.jpg` → `trip_IMG_1`). The FOLDER is the source of truth:
 * the studio lists results by scanning these two directories, so nothing is lost if
 * the app (or the agent) stops halfway. A small sidecar `.pebble-ai.json` in each
 * directory remembers the source photo, prompt and provider per file.
 *
 * Shared by the desktop app (electron/ipc/enhanceJobs.ts) and the MCP server
 * (mcp/enhance/tools.mjs) so both write the same names.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const GEN_DIR = 'ai-generated';
export const EDIT_DIR = 'ai-edited';
export const SIDECAR = '.pebble-ai.json';
const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const NAME_RE = /^(.*)__(ai|edit)(\d+)\.(png|jpe?g|webp)$/i;

/** `trip/IMG_1.jpg` → `trip_IMG_1` (safe for a file name). */
export function stemOf(relPath) {
  const noExt = String(relPath).replace(/\.[^./\\]+$/, '');
  const s = noExt.split(/[\\/]+/).filter(Boolean).join('_').replace(/[^A-Za-z0-9._\- ]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 100);
  return s || 'photo';
}

/** Parse `<stem>__ai03.png` → { stem, kind: 'ai', n: 3 } | null. */
export function parseResultName(file) {
  const m = NAME_RE.exec(path.basename(String(file)));
  return m ? { stem: m[1], kind: m[2].toLowerCase(), n: Number(m[3]) } : null;
}

/** Is a relative path inside one of the result folders (never a source photo)? */
export function isResultPath(relPath) {
  const first = String(relPath).split(/[\\/]+/)[0];
  return first === GEN_DIR || first === EDIT_DIR || first === 'enhanced';
}

export async function readSidecar(dirAbs) {
  try { const j = JSON.parse(await fs.readFile(path.join(dirAbs, SIDECAR), 'utf-8')); return j && typeof j === 'object' && j.files ? j : { files: {} }; } catch { return { files: {} }; }
}

/** Serialised per directory so parallel writers never lose an entry. */
const locks = new Map();
export async function updateSidecar(dirAbs, fn) {
  const prev = locks.get(dirAbs) || Promise.resolve();
  const next = prev.then(async () => {
    const j = await readSidecar(dirAbs);
    fn(j.files);
    const tmp = path.join(dirAbs, `${SIDECAR}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(j, null, 1), 'utf-8');
    await fs.rename(tmp, path.join(dirAbs, SIDECAR));
  });
  locks.set(dirAbs, next.catch(() => {}));
  return next;
}

/**
 * Reserve the next free `<stem>__<kind>NN.<ext>` in `dirAbs` (creates the dir).
 * The empty file is created with `wx` so two writers can never pick the same name.
 * @returns {Promise<{abs:string, file:string, n:number}>}
 */
export async function reserveName(dirAbs, stem, kind, ext) {
  await fs.mkdir(dirAbs, { recursive: true });
  const cleanExt = String(ext || 'png').replace(/^\./, '').toLowerCase().replace('jpeg', 'jpg');
  let names = [];
  try { names = await fs.readdir(dirAbs); } catch { /* new dir */ }
  let n = 0;
  for (const f of names) { const p = parseResultName(f); if (p && p.stem === stem && p.kind === kind) n = Math.max(n, p.n); }
  for (let i = n + 1; i < n + 1000; i += 1) {
    const file = `${stem}__${kind}${String(i).padStart(2, '0')}.${cleanExt}`;
    const abs = path.join(dirAbs, file);
    try {
      // eslint-disable-next-line no-await-in-loop
      const h = await fs.open(abs, 'wx'); await h.close();
      return { abs, file, n: i };
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error(`Could not find a free file name for ${stem} in ${dirAbs}.`);
}

/**
 * Every result file of a photo folder.
 * @returns {Promise<Array<{kind:'ai'|'edit', file:string, relativePath:string, absolutePath:string, stem:string, n:number, source?:string, prompt?:string, provider?:string, from?:string, createdAt?:string, mtimeMs:number}>>}
 */
export async function listResults(folder) {
  const out = [];
  for (const [dir, kind] of [[GEN_DIR, 'ai'], [EDIT_DIR, 'edit']]) {
    const dirAbs = path.join(folder, dir);
    let names = [];
    try { names = await fs.readdir(dirAbs); } catch { continue; }
    const side = await readSidecar(dirAbs);
    for (const f of names) {
      if (!IMAGE_RE.test(f) || f.startsWith('.')) continue;
      const abs = path.join(dirAbs, f);
      let st;
      // eslint-disable-next-line no-await-in-loop
      try { st = await fs.stat(abs); } catch { continue; }
      if (!st.isFile() || st.size === 0) continue; // a reserved name still being written
      const p = parseResultName(f);
      const meta = side.files[f] || {};
      out.push({
        kind: p?.kind === 'edit' || kind === 'edit' ? 'edit' : 'ai', file: f, relativePath: `${dir}/${f}`, absolutePath: abs,
        stem: p?.stem ?? f.replace(IMAGE_RE, ''), n: p?.n ?? 0,
        source: meta.source, prompt: meta.prompt, provider: meta.provider, from: meta.from, createdAt: meta.createdAt, mtimeMs: st.mtimeMs,
      });
    }
  }
  return out.sort((a, b) => (a.stem === b.stem ? (a.kind === b.kind ? a.n - b.n : a.kind === 'ai' ? -1 : 1) : a.stem.localeCompare(b.stem)));
}
