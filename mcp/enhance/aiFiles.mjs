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
 * REVIEW STATE (sidecar, per file AND per album — several albums can share one photo folder):
 *   review: true         made by `enhance_photo`: hidden in EVERY album until that album accepts it
 *   states: { [album meta.name]: { state: 'accepted' | 'rejected', decidedAt } }
 *                        set with `enhance_decide`; counts for that album only
 * No `review` and no state for an album = shown automatically, like any studio result.
 * The user can still pick any listed version by hand (that pins it). An album renamed later
 * keeps its decisions through `meta.formerNames` (see reviewOf).
 * (The first build wrote ONE `state` / `stateAlbum` / `decidedAt` per file: still read.)
 *
 * The sidecar is never replaced by an empty one: only a MISSING file is empty. A damaged one
 * is read from its `.bak` (the same content, written right after it), and is set aside, not
 * overwritten, by the next write. Without a good copy, reading throws and nothing changes.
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
const STATES = ['accepted', 'rejected'];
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

const isSidecar = (j) => !!j && typeof j === 'object' && !!j.files && typeof j.files === 'object' && !Array.isArray(j.files);
/** → { data } | { missing } | { damaged }; any other read error throws. */
async function readJsonFile(file) {
  let text;
  try { text = await fs.readFile(file, 'utf-8'); } catch (e) { if (e.code === 'ENOENT') return { missing: true }; throw e; }
  try { const j = JSON.parse(text); if (isSidecar(j)) return { data: j }; } catch { /* damaged */ }
  return { damaged: true };
}
async function loadSidecar(dirAbs) {
  const main = await readJsonFile(path.join(dirAbs, SIDECAR));
  if (main.data) return { data: main.data, damaged: false };
  const bak = await readJsonFile(path.join(dirAbs, `${SIDECAR}.bak`));
  if (bak.data) return { data: bak.data, damaged: !!main.damaged };
  if (main.missing && bak.missing) return { data: { files: {} }, damaged: false };
  throw new Error(`The list of AI versions (${path.basename(dirAbs)}/${SIDECAR}) is damaged and there is no good copy, so the AI versions were left as they are. Repair that file, or move it away to start a new list (AI pictures you have not accepted may then show).`);
}
/** Throws when the sidecar can't be read and there is no good copy — never "empty" by mistake. */
export async function readSidecar(dirAbs) { return (await loadSidecar(dirAbs)).data; }

/**
 * Lock file against ANOTHER process (the app and the MCP server both write the sidecar).
 * It holds its owner's token: only the owner removes it. A lock more than 10 s old — or dated
 * in the future (clock change) — was left by a killed process and is taken over.
 */
const LOCK_STALE_MS = 10_000;
async function withFileLock(dirAbs, fn) {
  const lock = path.join(dirAbs, `${SIDECAR}.lock`);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const owner = () => fs.readFile(lock, 'utf-8').catch(() => null);
  for (let i = 0; ; i += 1) {
    /* eslint-disable no-await-in-loop */
    try { await fs.writeFile(lock, token, { flag: 'wx' }); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const st = await fs.stat(lock).catch(() => null);
      // Its age by the time in the token (a network drive's clock may differ), else by the file's.
      const since = Number(/^\d+-(\d+)-/.exec((await owner()) || '')?.[1]) || st?.mtimeMs;
      if (st && Math.abs(Date.now() - since) > LOCK_STALE_MS) {
        // Take the stale file away by rename (one winner); if a live lock was caught instead, put it back.
        const aside = `${lock}.${token}`;
        if (await fs.rename(lock, aside).then(() => true, () => false)) {
          const got = await fs.stat(aside).catch(() => null);
          if (got && got.mtimeMs !== st.mtimeMs) await fs.link(aside, lock).catch(() => {});
          await fs.unlink(aside).catch(() => {});
        }
        continue;
      }
      if (i > 600) throw new Error(`${SIDECAR} is locked by another process.`);
      await new Promise((r) => { setTimeout(r, 20); });
    }
    /* eslint-enable no-await-in-loop */
  }
  try { return await fn(async () => (await owner()) === token); } finally { if ((await owner()) === token) await fs.unlink(lock).catch(() => {}); }
}

async function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, text, 'utf-8');
  await fs.rename(tmp, file);
}

