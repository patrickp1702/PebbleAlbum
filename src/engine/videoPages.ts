/**
 * videoPages.ts — pure helpers for VIDEO PAGES and the ALBUM AUDIO timeline
 * (contract: src/types/video.types.ts). No value imports: unit-tested with plain node
 * (videoPages.test.mjs).
 * -----------------------------------------------------------------------------
 * A separate add-on: the photo engine never imports this. Holds:
 *  • page conversion rules;
 *  • CUTS — the kept parts of a page's video (InShot-style trim / split / delete / duplicate)
 *    with their settings (speed, stabilize, volume, filter, transition into the next part),
 *    the mapping between OUTPUT time (the parts played end to end, each at its speed) and
 *    SOURCE time, the transition windows over the seams, and the page look;
 *  • the audio-lane rules of the album audio timeline:
 *      at most MAX_LANES lanes; clips in one lane never overlap; a clip never runs past
 *      `limit` (the show length when edited), nor its source region past the end of its
 *      track (when the track length is known); trimming the LEFT edge moves `from` and
 *      `at` together (audio stays aligned). A clip's SPEED (same range as video parts)
 *      makes it last (to − from) / speed on the show clock; from / to stay SOURCE seconds.
 */
import type { AlbumPage } from '@shared/pebble.types';
import type {
  AlbumAudioClip, PageVideo, VideoCut, VideoFilter, VideoFilterPreset, VideoFit, VideoRotate, VideoTransition, VideoTransitionStyle,
} from '@shared/video.types';

