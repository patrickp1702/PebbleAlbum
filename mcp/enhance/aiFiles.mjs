/**
 * aiFiles.mjs — where AI Enhance results live inside a photo folder, and how they are named.
 * -----------------------------------------------------------------------------
 *   <folder>/ai-generated/<stem>__ai01.png   every generated variation (many per photo)
 *   <folder>/ai-edited/<stem>__edit01.png    what the Image Editor saves (blend, face restore…)
 *   <folder>/ai-generated/merged-<stem1>+<stem2>+…__ai01.png   AI Enhance → Merge (several photos)
 *   <folder>/ai-edited/merged-<stem1>+<stem2>+…__edit01.png    Blend Studio on a merged picture
 *
 * MERGED pictures (prefix `merged-`, every source photo in the name): in AI Enhance they
 * are versions of photo 1 like any AI result (compare, Blend Studio — with the other
 * source photos at hand for faces). The ALBUM treats them differently: each is a photo
 * of its own (Unused until placed), never shown in place of photo 1.
 *
 * <stem> = the photo's relative path without extension, with folder separators turned
 * into "_" (so `trip/IMG_1.jpg` → `trip_IMG_1`). The FOLDER is the source of truth:
 * the studio lists results by scanning these two directories, so nothing is lost if
 * the app (or the agent) stops halfway. A small sidecar `.pebble-ai.json` in each
 * directory remembers the source photo, prompt and provider per file.
 *
 * REVIEW STATE (sidecar, per file; absent = shown automatically like any studio result):
 *   state: 'candidate'   made by `enhance_photo`, not decided yet → listed, never shown by itself
 *          'accepted'    chosen with `enhance_decide` → shown until something newer appears
 *          'rejected'    listed, never shown by itself
 *   stateAlbum           the album (meta.name) the decision is for; other albums on the same
 *                        photo folder ignore it
 *   decidedAt            ISO time of the decision (candidate: when it was made)
 * The user can still pick any listed version by hand (that pins it).
 *
 * Shared by the desktop app (electron/ipc/enhanceJobs.ts) and the MCP server
 * (mcp/enhance/tools.mjs) so both write the same names.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const GEN_DIR = 'ai-generated';
export const EDIT_DIR = 'ai-edited';
/** Old builds saved merges to `ai-merged/` (scanned as ordinary photos — still are). */
export const MERGE_DIR = 'ai-merged';
/** Name prefix of a picture made from several photos (in ai-generated / ai-edited). */
export const MERGE_PREFIX = 'merged-';
export const SIDECAR = '.pebble-ai.json';
const STATES = ['candidate', 'accepted', 'rejected'];
const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const NAME_RE = /^(.*)__(ai|edit)(\d+)\.(png|jpe?g|webp)$/i;

/** `trip/IMG_1.jpg` → `trip_IMG_1` (safe for a file name). */
export function stemOf(relPath) {
  const noExt = String(relPath).replace(/\.[^./\\]+$/, '');
  const s = noExt.split(/[\\/]+/).filter(Boolean).join('_').replace(/[^A-Za-z0-9._\- ]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 100);
  return s || 'photo';
}

/** Is this file a merged picture (`merged-…`)? */
export function isMergedName(relPath) {
  return path.basename(String(relPath)).startsWith(MERGE_PREFIX);
}

