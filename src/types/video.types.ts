/// <reference lib="dom" />
// (↑ VideoMixer below uses DOM types and the main-process typecheck includes this file.)
/**
 * video.types.ts — CONTRACT for VIDEO PAGES + ALBUM AUDIO (an add-on to a photo-album app).
 * -----------------------------------------------------------------------------
 * PebbleAlbum stays a PHOTO album. A video page is an opt-in exception:
 *  - Made only by right-clicking a page → "Convert to video page" (and back).
 *    Folder scanning, album generation, photo tools and the MCP server never
 *    create, pick or edit videos. No MCP tool is added for video; MCP only
 *    reports "video page — not editable" (its static render uses the page look below).
 *  - It holds ONE video plus optional text blocks. No photos, stickers, patterns or shapes.
 *    The page LOOK (whole video): background colour (default black), Fit (contain) / Fill
 *    (cover-crop the page), rotate 0/90/180/270, mirror.
 *  - Cutting, InShot-style (NOT a video editor): `video.cuts` = the KEPT parts of the
 *    source, in play order. Trim the ends, split, delete, duplicate a part. Each PART can
 *    have its own speed (0.25–4×, sound keeps its pitch, muted above SOUND_MAX_SPEED),
 *    gentle stabilization (a cached stabilized copy of the file, made by ffmpeg/vid.stab),
 *    volume, colour filter, and a TRANSITION into the next part (the page-turn styles,
 *    drawn in 2D by src/engine/videoCompositor.ts).
 *  - Transitions OVERLAP the seam: a transition of d seconds runs from d/2 before the seam
 *    to d/2 after it (the outgoing part's last frame / the incoming part's first frame hold
 *    while the other side plays). The page length is unchanged by transitions:
 *    length = Σ (to − from) / speed  (src/engine/videoPages.ts).
 *  - PDF / JPEG / PNG exports: `meta.videoPagesInPrint` — 'skip' (default: left out, the
 *    other pages pair over the printed sequence) or 'frame' (printed as a normal page: the
 *    first frame of the first kept part, with the page look and texts; pairs as usual).
 *  - Preview (slideshow) and "Save video" PLAY it (its parts only): the page stays
 *    up for its length, with the video's own sound (volume / mute); the album
 *    audio clips below play on as placed.
 *
 * ALBUM AUDIO (works with or without video pages): `meta.audioClips` — up to 3
 * lanes of music-library clips placed on the SHOW CLOCK (src/engine/showClock.ts:
 * every page's slot = its page turn + its dwell, in order). They play exactly where
 * placed in the editor's Audio tab, the Preview and "Save video", never ducked.
 * Like video parts, a clip can be split, deleted and given a SPEED (0.25–4×, pitch kept).
 *
 * Shared by: src/stores, src/components/video/*, src/engine/videoMix.ts,
 * src/engine/albumAudio.ts, src/engine/showClock.ts, src/engine/videoPartsPlayer.ts,
 * src/engine/videoCompositor.ts,
 * src/components/canvas/PageTurnScene.vue, src/engine/slideshowMedia.ts,
 * electron/ipc/video.ipc.ts.
 */

import type { PageTurnStyle } from './pebble.types';

/** The page-turn styles (PageTurnStyle — AlbumEditorView TURN_STYLES), reused for transitions between parts. */
export type VideoTransitionStyle = PageTurnStyle;

/** A transition from a part INTO the next one (none = a hard cut). */
export interface VideoTransition {
  style: VideoTransitionStyle;
  /** Wanted length in seconds of OUTPUT time (0.2–2; shortened to fit both parts). */
  sec: number;
}

export type VideoFilterPreset = 'none' | 'vivid' | 'warm' | 'cool' | 'mono' | 'sepia' | 'faded';

/** A part's colour look (2D canvas filter). Absent = none. */
export interface VideoFilter {
  preset?: VideoFilterPreset;
  /** −0.5..0.5 each (0 = unchanged). */
  brightness?: number;
  contrast?: number;
  saturation?: number;
}

