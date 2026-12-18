/**
 * pageImageMoves.ts — Moving page photos BETWEEN pages, and back to "Unused".
 *
 * Pure model helpers (no Fabric, no DOM) shared by the canvas cross-page drag,
 * the Not-placed tiles, the page strip and the Images tray:
 *
 *  • `runImagesTransaction` — run a mutation of one or more pages' `images`
 *    as ONE undo step. Undo/redo restore every touched page EXACTLY (deep
 *    snapshots), while keeping each PageImage's object identity stable, so older
 *    history commands that captured an image object still act on the live one.
 *  • `movePhotoToPage` — move a photo to another page, keeping its look, as a
 *    FRAMED (cover-fit) photo of the same size centred on a point.
 *  • `swapPhotosAcrossPages` — trade two photos' frames across pages.
 *  • `unassignPhoto` — take a photo off its page (→ "Unused" when no other page
 *    uses the same file). The source file is never touched.
 *  • `moveRefusal` — why a photo can't be moved (locked / background / span /
 *    locked page), or null.
 *
 * Mirrored by the MCP server (`move_image_to_page`, cross-page `swap_images`,
 * `unassign_image`) — keep FRAME_KEYS in sync with `CROSS_SWAP_FRAME_KEYS` there.
 */
import type { AlbumPage, ImageRecord, PageImage, PebbleProject } from '@shared/pebble.types';
import type { Command } from '@/stores/historyStore';

/** The slice of the project store these helpers need (structural, no cycle). */
export interface ImagesStore {
  pages: readonly AlbumPage[];
  images: readonly ImageRecord[];
  project: PebbleProject | null;
  syncUsage: (p: PebbleProject) => void;
  markDirty: () => void;
}
interface History { run: (cmd: Command) => void }

const clone = <T>(v: T): T => (v == null ? v : JSON.parse(JSON.stringify(v)) as T);
const pageById = (s: ImagesStore, id: string) => s.pages.find((p) => p.id === id);

type Snap = { pageId: string; images: PageImage[] }[];

/** Restore pages' image lists from a snapshot, reusing live objects by id. */
function restoreSnap(s: ImagesStore, snap: Snap, pool: Map<string, PageImage>) {
  for (const { pageId, images } of snap) {
    const pg = pageById(s, pageId);
    if (!pg) continue; // page deleted since — nothing to restore into
    pg.images = images.map((data) => {
      const fresh = clone(data);
      const live = pool.get(fresh.id);
      if (!live) { pool.set(fresh.id, fresh); return fresh; }
      const rec = live as unknown as Record<string, unknown>;
      for (const k of Object.keys(rec)) if (!(k in fresh)) delete rec[k];
      Object.assign(rec, fresh);
      return live;
    });
  }
}

/**
 * Run `mutate` (which edits the `images` of the pages in `pageIds`) as ONE
 * undoable history step. `mutate` returns false to abort (nothing recorded —
 * it must not have changed anything then). `onApplied` runs after the first
 * apply and after every undo/redo (re-render, thumbnails…). Usage (Unused
 * list) and the dirty flag are kept in sync automatically.
 * @returns whether the step was applied.
 */
export function runImagesTransaction(
  store: ImagesStore, history: History,
  opts: { pageIds: string[]; description: string; mutate: () => boolean; onApplied?: () => void },
): boolean {
  const ids = [...new Set(opts.pageIds)].filter((id) => pageById(store, id));
  const pool = new Map<string, PageImage>();
  const collect = () => ids.forEach((id) => pageById(store, id)?.images.forEach((im) => { if (!pool.has(im.id)) pool.set(im.id, im); }));
  collect();
  const snap = (): Snap => ids.map((id) => ({ pageId: id, images: clone(pageById(store, id)?.images ?? []) }));
  const before = snap();
  if (!opts.mutate()) return false;
  collect();
  const after = snap();
  const finish = () => {
    if (store.project) store.syncUsage(store.project);
    store.markDirty();
    opts.onApplied?.();
  };
  let first = true;
  history.run({
    type: 'images', description: opts.description,
    execute: () => { if (first) { first = false; finish(); return; } restoreSnap(store, after, pool); finish(); },
    undo: () => { restoreSnap(store, before, pool); finish(); },
  });
  return true;
}

