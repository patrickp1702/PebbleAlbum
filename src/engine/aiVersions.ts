/**
 * aiVersions.ts — AI Enhance versions as part of their ORIGINAL photo.
 *
 * Files in `<sourceFolder>/ai-generated/` and `ai-edited/` are never photos of their
 * own: each belongs to an original photo (sidecar `source`, else the file-name stem),
 * and the album shows the chosen version IN PLACE of that original — same frame,
 * same look — via `PageImage.version`. Every renderer resolves the file to draw with
 * `displayFile()`; everything else (identity, tray, usage, captions) keeps using
 * `PageImage.filename`, the original.
 *
 * Default (unpinned): a photo shows its newest edit, else its newest AI version, and
 * follows new versions as they appear. A version (or the original) the user picks is
 * pinned and kept. Pictures the album agent made that this album hasn't accepted, and
 * rejected ones, are listed, never shown by themselves. Folder names / stem rules = mcp/enhance/aiFiles.mjs.
 *
 * MERGED pictures (`merged-<photo1>+<photo2>…__aiNN` / `__editNN`, AI Enhance → Merge) are
 * the exception: the album treats each as a photo of its OWN (Unused until placed), never
 * as a version of photo 1. AI Enhance still lists them under photo 1 (`includeMerged`).
 */
import type { PebbleProject, PageImage, AlbumMeta } from '@shared/pebble.types';
import type { EnhanceResultFile } from '@shared/ipc.types';

/** A merged picture (made from several photos) — an album photo of its own. */
export function isMergedFile(rel: string): boolean {
  return (rel.split(/[\\/]+/).pop() ?? '').startsWith('merged-');
}

/** True for a VERSION file: inside a result folder (at any depth), not a merged picture.
 *  (The old agent's `enhanced/` finals were registered as album photos — they stay ordinary photos.) */
export function isResultPath(rel: string): boolean {
  return /(^|[\\/])(ai-generated|ai-edited)[\\/]/.test(rel) && !isMergedFile(rel);
}

/** = stemOf() in mcp/enhance/aiFiles.mjs: `trip/IMG_1.jpg` → `trip_IMG_1`. */
export function stemOf(rel: string): string {
  const noExt = rel.replace(/\.[^./\\]+$/, '');
  const st = noExt.split(/[\\/]+/).filter(Boolean).join('_').replace(/[^A-Za-z0-9._\- ]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 100);
  return st || 'photo';
}

/** The file a placed photo is DRAWN from: its version when set (and a result file), else the original. */
export function displayFile(pi: Pick<PageImage, 'filename' | 'version'>): string {
  return pi.version && isResultPath(pi.version) && !pi.version.split(/[\\/]+/).includes('..') ? pi.version : pi.filename;
}

/** Original photo relativePath → its versions (sidecar source wins, else the stem).
 *  Merged pictures only with `includeMerged` (AI Enhance: under photo 1). */
export function versionsByPhoto(originals: readonly string[], results: readonly EnhanceResultFile[], includeMerged = false): Map<string, EnhanceResultFile[]> {
  const known = new Set(originals);
  const byStem = new Map<string, string>();
  for (const rel of originals) if (!byStem.has(stemOf(rel))) byStem.set(stemOf(rel), rel);
  const m = new Map<string, EnhanceResultFile[]>();
  for (const f of results) {
    if (!includeMerged && isMergedFile(f.relativePath)) continue;
    const src = f.source && known.has(f.source) ? f.source : byStem.get(f.stem);
    if (!src) continue;
    const list = m.get(src) ?? [];
    list.push(f); m.set(src, list);
  }
  return m;
}

const timeOf = (f: EnhanceResultFile) => (f.createdAt ? Date.parse(f.createdAt) || f.mtimeMs : f.mtimeMs);

/** Strip order: AI versions then edits, each oldest → newest (AI 01, AI 02, Edit 01…). */
export function sortVersions(list: readonly EnhanceResultFile[]): EnhanceResultFile[] {
  return [...list].sort((a, b) => (a.kind === b.kind ? a.n - b.n || timeOf(a) - timeOf(b) : a.kind === 'ai' ? -1 : 1));
}

