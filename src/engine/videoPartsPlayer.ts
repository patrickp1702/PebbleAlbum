/**
 * videoPartsPlayer.ts — plays a video page's PARTS gaplessly (add-on; contract
 * src/types/video.types.ts). ONE player for the editor (Video tab, Audio tab — playing in the
 * page), the Preview slideshow and "Save video" (PageTurnScene).
 * -----------------------------------------------------------------------------
 * Two hidden <video> elements: part i always plays on element i % 2. While part i plays, the
 * other element is already parked on the first frame of part i+1 (its own file: the original,
 * or the stabilized copy when the part uses it), so a seam switches instantly — and a
 * TRANSITION can blend two real frames: it overlaps the seam (videoPages.transitionWindow),
 * the first half shows the outgoing part playing over the parked first frame of the next one,
 * the second half the next part playing over the held last frame of the outgoing one. Only
 * after that is the free element moved on to the part after next. The page length never
 * changes: Σ (to − from) / speed.
 *
 * Each part plays at its speed (playbackRate, pitch kept); each element's sound goes through
 * the VideoMixer (videoMix.ts) at page volume × part volume (silent above SOUND_MAX_SPEED).
 * Positions are OUTPUT seconds. frame() says what to draw (videoCompositor.drawVideoFrame).
 *
 *   const pp = new PartsPlayer(folder, page.video, { sound: {…}, onEnded });
 *   await pp.ready;            // false: can't play here (pp.error)
 *   await pp.play(0);          // or play() = from where it is (from the start after the end)
 *   pp.outTime; pp.length;     // playhead / length in output seconds
 *   pp.seekOut(3.2);           // jump (playing or paused)
 *   pp.update(video);          // live edits (cuts, settings, volume)
 *   pp.frame();                // → FrameState for the compositor (null: nothing new to show)
 *   pp.pause(); pp.dispose();
 */
import type { PageVideo, VideoCut, VideoMixer } from '@shared/video.types';
import { createVideoMixer, type VideoMixerOptions } from './videoMix';
import { videoCuts, cutsLength, cutOffsets, outToSrc, partSpeed, partLevel, transitionAt, transitionWindow } from './videoPages';
import type { FrameLayer, FrameState } from './videoCompositor';

/** Move on this close to the end of a part (source seconds per 1× speed ≈ a frame or so). */
const END_SLACK = 0.03;
/** A held "last frame" sits this far before the part's end (source seconds per 1× speed). */
const LAST_FRAME = 0.04;

type FrameVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (h: number) => void;
  preservesPitch?: boolean;
};

interface Slot {
  el: FrameVideo;
  /** URL loaded (or loading) in the element. */
  url: string;
  load: Promise<boolean> | null;
  /** The part placed on it (-1 = none) and the source time it was sent to. */
  part: number;
  target: number;
  /** Resolves when the last placement finished (true = on its frame). */
  pending: Promise<boolean>;
  busy: boolean;
}

export interface PartsPlayerOptions {
  /** Where the sound goes (a new context on the speakers by default); false = silent elements. */
  sound?: VideoMixerOptions | false;
  onEnded?: () => void;
}

const cleanError = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');

export class PartsPlayer {
  readonly els: [HTMLVideoElement, HTMLVideoElement];
  /** true once part 1 is on its first frame; false: can't play (see `error`). */
  readonly ready: Promise<boolean>;
  error = '';
  private readonly slots: [Slot, Slot];
  private video: PageVideo;
  private cuts: VideoCut[];
  private offs: number[];
  private urls = { orig: '', stab: '', stabFile: '' };
  private idx = 0;
  private ended = false;
  private active = false;
  private stalled = false;
  private holdUntil = -1;
  private solo = false;
  private lastOut = 0;
  private gen = 0;
  private version = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private frameHandles: number[] = [0, 0];
  private mixer: VideoMixer | null = null;
  private disposed = false;
  private onEnded?: () => void;

  constructor(private readonly folder: string, video: PageVideo, opts: PartsPlayerOptions = {}) {
    this.video = video;
    this.cuts = videoCuts(video);
    this.offs = cutOffsets(this.cuts);
    this.onEnded = opts.onEnded;
    const mk = (): FrameVideo => {
      const el = document.createElement('video') as FrameVideo;
      el.crossOrigin = 'anonymous'; // pebble-media:// sends CORS headers → WebAudio + canvas frames work
      el.preload = 'auto';
      el.playsInline = true;
      el.preservesPitch = true;
      el.setAttribute('aria-hidden', 'true');
      // In the DOM (decoding + frame callbacks are reliable there) but invisible: it is drawn in the page.
      Object.assign(el.style, { position: 'fixed', left: '-10000px', top: '0', width: '2px', height: '2px', opacity: '0', pointerEvents: 'none' });
      document.body.appendChild(el);
      return el;
    };
    const a = mk(); const b = mk();
    this.els = [a, b];
    const slot = (el: FrameVideo): Slot => ({ el, url: '', load: null, part: -1, target: -1, pending: Promise.resolve(false), busy: false });
    this.slots = [slot(a), slot(b)];
    if (opts.sound !== false) {
      try {
        this.mixer = createVideoMixer(opts.sound ?? {});
        this.mixer.attach(a); this.mixer.attach(b);
      } catch (e) {
        console.warn('[PartsPlayer] mixer', e);
        this.mixer = null;
      }
    } else { a.muted = true; b.muted = true; }
    this.ready = this.init();
  }

