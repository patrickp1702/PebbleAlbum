/**
 * spreads.ts — which pages FACE each other in the printed book.
 *
 * Rule (shared with the MCP server's place_across_spread): the cover (index 0,
 * type 'cover') stands alone as the first right-hand page; after it, pages pair
 * up as (1,2), (3,4), … — the odd index is the LEFT page, the next one the
 * RIGHT page. A cover / back cover never joins a spread, so the last page (the
 * back cover) stands alone. Without a cover at index 0 the pairs start at 0:
 * (0,1), (2,3), …
 */
import type { AlbumPage } from '@shared/pebble.types';

const SOLO = new Set(['cover', 'back_cover']);

/**
 * Index of the page facing page `i`, or null when it stands alone.
 * VIDEO pages (add-on) are not printed by default: they stand alone and the other pages pair
 * over the printed (non-video) sequence, as in the exported PDF. `videoPrinted` (the album's
 * meta.videoPagesInPrint === 'frame'): they are printed as normal pages and pair like any
 * other. Without video pages this is exactly the rule above.
 */
export function facingPageIndex(pages: readonly Pick<AlbumPage, 'type'>[], i: number, videoPrinted = false): number | null {
  const pg = pages[i];
  if (!pg || SOLO.has(pg.type) || (pg.type === 'video' && !videoPrinted)) return null;
  const seq: number[] = [];
  pages.forEach((p, k) => { if (p.type !== 'video' || videoPrinted) seq.push(k); });
  const j = seq.indexOf(i);
  const base = pages[seq[0]]?.type === 'cover' ? 1 : 0;
  const off = j - base;
  if (off < 0) return null;
  const partner = seq[off % 2 === 0 ? j + 1 : j - 1];
  const other = partner === undefined ? undefined : pages[partner];
  if (!other || SOLO.has(other.type)) return null;
  return partner;
}

/** True when `left` is the LEFT page of a facing pair (its partner comes after it). */
export function isLeftOfSpread(pages: readonly Pick<AlbumPage, 'type'>[], left: number, videoPrinted = false): boolean {
  const f = facingPageIndex(pages, left, videoPrinted);
  return f !== null && f > left;
}
