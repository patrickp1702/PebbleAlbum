/**
 * videoMix.ts — audio building blocks shared by VIDEO PAGES and the ALBUM AUDIO timeline
 * (contract: src/types/video.types.ts).
 * -----------------------------------------------------------------------------
 *  • Pure clip scheduling math (clipPlan / clipGainAt / clockDrift) — unit-tested in
 *    videoMix.test.mjs and used by the album audio engine (albumAudio.ts), whose clips sit on
 *    the SHOW CLOCK (showClock.ts).
 *  • The decoded-track cache (by path, shared, LRU-bounded) + waveform peaks / track length.
 *  • The VIDEO-PAGE MIXER (`VideoMixer`): ONLY the video's own sound — each of the page
 *    player's <video> elements (videoPartsPlayer.ts: the part playing + the next one) through
 *    its own gain — routed through WebAudio so "Save video" can record it. ONE implementation
 *    for the editor (Video / Audio tab), the preview slideshow and "Save video".
 *
 * HOW TO USE THE MIXER
 *   const mixer = createVideoMixer();          // own AudioContext, audible on the speakers
 *   mixer.attach(elA); mixer.attach(elB);      // route each element's sound (starts at level 0)
 *   mixer.setLevel(elA, 0.8);                  // page volume × part volume (× speed mute)
 *   mixer.dispose();                           // stops sound, closes its own AudioContext
 *
 *   Recording: createVideoMixer({ context: ctx, output: recDest, audible: false }) — the sound goes
 *   into a node of a context you own (shared with the album music), the mixer never closes it.
 *
 * ⚠ createMediaElementSource() works ONCE per <video> element, for its whole life, and the element's
 *   sound then only exists inside that AudioContext. So: give each mixer its own <video> elements
 *   (attach() again on the SAME mixer is a no-op). After dispose() those elements are silent —
 *   make new elements for the next mixer.
 *   The element must be same-origin or CORS-enabled (crossOrigin = 'anonymous' + ACAO header),
 *   otherwise Chromium feeds the graph silence.
 */
import type { AlbumAudioClip, VideoMixer } from '@shared/video.types';

type VideoAudioClip = AlbumAudioClip;

// ─────────────────────────────────────────────────────────────────────────────
// Pure scheduling math (no WebAudio) — exported for tests.
// ─────────────────────────────────────────────────────────────────────────────

/** Seconds of source audio a clip plays (to − from, never negative). */
export function clipLength(c: Pick<VideoAudioClip, 'from' | 'to'>): number {
  return Math.max(0, c.to - c.from);
}

/** Gain of a clip at timeline time t (volume × fade-in ramp × fade-out ramp; 0 outside the clip). */
export function clipGainAt(c: VideoAudioClip, t: number): number {
  const L = clipLength(c);
  const u = t - c.at;
  if (L <= 0 || u < 0 || u > L) return 0;
  return localGain(c, L, u);
}

/** Gain at clip-local time u ∈ [0, L] (no range check: exact at the ends). */
function localGain(c: VideoAudioClip, L: number, u: number): number {
  let k = 1;
  if (c.fadeIn > 0) k = Math.min(k, u / c.fadeIn);
  if (c.fadeOut > 0) k = Math.min(k, (L - u) / c.fadeOut);
  return Math.max(0, Math.min(1, k)) * Math.max(0, Math.min(1, c.volume ?? 1));
}

/** One clip to start now: all times relative to "now" in CONTEXT seconds (video seconds ÷ rate). */
export interface ClipStart {
  id: string;
  track: string;
  /** Context seconds from now until the source starts (0 = already inside the clip). */
  delay: number;
  /** Offset into the source track (seconds of track). */
  offset: number;
  /** Seconds of track to play from `offset`. */
  duration: number;
  /** Gain breakpoints, linear between them: dt = context seconds from now. First point = start. */
  envelope: { dt: number; gain: number }[];
}

/**
 * Which clips must sound when the video is at time `t` playing at `rate`, and how: clips that have
 * already ended are dropped, a clip in progress starts now at the right offset, a later clip gets
 * a delay. `trackDur` (optional) clamps `to` to the decoded track's real length.
 */