/** Why `img` can't leave `from` for `to` (or be dropped there), else null. */
export function moveRefusal(img: PageImage, from: AlbumPage | undefined, to: AlbumPage | undefined, toLabel = 'that page'): string | null {
  if (img.background) return 'Page backgrounds stay on their page — unlock it and change it in the photo properties.';
  if (img.locked) return 'This photo is locked — unlock it first to move it.';
  if (img.spanId) return 'This photo runs across the spread (two linked halves) — it can only be moved on its own spread.';
  if (from?.locked) return 'This page is locked — unlock it to move its photos.';
  if (to?.type === 'video') return `${toLabel[0].toUpperCase()}${toLabel.slice(1)} is a video page — it holds a video and text, no photos.`; // video pages (add-on)
  if (to?.locked) return `${toLabel[0].toUpperCase()}${toLabel.slice(1)} is locked — unlock it (right-click the page) to drop photos there.`;
  return null;
}

/** Visual centre of a photo (frame centre; for a rotated free photo, the rotated box centre). */
function centreOf(img: PageImage): { x: number; y: number } {
  if (img.slotRect && !img.free) return { x: img.slotRect.x + img.slotRect.width / 2, y: img.slotRect.y + img.slotRect.height / 2 };
  const p = img.position; const a = ((p.rotation || 0) * Math.PI) / 180;
  return { x: p.x + (p.width / 2) * Math.cos(a) - (p.height / 2) * Math.sin(a), y: p.y + (p.width / 2) * Math.sin(a) + (p.height / 2) * Math.cos(a) };
}

function translate(img: PageImage, dx: number, dy: number) {
  img.position = { ...img.position, x: img.position.x + dx, y: img.position.y + dy };
  if (img.slotRect) img.slotRect = { ...img.slotRect, x: img.slotRect.x + dx, y: img.slotRect.y + dy };
  if (img.clipPolygon) img.clipPolygon = img.clipPolygon.map((q) => ({ x: q.x + dx, y: q.y + dy }));
}

/** Top z-index on a page (excluding one image), for "put it in front". */
function topZ(page: AlbumPage, exceptId?: string): number {
  return Math.max(0, ...page.images.filter((i) => i.id !== exceptId && i.visible).map((i) => i.zIndex || 0));
}

/**
 * Give a FREE, un-rotated photo its own frame (its current box) so it can be
 * zoomed/panned inside it — looks identical (same as the MCP frame_free_images).
 * Rotated free photos stay free (a frame can't carry the rotation).
 */
function frameIfFree(img: PageImage) {
  if (img.slotRect && !img.free) return;
  if (Math.abs(img.position.rotation || 0) > 0.01) return;
  const p = img.position;
  img.slotRect = { x: p.x, y: p.y, width: p.width, height: p.height };
  img.free = false; img.manual = false; img.clipPolygon = undefined;
  img.fit = 'cover';
  if (!img.focus) img.focus = { x: 0.5, y: 0.5 };
}

