/**
 * albumAudio.ts — the ALBUM AUDIO engine (add-on; contract src/types/video.types.ts).
 * -----------------------------------------------------------------------------
 * Plays `meta.audioClips` (up to 3 lanes of music-library clips) against the SHOW CLOCK
 * (showClock.ts). ONE implementation for the editor's Audio tab, the Preview and "Save video",
 * so a clip sounds at the same moment in all three. Clips play exactly where placed, with
 * their volume and fades, and are never ducked. They are the album's only music (the old
 * looping "Background" playlist is converted into clips — engine/playlistClips.ts).
 *
 * HOW TO USE
 *   const audio = new AlbumAudio();             // own AudioContext, audible on the speakers
 *   await audio.load(meta.audioClips);          // decode the tracks (shared cache, videoMix.ts) + pitch-kept copies
 *   audio.start(showSec);                       // play from show time `showSec`, now
 *   audio.update(clips);                        // live edits while playing (re-schedules)
 *   audio.seek(showSec) / audio.stop();         // jump / stop (short de-click fade)
 *   audio.position();                           // the show time it is playing now (null: stopped)
 *   audio.dispose();
 *
 *   Recording: new AlbumAudio({ context: ctx, output: recDest, audible: false }) — into a node of
 *   a context you own (shared with the video pages' sound); start(0, ctxTime)
 *   lines the clock up with the recorder's.
 *
 * Scheduling math (which clip, offset, delay, gain envelope) is videoMix.ts' pure clipPlan().
 *
 * SPEED (clip.speed ≠ 1): the clip plays from its pitch-kept time-stretched copy (videoMix.ts
 * stretchTrack → main-process ffmpeg atempo, cached). Until that copy is ready it plays from the
 * plain track with playbackRate = speed (same timing, pitch shifted), and is swapped over as soon
 * as the copy arrives (a re-schedule from the current position). load() waits for the copies a
 * little (`stretchWaitMs`; "Save video" waits for them).
 */
import type { AlbumAudioClip } from '@shared/video.types';
import { clipPlan, decodeTrack, decodedTrack, stretchTrack, stretchedFor } from '@/engine/videoMix';
import { clipSpeed } from '@/engine/videoPages';

export interface AlbumAudioOptions {
  /** Use this context instead of creating one (it is NOT closed by dispose()). */
  context?: AudioContext;
  /** Also feed the clips into this node (the recorder's destination). */
  output?: AudioNode;
  /** On the speakers (default true). */
  audible?: boolean;
}

const LEAD = 0.03; // schedule this far ahead so the first sample is not late
const STOP_FADE = 0.015; // de-click when cutting a clip

interface Running { src: AudioBufferSourceNode; gain: GainNode }

export class AlbumAudio {
  readonly context: AudioContext;
  private readonly ownsContext: boolean;
  private readonly bus: GainNode;
  private readonly speakers: GainNode;
  private streamDest: MediaStreamAudioDestinationNode | null = null;
  private clips: AlbumAudioClip[] = [];
  private key = '';
  private running: Running[] = [];
  /** While playing: show time `showT` was at context time `ctxT`. */
  private anchor: { showT: number; ctxT: number } | null = null;
  private disposed = false;

  private readonly audible: boolean;
  constructor(opts: AlbumAudioOptions = {}) {
    this.audible = opts.audible !== false;
    this.ownsContext = !opts.context;
    this.context = opts.context ?? new AudioContext();
    this.bus = this.context.createGain();
    this.speakers = this.context.createGain();
    this.speakers.gain.value = opts.audible === false ? 0 : 1;
    this.bus.connect(this.speakers).connect(this.context.destination);
    if (opts.output) this.bus.connect(opts.output);
  }

  /** Preview mute (add-on): silence the speakers without stopping (an inaudible player stays silent). */
  setMuted(muted: boolean): void {
    if (this.audible) this.speakers.gain.setTargetAtTime(muted ? 0 : 1, this.context.currentTime, 0.02);
  }
  get playing(): boolean { return !!this.anchor; }
  get hasClips(): boolean { return this.clips.length > 0; }