/** File stem of a merge: `merged-<stem1>+<stem2>+…` (each shortened so the name stays < ~150). */
export function mergeStem(sources) {
  const stems = (sources || []).map(stemOf);
  const each = Math.max(12, Math.floor(140 / Math.max(1, stems.length)));
  return MERGE_PREFIX + stems.map((s) => s.slice(0, each).replace(/[.\s]+$/, '')).join('+');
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

/**
 * Lock file against ANOTHER process (the app and the MCP server both write the sidecar):
 * a lost update could drop a `candidate` mark and show an undecided picture in the album.
 * A lock older than 10 s was left by a killed process and is taken over.
 */
async function withFileLock(dirAbs, fn) {
  const lock = path.join(dirAbs, `${SIDECAR}.lock`);
  for (let i = 0; ; i += 1) {
    /* eslint-disable no-await-in-loop */
    try { await (await fs.open(lock, 'wx')).close(); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const st = await fs.stat(lock).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 10_000) { await fs.unlink(lock).catch(() => {}); continue; }
      if (i > 600) throw new Error(`${SIDECAR} is locked by another process.`);
      await new Promise((r) => setTimeout(r, 20));
    }
    /* eslint-enable no-await-in-loop */
  }
  try { return await fn(); } finally { await fs.unlink(lock).catch(() => {}); }
}