/** Axis-aligned bounds of what the photo shows: its frame, or its (rotated) free box. */
function boundsOf(img: PageImage): { x: number; y: number; width: number; height: number } {
  if (img.slotRect && !img.free) return { ...img.slotRect };
  const p = img.position; const a = ((p.rotation || 0) * Math.PI) / 180;
  const pts = [[0, 0], [p.width, 0], [0, p.height], [p.width, p.height]].map(([u, v]) => ({ x: p.x + u * Math.cos(a) - v * Math.sin(a), y: p.y + u * Math.sin(a) + v * Math.cos(a) }));
  const xs = pts.map((q) => q.x); const ys = pts.map((q) => q.y);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

/** Uniformly scale the photo (frame, display box, diagonal cut) about point (cx, cy). */
function scaleAbout(img: PageImage, cx: number, cy: number, k: number) {
  const sc = <R extends { x: number; y: number; width: number; height: number }>(r: R): R => ({ ...r, x: cx + (r.x - cx) * k, y: cy + (r.y - cy) * k, width: r.width * k, height: r.height * k });
  img.position = sc(img.position);
  if (img.slotRect) img.slotRect = sc(img.slotRect);
  if (img.clipPolygon) img.clipPolygon = img.clipPolygon.map((q) => ({ x: cx + (q.x - cx) * k, y: cy + (q.y - cy) * k }));
}

/**
 * Keep a dropped photo ON the page: larger than the page (minus a small
 * margin) → scaled down uniformly to fit and centred on the page; otherwise
 * shifted so the whole frame lies inside the page. (Mirrored by the MCP move_image_to_page.)
 */
export function fitInsidePage(img: PageImage, album: { width: number; height: number }) {
  const m = Math.round(Math.min(album.width, album.height) * 0.02);
  let b = boundsOf(img);
  const k = Math.min(1, (album.width - 2 * m) / (b.width || 1), (album.height - 2 * m) / (b.height || 1));
  if (k < 1) {
    const c = centreOf(img);
    // A rotated free box scales about its top-left origin; scaling about the
    // visual centre keeps that centre (see centreOf), so this is exact for both.
    scaleAbout(img, c.x, c.y, k);
    b = boundsOf(img);
    // Now (nearly) page-sized: centre it on the page so the margin is even.
    translate(img, (album.width - b.width) / 2 - b.x, (album.height - b.height) / 2 - b.y);
    return;
  }
  const dx = b.x < 0 ? -b.x : b.x + b.width > album.width ? album.width - (b.x + b.width) : 0;
  const dy = b.y < 0 ? -b.y : b.y + b.height > album.height ? album.height - (b.y + b.height) : 0;
  if (dx || dy) translate(img, dx, dy);
}

/**
 * MOVE photo `imageId` from page `from` to page `to`, centred at album point
 * `at` (clamped onto the page). Keeps the photo object (id + whole look:
 * effects/fade, border, shadow, mask, erase + filter masks, caption, crop
 * pan/zoom, diagonal cut) and the same on-screen size; it lands as a framed
 * photo on top, kept wholly on the page (scaled down to fit when larger —
 * see fitInsidePage). Moving within the same page just re-centres it (a free
 * photo stays free).
 * @returns the moved image, or null when it isn't on `from`.
 */
export function movePhotoToPage(from: AlbumPage, imageId: string, to: AlbumPage, at: { x: number; y: number }, album: { width: number; height: number }): PageImage | null {
  const img = from.images.find((i) => i.id === imageId);
  if (!img) return null;
  const x = Math.min(album.width, Math.max(0, at.x)); const y = Math.min(album.height, Math.max(0, at.y));
  const c = centreOf(img);
  translate(img, x - c.x, y - c.y);
  fitInsidePage(img, album);
  img.visible = true;
  if (from !== to) {
    frameIfFree(img);
    img.slotId = img.free ? 'free' : `frame-${img.id.slice(0, 8)}`; // the old layout slot id means nothing there
    img.zIndex = topZ(to, img.id) + 1;
    from.images = from.images.filter((i) => i.id !== imageId);
    to.images = [...to.images, img];
  }
  return img;
}

/**
 * What travels with the FRAME (stays on its page) in a cross-page swap: the
 * cell geometry + stacking, and the cell's dressing — shape mask, border,
 * shadow. Everything else (effects incl. edge fade, erase / filter masks,
 * opacity, flips, caption, focus, cover zoom) is the PHOTO's look and goes with
 * the photo. (The same-page drag-to-swap keeps its older behaviour: geometry only.)
 */
export const FRAME_KEYS = ['slotId', 'slotRect', 'clipPolygon', 'free', 'zIndex', 'maskId', 'maskSkew', 'border', 'shadow'] as const;
type FrameKey = typeof FRAME_KEYS[number];
type FrameSnap = Partial<Pick<PageImage, FrameKey>> & { box: { x: number; y: number; width: number; height: number; rotation: number } };

function takeFrame(img: PageImage): FrameSnap {
  const f = {} as FrameSnap;
  for (const k of FRAME_KEYS) (f as Record<string, unknown>)[k] = clone(img[k]);
  const p = img.position;
  f.box = { x: p.x, y: p.y, width: p.width, height: p.height, rotation: p.rotation || 0 };
  return f;
}

function giveFrame(img: PageImage, f: FrameSnap, rec: ImageRecord | undefined) {
  const tgt = img as unknown as Record<string, unknown>;
  for (const k of FRAME_KEYS) {
    const v = (f as Record<string, unknown>)[k];
    if (v === undefined) delete tgt[k]; else tgt[k] = clone(v);
  }
  img.manual = false; // auto re-fit (cover/auto) into the new cell — pan resets, zoom/focus kept
  if (f.slotRect && !f.free) {
    img.position = { ...img.position, x: f.slotRect.x, y: f.slotRect.y, width: f.slotRect.width, height: f.slotRect.height, rotation: f.box.rotation };
  } else {
    // Into a FREE photo's place: this photo's own proportions, fitted inside the
    // other's box, same centre + rotation.
    const ar = rec && rec.width > 0 && rec.height > 0 ? rec.width / rec.height
      : (img.position.width > 0 && img.position.height > 0 ? img.position.width / img.position.height : 1.5);
    const b = f.box;
    let w = b.width; let h = w / ar;
    if (h > b.height) { h = b.height; w = h * ar; }
    const a = (b.rotation * Math.PI) / 180;
    const cx = b.x + (b.width / 2) * Math.cos(a) - (b.height / 2) * Math.sin(a);
    const cy = b.y + (b.width / 2) * Math.sin(a) + (b.height / 2) * Math.cos(a);
    img.position = { ...img.position, width: w, height: h, rotation: b.rotation, x: cx - (w / 2) * Math.cos(a) + (h / 2) * Math.sin(a), y: cy - (w / 2) * Math.sin(a) - (h / 2) * Math.cos(a) };
    img.free = true; img.slotRect = undefined; img.clipPolygon = undefined;
  }
  img.visible = true;
}

/**
 * SWAP across pages: photo A (on `pageA`) takes B's frame on `pageB`, and B
 * goes to `pageA` into A's old frame. Each photo keeps its own look (see
 * FRAME_KEYS for what belongs to the frame). Stacking order within each page's
 * array is preserved (A takes B's slot in the array and vice versa).
 * @returns true when both photos were found and swapped.
 */
export function swapPhotosAcrossPages(pageA: AlbumPage, aId: string, pageB: AlbumPage, bId: string, recOf: (filename: string) => ImageRecord | undefined): boolean {
  const ia = pageA.images.findIndex((i) => i.id === aId); const ib = pageB.images.findIndex((i) => i.id === bId);
  if (ia < 0 || ib < 0 || pageA === pageB) return false;
  const A = pageA.images[ia]; const B = pageB.images[ib];
  const fa = takeFrame(A); const fb = takeFrame(B);
  giveFrame(A, fb, recOf(A.filename));
  giveFrame(B, fa, recOf(B.filename));
  const la = [...pageA.images]; la[ia] = B; pageA.images = la;
  const lb = [...pageB.images]; lb[ib] = A; pageB.images = lb;
  return true;
}

/** Take photo `imageId` off `page` (to "Unused" unless another page uses the file). */
export function unassignPhoto(page: AlbumPage, imageId: string): PageImage | null {
  const img = page.images.find((i) => i.id === imageId);
  if (!img) return null;
  page.images = page.images.filter((i) => i.id !== imageId);
  return img;
}

/** Other pages (1-based numbers) that still use `filename` — for honest toasts. */
export function otherPagesUsing(pages: readonly AlbumPage[], filename: string, exceptPageId: string): number[] {
  const out: number[] = [];
  pages.forEach((p, i) => { if (p.id !== exceptPageId && p.images.some((im) => im.filename === filename)) out.push(i + 1); });
  return out;
}

/** Short display name for toasts. */
export function shortName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() || filename;
  return base.length > 28 ? `${base.slice(0, 25)}…` : base;
}