  // ── public state ─────────────────────────────────────────────────────────────

  /** Output length (seconds). */
  get length(): number { return cutsLength(this.cuts); }
  get playing(): boolean { return this.active && !this.stalled && !this.cur.el.paused; }
  get isEnded(): boolean { return this.ended; }
  get cutIndex(): number { return this.idx; }
  /** The element of the part playing (for callers that need "a" video element). */
  get el(): HTMLVideoElement { return this.cur.el; }

  /** The playhead in output seconds. */
  get outTime(): number {
    if (this.ended) return this.length;
    const s = this.cur; const c = this.cuts[this.idx];
    if (!c || s.part !== this.idx || s.busy || s.el.seeking) return this.lastOut;
    const t = s.el.currentTime;
    const o = this.offs[this.idx] + Math.max(0, Math.min(c.to - c.from, t - c.from)) / partSpeed(c);
    this.lastOut = o;
    return o;
  }

  /** Set / replace the end-of-the-last-part callback. */
  onEnd(cb: (() => void) | undefined): void { this.onEnded = cb; }

  /** Changes whenever what frame() shows may have changed (cheap redraw check). */
  frameKey(): string {
    const [a, b] = this.slots;
    return `${this.version}|${this.idx}|${a.el.currentTime}|${b.el.currentTime}|${a.el.readyState}|${b.el.readyState}|${a.part}|${b.part}`;
  }

  // ── transport ────────────────────────────────────────────────────────────────

  /** Jump to output time `t` (clamped). Playing: continues from there once the frame is ready. */
  seekOut(t: number): void {
    if (this.disposed || !this.cuts.length) return;
    const { index, src } = outToSrc(this.cuts, t);
    if (index < 0) return;
    const gen = ++this.gen;
    this.version += 1;
    this.idx = index;
    this.ended = false;
    this.solo = false;
    this.lastOut = Math.max(0, Math.min(this.length, t || 0));
    const playing = this.active;
    if (playing) { for (const s of this.slots) s.el.pause(); this.stalled = true; }
    const p = this.place(index, src);
    // The other element: the held last frame of the previous part (second half of a
    // transition into this part), else the first frame of the next part.
    const tw = transitionWindow(this.cuts, this.lastOut);
    if (tw && tw.k === index - 1 && this.lastOut >= tw.seam - 1e-6) {
      this.holdUntil = tw.seam + tw.sec / 2;
      void this.place(index - 1, this.lastFrameOf(index - 1));
    } else {
      this.holdUntil = -1;
      if (index + 1 < this.cuts.length) void this.place(index + 1, this.cuts[index + 1].from);
    }
    if (playing) void p.then(() => { if (this.active && gen === this.gen) void this.resume(); });
  }

  /** Play from output time `fromOut` (default: where it is; from the start once it ended). */
  async play(fromOut?: number): Promise<boolean> {
    if (this.disposed) return false;
    if (!(await this.ready)) return false;
    if (fromOut !== undefined) this.seekOut(fromOut);
    else if (this.ended || this.outTime >= this.length - 0.05) this.seekOut(0);
    else if (this.solo || this.cur.part !== this.idx) this.seekOut(this.outTime);
    if (this.lastOut >= this.length - 1e-3) return false;
    this.active = true;
    this.watch();
    return this.resume();
  }

  pause(): void {
    this.active = false;
    this.stalled = false;
    this.unwatch();
    for (const s of this.slots) s.el.pause();
    this.version += 1;
  }

  /** Show SOURCE time `src` of part `i` alone (the trim handles' preview). */
  showSource(i: number, src: number): void {
    if (i < 0 || i >= this.cuts.length) return;
    this.pause();
    this.solo = true;
    this.idx = i;
    this.holdUntil = -1;
    this.lastOut = this.offs[i] + Math.max(0, src - this.cuts[i].from) / partSpeed(this.cuts[i]);
    this.gen += 1;
    void this.place(i, src);
  }