  /**
   * Set the clips and decode their tracks (failures are skipped silently). Also waits up to
   * `stretchWaitMs` (default 4 s) for the pitch-kept copies of sped-up / slowed clips; any not
   * ready by then start pitch-shifted and swap over when ready.
   */
  async load(clips: AlbumAudioClip[] | undefined, opts: { stretchWaitMs?: number } = {}): Promise<void> {
    this.clips = (clips ?? []).map((c) => ({ ...c }));
    this.key = keyOf(this.clips);
    const stretch = this.stretchAll();
    await this.decodeAll();
    const wait = Math.max(0, opts.stretchWaitMs ?? 4000);
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([stretch, new Promise<void>((r) => { timer = setTimeout(r, wait); })]);
    if (timer) clearTimeout(timer);
  }

  /** Live edit: new clip list (re-scheduled now, and again once new tracks are decoded). */
  update(clips: AlbumAudioClip[] | undefined): void {
    if (this.disposed) return;
    const next = (clips ?? []).map((c) => ({ ...c }));
    const k = keyOf(next);
    if (k === this.key) return;
    this.clips = next; this.key = k;
    const p = this.position();
    if (p !== null) this.start(p); // (start() re-schedules again once new tracks / copies are ready)
    else { void this.decodeAll(); void this.stretchAll(); } // fetch ahead for the next Play
  }

  /** Play from show time `showSec`, at context time `at` (default: now + a short lead). */
  start(showSec: number, at?: number): void {
    if (this.disposed) return;
    this.stopSources();
    void this.context.resume().catch(() => {});
    const ctxT = at ?? this.context.currentTime + LEAD;
    const anchor = { showT: Math.max(0, showSec), ctxT };
    this.anchor = anchor;
    this.schedule();
    // Started before every track was decoded (Play right after load / a mount) or before a clip's
    // pitch-kept copy was ready: those clips were skipped / play pitch-shifted — re-schedule once
    // more of them are ready (only then: a track or copy that fails must not loop here).
    const before = this.readiness();
    if (before < this.clips.length * 2) {
      const recheck = () => {
        if (this.disposed || this.anchor !== anchor || this.readiness() <= before) return;
        const p = this.position();
        if (p !== null) this.start(p);
      };
      void this.decodeAll().then(recheck);
      void this.stretchAll().then(recheck);
    }
  }

  /** Jump (only while playing). */
  seek(showSec: number): void { if (this.anchor) this.start(showSec); }

  /** Stop all clips (short fade, or `fadeSec`). */
  stop(fadeSec = STOP_FADE): void {
    this.anchor = null;
    this.stopSources(fadeSec);
  }

  /** The show time playing now, or null when stopped. */
  position(): number | null {
    const a = this.anchor;
    return a ? a.showT + (this.context.currentTime - a.ctxT) : null;
  }

  setAudible(on: boolean): void {
    const t = this.context.currentTime;
    this.speakers.gain.cancelScheduledValues(t);
    this.speakers.gain.setTargetAtTime(on ? 1 : 0, t, 0.01);
  }

