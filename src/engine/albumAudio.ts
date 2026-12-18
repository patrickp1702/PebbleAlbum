/**
 * albumAudio.ts — the ALBUM AUDIO engine (add-on; contract src/types/video.types.ts).
 * -----------------------------------------------------------------------------
 * Plays `meta.audioClips` (up to 3 lanes of music-library clips) against the SHOW CLOCK
 * (showClock.ts). ONE implementation for the editor's Audio tab, the Preview and "Save video",
 * so a clip sounds at the same moment in all three. Clips play exactly where placed, with
 * their volume and fades, and are never ducked (the background playlist is — not here).
 *
 * HOW TO USE
 *   const audio = new AlbumAudio();             // own AudioContext, audible on the speakers
 *   await audio.load(meta.audioClips);          // decode the tracks (shared cache, videoMix.ts)
 *   audio.start(showSec);                       // play from show time `showSec`, now
 *   audio.update(clips);                        // live edits while playing (re-schedules)
 *   audio.seek(showSec) / audio.stop();         // jump / stop (short de-click fade)
 *   audio.position();                           // the show time it is playing now (null: stopped)
 *   audio.dispose();
 *
 *   Recording: new AlbumAudio({ context: ctx, output: recDest, audible: false }) — into a node of
 *   a context you own (shared with the playlist and the video pages' sound); start(0, ctxTime)
 *   lines the clock up with the recorder's.
 *
 * Scheduling math (which clip, offset, delay, gain envelope) is videoMix.ts' pure clipPlan().
 */
import type { AlbumAudioClip } from '@shared/video.types';
import { clipPlan, decodeTrack, decodedTrack } from '@/engine/videoMix';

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

  constructor(opts: AlbumAudioOptions = {}) {
    this.ownsContext = !opts.context;
    this.context = opts.context ?? new AudioContext();
    this.bus = this.context.createGain();
    this.speakers = this.context.createGain();
    this.speakers.gain.value = opts.audible === false ? 0 : 1;
    this.bus.connect(this.speakers).connect(this.context.destination);
    if (opts.output) this.bus.connect(opts.output);
  }

  get playing(): boolean { return !!this.anchor; }
  get hasClips(): boolean { return this.clips.length > 0; }

  /** Set the clips and decode their tracks (failures are skipped silently). */
  async load(clips: AlbumAudioClip[] | undefined): Promise<void> {
    this.clips = (clips ?? []).map((c) => ({ ...c }));
    this.key = keyOf(this.clips);
    await this.decodeAll();
  }

  /** Live edit: new clip list (re-scheduled now, and again once new tracks are decoded). */
  update(clips: AlbumAudioClip[] | undefined): void {
    if (this.disposed) return;
    const next = (clips ?? []).map((c) => ({ ...c }));
    const k = keyOf(next);
    if (k === this.key) return;
    this.clips = next; this.key = k;
    const resched = () => { const p = this.position(); if (p !== null) this.start(p); };
    resched(); // (playing: start() re-schedules again once the new tracks are decoded)
    void this.decodeAll();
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
    // Started before every track was decoded (Play right after load / a mount): those clips were
    // skipped by schedule() — re-schedule once more of them are decoded (only then: a track that
    // fails to decode must not loop here).
    const missing = this.clips.filter((c) => c.track && !decodedTrack(c.track)).length;
    if (missing) {
      void this.decodeAll().then(() => {
        if (this.disposed || this.anchor !== anchor) return;
        if (this.clips.filter((c) => c.track && !decodedTrack(c.track)).length >= missing) return;
        const p = this.position();
        if (p !== null) this.start(p);
      });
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
      const buf = decodedTrack(p.track);
      if (!buf || p.offset >= buf.duration) continue;
      const src = this.context.createBufferSource();
      src.buffer = buf;
      const g = this.context.createGain();
      const first = p.envelope[0];
      g.gain.setValueAtTime(first ? first.gain : 0, a.ctxT + p.delay);
      for (const pt of p.envelope.slice(1)) g.gain.linearRampToValueAtTime(pt.gain, a.ctxT + pt.dt);
      src.connect(g).connect(this.bus);
      // A start in the past (late anchor) would play from the clip start: skip ahead instead.
      const late = Math.max(0, this.context.currentTime - (a.ctxT + p.delay));
      const offset = p.offset + late;
      if (offset >= buf.duration || p.duration - late <= 0) { try { src.disconnect(); g.disconnect(); } catch { /* noop */ } continue; }
      src.start(a.ctxT + p.delay + late, offset, Math.min(p.duration - late, buf.duration - offset));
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
  return JSON.stringify(clips.map((c) => [c.track, c.at, c.from, c.to, c.volume, c.fadeIn, c.fadeOut]));
}