export function clipPlan(
  clips: VideoAudioClip[], t: number, rate = 1, trackDur?: (track: string) => number | undefined,
): ClipStart[] {
  const r = rate > 0 ? rate : 1;
  const out: ClipStart[] = [];
  for (const c0 of clips) {
    const real = trackDur?.(c0.track);
    const c = real !== undefined && c0.to > real ? { ...c0, to: real } : c0;
    const L = clipLength(c);
    if (L <= 0.001 || (c.volume ?? 1) <= 0) continue;
    const end = c.at + L;
    if (t >= end - 0.001) continue; // already over
    const u0 = Math.max(0, t - c.at); // clip-local start (video seconds)
    const startT = c.at + u0; // video time it starts at (≥ t)
    // Breakpoints of the piecewise-linear gain: start, fade-in end, fade-out start, end,
    // and the crossing of the two ramps when the fades overlap.
    const pts = new Set<number>([u0, L]);
    if (c.fadeIn > 0 && c.fadeIn < L) pts.add(c.fadeIn);
    if (c.fadeOut > 0 && L - c.fadeOut > 0) pts.add(L - c.fadeOut);
    if (c.fadeIn > 0 && c.fadeOut > 0 && c.fadeIn + c.fadeOut > L) pts.add((c.fadeIn * L) / (c.fadeIn + c.fadeOut));
    const us = [...pts].filter((u) => u >= u0 && u <= L).sort((a, b) => a - b);
    out.push({
      id: c.id,
      track: c.track,
      delay: (startT - t) / r,
      offset: c.from + u0,
      duration: L - u0,
      // No fade-out: the volume holds to the end and the source just stops there.
      envelope: us.map((u) => ({ dt: (c.at + u - t) / r, gain: localGain(c, L, u) })),
    });
  }
  return out;
}

/** Drift (seconds of video time) between the clock we scheduled against and the video. */
export function clockDrift(anchorVideoT: number, anchorCtxT: number, rate: number, ctxNow: number, videoNow: number): number {
  return videoNow - (anchorVideoT + (ctxNow - anchorCtxT) * rate);
}

// ─────────────────────────────────────────────────────────────────────────────
// Decoded-track cache (by path, shared by all mixers, LRU by bytes)
// ─────────────────────────────────────────────────────────────────────────────

const CACHE_BUDGET = 320 * 1024 * 1024; // ~ 10 min of stereo 48 kHz float per 230 MB
const trackCache = new Map<string, Promise<AudioBuffer>>();
const trackBytes = new Map<string, number>();
/** Synchronous view of the cache (filled as decodes finish) — the scheduler never waits. */
const decodedNow = new Map<string, AudioBuffer>();