  stream(): MediaStream {
    if (!this.streamDest) {
      this.streamDest = this.context.createMediaStreamDestination();
      this.bus.connect(this.streamDest);
    }
    return this.streamDest.stream;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    setTimeout(() => {
      try { this.bus.disconnect(); } catch { /* noop */ }
      if (this.ownsContext) void this.context.close().catch(() => {});
    }, 60);
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private async decodeAll(): Promise<void> {
    const tracks = [...new Set(this.clips.map((c) => c.track).filter(Boolean))];
    await Promise.allSettled(tracks.map((p) => decodeTrack(this.context, p)));
  }

  /** The source region a clip plays (its `to` capped by the decoded track's length, when known). */
  private region(c: AlbumAudioClip): { from: number; to: number } {
    const d = decodedTrack(c.track)?.duration;
    return { from: c.from, to: d !== undefined ? Math.min(c.to, d) : c.to };
  }

  /** Ask for the pitch-kept copy of every clip with a speed ≠ 1 (shared, cached). */
  private async stretchAll(): Promise<void> {
    const jobs = this.clips.filter((c) => c.track && Math.abs(clipSpeed(c) - 1) > 1e-6).map((c) => {
      const r = this.region(c);
      return stretchTrack(this.context, c.track, clipSpeed(c), r.from, r.to);
    });
    await Promise.allSettled(jobs);
  }

  /** Clips with a speed that will play WITHOUT their pitch-kept copy right now (pitch-shifted stand-in). */
  pitchShiftedCount(): number {
    return this.clips.filter((c) => {
      const sp = clipSpeed(c);
      if (!c.track || Math.abs(sp - 1) < 1e-6) return false;
      const r = this.region(c);
      return !stretchedFor(c.track, sp, r.from, r.to);
    }).length;
  }

  /** 2 per clip when fully ready (track decoded + pitch-kept copy when it needs one), less while not. */
  private readiness(): number {
    let n = 0;
    for (const c of this.clips) {
      if (!c.track || !decodedTrack(c.track)) continue;
      n += 1;
      const sp = clipSpeed(c);
      if (Math.abs(sp - 1) < 1e-6) { n += 1; continue; }
      const r = this.region(c);
      if (stretchedFor(c.track, sp, r.from, r.to)) n += 1;
    }
    return n;
  }

  private stopSources(fadeSec = STOP_FADE): void {
    const t = this.context.currentTime;
    for (const r of this.running) {
      try {
        r.gain.gain.cancelScheduledValues(t);
        r.gain.gain.setValueAtTime(r.gain.gain.value, t);
        r.gain.gain.linearRampToValueAtTime(0, t + fadeSec);
        r.src.stop(t + fadeSec + 0.005);
      } catch { /* not started / already stopped */ }
      r.src.onended = () => { try { r.src.disconnect(); r.gain.disconnect(); } catch { /* noop */ } };
    }
    this.running = [];
  }

  /** Schedule every clip that is live or still to come, against the anchor. */
  private schedule(): void {
    const a = this.anchor;
    if (!a || this.disposed) return;
    // Plan from the show time at the anchor's context time (which may be slightly ahead).
    const plan = clipPlan(this.clips, a.showT, 1, (p) => decodedTrack(p)?.duration);
    for (const p of plan) {
      const track = decodedTrack(p.track);
      if (!track || p.offset >= track.duration) continue;
      // Speed ≠ 1: the pitch-kept copy when ready (played at 1×), else the track at `speed`.
      const sped = Math.abs(p.speed - 1) > 1e-6;
      const copy = sped ? stretchedFor(p.track, p.speed, p.offset, p.offset + p.duration) : undefined;
      const buf = copy ? copy.buf : track;
      const rate = copy || !sped ? 1 : p.speed; // buffer seconds per context second
      const bufOffset0 = copy ? (p.offset - copy.from) / p.speed : p.offset;
      const src = this.context.createBufferSource();
      src.buffer = buf;
      if (rate !== 1) src.playbackRate.value = rate;
      const g = this.context.createGain();
      const first = p.envelope[0];
      g.gain.setValueAtTime(first ? first.gain : 0, a.ctxT + p.delay);
      for (const pt of p.envelope.slice(1)) g.gain.linearRampToValueAtTime(pt.gain, a.ctxT + pt.dt);
      src.connect(g).connect(this.bus);
      // A start in the past (late anchor) would play from the clip start: skip ahead instead.
      const late = Math.max(0, this.context.currentTime - (a.ctxT + p.delay));
      const offset = bufOffset0 + late * rate;
      const left = Math.min(p.length - late, (buf.duration - offset) / rate); // context seconds
      if (offset >= buf.duration || left <= 0) { try { src.disconnect(); g.disconnect(); } catch { /* noop */ } continue; }
      const when = a.ctxT + p.delay + late;
      src.start(when, offset);
      src.stop(when + left);
      const run: Running = { src, gain: g };
      src.onended = () => {
        this.running = this.running.filter((x) => x !== run);
        try { src.disconnect(); g.disconnect(); } catch { /* noop */ }
      };
      this.running.push(run);
    }
  }
}

function keyOf(clips: AlbumAudioClip[]): string {
  return JSON.stringify(clips.map((c) => [c.track, c.at, c.from, c.to, c.volume, c.fadeIn, c.fadeOut, clipSpeed(c)]));
}
