/**
 * slideshowMedia.ts
 * -----------------------------------------------------------------------------
 * Slideshow sound + video export (the Movavi/Icecream model):
 *  • SlideshowPlaylist — WebAudio playlist player for the selected music
 *    tracks. Plays them in order and LOOPS back to the first when the show is
 *    longer than the music; fades out on stop. Can also expose a MediaStream
 *    so the exact same audio is muxed into the exported video.
 *  • recordSlideshow — records the live Three.js preview canvas from the first
 *    page to the last (per-page durations + the selected transition), muxed
 *    with the playlist audio. Prefers real MP4 (H.264/AAC via Chromium's
 *    MediaRecorder muxer); falls back to WebM when unavailable.
 *  • Video pages + album audio (add-on, src/types/video.types.ts): the recorder
 *    follows the SHOW CLOCK (showClock.ts) — the same page slots as Preview and
 *    the editor's Audio tab — on the recording AudioContext's time. A video page
 *    plays its cuts from its rest time to its slot end; the album music ducks to
 *    silence under it (keeping its position) and the video's own sound plays
 *    instead; the album audio clips (albumAudio.ts) play where they are placed.
 *    The music, the clips and every video page's sound feed ONE
 *    MediaStreamAudioDestinationNode in ONE AudioContext, so they stay in sync.
 */
import type { AlbumPage, AlbumMeta } from '@shared/pebble.types';
import { pageDuration, showSlots, showTotal } from '@/engine/showClock';
import { AlbumAudio } from '@/engine/albumAudio';

// Moved to showClock.ts (video pages last as long as their cuts); re-exported for existing callers.
export { pageDuration };

/** A video page that has a video to play. */
export function hasPlayableVideo(page: AlbumPage | undefined): boolean {
  return page?.type === 'video' && !!page.video;
}

/** Fade to silence under a video page, back up after it (seconds). */
export const MUSIC_DUCK_SEC = 0.6;

/** Length of the whole show: every page's turn + dwell (the show clock). */
export function slideshowTotalSec(pages: AlbumPage[], meta: AlbumMeta | null): number {
  return showTotal(showSlots(pages, meta));
}