function dataUrlToArrayBuffer(dataUrl: string): ArrayBuffer {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

/** Decode a music-library track once (cached by path; any context can play the buffer). */
export function decodeTrack(ctx: BaseAudioContext, path: string): Promise<AudioBuffer> {
  const hit = trackCache.get(path);
  if (hit) { trackCache.delete(path); trackCache.set(path, hit); return hit; } // LRU touch
  const p = (async () => {
    const dataUrl = await window.pebble.readMusicBase64(path);
    const buf = await ctx.decodeAudioData(dataUrlToArrayBuffer(dataUrl));
    trackBytes.set(path, buf.length * buf.numberOfChannels * 4);
    decodedNow.set(path, buf);
    let total = 0; for (const b of trackBytes.values()) total += b;
    for (const k of [...trackCache.keys()]) {
      if (total <= CACHE_BUDGET || k === path) continue;
      total -= trackBytes.get(k) ?? 0; trackCache.delete(k); trackBytes.delete(k); decodedNow.delete(k);
    }
    return buf;
  })();
  trackCache.set(path, p);
  p.catch(() => { if (trackCache.get(path) === p) { trackCache.delete(path); trackBytes.delete(path); } });
  return p;
}

/** The track's buffer if it is decoded already (no waiting) — schedulers only use those. */
export function decodedTrack(path: string): AudioBuffer | undefined { return decodedNow.get(path); }

/** Track length in seconds (decoded). */
export async function trackDuration(ctx: BaseAudioContext, track: string): Promise<number> {
  return (await decodeTrack(ctx, track)).duration;
}

/** Peaks for drawing a clip's waveform: `buckets` max-abs values (0..1) of track `from..to`. */
export async function trackPeaks(ctx: BaseAudioContext, track: string, from: number, to: number, buckets: number): Promise<number[]> {
  const n = Math.max(1, Math.floor(buckets));
  const buf = await decodeTrack(ctx, track);
  const sr = buf.sampleRate;
  const a = Math.max(0, Math.min(buf.length, Math.floor(from * sr)));
  const b = Math.max(a, Math.min(buf.length, Math.floor(to * sr)));
  const chans = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
  const out = new Array<number>(n).fill(0);
  const per = (b - a) / n;
  if (per <= 0) return out;
  // Long buckets are sampled with a stride (≤ ~4000 reads per bucket per channel): plenty for a waveform.
  const stride = Math.max(1, Math.floor(per / 4000));
  for (let i = 0; i < n; i += 1) {
    const s0 = a + Math.floor(i * per);
    const s1 = Math.min(b, a + Math.floor((i + 1) * per));
    let m = 0;
    for (const ch of chans) for (let s = s0; s < s1; s += stride) { const v = Math.abs(ch[s]); if (v > m) m = v; }
    out[i] = Math.min(1, m);
  }
  return out;
}

/** Forget every decoded track (e.g. after the music library changed on disk). */
export function clearTrackCache(): void { trackCache.clear(); trackBytes.clear(); decodedNow.clear(); }

// ─────────────────────────────────────────────────────────────────────────────
// The video-page mixer: the video's own sound only (its player's elements)
// ─────────────────────────────────────────────────────────────────────────────

/** Elements already wired into a context (createMediaElementSource is once-per-element). */
const elementSources = new WeakMap<HTMLMediaElement, { ctx: BaseAudioContext; node: MediaElementAudioSourceNode }>();

export interface VideoMixerOptions {
  /** Use this context instead of creating one (the mixer will NOT close it). */
  context?: AudioContext;
  /** Also feed the mix into this node (e.g. a recorder's MediaStreamAudioDestinationNode). */
  output?: AudioNode;
  /** Start audible on the speakers (default true). */
  audible?: boolean;
}

interface Wired { el: HTMLVideoElement; node: MediaElementAudioSourceNode | null; gain: GainNode }

class Mixer implements VideoMixer {
  readonly context: AudioContext;
  private readonly ownsContext: boolean;
  private readonly bus: GainNode;
  private readonly speakers: GainNode;
  private streamDest: MediaStreamAudioDestinationNode | null = null;
  private wired: Wired[] = [];
  private disposed = false;
  private readonly onPlay = () => { void this.context.resume().catch(() => {}); };

  constructor(opts: VideoMixerOptions = {}) {
    this.ownsContext = !opts.context;
    this.context = opts.context ?? new AudioContext();
    const ctx = this.context;
    this.bus = ctx.createGain();
    this.speakers = ctx.createGain();
    this.speakers.gain.value = opts.audible === false ? 0 : 1;
    this.bus.connect(this.speakers).connect(ctx.destination);
    if (opts.output) this.bus.connect(opts.output);
  }

  attach(el: HTMLVideoElement): void {
    if (this.disposed || this.wired.some((w) => w.el === el)) return;
    // Element level stays at unity; the mix applies the levels.
    el.muted = false;
    el.volume = 1;
    let node: MediaElementAudioSourceNode | null = null;
    const prev = elementSources.get(el);
    if (prev && prev.ctx === this.context) node = prev.node;
    else if (prev) {
      // Wired to another (probably closed) context: its sound cannot be routed here.
      console.warn('[videoMix] this <video> element is already bound to another AudioContext; its own sound is not mixed. Use a fresh element per mixer.');
    } else {
      try {
        node = this.context.createMediaElementSource(el);
        elementSources.set(el, { ctx: this.context, node });
      } catch (e) {
        console.warn('[videoMix] createMediaElementSource failed', e);
      }
    }
    const gain = this.context.createGain();
    gain.gain.value = 0;
    gain.connect(this.bus);
    node?.connect(gain);
    if (!node) el.volume = 0; // unroutable: keep it quiet rather than bypass the mix
    el.addEventListener('play', this.onPlay);
    this.wired.push({ el, node, gain });
    void this.context.resume().catch(() => {});
  }

  setLevel(el: HTMLVideoElement, level: number): void {
    const w = this.wired.find((x) => x.el === el);
    if (!w || this.disposed) return;
    const v = Math.max(0, Math.min(1, Number.isFinite(level) ? level : 1));
    const t = this.context.currentTime;
    w.gain.gain.cancelScheduledValues(t);
    w.gain.gain.setTargetAtTime(v, t, 0.012);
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
    for (const w of this.wired) {
      w.el.removeEventListener('play', this.onPlay);
      try { w.node?.disconnect(); } catch { /* noop */ }
      try { w.gain.disconnect(); } catch { /* noop */ }
    }
    this.wired = [];
    try { this.bus.disconnect(); } catch { /* noop */ }
    if (this.ownsContext) void this.context.close().catch(() => {});
  }
}

/** Make a mixer (see the header for usage). */
export function createVideoMixer(opts: VideoMixerOptions = {}): VideoMixer & { readonly context: AudioContext } {
  return new Mixer(opts);
}
