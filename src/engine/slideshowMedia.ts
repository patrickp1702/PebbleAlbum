/**
 * slideshowMedia.ts
 * -----------------------------------------------------------------------------
 * Slideshow video export (the Movavi/Icecream model):
 *  • recordSlideshow — records the live Three.js preview canvas from the first
 *    page to the last (per-page durations + the selected transition), muxed
 *    with the album audio. Prefers real MP4 (H.264/AAC via Chromium's
 *    MediaRecorder muxer); falls back to WebM when unavailable.
 *  • The album's music is its audio clips (meta.audioClips, the editor's Audio
 *    tab). The old looping "Background" playlist (meta.slideshowMusic) is no
 *    longer played: it is converted into clips when the album opens
 *    (engine/playlistClips.ts).
 *  • Video pages + album audio (add-on, src/types/video.types.ts): the recorder
 *    follows the SHOW CLOCK (showClock.ts) — the same page slots as Preview and
 *    the editor's Audio tab — on the recording AudioContext's time. A video page
 *    plays its cuts from its rest time to its slot end with its own sound; the
 *    album audio clips (albumAudio.ts) play where they are placed.
 *    The clips and every video page's sound feed ONE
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

/** Length of the whole show: every page's turn + dwell (the show clock). */
export function slideshowTotalSec(pages: AlbumPage[], meta: AlbumMeta | null): number {
  return showTotal(showSlots(pages, meta));
}

/** Resume `ctx`; true when audio can actually run (else the recording skips audio). */
async function ensureRunning(ctx: AudioContext): Promise<boolean> {
  try {
    await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
  } catch { /* resume rejected */ }
  return ctx.state === 'running';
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
export interface RecordResult {
  blob: Blob; ext: 'mp4' | 'webm'; mime: string;
  /** Album audio clips with a speed that went into the file pitch-shifted (their pitch-kept copy could not be made). */
  pitchShifted?: number;
}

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
 * page slots (the show clock), the same album audio clips (faded out at the
 * end) and video pages.
 */
export async function recordSlideshow(
  scene: SceneHandle, pages: AlbumPage[], meta: AlbumMeta,
  onProgress: (p: RecordProgress) => void,
): Promise<RecordResult | null> {
  cancelFlag = false;
  const aspect = (meta.albumWidth || 3) / (meta.albumHeight || 2);
  const W = 1920;
  const H = Math.round(W / aspect / 2) * 2;
  const slots = showSlots(pages, meta);
  const totalSec = showTotal(slots);

  // ONE context + ONE destination for everything audible in the file: the album
  // audio clips and each video page's own sound (videoMix.ts).
  // 48 kHz: the context otherwise runs at the output device's rate, and at 96 kHz
  // (common on Macs with pro audio set-ups) Chromium's AAC encoder fails to start
  // ("Encoder initialization failed") — the export came out as an EMPTY file.
  const actx = new AudioContext({ sampleRate: 48000 });
  const recDest = actx.createMediaStreamDestination();
  const clips = meta.audioClips ?? [];
  const album = clips.length ? new AlbumAudio({ context: actx, output: recDest, audible: false }) : null;
  // Wait for the pitch-kept copies of clips with a speed (ffmpeg, cached): the file should not carry the
  // pitch-shifted stand-in. Cancellable; the progress bar shows 0 meanwhile.
  if (album) {
    let loaded = false;
    const loading = album.load(clips, { stretchWaitMs: 180_000 }).finally(() => { loaded = true; });
    onProgress({ page: 1, total: pages.length, sec: 0, totalSec });
    while (!loaded) {
      if (cancelFlag) { album.dispose(); setTimeout(() => { void actx.close().catch(() => {}); }, 300); return null; }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 150));
    }
    await loading.catch(() => {});
  }
  const pitchShifted = album?.pitchShiftedCount() ?? 0;
  const hasVideo = pages.some(hasPlayableVideo);
  // Only mux audio when the context actually runs — a suspended context feeds
  // MediaRecorder no frames and stalls the whole recording forever.
  const audioOk = (hasVideo || !!album) && (await ensureRunning(actx));
  // Video pages: their sound goes into the recording, not the speakers; they start when told.
  scene.setVideoRoute({ context: actx, output: recDest, audible: false, autoPlay: false });
  const cleanup = () => {
    scene.stopVideo();
    scene.setShowClock(null);
    scene.setVideoRoute(null);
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
      // A video page: play its cuts (normal rate, its own sound) until its slot ends.
      // eslint-disable-next-line no-await-in-loop
      // A video that loads slowly (up to its 10 s load timeout) must not hold the page past its
      // slot — the clock would then squeeze the pages after it: wait at most until the slot ends.
      const video = hasPlayableVideo(pages[i])
        ? await Promise.race([scene.liveVideo(), until(slot.end).then(() => null)])
        : null;
      // eslint-disable-next-line no-await-in-loop
      if (video) await scene.playVideo(); // lines its start up with the clock (slot rest time)
      // eslint-disable-next-line no-await-in-loop
      await until(slot.end + lag);
    }
    album?.stop(1.2); // musical fade-out at the very end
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
  return { blob: new Blob(chunks, { type: rec.mimeType || mime || 'video/webm' }), ext, mime: rec.mimeType, ...(pitchShifted ? { pitchShifted } : {}) };
}