function dataUrlToArrayBuffer(dataUrl: string): ArrayBuffer {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

/** Ordered, looping playlist player over the selected library tracks. */
export class SlideshowPlaylist {
  private ctx: AudioContext;
  private gain: GainNode;
  /** Video-page ducking, after `gain` (so stop()'s fade and the duck never fight). */
  private duckGain: GainNode;
  private ownsContext: boolean;
  private streamDest: MediaStreamAudioDestinationNode | null = null;
  private buffers: AudioBuffer[] = [];
  private source: AudioBufferSourceNode | null = null;
  private idx = 0;
  private playing = false;

  /** `opts.context` / `opts.output`: play inside a shared context into a node (the recorder). */
  constructor(private audible = true, opts: { context?: AudioContext; output?: AudioNode } = {}) {
    this.ownsContext = !opts.context;
    this.ctx = opts.context ?? new AudioContext();
    this.gain = this.ctx.createGain();
    this.duckGain = this.ctx.createGain();
    this.gain.connect(this.duckGain);
    if (this.audible) this.duckGain.connect(this.ctx.destination);
    if (opts.output) this.duckGain.connect(opts.output);
  }

  /** Fade the music to silence (on) or back up (off) — it keeps running, so its position is kept. */
  duck(on: boolean, sec = MUSIC_DUCK_SEC): void {
    const g = this.duckGain.gain;
    const t = this.ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(on ? 0 : 1, t + Math.max(0.01, sec));
  }

  /** Decode all selected tracks (silently skips ones that fail to load). */
  async load(paths: string[]): Promise<number> {
    const out: AudioBuffer[] = [];
    for (const p of paths) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const dataUrl = await window.pebble.readMusicBase64(p);
        // eslint-disable-next-line no-await-in-loop
        out.push(await this.ctx.decodeAudioData(dataUrlToArrayBuffer(dataUrl)));
      } catch { /* unreadable/undecodable track — skip */ }
    }
    this.buffers = out;
    return out.length;
  }

  /** A stream carrying the playlist audio (for the video recorder). */
  stream(): MediaStream {
    if (!this.streamDest) {
      this.streamDest = this.ctx.createMediaStreamDestination();
      this.duckGain.connect(this.streamDest);
    }
    return this.streamDest.stream;
  }

  get hasTracks(): boolean { return this.buffers.length > 0; }

  /** Resume the context; true when audio can actually run (else skip audio). */
  async ensureRunning(): Promise<boolean> {
    try {
      await Promise.race([this.ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
    } catch { /* resume rejected */ }
    return this.ctx.state === 'running';
  }

  /**
   * Play from the top — or from `offsetSec` into the (looping) playlist, so a show started
   * mid-album hears what it would have heard there (video pages: add-on).
   */
  start(offsetSec = 0): void {
    if (!this.buffers.length || this.playing) return;
    this.playing = true;
    const off = this.locate(offsetSec);
    this.gain.gain.setValueAtTime(1, this.ctx.currentTime);
    void this.ctx.resume();
    this.playNext(off);
  }

  /** Jump to `offsetSec` into the (looping) playlist while playing (the editor's Audio tab). */
  seek(offsetSec: number): void {
    if (!this.playing) return;
    const old = this.source;
    this.source = null;
    if (old) { old.onended = null; try { old.stop(); } catch { /* not started */ } }
    const off = this.locate(offsetSec);
    const t = this.ctx.currentTime;
    this.gain.gain.cancelScheduledValues(t);
    this.gain.gain.setValueAtTime(1, t);
    this.playNext(off);
  }

  /** Track index (→ this.idx) and the offset inside it for `offsetSec` into the looping playlist. */
  private locate(offsetSec: number): number {
    this.idx = 0;
    let off = 0;
    const total = this.buffers.reduce((a, b) => a + b.duration, 0);
    if (offsetSec > 0 && total > 0) {
      off = offsetSec % total;
      while (this.idx < this.buffers.length - 1 && off >= this.buffers[this.idx].duration) { off -= this.buffers[this.idx].duration; this.idx += 1; }
    }
    return off;
  }

  private playNext(offset = 0): void {
    if (!this.playing || !this.buffers.length) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffers[this.idx % this.buffers.length];
    src.connect(this.gain);
    src.onended = () => {
      if (!this.playing) return;
      this.idx += 1; // playlist exhausted → loop back to the first track
      this.playNext();
    };
    this.source = src;
    src.start(0, offset);
  }

  /** Fade out (default 1s) and stop. Safe to call repeatedly. */
  stop(fadeSec = 1): void {
    if (!this.playing) return;
    this.playing = false;
    const t = this.ctx.currentTime;
    try {
      this.gain.gain.setValueAtTime(this.gain.gain.value, t);
      this.gain.gain.linearRampToValueAtTime(0, t + fadeSec);
      const src = this.source;
      setTimeout(() => { try { src?.stop(); } catch { /* already stopped */ } }, fadeSec * 1000 + 50);
    } catch { try { this.source?.stop(); } catch { /* noop */ } }
  }

  dispose(): void {
    this.stop(0.01);
    if (this.ownsContext) setTimeout(() => { void this.ctx.close().catch(() => {}); }, 200);
    else setTimeout(() => { try { this.duckGain.disconnect(); } catch { /* noop */ } }, 200);
  }
}

/** Where a video page's sound goes (PageTurnScene.setVideoRoute). null = the preview default. */
export interface VideoRoute {
  context: AudioContext;
  output: AudioNode;
  /** Also on the speakers. */
  audible: boolean;
  /** Start playing as soon as the page is at rest (false: the recorder calls playVideo()). */
  autoPlay: boolean;
}

/** The subset of PageTurnScene the recorder drives. */
export interface SceneHandle {
  jumpTo: (i: number) => Promise<void>;
  turnAndWait: (dir: 1 | -1) => Promise<void>;
  canvasEl: () => HTMLCanvasElement | null;
  setExportSize: (w: number, h: number) => void;
  resetSize: () => void;
  // video pages
  setVideoRoute: (r: VideoRoute | null) => void;
  /** The show clock (seconds) a video page lines its start up with; null = none (start at its first cut). */
  setShowClock: (clock: (() => number) | null) => void;
  /** The live <video> of the page at rest once it is loaded (null: not a video page / failed). */
  liveVideo: () => Promise<HTMLVideoElement | null>;
  playVideo: () => Promise<void>;
  stopVideo: () => void;
}

export interface RecordProgress { page: number; total: number; sec: number; totalSec: number }
export interface RecordResult { blob: Blob; ext: 'mp4' | 'webm'; mime: string }

/** Best supported container: real MP4 (H.264/AAC) when Chromium offers it. */
export function pickRecorderMime(): { mime: string; ext: 'mp4' | 'webm' } {
  const candidates: { mime: string; ext: 'mp4' | 'webm' }[] = [
    { mime: 'video/mp4;codecs="avc1.640028,mp4a.40.2"', ext: 'mp4' },
    { mime: 'video/mp4', ext: 'mp4' },
    { mime: 'video/webm;codecs="vp9,opus"', ext: 'webm' },
    { mime: 'video/webm', ext: 'webm' },
  ];
  for (const c of candidates) if (MediaRecorder.isTypeSupported(c.mime)) return c;
  return { mime: '', ext: 'webm' };
}

let cancelFlag = false;
export function cancelRecording(): void { cancelFlag = true; }

/**
 * Seconds since now on `ctx`'s clock (the audio that goes into the file), or on the wall clock
 * when there is no running context. If the context clock stalls (> 1.5 s without moving while
 * wall time goes on) it continues on the wall clock, so the recording can never hang.
 */
function recordingClock(ctx: AudioContext | null): () => number {
  const w0 = performance.now();
  const c0 = ctx?.currentTime ?? 0;
  let wall = !ctx; let base = 0; let baseW = w0;
  let lastC = c0; let lastCw = w0;
  return () => {
    const w = performance.now();
    if (!wall && ctx) {
      const c = ctx.currentTime;
      if (c !== lastC) { lastC = c; lastCw = w; return c - c0; }
      if (w - lastCw < 1500) return c - c0;
      wall = true; base = lastC - c0; baseW = lastCw; // stalled: carry on with wall time
    }
    return base + (w - baseW) / 1000;
  };
}

/**
 * Record the slideshow start → end in real time at ~1080p, with music.
 * The result is EXACTLY what the play button shows: same transitions, same
 * page slots (the show clock), same playlist (looped if short, faded out at
 * the end), the same album audio clips and video pages.
 */
export async function recordSlideshow(
  scene: SceneHandle, pages: AlbumPage[], meta: AlbumMeta,
  musicPaths: string[], onProgress: (p: RecordProgress) => void,
): Promise<RecordResult | null> {
  cancelFlag = false;
  const aspect = (meta.albumWidth || 3) / (meta.albumHeight || 2);
  const W = 1920;
  const H = Math.round(W / aspect / 2) * 2;
  const slots = showSlots(pages, meta);
  const totalSec = showTotal(slots);

  // ONE context + ONE destination for everything audible in the file: the album
  // music (ducked under video pages), the album audio clips and each video page's
  // own sound (videoMix.ts).
  // 48 kHz: the context otherwise runs at the output device's rate, and at 96 kHz
  // (common on Macs with pro audio set-ups) Chromium's AAC encoder fails to start
  // ("Encoder initialization failed") — the export came out as an EMPTY file.
  const actx = new AudioContext({ sampleRate: 48000 });
  const recDest = actx.createMediaStreamDestination();
  const playlist = new SlideshowPlaylist(false, { context: actx, output: recDest }); // silent while exporting
  await playlist.load(musicPaths);
  const clips = meta.audioClips ?? [];
  const album = clips.length ? new AlbumAudio({ context: actx, output: recDest, audible: false }) : null;
  await album?.load(clips);
  const hasVideo = pages.some(hasPlayableVideo);
  // Only mux audio when the context actually runs — a suspended context feeds
  // MediaRecorder no frames and stalls the whole recording forever.
  const audioOk = (playlist.hasTracks || hasVideo || !!album) && (await playlist.ensureRunning());
  // Video pages: their sound goes into the recording, not the speakers; they start when told.
  scene.setVideoRoute({ context: actx, output: recDest, audible: false, autoPlay: false });
  const cleanup = () => {
    scene.stopVideo();
    scene.setShowClock(null);
    scene.setVideoRoute(null);
    playlist.dispose();
    album?.dispose();
    setTimeout(() => { void actx.close().catch(() => {}); }, 300);
    scene.resetSize();
  };

  scene.setExportSize(W, H);
  await scene.jumpTo(0);
  await new Promise((r) => setTimeout(r, 300)); // let the first page settle

  const canvas = scene.canvasEl();
  if (!canvas) { cleanup(); return null; }
  const stream = canvas.captureStream(30);
  if (audioOk) {
    for (const t of recDest.stream.getAudioTracks()) stream.addTrack(t);
  }

  const { mime, ext } = pickRecorderMime();
  const rec = new MediaRecorder(stream, {
    ...(mime ? { mimeType: mime } : {}),
    videoBitsPerSecond: 12_000_000,
    audioBitsPerSecond: 192_000,
  });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise<void>((res) => { rec.onstop = () => res(); });

  rec.start(250);
  // Show time 0 = now on the recording context: everything below follows this clock.
  const clock = recordingClock(audioOk ? actx : null);
  scene.setShowClock(clock);
  playlist.start();
  album?.start(0, actx.currentTime);
  /** Wait until show time `t` (cancellable). */
  const until = async (t: number) => {
    while (clock() < t) {
      if (cancelFlag) throw new Error('cancelled');
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, Math.max(5, Math.min(50, (t - clock()) * 1000))));
    }
  };

  // No album audio clips and no video pages: nothing has to stay in step with the clock, so —
  // as before the show clock — each page rests its whole dwell after its turn ended (a turn
  // slower than its slot's turnIn, e.g. big pages to render, does not shorten the page).
  const lenient = !album && !hasVideo;
  let lag = 0;
  try {
    for (let i = 0; i < pages.length; i += 1) {
      const slot = slots[i];
      if (i > 0) {
        // The turn into page i starts at its slot start (= the previous page's end).
        // eslint-disable-next-line no-await-in-loop
        await scene.turnAndWait(1);
        if (cancelFlag) throw new Error('cancelled');
      }
      if (lenient) lag = Math.max(lag, clock() - (slot.start + slot.turnIn));
      onProgress({ page: i + 1, total: pages.length, sec: clock(), totalSec });
      // A video page: play its cuts (normal rate) under ducked music until its slot ends.
      // eslint-disable-next-line no-await-in-loop
      // A video that loads slowly (up to its 10 s load timeout) must not hold the page past its
      // slot — the clock would then squeeze the pages after it: wait at most until the slot ends.
      const video = hasPlayableVideo(pages[i])
        ? await Promise.race([scene.liveVideo(), until(slot.end).then(() => null)])
        : null;
      if (video) {
        playlist.duck(true);
        // eslint-disable-next-line no-await-in-loop
        await scene.playVideo(); // lines its start up with the clock (slot rest time)
      }
      // eslint-disable-next-line no-await-in-loop
      await until(slot.end + lag);
      if (video && i < pages.length - 1) playlist.duck(false); // music back up as the page turns (the turn freezes the last frame)
    }
    playlist.stop(1.2); // musical fade-out at the very end
    album?.stop(1.2);
    await new Promise((r) => setTimeout(r, 1300));
  } catch {
    try { rec.stop(); } catch { /* noop */ }
    await done.catch(() => {});
    cleanup();
    return null; // cancelled
  }

  try { rec.requestData(); } catch { /* noop */ }
  rec.stop();
  // Watchdog: never hang on a recorder that won't finalize — the chunks we
  // already collected still form a playable file.
  await Promise.race([done, new Promise((r) => setTimeout(r, 8000))]);
  cleanup();
  return { blob: new Blob(chunks, { type: rec.mimeType || mime || 'video/webm' }), ext, mime: rec.mimeType };
}
