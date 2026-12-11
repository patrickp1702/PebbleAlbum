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

/** Index of the page facing page `i`, or null when it stands alone. */
export function facingPageIndex(pages: readonly Pick<AlbumPage, 'type'>[], i: number): number | null {
  const pg = pages[i];
  if (!pg || SOLO.has(pg.type)) return null;
  const base = pages[0]?.type === 'cover' ? 1 : 0;
  const off = i - base;
  if (off < 0) return null;
  const partner = off % 2 === 0 ? i + 1 : i - 1;
  const other = pages[partner];
  if (!other || SOLO.has(other.type)) return null;
  return partner;
}

/** True when `left` is the LEFT page of a facing pair (its partner is left + 1). */
export function isLeftOfSpread(pages: readonly Pick<AlbumPage, 'type'>[], left: number): boolean {
  return facingPageIndex(pages, left) === left + 1;
}