/**
 * One KEPT part of the source video (seconds of SOURCE time, to > from) + its own settings.
 * Every setting is optional: absent = the default (so older albums read unchanged).
 */
export interface VideoCut {
  from: number;
  to: number;
  /** Playback speed 0.25–4 (default 1). Its on-screen length = (to − from) / speed. */
  speed?: number;
  /** Plays from the stabilized copy (PageVideo.stabFile) when true. */
  stabilize?: boolean;
  /** This part's sound 0..1 (default 1), on top of PageVideo.volume. */
  volume?: number;
  filter?: VideoFilter;
  /** The transition from this part into the NEXT one (never on the last part). */
  transition?: VideoTransition;
}

export type VideoFit = 'fit' | 'fill';
export type VideoRotate = 0 | 90 | 180 | 270;

/** The video of a video page. Paths are relative to meta.sourceFolder. */
export interface PageVideo {
  /** Inside the photo folder: used in place. Outside: copied to `videos/<name>` first. */
  file: string;
  /** Display size (file rotation applied, NOT the page's `rotate`) and length, read with ffmpeg on import. */
  width: number;
  height: number;
  durationSec: number;
  /** Frame grab (JPEG) for the editor canvas, page thumbnails and page-turn textures. */
  poster: string;
  /** The video's own sound: 0..1 (default 1). 0 = muted. */
  volume: number;
  /** True when the file has an audio stream at all. */
  hasAudio: boolean;
  /**
   * The KEPT parts of the source, in play order, each ≥ MIN_CUT (src/engine/videoPages.ts).
   * Parts may overlap in the source (a duplicated part plays the same region again).
   * Absent = the whole video with default settings.
   */
  cuts?: VideoCut[];
  /** The area of the page outside the video (Fit, or a rotated video): CSS hex colour. Default '#000000'. */
  background?: string;
  /** 'fit' (default): the whole frame on the background colour; 'fill': cover-crop the page. */
  fit?: VideoFit;
  /** Clockwise page rotation of the video (default 0). */
  rotate?: VideoRotate;
  /** Mirror left–right (after the rotation, as seen on the page). */
  flip?: boolean;
  /**
   * The cached stabilized copy of `file` (same timing, sound copied), relative to the photo
   * folder: `.pebble_cache/video-stab/<stem>-<hash>.mp4`. Made on demand (Stabilize); parts with
   * `stabilize` play from it.
   */
  stabFile?: string;
}

/** One audio clip on the album's audio timeline (all times in seconds). */
export interface AlbumAudioClip {
  id: string;
  /** A music-library path (window.pebble.listMusic() → MusicTrack.path). */
  track: string;
  /** Display name, for the timeline. */
  name: string;
  /** Lane 0..2 (up to 3 layered lanes; clips in ONE lane never overlap). */
  lane: number;
  /** Where the clip starts on the SHOW CLOCK (0 = the start of the first page). */
  at: number;
  /** The region of the SOURCE track that plays: from..to (to > from), in seconds of the track. */
  from: number;
  to: number;
  /**
   * Playback speed 0.25–4 (absent = 1; same range and presets as video parts, videoPages.ts).
   * The clip lasts (to − from) / speed on the show clock; the sound keeps its pitch (a cached
   * time-stretched copy made with ffmpeg `atempo`, music.ipc.ts `music:stretch`).
   */
  speed?: number;
  /** 0..1 (default 1). */
  volume: number;
  /** Fade in / fade out lengths (seconds of SHOW time, 0 = none). */
  fadeIn: number;
  fadeOut: number;
}
/** v1 name (clips used to live on a video page); same shape. */
export type VideoAudioClip = AlbumAudioClip;

/** Fields added to AlbumPage (optional, so every existing album stays valid). */
export interface VideoPageFields {
  /** Present (with page.type === 'video') on a video page that has a video. */
  video?: PageVideo;
  /**
   * @deprecated v1 only (never committed): audio clips of ONE video page, `at` on that video.
   * Moved into meta.audioClips on load (showClock.ts migrateV1PageAudio) and deleted.
   */
  audioClips?: AlbumAudioClip[];
}