/** layoutId of a video page (no layout; LayoutPicker / getLayout fall back safely). */
export const VIDEO_LAYOUT_ID = 'video';
export const MAX_LANES = 3;
/** Shortest audio clip the timeline keeps (seconds). */
export const MIN_CLIP = 0.2;
/** Shortest kept video part (seconds). */
export const MIN_CUT = 0.2;
const EPS = 1e-6;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function isVideoPage(p: AlbumPage | undefined | null): boolean {
  return !!p && p.type === 'video';
}
/** Pages that can become a video page (covers stay photo pages). */
export function canBecomeVideoPage(p: AlbumPage | undefined | null): boolean {
  return !!p && p.type !== 'video' && p.type !== 'cover' && p.type !== 'back_cover';
}
/** Things a conversion throws away (the caller confirms first when any). */
export function conversionLosses(p: AlbumPage): { photos: number; decorations: number } {
  return { photos: p.images.length, decorations: p.decorations.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cuts (kept parts of a page's video) + their per-part settings
// ─────────────────────────────────────────────────────────────────────────────
// OUTPUT time = the parts played end to end, each at its speed: a part lasts
// (to − from) / speed on screen. Transitions overlap the seams (they never change the
// length): see transitionAt / transitionWindow.

export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4;
/** The Speed menu's presets. */
export const SPEED_PRESETS = [0.5, 1, 1.2, 1.3, 1.5, 2, 3, 4] as const;
/**
 * Above this speed a part plays silent: Chromium's time-stretcher (WSOLA, pitch kept) is
 * still intelligible at 3×, at 4× it is mostly chatter.
 */
export const SOUND_MAX_SPEED = 3;
export const TRANSITION_STYLES: readonly VideoTransitionStyle[] = ['curl', 'slide', 'push', 'fade', 'zoom', 'flip_up', 'hard'];
export const TRANSITION_DEFAULT_SEC = 0.5;
export const TRANSITION_MIN_SEC = 0.2;
export const TRANSITION_MAX_SEC = 2;
export const FILTER_PRESETS: readonly VideoFilterPreset[] = ['none', 'vivid', 'warm', 'cool', 'mono', 'sepia', 'faded'];
const round2 = (n: number) => Math.round(n * 100) / 100;
const clampN = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
};

/** A part's speed (default 1), clamped into SPEED_MIN..SPEED_MAX. */
export function partSpeed(c: Pick<VideoCut, 'speed'> | undefined | null): number {
  return clampN(c?.speed ?? 1, SPEED_MIN, SPEED_MAX, 1);
}
/** The part's sound level: its volume, 0 above SOUND_MAX_SPEED. */
export function partLevel(c: VideoCut | undefined | null): number {
  if (!c) return 1;
  if (partSpeed(c) > SOUND_MAX_SPEED + EPS) return 0;
  return clampN(c.volume ?? 1, 0, 1, 1);
}

const cutLen = (c: VideoCut) => Math.max(0, c.to - c.from);
/** A part's on-screen length (source length / speed). */
export const partOutLen = (c: VideoCut) => cutLen(c) / partSpeed(c);

/** A valid filter, or undefined when it changes nothing. */
export function sanitizeFilter(f: VideoFilter | undefined | null): VideoFilter | undefined {
  if (!f || typeof f !== 'object') return undefined;
  const out: VideoFilter = {};
  if (f.preset && f.preset !== 'none' && FILTER_PRESETS.includes(f.preset)) out.preset = f.preset;
  for (const k of ['brightness', 'contrast', 'saturation'] as const) {
    const v = round2(clampN(f[k], -0.5, 0.5, 0));
    if (Math.abs(v) > EPS) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}
/** A valid transition, or undefined (none / unknown style). */
export function sanitizeTransition(t: VideoTransition | undefined | null): VideoTransition | undefined {
  if (!t || typeof t !== 'object' || !TRANSITION_STYLES.includes(t.style)) return undefined;
  return { style: t.style, sec: round2(clampN(t.sec, TRANSITION_MIN_SEC, TRANSITION_MAX_SEC, TRANSITION_DEFAULT_SEC)) };
}
/** One part with only valid, non-default settings (from / to untouched). */
function cleanPart(c: VideoCut, from: number, to: number, last: boolean): VideoCut {
  const out: VideoCut = { from, to };
  const sp = round2(partSpeed(c));
  if (Math.abs(sp - 1) > EPS) out.speed = sp;
  if (c.stabilize === true) out.stabilize = true;
  const vol = round2(clampN(c.volume ?? 1, 0, 1, 1));
  if (vol < 1 - EPS) out.volume = vol;
  const f = sanitizeFilter(c.filter);
  if (f) out.filter = f;
  const t = last ? undefined : sanitizeTransition(c.transition);
  if (t) out.transition = t;
  return out;
}

/**
 * Valid cuts for a video of length `dur`: each clamped into 0..dur, rounded to ms, ≥ MIN_CUT,
 * play order kept, settings validated (defaults dropped; no transition after the last part).
 * Parts MAY overlap in the source (a duplicated part plays the same region again).
 * Nothing valid → the whole video.
 */
export function sanitizeCuts(cuts: VideoCut[] | undefined | null, dur: number): VideoCut[] {
  const D = Math.max(0, dur || 0);
  const kept: { c: VideoCut; from: number; to: number }[] = [];
  for (const c of cuts ?? []) {
    if (!c || !Number.isFinite(c.from) || !Number.isFinite(c.to)) continue;
    const from = round3(Math.max(0, Math.min(D, c.from)));
    const to = round3(Math.max(0, Math.min(D, c.to)));
    if (to - from < MIN_CUT - EPS) continue;
    kept.push({ c, from, to });
  }
  if (!kept.length) return [{ from: 0, to: round3(D) }];
  return kept.map((k, i) => cleanPart(k.c, k.from, k.to, i === kept.length - 1));
}

/** The cuts a page plays (the whole video when it has none). [] without a video. */
export function videoCuts(v: Pick<PageVideo, 'durationSec' | 'cuts'> | undefined | null): VideoCut[] {
  if (!v || !(v.durationSec > 0)) return [];
  return sanitizeCuts(v.cuts, v.durationSec);
}

/** Output length of a list of cuts (the parts played end to end, each at its speed). */
export function cutsLength(cuts: VideoCut[]): number {
  return round3(cuts.reduce((a, c) => a + partOutLen(c), 0));
}

/** How long a page's video plays (its cuts), 0 without a video. */
export function videoOutputLength(v: Pick<PageVideo, 'durationSec' | 'cuts'> | undefined | null): number {
  return cutsLength(videoCuts(v));
}

/** Output time at which each cut starts. */
export function cutOffsets(cuts: VideoCut[]): number[] {
  const out: number[] = []; let t = 0;
  for (const c of cuts) { out.push(t); t += partOutLen(c); }
  return out;
}

/** The cut playing at output time `tOut` (a seam belongs to the NEXT cut; the very end to the last). */
export function cutIndexAt(cuts: VideoCut[], tOut: number): number {
  if (!cuts.length) return -1;
  let t = 0;
  for (let i = 0; i < cuts.length; i += 1) {
    t += partOutLen(cuts[i]);
    if (tOut < t - EPS) return i;
  }
  return cuts.length - 1;
}

/** Output time → { cut index, SOURCE time }; `tOut` is clamped into 0..output length. */
export function outToSrc(cuts: VideoCut[], tOut: number): { index: number; src: number } {
  if (!cuts.length) return { index: -1, src: 0 };
  const len = cutsLength(cuts);
  const t = Math.max(0, Math.min(len, tOut || 0));
  const i = cutIndexAt(cuts, t);
  const off = cutOffsets(cuts)[i];
  return { index: i, src: Math.min(cuts[i].to, cuts[i].from + (t - off) * partSpeed(cuts[i])) };
}

/**
 * SOURCE time → output time, preferring cut `hint` (the one playing) when it contains `src`.
 * null when `src` is in a removed part.
 */
export function srcToOut(cuts: VideoCut[], src: number, hint = -1): number | null {
  const offs = cutOffsets(cuts);
  const inside = (i: number) => src >= cuts[i].from - EPS && src <= cuts[i].to + EPS;
  const i = hint >= 0 && hint < cuts.length && inside(hint) ? hint : cuts.findIndex((_, k) => inside(k));
  if (i < 0) return null;
  return offs[i] + Math.max(0, Math.min(cutLen(cuts[i]), src - cuts[i].from)) / partSpeed(cuts[i]);
}

/** A copy of a part's settings without its transition (the left half of a split / the original of a duplicate). */
function withoutTransition(c: VideoCut): VideoCut {
  const { transition: _t, ...rest } = c;
  return { ...rest, ...(c.filter ? { filter: { ...c.filter } } : {}) };
}

/**
 * Split at output time `tOut` → the new cuts + the index of the right part. Both halves keep
 * the part's settings; its transition (into the next part) stays on the RIGHT half.
 * null: too close to an edge.
 */
export function splitCutsAt(cuts: VideoCut[], tOut: number): { cuts: VideoCut[]; index: number } | null {
  if (!cuts.length) return null;
  const { index: i, src } = outToSrc(cuts, tOut);
  const c = cuts[i];
  if (src - c.from < MIN_CUT - EPS || c.to - src < MIN_CUT - EPS) return null;
  const s = round3(src);
  const right: VideoCut = { ...withoutTransition(c), from: s, to: c.to, ...(c.transition ? { transition: { ...c.transition } } : {}) };
  return { cuts: [...cuts.slice(0, i), { ...withoutTransition(c), from: c.from, to: s }, right, ...cuts.slice(i + 1)], index: i + 1 };
}

/** Duplicate part `i` right after it (the copy takes its transition into the next part). null: unknown `i`. */
export function duplicateCut(cuts: VideoCut[], i: number): { cuts: VideoCut[]; index: number } | null {
  if (i < 0 || i >= cuts.length) return null;
  const c = cuts[i];
  const copy: VideoCut = { ...withoutTransition(c), ...(c.transition ? { transition: { ...c.transition } } : {}) };
  return { cuts: [...cuts.slice(0, i), withoutTransition(c), copy, ...cuts.slice(i + 1)], index: i + 1 };
}

/**
 * How far cut `i`'s `edge` can go: never into a neighbouring kept part of the source (one that
 * lies wholly before / after it — a duplicate overlapping it does not count), never outside
 * 0..dur, ≥ MIN_CUT long.
 */
export function trimBounds(cuts: VideoCut[], i: number, edge: 'start' | 'end', dur: number): [number, number] {
  const c = cuts[i];
  if (edge === 'start') {
    let lo = 0;
    for (const [k, o] of cuts.entries()) if (k !== i && o.to <= c.from + EPS) lo = Math.max(lo, o.to);
    return [lo, c.to - MIN_CUT];
  }
  let hi = Math.max(0, dur || 0);
  for (const [k, o] of cuts.entries()) if (k !== i && o.from >= c.to - EPS) hi = Math.min(hi, o.from);
  return [c.from + MIN_CUT, hi];
}

/** Move cut `i`'s start or end to SOURCE time `src` (clamped by trimBounds; settings kept). null when `i` is unknown. */
export function trimCut(cuts: VideoCut[], i: number, edge: 'start' | 'end', src: number, dur: number): VideoCut[] | null {
  if (i < 0 || i >= cuts.length) return null;
  const [lo, hi] = trimBounds(cuts, i, edge, dur);
  if (hi < lo - EPS) return null;
  const v = round3(Math.max(lo, Math.min(hi, src)));
  return cuts.map((c, k) => (k !== i ? c : edge === 'start' ? { ...c, from: v } : { ...c, to: v }));
}

/** Remove cut `i` (the part is cut out). null for the last remaining cut — a page keeps some video. */
export function deleteCut(cuts: VideoCut[], i: number): VideoCut[] | null {
  if (cuts.length <= 1 || i < 0 || i >= cuts.length) return null;
  return cuts.filter((_, k) => k !== i);
}

/** Apply `patch` (settings) to part `scope`, or to every part when scope is null ("Whole video"). */
export function patchParts(cuts: VideoCut[], scope: number | null, patch: (c: VideoCut, i: number) => VideoCut): VideoCut[] {
  return cuts.map((c, i) => (scope === null || scope === i ? patch({ ...c }, i) : c));
}

/** What to store in `video.cuts`: undefined when the cuts are just the whole video with default settings. */
export function storedCuts(cuts: VideoCut[], dur: number): VideoCut[] | undefined {
  const s = sanitizeCuts(cuts, dur);
  if (s.length === 1 && s[0].from <= EPS && s[0].to >= round3(dur) - EPS && Object.keys(s[0]).length === 2) return undefined;
  return s;
}

// ── Transitions (overlapping the seam) ─────────────────────────────────────────

/**
 * The transition at the seam after part `k` (into part k+1), with its EFFECTIVE length: the
 * wanted seconds, at most the on-screen length of either part (so the halves of two
 * transitions never overlap inside a part). null: none / no next part.
 */
export function transitionAt(cuts: VideoCut[], k: number): { style: VideoTransitionStyle; sec: number } | null {
  if (k < 0 || k >= cuts.length - 1) return null;
  const t = sanitizeTransition(cuts[k].transition);
  if (!t) return null;
  const sec = Math.min(t.sec, partOutLen(cuts[k]), partOutLen(cuts[k + 1]));
  return sec > 0.02 ? { style: t.style, sec } : null;
}

/**
 * The transition being shown at output time `tOut`: seam after part `k` at output time
 * `seam`; it runs over [seam − sec/2, seam + sec/2) and `p` goes 0 → 1 across it.
 */
export function transitionWindow(cuts: VideoCut[], tOut: number): { k: number; seam: number; sec: number; p: number; style: VideoTransitionStyle } | null {
  const offs = cutOffsets(cuts);
  for (let k = 0; k < cuts.length - 1; k += 1) {
    const tr = transitionAt(cuts, k);
    if (!tr) continue;
    const seam = offs[k + 1];
    const a = seam - tr.sec / 2;
    if (tOut >= a - EPS && tOut < seam + tr.sec / 2) return { k, seam, sec: tr.sec, p: Math.max(0, Math.min(1, (tOut - a) / tr.sec)), style: tr.style };
  }
  return null;
}

// ── The page look (whole video) ────────────────────────────────────────────────

export interface VideoLook { background: string; fit: VideoFit; rotate: VideoRotate; flip: boolean }
const HEX = /^#[0-9a-f]{6}$/i;
/** The page look with defaults: black background, Fit, upright, not mirrored. */
export function videoLook(v: Partial<Pick<PageVideo, 'background' | 'fit' | 'rotate' | 'flip'>> | undefined | null): VideoLook {
  const r = Math.round(Number(v?.rotate ?? 0) / 90) * 90;
  return {
    background: typeof v?.background === 'string' && HEX.test(v.background) ? v.background.toLowerCase() : '#000000',
    fit: v?.fit === 'fill' ? 'fill' : 'fit',
    rotate: (((r % 360) + 360) % 360) as VideoRotate,
    flip: v?.flip === true,
  };
}
/** Store the look on `v` with defaults left out (older readers see nothing new). */
export function storeLook(v: PageVideo): void {
  const l = videoLook(v);
  if (l.background !== '#000000') v.background = l.background; else delete v.background;
  if (l.fit === 'fill') v.fit = 'fill'; else delete v.fit;
  if (l.rotate) v.rotate = l.rotate; else delete v.rotate;
  if (l.flip) v.flip = true; else delete v.flip;
}
/** The video's size as shown on the page (the page `rotate` applied). */
export function lookSize(v: Pick<PageVideo, 'width' | 'height' | 'rotate'>): { w: number; h: number } {
  const q = videoLook(v).rotate % 180 !== 0;
  return { w: q ? v.height : v.width, h: q ? v.width : v.height };
}
/** The source time and file of the page's first frame (first part; its stabilized copy when it uses one). */
export function firstFrame(v: PageVideo): { file: string; at: number; part: VideoCut | null } {
  const c = videoCuts(v)[0] ?? null;
  const stab = !!c?.stabilize && !!v.stabFile;
  return { file: stab ? v.stabFile! : v.file, at: c ? c.from : 0, part: c };
}

// ─────────────────────────────────────────────────────────────────────────────
// Album audio lanes
// ─────────────────────────────────────────────────────────────────────────────

/** A clip's speed (absent = 1), clamped into SPEED_MIN..SPEED_MAX like a video part's. */
export function clipSpeed(c: Pick<AlbumAudioClip, 'speed'> | undefined | null): number {
  return partSpeed(c);
}
/** Seconds of SOURCE track a clip plays (to − from). */
export const clipSrcLen = (c: Pick<AlbumAudioClip, 'from' | 'to'>) => Math.max(0, c.to - c.from);
/** A clip's length on the SHOW clock: (to − from) / speed. */
export const clipLen = (c: Pick<AlbumAudioClip, 'from' | 'to' | 'speed'>) => {
  const sp = clipSpeed(c);
  return sp === 1 ? clipSrcLen(c) : clipSrcLen(c) / sp;
};
export const clipEnd = (c: AlbumAudioClip) => c.at + clipLen(c);
/** The SOURCE time a clip plays at show time `t` (from + (t − at) × speed; not range-checked). */
export const clipSrcAt = (c: AlbumAudioClip, t: number) => c.from + (t - c.at) * clipSpeed(c);
/**
 * Positions of a clip with a speed ≠ 1 are kept unrounded (to 1e-9): its end (at + (to − from) /
 * speed) is off the millisecond grid, and rounding `at` / `from` / `to` to ms would make it
 * overlap its neighbour by a hair after a split or a snug move. 1× clips keep the ms grid.
 */
const roundPos = (n: number, sp: number) => (sp === 1 ? round3(n) : Math.round(n * 1e9) / 1e9);

/** The free gaps [start, end) of `lane` (other clips than `excludeId`), within 0..limit. */
export function laneGaps(clips: AlbumAudioClip[], lane: number, limit: number, excludeId?: string): Array<[number, number]> {
  const busy = clips.filter((c) => c.lane === lane && c.id !== excludeId).sort((a, b) => a.at - b.at);
  const gaps: Array<[number, number]> = [];
  let t = 0;
  for (const c of busy) {
    if (c.at > t + EPS) gaps.push([t, Math.min(c.at, limit)]);
    t = Math.max(t, clipEnd(c));
  }
  if (t < limit - EPS) gaps.push([t, limit]);
  return gaps.filter(([a, b]) => b - a > EPS);
}

/** The gap of `lane` containing time `t`, or null when `t` is inside another clip. */
export function gapAt(clips: AlbumAudioClip[], lane: number, t: number, limit: number, excludeId?: string): [number, number] | null {
  return laneGaps(clips, lane, limit, excludeId).find(([a, b]) => t >= a - EPS && t < b - EPS) ?? null;
}

/**
 * Where a clip of length `len` can sit in `lane` near the wanted start `at`: the
 * gap it is dropped into (shifted to fit), else the nearest gap it fits in. null = no room.
 */
export function fitInLane(clips: AlbumAudioClip[], lane: number, at: number, len: number, limit: number, excludeId?: string): number | null {
  if (lane < 0 || lane >= MAX_LANES) return null;
  let best: number | null = null; let bestDist = Infinity; let gap: [number, number] = [0, 0];
  for (const [a, b] of laneGaps(clips, lane, limit, excludeId)) {
    if (b - a < len - EPS) continue;
    const pos = Math.min(Math.max(at, a), b - len);
    const d = Math.abs(pos - at);
    if (d < bestDist) { bestDist = d; best = pos; gap = [a, b]; }
  }
  if (best === null) return null;
  // ms grid when the rounded spot still fits (always for 1× clips); else the exact spot.
  const r = round3(Math.max(0, best));
  return r >= gap[0] - EPS && r + len <= gap[1] + EPS ? r : Math.max(0, Math.round(best * 1e9) / 1e9);
}

/**
 * A new clip for `track` at the playhead: the first lane with room at `playhead`,
 * from the track start, as long as min(track, the gap up to the next clip / `limit`).
 */
export function placeNewClip(
  clips: AlbumAudioClip[], base: Omit<AlbumAudioClip, 'lane' | 'at' | 'from' | 'to'>,
  playhead: number, trackDur: number, limit: number,
): AlbumAudioClip | null {
  const t = Math.min(Math.max(0, playhead), Math.max(0, limit - MIN_CLIP));
  for (let lane = 0; lane < MAX_LANES; lane += 1) {
    const g = gapAt(clips, lane, t, limit);
    if (!g) continue;
    const len = Math.min(trackDur > 0 ? trackDur : limit, g[1] - t);
    if (len < MIN_CLIP - EPS) continue;
    return { ...base, lane, at: round3(t), from: 0, to: round3(len) };
  }
  return null;
}

/** Keep fades inside the clip (fade in + fade out ≤ its show length), volume in 0..1, speed in range (1 = left out). */
export function normalizeClip(c: AlbumAudioClip): AlbumAudioClip {
  const sp = round2(clipSpeed(c));
  const { speed: _s, ...rest } = c;
  const out: AlbumAudioClip = { ...rest };
  if (Math.abs(sp - 1) > EPS) out.speed = sp;
  const k1 = clipSpeed(out);
  const len = clipLen(out);
  let fadeIn = Math.max(0, Math.min(c.fadeIn || 0, len));
  let fadeOut = Math.max(0, Math.min(c.fadeOut || 0, len));
  if (fadeIn + fadeOut > len) { const k = len / (fadeIn + fadeOut); fadeIn *= k; fadeOut *= k; }
  return {
    ...out, at: roundPos(c.at, k1), from: roundPos(c.from, k1), to: roundPos(c.to, k1),
    volume: Math.max(0, Math.min(1, Number.isFinite(c.volume) ? c.volume : 1)),
    fadeIn: round3(fadeIn), fadeOut: round3(fadeOut),
  };
}

/**
 * Apply a patch to clip `id` under the lane rules. Returns the new clip, or null when it
 * can't go there (other lane full at that spot, too short…). `trackDur` (0 = unknown)
 * caps the source region. A SPEED change keeps `at`: a slower clip that would run into the
 * next clip in its lane (or past `limit`) is shortened to end there (its `to` moves).
 */
export function applyClipPatch(
  clips: AlbumAudioClip[], id: string, patch: Partial<AlbumAudioClip>, limit: number, trackDur = 0,
): AlbumAudioClip | null {
  const cur = clips.find((c) => c.id === id);
  if (!cur) return null;
  const next: AlbumAudioClip = { ...cur, ...patch, id };
  if ('speed' in patch) {
    const sp = Number(patch.speed);
    if (patch.speed === undefined || !Number.isFinite(sp) || sp <= 0) delete next.speed;
    else next.speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, sp));
  }
  const sp = clipSpeed(next);
  next.lane = Math.round(next.lane);
  if (next.lane < 0 || next.lane >= MAX_LANES) return null;
  // Source region inside the track.
  next.from = Math.max(0, next.from);
  if (trackDur > 0) next.to = Math.min(next.to, trackDur);
  if (clipLen(next) < MIN_CLIP - EPS) return null;
  const moved = patch.at !== undefined || patch.lane !== undefined;
  const trimmed = patch.from !== undefined || patch.to !== undefined || 'speed' in patch;
  if (moved && !trimmed) {
    // A move keeps the length: find room in the target lane.
    const pos = fitInLane(clips, next.lane, next.at, clipLen(next), limit, id);
    if (pos === null) return null;
    next.at = pos;
  } else if (trimmed) {
    // A trim (or a new speed) stays inside its own gap and the show.
    const g = gapAt(clips, next.lane, Math.max(0, Math.min(cur.at, limit - EPS)), limit, id)
      ?? gapAt(clips, next.lane, Math.max(0, next.at), limit, id);
    if (!g) return null;
    if (next.at < g[0]) { const d = g[0] - next.at; next.at = g[0]; next.from += d * sp; }
    if (clipEnd(next) > g[1]) next.to = next.from + (g[1] - next.at) * sp;
    if (clipLen(next) < MIN_CLIP - EPS) return null;
  }
  return normalizeClip(next);
}

/**
 * Split `clip` at show time `t` → [left, right] (right gets `newId`), or null if `t` is not inside.
 * The cut is at SOURCE time from + (t − at) × speed; both halves keep the speed.
 */
export function splitClip(clip: AlbumAudioClip, t: number, newId: string): [AlbumAudioClip, AlbumAudioClip] | null {
  const sp = clipSpeed(clip);
  const off = t - clip.at;
  if (off < MIN_CLIP || clipLen(clip) - off < MIN_CLIP) return null;
  const src = clip.from + off * sp;
  const left = normalizeClip({ ...clip, to: src, fadeOut: 0 });
  const right = normalizeClip({ ...clip, id: newId, at: t, from: src, fadeIn: 0 });
  return [left, right];
}

/**
 * The halves of a split that should be selected next: the piece BETWEEN two cuts when one is
 * (so "split, split, Delete" removes a middle section in either order), else the right half.
 * A cut = a neighbour in the same lane that touches the clip and continues its source.
 */
export function pickAfterSplit(clips: AlbumAudioClip[], leftId: string, rightId: string): string {
  const touch = (a: AlbumAudioClip, b: AlbumAudioClip) => a.lane === b.lane && a.track === b.track
    && Math.abs(clipEnd(a) - b.at) < 0.002 && Math.abs(a.to - b.from) < 0.002 * Math.max(1, clipSpeed(a));
  const L = clips.find((c) => c.id === leftId); const R = clips.find((c) => c.id === rightId);
  if (!L || !R) return rightId;
  const cutBefore = (c: AlbumAudioClip) => clips.some((o) => o.id !== c.id && touch(o, c));
  const cutAfter = (c: AlbumAudioClip) => clips.some((o) => o.id !== c.id && touch(c, o));
  if (cutBefore(L) && cutAfter(L) && !(cutBefore(R) && cutAfter(R))) return leftId;
  return rightId;
}

/** Format seconds as m:ss (or m:ss.d with `tenths`). */
export function fmtTime(sec: number, tenths = false): string {
  const s = Math.max(0, sec || 0);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return tenths ? `${m}:${r < 10 ? '0' : ''}${r.toFixed(1)}` : `${m}:${String(Math.floor(r)).padStart(2, '0')}`;
}