// reviewOf / madeFor / autoFor / preferredVersion = the same functions in mcp/enhance/aiFiles.mjs —
// keep both in step (mcp/enhance/enhancePhoto.test.mjs compares them).
type AlbumNames = Pick<AlbumMeta, 'name' | 'formerNames'> | null | undefined;
type Decision = { state: 'accepted' | 'rejected' | 'candidate'; decidedAt?: string };
const ANY_ALBUM = '*';

/** What this album has decided about a version (a picture of the AI agent nobody decided on is a
 *  'candidate'), or null: nothing, today's automatic rule. Decisions are kept by album name; after
 *  a rename the ones made under a former name — until the rename — still count. */
export function reviewOf(f: EnhanceResultFile, meta: AlbumNames): Decision | null {
  const st = f.states ?? {};
  const get = (k: string): Decision | null => (Object.prototype.hasOwnProperty.call(st, k) ? st[k] : null);
  let s = get(String(meta?.name ?? ''));
  if (!s) for (const old of [...(meta?.formerNames ?? [])].reverse()) { const o = get(old.name); if (o && Date.parse(o.decidedAt ?? '') <= Date.parse(old.until)) { s = o; break; } }
  s = s ?? get(ANY_ALBUM);
  return s ?? (f.review ? { state: 'candidate' } : null);
}

/** Was this file made for this album (also under a former name, before the rename)? */
export function madeFor(f: EnhanceResultFile, meta: AlbumNames): boolean {
  if (!f.album) return false;
  return f.album === meta?.name || (meta?.formerNames ?? []).some((o) => o.name === f.album && timeOf(f) <= Date.parse(o.until));
}

/** Versions an album shows AUTOMATICALLY: those made for it (sidecar `album`), for no album in
 *  particular, or accepted by it — not its candidates / rejected ones. Versions made for another
 *  album using the same photo folder are only listed (pick them by hand), and another album's
 *  decisions don't count — so albums never change each other. */
export function autoFor(list: readonly EnhanceResultFile[] | undefined, meta: AlbumNames): EnhanceResultFile[] {
  const out: EnhanceResultFile[] = [];
  for (const f of list ?? []) {
    const r = reviewOf(f, meta);
    if (r ? r.state === 'accepted' : !f.album || madeFor(f, meta)) out.push(r ? { ...f, state: r.state, decidedAt: r.decidedAt } : f);
  }
  return out;
}

/** What an unpinned photo shows (of its autoFor() list): the version accepted last — it gives
 *  way only to a newer EDIT; without any, the newest edit, else the newest AI version. */
export function preferredVersion(list: readonly EnhanceResultFile[] | undefined): EnhanceResultFile | null {
  const decided = (f: EnhanceResultFile) => Date.parse(f.decidedAt ?? '') || timeOf(f);
  const accepted = (list ?? []).filter((f) => f.state === 'accepted').sort((a, b) => decided(b) - decided(a) || b.n - a.n)[0];
  const newest = (k: 'ai' | 'edit') => (list ?? []).filter((f) => f.kind === k && f.state !== 'accepted').sort((a, b) => timeOf(b) - timeOf(a) || b.n - a.n)[0];
  const edit = newest('edit');
  if (accepted) return edit && timeOf(edit) > decided(accepted) ? edit : accepted;
  return edit ?? newest('ai') ?? null;
}

/** "AI 02" / "Edit 01". */
export function versionLabel(f: Pick<EnhanceResultFile, 'kind' | 'n'>): string {
  return `${f.kind === 'edit' ? 'Edit' : 'AI'} ${String(f.n).padStart(2, '0')}`;
}

/**
 * Bring a project in line with the result folders. Mutates `p`; returns how many
 * things changed (0 = nothing to save).
 *  1. Merge: a placed image that points AT a result file (a project made by an older
 *     build listed them as photos) becomes its original, showing that version, pinned.
 *  2. Registry: result-folder records no page uses any more are dropped.
 *  3. Follow: unpinned photos show their preferred version (or the original when none);
 *     a pinned version whose file is gone falls back to the original.
 */
