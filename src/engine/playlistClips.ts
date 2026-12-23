/**
 * playlistClips.ts — the old looping "Background" playlist (meta.slideshowMusic) as Audio-tab clips.
 *
 * The Audio tab's clips (meta.audioClips) are the album's only music now. An album that still has
 * a playlist (set up before, or written by the MCP server's update_album) gets it converted ONCE
 * when it is opened in the editor (components/video/playlistMigration.ts).
 *
 * The clips sound as the playlist did: the playlist ran from show time 0 and looped, so at show
 * time t it was at (t mod its length). Walking the show from 0, each clip goes into the FREE GAPS
 * of the lanes (the lane whose gap at t reaches furthest): it starts where the playlist was at t
 * (a track's start, or mid-track after a gap ended) and lasts to the end of that track, of the
 * gap, or of the show, whichever comes first. Where no lane is free the playlist is skipped (it
 * keeps its place in time). The last clip, cut short by the show's end, gets a short fade-out
 * (like the old playlist's fade at the end).
 *
 * Pure (no DOM, no stores) — unit-tested in videoPages.test.mjs.
 */
import type { AlbumAudioClip } from '@shared/video.types';
import { gapAt, laneGaps, normalizeClip, MAX_LANES, MIN_CLIP } from './videoPages';

export interface PlaylistTrack {
  path: string;
  name: string;
  /** Decoded length in seconds (tracks that failed to decode are left out by the caller). */
  dur: number;
}

/** Hard cap on clips made (a very long show with very short tracks must not loop forever). */
export const PLAYLIST_MAX_CLIPS = 2000;
/** Fade-out (seconds) of the last clip when it is cut short by the show's end. */
export const PLAYLIST_END_FADE = 1.5;

export interface PlaylistClipsResult {
  /** The new clips (to append to the album's). */
  clips: AlbumAudioClip[];
  /** Seconds of the show the playlist covers (the rest had no free lane, or a sliver too short for a clip). */
  covered: number;
  /** Why nothing was placed: no playable track / the show is too short / no lane has room anywhere. */
  reason?: 'no-tracks' | 'too-short' | 'no-room';
}

const EPS = 1e-6;
const floorMs = (n: number) => Math.floor(n * 1000 + 1e-6) / 1000;
const roundMs = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The clips for `tracks` (in order, looping, aligned to the show clock) over a show of `total`
 * seconds, in the free gaps of the lanes next to `clips`. Track lengths are floored to the ms.
 */
export function playlistToClips(
  clips: AlbumAudioClip[], tracks: PlaylistTrack[], total: number, newId: () => string,
): PlaylistClipsResult {
  const usable = tracks.filter((t) => Number.isFinite(t.dur) && floorMs(t.dur) >= MIN_CLIP).map((t) => ({ ...t, dur: floorMs(t.dur) }));
  if (!usable.length) return { clips: [], covered: 0, reason: 'no-tracks' };
  if (!(total >= MIN_CLIP)) return { clips: [], covered: 0, reason: 'too-short' };
  const cycle = usable.reduce((a, t) => a + t.dur, 0);
  /** Where the looping playlist is at show time t: track index + seconds into it. */
  const locate = (t: number) => {
    let off = roundMs(t % cycle);
    let i = 0;
    while (i < usable.length - 1 && off >= usable[i].dur - EPS) { off = roundMs(off - usable[i].dur); i += 1; }
    return { i, off: Math.max(0, Math.min(off, usable[i].dur)) };
  };
  const all = [...clips];
  const out: AlbumAudioClip[] = [];
  let covered = 0;
  let t = 0;
  for (let guard = 0; t < total - EPS && out.length < PLAYLIST_MAX_CLIPS && guard < PLAYLIST_MAX_CLIPS * 4; guard += 1) {
    // The free gap at t that reaches furthest (first lane on ties).
    let lane = -1; let end = 0;
    for (let l = 0; l < MAX_LANES; l += 1) {
      const g = gapAt(all, l, t, total);
      if (g && g[1] > end + EPS) { lane = l; end = g[1]; }
    }
    if (lane < 0) {
      // No lane free at t: jump to the next moment one is (the playlist keeps its place in time).
      let next = Infinity;
      for (let l = 0; l < MAX_LANES; l += 1) {
        const g = laneGaps(all, l, total).find(([a]) => a > t + EPS);
        if (g && g[0] < next) next = g[0];
      }
      if (!Number.isFinite(next)) break;
      t = next;
      continue;
    }
    const { i, off } = locate(t);
    const tr = usable[i];
    const rest = tr.dur - off;
    const len = floorMs(Math.min(rest, end - t, total - t));
    if (len < MIN_CLIP - EPS) {
      // Too short for a clip (the tail of a track, a tiny gap): skip it, silent.
      t = roundMs(t + Math.max(0.001, Math.min(rest, end - t)));
      continue;
    }
    const atShowEnd = t + len >= total - 0.001;
    const cut = len < rest - EPS;
    const c = normalizeClip({
      id: newId(), track: tr.path, name: tr.name, lane, at: t, from: off, to: roundMs(off + len),
      volume: 1, fadeIn: 0, fadeOut: atShowEnd && cut ? Math.min(PLAYLIST_END_FADE, len / 2) : 0,
    });
    out.push(c);
    all.push(c);
    covered += len;
    t = roundMs(t + len);
  }
  if (!out.length) return { clips: [], covered: 0, reason: 'no-room' };
  return { clips: out, covered: roundMs(covered) };
}