  /** Live edits of the page's video (cuts, settings, volume): the playhead stays put. */
  update(video: PageVideo): void {
    if (this.disposed) return;
    const was = this.outTime;
    const old = this.cuts;
    const oldStab = this.video.stabFile ?? '';
    this.video = video;
    this.cuts = videoCuts(video);
    this.offs = cutOffsets(this.cuts);
    this.version += 1;
    const same = old.length === this.cuts.length && (video.stabFile ?? '') === oldStab
      && old.every((c, i) => c.from === this.cuts[i].from && c.to === this.cuts[i].to && !!c.stabilize === !!this.cuts[i].stabilize);
    const stabReady = this.stabUrl().then(() => true);
    if (same) {
      // Settings only: speeds and levels live.
      for (const s of this.slots) if (s.part >= 0 && s.part < this.cuts.length) this.tune(s, s.part);
      if (this.holdUntil >= 0 && !transitionAt(this.cuts, this.idx - 1)) this.holdUntil = 0; // released by check()
      if (!this.active && !this.solo) this.seekOut(Math.min(was, this.length)); // a new speed / transition: same moment
      return;
    }
    void stabReady.then(() => { if (!this.disposed) this.seekOut(Math.min(was, this.length)); });
  }

  /** What to draw now (null: no frame decoded yet — keep the last drawing). */
  frame(): FrameState | null {
    const layer = (s: Slot): FrameLayer | null => (s.el.readyState >= 2 && s.el.videoWidth
      ? { src: s.el, w: s.el.videoWidth, h: s.el.videoHeight, filter: this.cuts[s.part]?.filter } : null);
    if (!this.solo) {
      const tw = transitionWindow(this.cuts, this.outTime);
      if (tw && (tw.k === this.idx || tw.k === this.idx - 1)) {
        const sa = this.slots[tw.k % 2]; const sb = this.slots[(tw.k + 1) % 2];
        if (sa.part === tw.k && sb.part === tw.k + 1 && !sa.busy && !sb.busy && !sa.el.seeking && !sb.el.seeking) {
          const a = layer(sa); const b = layer(sb);
          if (a && b) return { a, b, transition: { style: tw.style, p: tw.p } };
        }
      }
    }
    const a = layer(this.cur);
    return a ? { a } : null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.unwatch();
    this.onEnded = undefined;
    this.mixer?.dispose(); this.mixer = null;
    for (const s of this.slots) {
      s.el.pause();
      s.el.removeAttribute('src'); s.el.load();
      s.el.remove();
    }
  }

  // ── internals ────────────────────────────────────────────────────────────────

  private get cur(): Slot { return this.slots[this.idx % 2]; }

  private async init(): Promise<boolean> {
    try {
      this.urls.orig = await window.pebble.videoUrl(this.folder, this.video.file);
      await this.stabUrl();
      if (this.disposed) return false;
      if (!this.cuts.length) { this.error = 'This video has no length.'; return false; }
      const ok = await this.place(0, this.cuts[0].from);
      if (this.disposed) return false;
      const el = this.slots[0].el;
      if (!ok || !el.videoWidth) { this.error = this.error || 'This video can’t play here.'; return false; }
      if (this.cuts.length > 1) void this.place(1, this.cuts[1].from);
      return true;
    } catch (e) {
      if (!this.disposed) this.error = cleanError(e);
      return false;
    }
  }

  /** The stabilized copy's URL when a part needs it (resolved once per stabFile). */
  private async stabUrl(): Promise<void> {
    const f = this.video.stabFile ?? '';
    if (!f || !this.cuts.some((c) => c.stabilize)) return;
    if (this.urls.stabFile === f && this.urls.stab) return;
    try {
      const u = await window.pebble.videoUrl(this.folder, f);
      this.urls.stab = u; this.urls.stabFile = f;
    } catch (e) { console.warn('[PartsPlayer] stabilized copy unavailable — the original plays', e); }
  }

  private urlFor(i: number): string {
    const c = this.cuts[i];
    return c?.stabilize && this.urls.stab && this.urls.stabFile === this.video.stabFile ? this.urls.stab : this.urls.orig;
  }

  private lastFrameOf(i: number): number {
    const c = this.cuts[i];
    return Math.max(c.from, c.to - LAST_FRAME * partSpeed(c));
  }

  /** Speed + sound level of the element showing part `i`. */
  private tune(s: Slot, i: number): void {
    const c = this.cuts[i];
    const sp = partSpeed(c);
    s.el.defaultPlaybackRate = sp;
    if (s.el.playbackRate !== sp) s.el.playbackRate = sp;
    s.el.preservesPitch = true;
    const lvl = Math.max(0, Math.min(1, this.video.volume ?? 1)) * partLevel(c);
    if (this.mixer) this.mixer.setLevel(s.el, lvl);
    else if (!s.el.muted) s.el.volume = lvl;
  }