export function syncAiVersions(p: PebbleProject, results: readonly EnhanceResultFile[]): number {
  let changed = 0;
  const originals = p.imageRegistry.map((r) => r.relativePath).filter((r) => !isResultPath(r));
  const by = versionsByPhoto(originals, results);
  const resultByRel = new Map(results.map((f) => [f.relativePath, f]));
  const ownerOf = new Map<string, string>();
  for (const [orig, list] of by) for (const f of list) ownerOf.set(f.relativePath, orig);

  for (const page of p.pages) {
    for (const pi of page.images) {
      // 1 — merge an image placed from a result folder into its original.
      if (isResultPath(pi.filename)) {
        const orig = ownerOf.get(pi.filename);
        if (orig && resultByRel.has(pi.filename)) {
          pi.version = pi.filename; pi.filename = orig; pi.versionPinned = true; changed++;
        }
        continue;
      }
      // 3 — follow / validate.
      const list = by.get(pi.filename);
      if (pi.versionPinned) {
        if (pi.version && !list?.some((f) => f.relativePath === pi.version)) { delete pi.version; changed++; }
        continue;
      }
      const want = preferredVersion(autoFor(list, p.meta))?.relativePath;
      if ((pi.version ?? undefined) !== want) {
        if (want) pi.version = want; else delete pi.version;
        changed++;
      }
    }
  }
  // 2 — drop result-folder records that are no longer placed anywhere.
  const placed = new Set<string>();
  for (const page of p.pages) for (const pi of page.images) placed.add(pi.filename);
  const before = p.imageRegistry.length;
  p.imageRegistry = p.imageRegistry.filter((r) => !isResultPath(r.relativePath) || placed.has(r.relativePath));
  changed += before - p.imageRegistry.length;
  return changed;
}

// ── AI Enhance grid filters ──────────────────────────────────────────────────
/** The studio grid's AI filter: every photo, or only those with / without AI versions. */
export type AiFilter = 'any' | 'generated' | 'edited' | 'none';

/** What a photo has: AI-generated versions (`ai-generated/`, merged pictures under their photo 1)
 *  and/or individually edited ones (`ai-edited/`, Image Editor / Blend Studio / agent composites).
 *  A photo can be both. */
export function aiKindsOf(list: readonly Pick<EnhanceResultFile, 'kind'>[] | undefined): { generated: boolean; edited: boolean } {
  let generated = false; let edited = false;
  for (const f of list ?? []) { if (f.kind === 'edit') edited = true; else generated = true; }
  return { generated, edited };
}

/** Does a photo (its versions) pass the filter? 'none' = no AI version of either kind. */
export function matchesAiFilter(list: readonly Pick<EnhanceResultFile, 'kind'>[] | undefined, filter: AiFilter): boolean {
  if (filter === 'any') return true;
  const k = aiKindsOf(list);
  if (filter === 'generated') return k.generated;
  if (filter === 'edited') return k.edited;
  return !k.generated && !k.edited;
}

/** How many of `rels` each filter shows (the counts on the filter chips). */
export function countAiFilters(rels: readonly string[], by: ReadonlyMap<string, readonly Pick<EnhanceResultFile, 'kind'>[]>): Record<AiFilter, number> {
  const c: Record<AiFilter, number> = { any: rels.length, generated: 0, edited: 0, none: 0 };
  for (const r of rels) {
    const k = aiKindsOf(by.get(r));
    if (k.generated) c.generated += 1;
    if (k.edited) c.edited += 1;
    if (!k.generated && !k.edited) c.none += 1;
  }
  return c;
}

/**
 * Album → AI Enhance: the album's selected file names → the studio's photos. A merged picture
 * (`merged-…`) or a version file stands for its ORIGINAL photo (merged: photo 1). Unknown names
 * are dropped; order kept, duplicates removed.
 */
export function resolveStudioPhotos(names: readonly string[], originals: readonly string[], results: readonly EnhanceResultFile[]): string[] {
  const known = new Set(originals);
  const byRel = new Map(results.map((f) => [f.relativePath, f]));
  const byStem = new Map<string, string>();
  for (const rel of originals) if (!byStem.has(stemOf(rel))) byStem.set(stemOf(rel), rel);
  const out: string[] = [];
  for (const n of names) {
    let rel: string | undefined = known.has(n) ? n : undefined;
    if (!rel) {
      const f = byRel.get(n);
      const cand = f ? (f.merged?.[0] ?? f.source) : undefined;
      rel = cand && known.has(cand) ? cand : f ? byStem.get(f.stem) : undefined;
    }
    if (rel && !out.includes(rel)) out.push(rel);
  }
  return out;
}