/** Fields added to AlbumMeta (optional). */
export interface AlbumAudioFields {
  /** The album's audio timeline (the editor's Audio tab). Absent / [] = none. */
  audioClips?: AlbumAudioClip[];
  /**
   * Video pages in PDF / JPEG / PNG (the Export screen and Preview's "Save PDF"):
   * absent / 'skip' = left out (default); 'frame' = printed as a normal page showing the
   * first frame of the first kept part.
   */
  videoPagesInPrint?: 'skip' | 'frame';
}

/** Result of importing a video (main process: copy if needed + ffprobe-like read + poster). */
export interface VideoImportResult {
  ok: boolean;
  error?: string;
  video?: PageVideo;
  /** The renderer could not play this codec: offer "Convert to MP4" (H.264/AAC via bundled ffmpeg). */
  needsConvert?: boolean;
}

/** window.pebble additions (preload) — implemented in electron/ipc/video.ipc.ts. */
export interface VideoApi {
  /** File dialog (any folder) → import into the album: copy into `<sourceFolder>/videos/` when outside it. null = cancelled. */
  pickVideo: (sourceFolder: string) => Promise<VideoImportResult | null>;
  /** Re-encode an imported video to H.264/AAC MP4 next to it (`<stem>.mp4`) and return the new PageVideo. */
  convertVideo: (sourceFolder: string, file: string) => Promise<VideoImportResult>;
  /** A `pebble-media://` (or file) URL the renderer can stream into <video> — never a data URL. */
  videoUrl: (sourceFolder: string, file: string) => Promise<string>;
  /** Poster JPEG as a data URL (≤ 1600 px). */
  readVideoPoster: (sourceFolder: string, poster: string) => Promise<string>;
  /** (Added by part A) convertVideo progress, 0..100 per source `file`. Returns an unsubscribe. */
  onVideoConvertProgress: (cb: (p: { file: string; pct: number }) => void) => () => void;
  /**
   * Make (or reuse) the stabilized copy of `file`: 2 ffmpeg passes (vidstabdetect →
   * vidstabtransform), gentle (≈5 % zoom, limited shift/angle), same timing, sound copied.
   * Nothing is written to the album on failure / cancel (a half-written copy is removed).
   */
  stabilizeVideo: (sourceFolder: string, file: string) => Promise<VideoStabilizeResult>;
  /** Stop a running stabilization of `file` (its promise resolves { ok: false, cancelled: true }). */
  cancelStabilize: (sourceFolder: string, file: string) => Promise<void>;
  /** stabilizeVideo progress, 0..100 per source `file`. Returns an unsubscribe. */
  onVideoStabilizeProgress: (cb: (p: { file: string; pct: number }) => void) => () => void;
  /**
   * A still of `file` at source time `atSec` (upright, ≤ 3840 px): cached JPEG under
   * `.pebble_cache/video-frames/`, returned as a path relative to the photo folder.
   */
  videoFrame: (sourceFolder: string, file: string, atSec: number) => Promise<string>;
}

export interface VideoStabilizeResult {
  ok: boolean;
  /** The copy, relative to the photo folder. */
  stabFile?: string;
  cancelled?: boolean;
  error?: string;
}

/**
 * The SOUND of one video page (src/engine/videoMix.ts): the page player's <video> elements
 * (two: the part playing and the next one, src/engine/videoPartsPlayer.ts), each through its
 * own gain (page volume × part volume × the speed mute), routed through WebAudio so the
 * recorder can capture it. ONE implementation for the editor, the preview and "Save video".
 * Timeline clips are NOT here: they are album-wide (src/engine/albumAudio.ts).
 */
export interface VideoMixer {
  /** Route this element's sound (createMediaElementSource is once per element, for its life). */
  attach(el: HTMLVideoElement): void;
  /** That element's level, 0..1 (smoothed, no clicks). */
  setLevel(el: HTMLVideoElement, level: number): void;
  /** Output: speakers (editor, preview) and/or a MediaStream to record (export). */
  setAudible(on: boolean): void;
  stream(): MediaStream;
  dispose(): void;
}
