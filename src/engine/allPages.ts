/**
 * allPages.ts — "All pages" edits of the page options (Page tab: background + time on screen;
 * Motion tab: camera), PURE (no stores; unit-tested in motion/motion.test.mjs).
 * -----------------------------------------------------------------------------
 * The user sets a value for every page at once. "Override" (off by default):
 *  • OFF — pages with their OWN value keep it; only pages that follow the album get the value;
 *  • ON  — every page gets it, and their own values are replaced (they follow the album again).
 * Where the value lives:
 *  • time on screen — the album default meta.slideshowInterval (pages without durationSec follow
 *    it); Override also clears each page's durationSec;
 *  • camera — the album default meta.motionDefaults.camera (pages without motion.camera follow
 *    it; camera.ts pageCamera); Override also clears each page's motion.camera;
 *  • background (colour / gradient / texture) — written INTO the pages (every renderer reads the
 *    page's own fields); a page edited in "This page" mode is marked `ownBackground` and kept,
 *    unless Override (which writes it too and clears the mark).
 * Locked pages are never changed: a locked page that follows the album default gets the OLD
 * default as its own value first (so it stays as it was). Video pages: no camera (their video
 * is the motion) and no page background (they show their video's background).
 */
import type { AlbumMeta, AlbumPage } from '@shared/pebble.types';
import type { CameraSpec } from '@shared/motion.types';

type Page = Pick<AlbumPage, 'locked' | 'type'> & Partial<Pick<AlbumPage, 'ownBackground' | 'durationSec' | 'motion' | 'backgroundColor' | 'backgroundGradient' | 'backgroundPattern'>>;

/** Indices of the pages an "All pages" edit writes to: unlocked, not `skip`ped, and (Override, or no own value). */
export function allPagesTargets<P extends Pick<AlbumPage, 'locked'>>(
  pages: readonly P[], hasOwn: (p: P) => boolean, override: boolean, skip?: (p: P) => boolean,
): number[] {
  const out: number[] = [];
  pages.forEach((p, i) => {
    if (!p || p.locked || skip?.(p)) return;
    if (override || !hasOwn(p)) out.push(i);
  });
  return out;
}

// ── Background ────────────────────────────────────────────────────────────────
export type BackgroundPatch = Partial<Pick<AlbumPage, 'backgroundColor' | 'backgroundGradient' | 'backgroundPattern'>>;
export const hasOwnBackground = (p: Page) => p.ownBackground === true;
const isVideo = (p: Page) => p.type === 'video';

/** The pages an "All pages" background edit changes. */
export function backgroundTargets(pages: readonly Page[], override: boolean): number[] {
  return allPagesTargets(pages, hasOwnBackground, override, isVideo);
}

/**
 * Write `patch` (a key set to undefined = remove that field) into the target pages; with
 * Override, their `ownBackground` mark is cleared. Returns the indices changed.
 */
export function applyBackgroundAll(pages: Page[], patch: BackgroundPatch, override: boolean): number[] {
  const idx = backgroundTargets(pages, override);
  for (const i of idx) {
    const p = pages[i] as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === '') delete p[k];
      else p[k] = typeof v === 'object' ? { ...(v as object) } : v;
    }
    if (override) delete p.ownBackground;
  }
  return idx;
}

// ── Time on screen ────────────────────────────────────────────────────────────
export const hasOwnDuration = (p: Page) => typeof p.durationSec === 'number';
/** The album default when meta.slideshowInterval is absent (showClock.ts). */
const DEFAULT_PAGE_SEC = 4;

/** The pages that end up showing `sec` (they follow the album default; with Override, all unlocked). */
export function durationTargets(pages: readonly Page[], override: boolean): number[] {
  return allPagesTargets(pages, hasOwnDuration, override, isVideo);
}

/**
 * Every page stays `sec` seconds: the album default becomes `sec` (1..60); with Override, the
 * unlocked pages' own durationSec are removed. Returns the indices whose own value was cleared.
 */
export function applyDurationAll(meta: Pick<AlbumMeta, 'slideshowInterval'>, pages: Page[], sec: number, override: boolean): number[] {
  const old = meta.slideshowInterval ?? DEFAULT_PAGE_SEC;
  const next = Math.min(60, Math.max(1, sec));
  if (next !== old) for (const p of pages) if (p.locked && p.type !== 'video' && !hasOwnDuration(p)) p.durationSec = old; // locked: stays as it was
  meta.slideshowInterval = next;
  if (!override) return [];
  const cleared = allPagesTargets(pages, hasOwnDuration, true, (p) => !hasOwnDuration(p));
  for (const i of cleared) delete pages[i].durationSec;
  return cleared;
}

// ── Camera ────────────────────────────────────────────────────────────────────
export const hasOwnCamera = (p: Page) => !!p.motion?.camera;

/** The pages that end up with the album camera (no own camera; with Override, all unlocked photo pages). */
export function cameraTargets(pages: readonly Page[], override: boolean): number[] {
  return allPagesTargets(pages, hasOwnCamera, override, isVideo);
}

/**
 * The album default camera becomes `spec` ('none' = removed, whatever the strength: absent is none); with Override, the unlocked photo pages' own cameras are removed (an emptied
 * page.motion is removed too). Returns the indices whose own camera was cleared.
 */
export function applyCameraAll(meta: Pick<AlbumMeta, 'motionDefaults'>, pages: Page[], spec: CameraSpec, override: boolean): number[] {
  const k = spec.strength;
  const strength = typeof k === 'number' && Number.isFinite(k) && k !== 1 ? Math.max(0.25, Math.min(2, k)) : undefined;
  const cam: CameraSpec = strength === undefined ? { move: spec.move } : { move: spec.move, strength };
  const old = meta.motionDefaults?.camera;
  if (JSON.stringify(old ?? { move: 'none' }) !== JSON.stringify(cam)) {
    // Locked photo pages that follow the album default keep what they had (absent default = none).
    for (const p of pages) if (p.locked && p.type !== 'video' && !hasOwnCamera(p)) p.motion = { ...(p.motion ?? {}), camera: old ? { ...old } : { move: 'none' } };
  }
  const rest = { ...(meta.motionDefaults ?? {}) };
  delete rest.camera;
  if (cam.move !== 'none') meta.motionDefaults = { ...rest, camera: cam };
  else if (Object.keys(rest).length) meta.motionDefaults = rest;
  else delete meta.motionDefaults;
  if (!override) return [];
  const cleared = allPagesTargets(pages, hasOwnCamera, true, (p) => isVideo(p) || !hasOwnCamera(p));
  for (const i of cleared) {
    const p = pages[i];
    if (!p.motion) continue;
    delete p.motion.camera;
    if (!Object.keys(p.motion).length) delete p.motion;
  }
  return cleared;
}