  private loadUrl(s: Slot, url: string): Promise<boolean> {
    if (s.url === url && s.load) return s.load;
    s.url = url;
    const el = s.el;
    s.load = new Promise<boolean>((res) => {
      const done = (ok: boolean) => { clearTimeout(to); el.removeEventListener('loadeddata', good); el.removeEventListener('error', bad); res(ok); };
      const good = () => done(true);
      const bad = () => { this.error = 'This video can’t play here.'; done(false); };
      const to = setTimeout(() => { this.error = this.error || 'The video took too long to load.'; done(false); }, 15000);
      el.addEventListener('loadeddata', good);
      el.addEventListener('error', bad);
      el.src = url;
    });
    return s.load;
  }

  /** Put part `i` at source time `src` on its element (loads the right file first). */
  private place(i: number, src: number): Promise<boolean> {
    const s = this.slots[i % 2];
    s.part = i; s.target = src; s.busy = true;
    const url = this.urlFor(i);
    const p = (async () => {
      const ok = await this.loadUrl(s, url);
      if (this.disposed || s.part !== i || s.target !== src) return ok;
      if (!ok) { s.busy = false; return false; }
      this.tune(s, i);
      if (Math.abs(s.el.currentTime - src) > 1e-3) {
        await new Promise<void>((res) => {
          const to = setTimeout(fin, 3000);
          function fin() { clearTimeout(to); s.el.removeEventListener('seeked', fin); res(); }
          s.el.addEventListener('seeked', fin);
          s.el.currentTime = src;
        });
      }
      if (s.part === i && s.target === src) { s.busy = false; this.version += 1; }
      return true;
    })();
    s.pending = p;
    return p;
  }

  private async resume(): Promise<boolean> {
    const s = this.cur; const i = this.idx; const gen = this.gen;
    const ok = await s.pending;
    if (!this.active || this.disposed || gen !== this.gen || i !== this.idx) return this.active;
    if (!ok) { this.active = false; this.stalled = false; return false; }
    this.stalled = false;
    this.tune(s, i);
    try { await s.el.play(); return true; } catch (e) {
      if ((e as Error)?.name === 'AbortError') return this.active; // superseded by a seek / pause
      this.active = false;
      console.warn('[PartsPlayer] play', e);
      return false;
    }
  }

  private watch(): void {
    this.unwatch();
    this.timer = setInterval(() => this.check(), 10);
    this.slots.forEach((s, k) => {
      const v = s.el;
      if (typeof v.requestVideoFrameCallback !== 'function') return;
      const onFrame = () => { if (!this.active) return; this.check(); if (this.active) this.frameHandles[k] = v.requestVideoFrameCallback!(onFrame); };
      this.frameHandles[k] = v.requestVideoFrameCallback(onFrame);
    });
  }

  private unwatch(): void {
    this.slots.forEach((s, k) => {
      if (this.frameHandles[k] && typeof s.el.cancelVideoFrameCallback === 'function') s.el.cancelVideoFrameCallback(this.frameHandles[k]);
      this.frameHandles[k] = 0;
    });
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  private check(): void {
    if (!this.active || this.disposed) return;
    const s = this.cur; const c = this.cuts[this.idx];
    if (!c) return;
    // The held last frame of the previous part is no longer shown: park the next part there.
    if (this.holdUntil >= 0 && this.outTime >= this.holdUntil - 1e-3) {
      this.holdUntil = -1;
      if (this.idx + 1 < this.cuts.length) void this.place(this.idx + 1, this.cuts[this.idx + 1].from);
    }
    if (this.stalled) return; // resume() restarts it
    if (s.part !== this.idx || s.busy || s.el.seeking) return;
    const t = s.el.currentTime;
    if (s.el.ended || t >= c.to - END_SLACK * partSpeed(c)) {
      if (this.idx < this.cuts.length - 1) { this.advance(); return; }
      this.active = false;
      this.unwatch();
      s.el.pause();
      this.ended = true;
      this.lastOut = this.length;
      this.version += 1;
      this.onEnded?.();
    }
  }

  /** The seam: the next part (already parked on its element) takes over. */
  private advance(): void {
    const from = this.cur; const j = this.idx + 1;
    const tr = transitionAt(this.cuts, this.idx);
    from.el.pause();
    this.idx = j;
    this.lastOut = this.offs[j];
    this.version += 1;
    if (tr) this.holdUntil = this.offs[j] + tr.sec / 2; // keep its last frame for the transition
    else { this.holdUntil = -1; if (j + 1 < this.cuts.length) void this.place(j + 1, this.cuts[j + 1].from); }
    const nx = this.cur;
    if (nx.part !== j) void this.place(j, this.cuts[j].from);
    this.stalled = true;
    this.gen += 1;
    void this.resume();
  }
}
