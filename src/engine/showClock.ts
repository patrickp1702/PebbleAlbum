/**
 * showClock.ts — the SHOW CLOCK (add-on; contract src/types/video.types.ts). Pure, no DOM:
 * unit-tested in showClock.test.mjs.
 * -----------------------------------------------------------------------------
 * ONE timing model for the whole slideshow, used by:
 *   • the editor's Audio tab (page blocks' widths / positions, where clips sit),
 *   • Preview autoplay (AlbumEditorView: wall clock → page turns),
 *   • "Save video" (slideshowMedia.recordSlideshow: the recording AudioContext's time),
 * so an audio clip placed on the timeline sounds at the same moment in all three.
 *
 * Every page has a SLOT, back to back:
 *     start ── turnIn ──▶ (page at rest) ── dwell ──▶ end   (= next page's start)
 *   turnIn = the page-turn animation INTO the page (PageTurnScene speed: slow 1.2 s,
 *            normal 0.6 s, fast 0.3 s); 0 for the first page.
 *   dwell  = pageDuration(): a video page with a video → the length of its cuts;
 *            otherwise the page's durationSec / the album default / 4 s.
 * A video page plays from start + turnIn and is stopped at end.
 */
import type { AlbumMeta, AlbumPage } from '@shared/pebble.types';
import type { AlbumAudioClip } from '@shared/video.types';
import { videoOutputLength, normalizeClip, fitInLane, clipLen, MAX_LANES } from './videoPages';

const DEFAULT_PAGE_SEC = 4;

/** Seconds a page stays at rest in the show (moved here from slideshowMedia.ts, which re-exports it). */
export function pageDuration(page: AlbumPage | undefined, meta: AlbumMeta | null | undefined): number {
  // A video page lasts as long as its cuts play (one without a video yet: the normal dwell).
  if (page?.type === 'video' && page.video) {
    const len = videoOutputLength(page.video);
    if (len > 0) return len;
  }
  return Math.max(1, page?.durationSec ?? meta?.slideshowInterval ?? DEFAULT_PAGE_SEC);
}

/** The page-turn animation length (seconds) — must match PageTurnScene's speedMs(). */
export function turnSec(meta: Pick<AlbumMeta, 'pageTurnSpeed'> | null | undefined): number {
  const s = meta?.pageTurnSpeed ?? 'normal';
  return s === 'slow' ? 1.2 : s === 'fast' ? 0.3 : 0.6;
}

export interface ShowSlot {
  index: number;
  /** Show time the turn into this page starts (= the previous page's end). */
  start: number;
  /** Turn animation into the page (0 for the first page). */
  turnIn: number;
  /** Time at rest (pageDuration). */
  dwell: number;
  /** start + turnIn + dwell. */
  end: number;
}

export function showSlots(pages: AlbumPage[], meta: AlbumMeta | null | undefined): ShowSlot[] {
  const turn = turnSec(meta);
  const out: ShowSlot[] = [];
  let t = 0;
  pages.forEach((p, i) => {
    const turnIn = i === 0 ? 0 : turn;
    const dwell = pageDuration(p, meta ?? null);
    out.push({ index: i, start: t, turnIn, dwell, end: t + turnIn + dwell });
    t += turnIn + dwell;
  });
  return out;
}

/** Length of the whole show (seconds). */
export function showTotal(slots: ShowSlot[]): number {
  return slots.length ? slots[slots.length - 1].end : 0;
}

/** The slot index containing show time `t` (start ≤ t < end); clamped to the first / last. -1 when empty. */
export function slotAt(slots: ShowSlot[], t: number): number {
  if (!slots.length) return -1;
  if (!(t > 0)) return 0;
  let lo = 0; let hi = slots.length - 1;
  while (lo < hi) { // first slot whose end > t
    const mid = (lo + hi) >> 1;
    if (slots[mid].end > t) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** The moment page `i` is at rest (its video starts here). */
export const restAt = (s: ShowSlot) => s.start + s.turnIn;

/**
 * v1 kept audio clips on a video page (`page.audioClips`, `at` on that video). Move them to the
 * album timeline (`meta.audioClips`, `at` on the show clock = the page's rest time + at) and delete
 * the page field. A clip that would overlap one already in its lane tries the other lanes, else is
 * dropped (cannot happen with v1 data: pages' slots never overlap). Returns true when changed.
 */
export function migrateV1PageAudio(p: { pages?: AlbumPage[]; meta?: AlbumMeta }): boolean {
  const pages = p.pages ?? [];
  if (!p.meta || !pages.some((pg) => pg && 'audioClips' in pg)) return false;
  const slots = showSlots(pages, p.meta);
  const list: AlbumAudioClip[] = [...(p.meta.audioClips ?? [])];
  pages.forEach((pg, i) => {
    if (!pg || !('audioClips' in pg)) return;
    const base = restAt(slots[i]);
    for (const c of pg.audioClips ?? []) {
      const moved = normalizeClip({ ...c, at: c.at + base });
      const len = clipLen(moved);
      const limit = Infinity;
      let placed: AlbumAudioClip | null = null;
      for (let k = 0; k < MAX_LANES && !placed; k += 1) {
        const lane = (moved.lane + k) % MAX_LANES;
        const pos = fitInLane(list, lane, moved.at, len, limit);
        if (pos !== null && Math.abs(pos - moved.at) < 1e-3) placed = { ...moved, lane };
      }
      if (placed) list.push(placed);
    }
    delete pg.audioClips;
  });
  if (list.length) p.meta.audioClips = list; else delete p.meta.audioClips;
  return true;
}