/** Serialised per directory (and across processes) so parallel writers never lose an entry. */
const locks = new Map();
export async function updateSidecar(dirAbs, fn) {
  const file = path.join(dirAbs, SIDECAR);
  const prev = locks.get(dirAbs) || Promise.resolve();
  const once = () => withFileLock(dirAbs, async (mine) => {
    const { data, damaged } = await loadSidecar(dirAbs);
    fn(data.files);
    const text = JSON.stringify(data, null, 1);
    if (!(await mine())) return false; // paused so long that another process took over: start again
    if (damaged) await fs.rename(file, path.join(dirAbs, `.pebble-ai.damaged-${Date.now()}.json`));
    await writeFileAtomic(file, text);
    await writeFileAtomic(`${file}.bak`, text);
    return true;
  });
  const next = prev.then(async () => {
    for (let i = 0; i < 3; i += 1) if (await once()) return; // eslint-disable-line no-await-in-loop
    throw new Error(`${SIDECAR} is being changed by another process — try again.`);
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
        ...(needsReview(meta) ? { review: true } : {}), ...(Object.keys(statesOf(meta)).length ? { states: statesOf(meta) } : {}),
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

/** Key of a state that counts for every album (first build: a state without an album). */
const ANY_ALBUM = '*';
/** A sidecar entry's decisions per album; the first build's single slot included. */
function statesOf(m) {
  const out = {};
  if (STATES.includes(m?.state)) out[typeof m.stateAlbum === 'string' ? m.stateAlbum : ANY_ALBUM] = { state: m.state, decidedAt: m.decidedAt };
  for (const [album, s] of Object.entries(m?.states || {})) if (STATES.includes(s?.state)) out[album] = { state: s.state, decidedAt: s.decidedAt };
  return out;
}
/** Made by enhance_photo (first build: no `review`, but a state on an entry with prompt + size). */
const needsReview = (m) => m?.review === true || m?.state === 'candidate' || (STATES.includes(m?.state) && !!m.agent && !!m.width);

/**
 * What an album has decided about a version: { state: 'accepted'|'rejected'|'candidate', decidedAt? }
 * or null (nothing: today's automatic rule). `meta` = the project's meta. Decisions are kept by
 * album name; after a rename the ones made under a former name — until the rename — still count.
 */
export function reviewOf(f, meta) {
  const st = f.states || {};
  const get = (k) => (Object.hasOwn(st, k) ? st[k] : null);
  let s = get(String(meta?.name ?? ''));
  if (!s) for (const old of [...(meta?.formerNames || [])].reverse()) { const o = get(old.name); if (o && Date.parse(o.decidedAt || '') <= Date.parse(old.until)) { s = o; break; } }
  s = s || get(ANY_ALBUM);
  return s || (f.review ? { state: 'candidate' } : null);
}
/** Was this file made for this album (also under a former name, before the rename)? */
export function madeFor(f, meta) {
  if (!f.album) return false;
  return f.album === meta?.name || (meta?.formerNames || []).some((o) => o.name === f.album && timeOf(f) <= Date.parse(o.until));
}
/**
 * Versions an album shows AUTOMATICALLY: made for it or for no album in particular, or
 * accepted by it — not its candidates / rejected ones. The accepted ones carry
 * `state` + `decidedAt` (this album's decision) for preferredVersion.
 */
export function autoFor(list, meta) {
  const out = [];
  for (const f of list || []) {
    const r = reviewOf(f, meta);
    if (r ? r.state === 'accepted' : !f.album || madeFor(f, meta)) out.push(r ? { ...f, state: r.state, decidedAt: r.decidedAt } : f);
  }
  return out;
}
/**
 * Of an autoFor() list: the version accepted last — it gives way only to a newer EDIT;
 * without any, the newest edit, else the newest AI version (null when none).
 */
export function preferredVersion(list) {
  const decided = (f) => Date.parse(f.decidedAt || '') || timeOf(f);
  const accepted = (list || []).filter((f) => f.state === 'accepted').sort((a, b) => decided(b) - decided(a) || b.n - a.n)[0];
  const newest = (k) => (list || []).filter((f) => f.kind === k && f.state !== 'accepted').sort((a, b) => timeOf(b) - timeOf(a) || b.n - a.n)[0];
  const edit = newest('edit');
  if (accepted) return edit && timeOf(edit) > decided(accepted) ? edit : accepted;
  return edit || newest('ai') || null;
}

/** Bring an entry written by the first build to the per-album form (mutates). */
function migrate(m) {
  const states = statesOf(m); const review = needsReview(m);
  delete m.state; delete m.stateAlbum; delete m.decidedAt;
  if (review) m.review = true;
  m.states = states;
  return m;
}

/** Record one album's decision ('accepted' | 'rejected') about result files (relative paths). */
export async function setVersionStates(folder, rels, state, album) {
  if (!STATES.includes(state)) throw new Error(`Unknown version state "${state}".`);
  const decidedAt = new Date().toISOString();
  for (const dir of [GEN_DIR, EDIT_DIR]) {
    const mine = rels.filter((r) => r.split('/')[0] === dir).map((r) => path.basename(r));
    if (!mine.length) continue;
    // eslint-disable-next-line no-await-in-loop
    await updateSidecar(path.join(folder, dir), (files) => {
      for (const f of mine) { files[f] = migrate({ ...(files[f] || {}) }); files[f].states[String(album ?? '')] = { state, decidedAt }; }
    });
  }
}

/** Every file's decisions now: { 'ai-edited/x__edit01.jpg': { [album]: {state, decidedAt} } } (for undo). */
export async function readVersionStates(folder) {
  const out = {};
  for (const dir of [GEN_DIR, EDIT_DIR]) {
    const { files } = await readSidecar(path.join(folder, dir)); // eslint-disable-line no-await-in-loop
    for (const [f, m] of Object.entries(files)) { const s = statesOf(m); if (Object.keys(s).length) out[`${dir}/${f}`] = s; }
  }
  return out;
}

/**
 * Undo: for every decision made by `albums` (the album's names) since `since` (ISO), put back
 * what `before` holds for that album — or nothing: an enhance_photo picture is then a candidate
 * again. Other albums' decisions and the picture files are never touched. → number put back.
 */
export async function restoreVersionStates(folder, before, since, albums) {
  let n = 0;
  const names = [...new Set(albums.filter((a) => typeof a === 'string'))];
  const changed = (s) => !!s && Date.parse(s.decidedAt || '') >= Date.parse(since);
  for (const dir of [GEN_DIR, EDIT_DIR]) {
    const dirAbs = path.join(folder, dir);
    const side = await readSidecar(dirAbs); // eslint-disable-line no-await-in-loop
    if (!Object.values(side.files).some((m) => names.some((a) => changed(statesOf(m)[a])))) continue;
    // eslint-disable-next-line no-await-in-loop
    await updateSidecar(dirAbs, (files) => {
      for (const [f, m] of Object.entries(files)) {
        for (const a of names) {
          if (!changed(statesOf(m)[a])) continue;
          migrate(m);
          const b = before[`${dir}/${f}`]; // (an undo point of the first build holds its single slot)
          const old = b && (typeof b.state === 'string' ? statesOf(b)[a] : b[a]);
          if (old?.state) m.states[a] = old; else delete m.states[a];
          n += 1;
        }
      }
    });
  }
  return n;
}

// ── Naming a version ────────────────────────────────────────────────────────
/** Short id of a version, unique per photo: "ai03" / "edit01". */
export const versionId = (f) => (f.n ? `${f.kind}${String(f.n).padStart(2, '0')}` : f.file);
/** A version named by id ("edit01"), label ("Edit 01"), file name or relative path. */
export function findVersion(list, name) {
  const v = String(name ?? '').trim();
  const m = /^(ai|edit)\s*0*(\d+)$/i.exec(v);
  return list.find((f) => f.relativePath === v || f.file === v || (m && f.kind === m[1].toLowerCase() && f.n === Number(m[2]))) || null;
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
      const want = preferredVersion(autoFor(list, proj?.meta))?.relativePath;
      if ((pi.version ?? undefined) !== want) { if (want) pi.version = want; else delete pi.version; changed++; }
    }
  }
  const placed = new Set();
  for (const pg of (proj.pages || [])) for (const pi of (pg.images || [])) placed.add(pi.filename);
  const before = reg.length;
  proj.imageRegistry = reg.filter((r) => !isVersionRel(r.relativePath) || placed.has(r.relativePath));
  return changed + (before - proj.imageRegistry.length);
}