/** Serialised per directory (and across processes) so parallel writers never lose an entry. */
const locks = new Map();
export async function updateSidecar(dirAbs, fn) {
  const prev = locks.get(dirAbs) || Promise.resolve();
  const next = prev.then(() => withFileLock(dirAbs, async () => {
    const j = await readSidecar(dirAbs);
    fn(j.files);
    const tmp = path.join(dirAbs, `${SIDECAR}.${process.pid}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(j, null, 1), 'utf-8');
    await fs.rename(tmp, path.join(dirAbs, SIDECAR));
  }));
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
 * Every result file of a photo folder (with pixel size: sidecar, else the file header).
 * THROWS when the photo folder itself (or a result folder that exists) can't be read —
 * an offline drive must not look like "no versions" (callers would drop the user's picks).
 * @returns {Promise<Array<{kind:'ai'|'edit', file:string, relativePath:string, absolutePath:string, stem:string, n:number, source?:string, prompt?:string, provider?:string, from?:string, createdAt?:string, mtimeMs:number, width?:number, height?:number}>>}
 */
export async function listResults(folder) {
  const root = await fs.stat(folder);
  if (!root.isDirectory()) throw new Error(`Not a folder: ${folder}`);
  const out = [];
  for (const [dir, kind] of [[GEN_DIR, 'ai'], [EDIT_DIR, 'edit']]) {
    const dirAbs = path.join(folder, dir);
    let names = [];
    try { names = await fs.readdir(dirAbs); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue; throw e; }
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
      let width = Number(meta.width) || undefined; let height = Number(meta.height) || undefined;
      // eslint-disable-next-line no-await-in-loop
      if (!width || !height) ({ width, height } = await imageSize(abs));
      out.push({
        kind: p?.kind === 'edit' || kind === 'edit' ? 'edit' : 'ai', file: f, relativePath: `${dir}/${f}`, absolutePath: abs,
        stem: p?.stem ?? f.replace(IMAGE_RE, ''), n: p?.n ?? 0,
        source: meta.source, ...(Array.isArray(meta.merged) ? { merged: meta.merged.map(String) } : {}), prompt: meta.prompt, provider: meta.provider, from: meta.from, album: typeof meta.album === 'string' ? meta.album : undefined, createdAt: meta.createdAt, mtimeMs: st.mtimeMs,
        ...(STATES.includes(meta.state) ? { state: meta.state, ...(typeof meta.stateAlbum === 'string' ? { stateAlbum: meta.stateAlbum } : {}), decidedAt: meta.decidedAt } : {}),
        width, height,
      });
    }
  }
  return out.sort((a, b) => (a.stem === b.stem ? (a.kind === b.kind ? a.n - b.n : a.kind === 'ai' ? -1 : 1) : a.stem.localeCompare(b.stem)));
}

/** Oriented pixel size from the file header ({} when unreadable). */
async function imageSize(abs) {
  try {
    const sharp = (await import('sharp')).default;
    const m = await sharp(abs).metadata();
    const swap = (m.orientation || 1) >= 5;
    return { width: (swap ? m.height : m.width) || undefined, height: (swap ? m.width : m.height) || undefined };
  } catch { return {}; }
}

/**
 * Write a result file so a scan never sees it half-written: temp file, then rename
 * over the name `reserveName` reserved (the empty reserved file is skipped by scans).
 */
export async function writeResultFile(abs, buf) {
  const tmp = `${abs}.part`;
  try { await fs.writeFile(tmp, buf); await fs.rename(tmp, abs); }
  catch (e) { await fs.unlink(tmp).catch(() => {}); await fs.unlink(abs).catch(() => {}); throw e; }
}

// ── Versions shown IN PLACE of their photo (PageImage.version) ──────────────
// = src/engine/aiVersions.ts (the app). Kept in step by hand: same rules, same names.
const RESULT_AT_ANY_DEPTH = /(^|[\\/])(ai-generated|ai-edited)[\\/]/;
/** A version of ONE photo (merged pictures are album photos of their own). */
const isVersionRel = (rel) => RESULT_AT_ANY_DEPTH.test(rel) && !isMergedName(rel);
const timeOf = (f) => (f.createdAt ? Date.parse(f.createdAt) || f.mtimeMs : f.mtimeMs);
const undecided = (f) => f.state === 'candidate' || f.state === 'rejected';
const decidedTime = (f) => Date.parse(f.decidedAt || '') || timeOf(f);
/**
 * Versions an album shows AUTOMATICALLY: made for it, for no album in particular, or
 * accepted for it. Not the candidates / rejected ones. A state set for ANOTHER album
 * (`stateAlbum`) does not count here: the file is then treated as if it had none.
 */
export function autoFor(list, album) {
  return (list || [])
    .map((f) => (f.state && f.stateAlbum && f.stateAlbum !== album ? { ...f, state: undefined } : f))
    .filter((f) => !undecided(f) && (!f.album || f.album === album || f.state === 'accepted'));
}
/**
 * The version accepted last — until a newer one appears; without any, the newest edit,
 * else the newest AI version (null when none). Candidates / rejected never count.
 */
export function preferredVersion(list) {
  const ok = (list || []).filter((f) => !undecided(f));
  const accepted = ok.filter((f) => f.state === 'accepted').sort((a, b) => decidedTime(b) - decidedTime(a) || b.n - a.n)[0];
  const rest = ok.filter((f) => f.state !== 'accepted' && (!accepted || timeOf(f) > decidedTime(accepted)));
  const pick = (k) => rest.filter((f) => f.kind === k).sort((a, b) => timeOf(b) - timeOf(a) || b.n - a.n)[0];
  return pick('edit') || pick('ai') || accepted || null;
}

/** Set the review state of result files (relative paths) for one album. */
export async function setVersionStates(folder, rels, state, album) {
  if (!STATES.includes(state)) throw new Error(`Unknown version state "${state}".`);
  const at = new Date().toISOString();
  for (const dir of [GEN_DIR, EDIT_DIR]) {
    const mine = rels.filter((r) => r.split('/')[0] === dir).map((r) => path.basename(r));
    if (!mine.length) continue;
    // eslint-disable-next-line no-await-in-loop
    await updateSidecar(path.join(folder, dir), (files) => {
      for (const f of mine) files[f] = { ...(files[f] || {}), state, stateAlbum: album, decidedAt: at };
    });
  }
}

/** Every file's review state now: { 'ai-edited/x__edit01.jpg': { state?, stateAlbum?, decidedAt? } } (for undo). */
export async function readVersionStates(folder) {
  const out = {};
  for (const dir of [GEN_DIR, EDIT_DIR]) {
    const dirAbs = path.join(folder, dir);
    // Also files without a sidecar entry: they existed, so undo must not turn them into candidates.
    for (const f of await fs.readdir(dirAbs).catch(() => [])) if (IMAGE_RE.test(f)) out[`${dir}/${f}`] = {}; // eslint-disable-line no-await-in-loop
    const { files } = await readSidecar(dirAbs); // eslint-disable-line no-await-in-loop
    for (const [f, m] of Object.entries(files)) out[`${dir}/${f}`] = { state: m.state, stateAlbum: m.stateAlbum, decidedAt: m.decidedAt };
  }
  return out;
}

/**
 * Undo: put back the states of `before` for every decision made for `albums` since
 * `since` (ISO). A picture made after `before` was read goes back to 'candidate'
 * (listed, not shown). Picture files are never touched. → number of states put back.
 */
export async function restoreVersionStates(folder, before, since, albums) {
  let n = 0;
  for (const dir of [GEN_DIR, EDIT_DIR]) {
    const dirAbs = path.join(folder, dir);
    const changed = (m) => (m.state === 'accepted' || m.state === 'rejected') && albums.includes(m.stateAlbum) && Date.parse(m.decidedAt || '') >= Date.parse(since);
    const side = await readSidecar(dirAbs); // eslint-disable-line no-await-in-loop
    if (!Object.values(side.files).some(changed)) continue;
    // eslint-disable-next-line no-await-in-loop
    await updateSidecar(dirAbs, (files) => {
      for (const [f, m] of Object.entries(files)) {
        if (!changed(m)) continue;
        const old = before[`${dir}/${f}`];
        if (!old) m.state = 'candidate';
        else for (const k of ['state', 'stateAlbum', 'decidedAt']) { if (old[k] === undefined) delete m[k]; else m[k] = old[k]; }
        n += 1;
      }
    });
  }
  return n;
}
/**
 * Which photo of the album each result file belongs to: the sidecar `source`, else the
 * file-name stem. Merged pictures are left out (photos of their own).
 * → { by: Map(photo → its versions), ownerOf: Map(version path → photo) }
 */
export function versionsByPhoto(proj, results) {
  const originals = (proj?.imageRegistry || []).map((r) => r.relativePath).filter((r) => !isVersionRel(r));
  const known = new Set(originals);
  const byStem = new Map();
  for (const rel of originals) if (!byStem.has(stemOf(rel))) byStem.set(stemOf(rel), rel);
  const by = new Map(); const ownerOf = new Map();
  for (const f of results) {
    if (isMergedName(f.relativePath)) continue; // its own photo in the album
    const src = f.source && known.has(f.source) ? f.source : byStem.get(f.stem);
    if (!src) continue;
    if (!by.has(src)) by.set(src, []);
    by.get(src).push(f); ownerOf.set(f.relativePath, src);
  }
  return { by, ownerOf };
}
/**
 * Bring a project in line with the result folders (mutates; returns the number of changes):
 * placed result files become their original showing that version (pinned); unplaced
 * result records leave the registry; unpinned photos follow their preferred version.
 */
export function syncVersions(proj, results) {
  let changed = 0;
  const album = proj?.meta?.name;
  const reg = proj.imageRegistry || [];
  const { by, ownerOf } = versionsByPhoto(proj, results);
  for (const pg of (proj.pages || [])) {
    for (const pi of (pg.images || [])) {
      if (isVersionRel(pi.filename)) {
        const orig = ownerOf.get(pi.filename);
        if (orig) { pi.version = pi.filename; pi.filename = orig; pi.versionPinned = true; changed++; }
        continue;
      }
      const list = by.get(pi.filename);
      if (pi.versionPinned) {
        if (pi.version && !(list || []).some((f) => f.relativePath === pi.version)) { delete pi.version; changed++; }
        continue;
      }
      const want = preferredVersion(autoFor(list, album))?.relativePath;
      if ((pi.version ?? undefined) !== want) { if (want) pi.version = want; else delete pi.version; changed++; }
    }
  }
  const placed = new Set();
  for (const pg of (proj.pages || [])) for (const pi of (pg.images || [])) placed.add(pi.filename);
  const before = reg.length;
  proj.imageRegistry = reg.filter((r) => !isVersionRel(r.relativePath) || placed.has(r.relativePath));
  return changed + (before - proj.imageRegistry.length);
}
