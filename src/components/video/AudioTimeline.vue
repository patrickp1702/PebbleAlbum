<script setup lang="ts">
/**
 * AudioTimeline.vue — the AUDIO tab of the bottom tray (add-on; contract src/types/video.types.ts).
 * ALBUM-WIDE, InShot-style, for photo pages as much as video pages:
 *  • top row: every page as a small block (its thumbnail, a film icon on video pages), placed
 *    and sized by the SHOW CLOCK (showClock.ts: turn into the page + its dwell; a video page =
 *    the length of its cuts). Click a block = playhead to its start + that page in the editor;
 *  • a ruler (show time) and up to 3 audio lanes: "+ Audio" (music library / from computer /
 *    YouTube link) drops a clip at the playhead on the first free lane. Drag a clip to move it
 *    (in time or to another lane); drag its edges to trim the track region (the left edge moves
 *    `from` and `at` together so the audio stays aligned). A selected clip: volume, fades.
 *  • Toolbar, like the Video tab: Split (scissors, S) · Delete (Del) · Speed (0.25–4×, presets +
 *    custom, pitch kept) act on the selected clip — or, with none selected, on the clip under the
 *    playhead (first lane), which they select. After a split the right half is selected (the
 *    piece between two cuts after a second split), so split · split · Delete cuts a middle out.
 *    Zoom fit / in / out; Space = play.
 *  • Play = the show from the playhead, as Preview will sound: the editor canvas follows the page
 *    under the playhead, video pages play IN THE PAGE (their cuts and own sound), the timeline
 *    clips play (albumAudio.ts). The clips are the album's only music (the old looping
 *    "Background" playlist, meta.slideshowMusic, is converted into clips when the album opens —
 *    engine/playlistClips.ts).
 * Clips live in meta.audioClips; every edit is one undo step (projectStore.*AlbumAudioClip).
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentStore } from '@/stores/agentStore';
import type { MusicTrack } from '@shared/ipc.types';
import type { AlbumAudioClip } from '@shared/video.types';
import { AlbumAudio } from '@/engine/albumAudio';
import { trackDuration, trackPeaks, stretchState, onStretchChange } from '@/engine/videoMix';
import { hasPlayableVideo } from '@/engine/slideshowMedia';
import { showSlots, showTotal, slotAt, restAt } from '@/engine/showClock';
import {
  applyClipPatch, clipLen, clipEnd, clipSpeed, clipSrcLen, fmtTime, MAX_LANES, MIN_CLIP, SPEED_PRESETS, SPEED_MIN, SPEED_MAX,
} from '@/engine/videoPages';
import { isTextEntry } from '@/composables/keyboard';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import YouTubeAudioModal from '@/components/editor/YouTubeAudioModal.vue';
import VideoPop from './VideoPop.vue';
import { useTrayPopover } from './trayPopover';
import { createEditorVideoPlayer, type EditorVideoPlayer } from './editorVideoPlayer';
import { pageThumbs } from './videoState';

const props = withDefaults(defineProps<{ active?: boolean }>(), { active: true });

const project = useProjectStore();
const editor = useEditorStore();
const app = useAppStore();
const agent = useAgentStore();

const slots = computed(() => showSlots(project.pages, project.meta));
const total = computed(() => Math.max(0.1, showTotal(slots.value)));
const clips = computed<AlbumAudioClip[]>(() => project.audioClips);
/** The AI agent is editing this album: no edits from here. */
const locked = computed(() => agent.locked);

// ── The show from the playhead ──────────────────────────────────────────────────
// `audio` also decodes tracks for lengths and waveforms (shared cache, videoMix.ts).
let audio: AlbumAudio | null = null;
const t = ref(0);
const playing = ref(false);
let clock: { t0: number; w0: number } | null = null;
let raf = 0;
let lastSync = 0; // video drift check
let lastAudioSync = 0; // clips drift check
const now = () => (clock ? clock.t0 + (performance.now() - clock.w0) / 1000 : t.value);

/** A video page's player (the video plays in the page). `ok`: null while loading. */
interface Vp { p: EditorVideoPlayer; ok: boolean | null; started: boolean }
let vp: Vp | null = null;
let nextVp: Vp | null = null;
function makeVp(i: number): Vp | null {
  const pg = project.pages[i]; const folder = project.meta?.sourceFolder;
  if (!pg || !hasPlayableVideo(pg) || !folder) return null;
  const meta = project.meta;
  if (!meta) return null;
  const v: Vp = { p: createEditorVideoPlayer(folder, pg, meta, { context: audio?.context }), ok: null, started: false };
  void v.p.ready.then((ok) => { v.ok = ok; });
  return v;
}
function dropVp(which: 'cur' | 'next' | 'all' = 'all') {
  if (which !== 'next' && vp) { vp.p.dispose(); vp = null; }
  if (which !== 'cur' && nextVp) { nextVp.p.dispose(); nextVp = null; }
}
/** The player for page `i` (taken from the one loaded ahead, else new). */
function vpFor(i: number): Vp | null {
  const id = project.pages[i]?.id;
  if (vp && vp.p.pageId === id) return vp;
  dropVp('cur');
  if (nextVp && nextVp.p.pageId === id) { vp = nextVp; nextVp = null; } else vp = makeVp(i);
  return vp;
}

/** Keep the page under the playhead in the editor, and its video (if any) where the clock is. */
function follow(tt: number) {
  const i = slotAt(slots.value, tt);
  if (i < 0) return;
  if (i !== editor.activePageIndex) editor.setPage(i); // the canvas follows the playhead
  const slot = slots.value[i];
  const pg = project.pages[i];
  if (!hasPlayableVideo(pg)) { if (vp) dropVp('cur'); }
  else {
    const v = vpFor(i);
    const rest = restAt(slot);
    if (v && v.ok && tt >= rest) {
      const want = tt - rest;
      if (!v.started) {
        v.started = true;
        v.p.showInCanvas(true);
        if (want < v.p.cuts.length - 0.05) void v.p.cuts.play(want > 0.25 ? want : 0);
      } else if (v.p.cuts.playing && performance.now() - lastSync > 500) {
        lastSync = performance.now();
        if (Math.abs(v.p.cuts.outTime - want) > 0.4) v.p.cuts.seekOut(want); // seams / stalls: stay on the clock
      }
    } else if (v && v.ok && !v.started) v.p.showInCanvas(true); // during the turn: its first frame
  }
  // Load the next video page ahead, so it plays on time.
  const n = i + 1;
  if (n < slots.value.length && hasPlayableVideo(project.pages[n]) && slots.value[n].start - tt < 2) {
    if (!nextVp || nextVp.p.pageId !== project.pages[n].id) { dropVp('next'); nextVp = makeVp(n); }
  }
}

function tick() {
  raf = 0;
  if (!playing.value) return;
  const tt = now();
  if (tt >= total.value) { stop(); t.value = total.value; return; }
  t.value = tt;
  follow(tt);
  if (audio?.playing && performance.now() - lastAudioSync > 1000) {
    lastAudioSync = performance.now();
    const p = audio.position();
    if (p !== null && Math.abs(p - tt) > 0.15) audio.seek(tt);
  }
  followPlayhead();
  raf = requestAnimationFrame(tick);
}

function play() {
  if (playing.value || !project.meta) return;
  if (t.value >= total.value - 0.05) t.value = 0;
  selectClip(null);
  playing.value = true;
  clock = { t0: t.value, w0: performance.now() };
  if (vp) vp.started = false;
  audio?.update(clips.value);
  audio?.start(t.value);
  raf = requestAnimationFrame(tick);
}
function stop() {
  playing.value = false;
  clock = null;
  if (raf) cancelAnimationFrame(raf); raf = 0;
  audio?.stop(0.08);
  if (vp) { vp.p.cuts.pause(); vp.started = false; } // the frame stays in the page
  dropVp('next');
}
function togglePlay() { if (playing.value) stop(); else play(); }

/** Move the playhead (playing: the show jumps there). */
function seek(sec: number) {
  const s = Math.max(0, Math.min(total.value, sec));
  t.value = s;
  if (playing.value) {
    clock = { t0: s, w0: performance.now() };
    audio?.seek(s);
    if (vp) { vp.p.cuts.pause(); vp.started = false; }
    follow(s);
  } else showStill(s);
}
/** Stopped: the page under the playhead in the editor (a video page shows the frame there). */
function showStill(s: number) {
  const i = slotAt(slots.value, s);
  if (i < 0) return;
  if (i !== editor.activePageIndex) editor.setPage(i);
  if (!hasPlayableVideo(project.pages[i])) { dropVp('cur'); return; }
  const v = vpFor(i);
  if (!v) return;
  const at = Math.max(0, s - restAt(slots.value[i]));
  void v.p.ready.then((ok) => {
    if (!ok || vp !== v || playing.value) return;
    v.p.cuts.seekOut(at);
    v.p.showInCanvas(true);
  });
}
// The user picked another page (page strip, arrows) while stopped: the playhead goes to it.
watch(() => editor.activePageIndex, (i) => {
  if (playing.value) return;
  const s = slots.value[i];
  if (s && !(t.value >= s.start && t.value < s.end)) t.value = s.start;
  if (vp && vp.p.pageId !== project.pages[i]?.id) dropVp('cur');
});
// Live edits → the clips playing; Preview opened over the editor → stop.
watch(() => JSON.stringify(clips.value), () => { audio?.update(clips.value); });
watch(() => props.active, (on) => { if (!on) stop(); });
watch(total, (len) => { if (t.value > len) t.value = len; });
// A video page's cuts / volume changed (undo…) while its player is up.
watch(() => JSON.stringify(project.pages.find((p) => p.id === vp?.p.pageId)?.video ?? null), () => {
  const v = project.pages.find((p) => p.id === vp?.p.pageId)?.video;
  if (vp && v) vp.p.update(v);
});

// ── Tracks: length + full-track peaks (sliced per clip) ─────────────────────────
const PEAK_BUCKETS = 800;
const trackInfo = reactive<Record<string, { dur: number; peaks: number[] }>>({});
const pending = new Set<string>();
async function ensureTrack(track: string): Promise<number> {
  if (trackInfo[track]) return trackInfo[track].dur;
  const ctx = audio?.context;
  if (!ctx || pending.has(track)) return 0;
  pending.add(track);
  try {
    const dur = await trackDuration(ctx, track);
    trackInfo[track] = { dur, peaks: [] };
    trackInfo[track].peaks = await trackPeaks(ctx, track, 0, dur, PEAK_BUCKETS);
    return dur;
  } catch { return 0; } finally { pending.delete(track); }
}
watch(() => clips.value.map((c) => c.track).join('|'), () => { for (const c of clips.value) void ensureTrack(c.track); });
/** Waveform path of `c` (viewBox n × 1, bars mirrored around the middle). */
function wavePath(c: AlbumAudioClip): { d: string; n: number } {
  const info = trackInfo[c.track];
  if (!info?.peaks.length || !(info.dur > 0)) return { d: '', n: 1 };
  const a = Math.floor((c.from / info.dur) * PEAK_BUCKETS);
  const b = Math.max(a + 1, Math.ceil((c.to / info.dur) * PEAK_BUCKETS));
  const part = info.peaks.slice(a, b);
  let d = '';
  part.forEach((p, i) => { const h = Math.max(0.02, Math.min(1, p)) * 0.9; d += `M${i + 0.5} ${(0.5 - h / 2).toFixed(3)}V${(0.5 + h / 2).toFixed(3)}`; });
  return { d, n: Math.max(1, part.length) };
}

// ── Zoom / layout ───────────────────────────────────────────────────────────────
const PAD = 12; const PAGE_H = 30; const RULER_H = 16; const LANE_H = 28; const GAP = 3;
const RULER_TOP = PAGE_H + 4;
const laneTop = (lane: number) => RULER_TOP + RULER_H + GAP + lane * (LANE_H + GAP);
const scroller = ref<HTMLDivElement | null>(null);
const contentEl = ref<HTMLDivElement | null>(null);
const viewW = ref(600);
const zoomK = ref(1);
const fitPps = computed(() => Math.max(2, (viewW.value - PAD * 2) / total.value));
const pps = computed(() => fitPps.value * zoomK.value);
const contentW = computed(() => Math.max(viewW.value - PAD * 2, total.value * pps.value));
function zoom(f: number) { zoomK.value = f === 0 ? 1 : Math.max(1, Math.min(60, zoomK.value * f)); }
const ticks = computed(() => {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find((s) => s * pps.value >= 56) ?? 600;
  const out: { x: number; label: string }[] = [];
  for (let s = 0; s <= total.value + 1e-6; s += step) out.push({ x: s * pps.value, label: fmtTime(s, step < 1) });
  return out;
});
function followPlayhead() {
  const sc = scroller.value;
  if (!sc || !playing.value) return;
  const x = t.value * pps.value;
  if (x > sc.scrollLeft + sc.clientWidth - 30 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 40);
}
let ro: ResizeObserver | null = null;

/** Page blocks along the top (show clock positions). */
const blocks = computed(() => slots.value.map((s) => {
  const pg = project.pages[s.index];
  return {
    i: s.index, id: pg?.id ?? String(s.index), x: s.start * pps.value, w: (s.end - s.start) * pps.value, turnW: s.turnIn * pps.value,
    video: pg?.type === 'video', hasVideo: hasPlayableVideo(pg), thumb: pageThumbs.value?.[pg?.id ?? ''] ?? '',
    title: `Page ${s.index + 1}${pg?.type === 'video' ? ' · video' : ''} · ${fmtTime(s.start, true)}–${fmtTime(s.end, true)} (${s.turnIn ? `${s.turnIn}s turn + ` : ''}${fmtTime(s.dwell, true)})`,
  };
}));
function pickPage(i: number) {
  const s = slots.value[i];
  if (!s) return;
  if (!playing.value && i !== editor.activePageIndex) editor.setPage(i);
  seek(s.start);
}

// ── Ruler: click or drag = seek ─────────────────────────────────────────────────
function timeAt(clientX: number): number {
  const r = contentEl.value?.getBoundingClientRect();
  return r ? (clientX - r.left - PAD) / pps.value : 0;
}
let scrubbing = false;
function scrubDown(e: PointerEvent) {
  if (e.button !== 0) return;
  e.stopPropagation();
  scrubbing = true;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  seek(timeAt(e.clientX));
}
function scrubMove(e: PointerEvent) { if (scrubbing) seek(timeAt(e.clientX)); }
function scrubUp() { scrubbing = false; }

// ── Clips: select, drag (move / trim) ───────────────────────────────────────────
const selectedId = ref<string | null>(null);
const selected = computed(() => clips.value.find((c) => c.id === selectedId.value) ?? null);
function selectClip(id: string | null) {
  selectedId.value = id;
  if (id && editor.selectedObjectId) editor.selectObject(null); // one selection at a time (Delete)
}
watch(() => editor.selectedObjectId, (id) => { if (id) selectedId.value = null; });
watch(clips, (list) => { if (selectedId.value && !list.some((c) => c.id === selectedId.value)) selectedId.value = null; });

interface Drag { id: string; mode: 'move' | 'left' | 'right'; x0: number; y0: number; orig: AlbumAudioClip; patch: Partial<AlbumAudioClip>; moved: boolean }
const drag = ref<Drag | null>(null);
function clipDown(e: PointerEvent, c: AlbumAudioClip, mode: Drag['mode']) {
  if (e.button !== 0) return;
  e.stopPropagation();
  selectClip(c.id);
  if (locked.value) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  drag.value = { id: c.id, mode, x0: e.clientX, y0: e.clientY, orig: { ...c }, patch: {}, moved: false };
}
function clipMove(e: PointerEvent) {
  const d = drag.value;
  if (!d) return;
  const dx = (e.clientX - d.x0) / pps.value; const dy = e.clientY - d.y0;
  d.moved = d.moved || Math.abs(e.clientX - d.x0) > 3 || Math.abs(dy) > 3;
  const o = d.orig; const trackDur = trackInfo[o.track]?.dur ?? 0;
  const sp = clipSpeed(o); // dx is show time; from / to are SOURCE time (× speed)
  if (d.mode === 'move') {
    d.patch = { at: Math.max(0, o.at + dx), lane: Math.max(0, Math.min(MAX_LANES - 1, o.lane + Math.round(dy / (LANE_H + GAP)))) };
  } else if (d.mode === 'left') {
    let from = Math.max(0, Math.min(o.to - MIN_CLIP * sp, o.from + dx * sp));
    let at = o.at + (from - o.from) / sp;
    if (at < 0) { from -= at * sp; at = 0; }
    d.patch = { from, at };
  } else {
    d.patch = { to: Math.max(o.from + MIN_CLIP * sp, Math.min(trackDur > 0 ? trackDur : Infinity, o.to + dx * sp)) };
  }
}
function clipUp() {
  const d = drag.value;
  drag.value = null;
  if (!d || !d.moved) return;
  const ok = project.updateAlbumAudioClip(d.id, d.patch, {
    trackDuration: trackInfo[d.orig.track]?.dur ?? 0,
    description: d.mode === 'move' ? 'Move audio clip' : 'Trim audio clip',
  });
  if (!ok) app.toast(d.mode === 'move' ? 'No room there — that lane is taken at this time.' : 'Can’t trim it that way.', 'info', 2200);
}
/** What to draw for clip `c` (its drag preview while dragged). */
function shown(c: AlbumAudioClip): AlbumAudioClip & { invalid?: boolean } {
  const d = drag.value;
  if (!d || d.id !== c.id || !d.moved) return c;
  const next = applyClipPatch(clips.value, c.id, d.patch, total.value, trackInfo[c.track]?.dur ?? 0);
  return next ?? { ...c, ...d.patch, invalid: true };
}
const clipStyle = (c: AlbumAudioClip) => ({ left: `${PAD + c.at * pps.value}px`, width: `${Math.max(6, clipLen(c) * pps.value)}px`, top: `${laneTop(c.lane)}px`, height: `${LANE_H}px` });

// ── Selected clip: volume, fades ────────────────────────────────────────────────
const edit = (patch: Partial<AlbumAudioClip>, coalesce: string, description: string) => {
  const c = selected.value;
  if (c && !locked.value) project.updateAlbumAudioClip(c.id, patch, { trackDuration: trackInfo[c.track]?.dur ?? 0, coalesce, description });
};
const volPct = computed({ get: () => Math.round((selected.value?.volume ?? 1) * 100), set: (v: number) => edit({ volume: v / 100 }, 'volume', 'Audio clip volume') });
const fadeIn = computed({ get: () => selected.value?.fadeIn ?? 0, set: (v: number) => edit({ fadeIn: v }, 'fadeIn', 'Audio fade in') });
const fadeOut = computed({ get: () => selected.value?.fadeOut ?? 0, set: (v: number) => edit({ fadeOut: v }, 'fadeOut', 'Audio fade out') });
const fadeMax = computed(() => Math.max(0.1, Math.min(10, Math.floor((selected.value ? clipLen(selected.value) : 1) * 10) / 10)));

// ── Toolbar: split · delete · speed (the selected clip, else the clip under the playhead) ──
/** Clips under the playhead, first lane first. */
const underPlayhead = computed(() => clips.value
  .filter((c) => t.value >= c.at - 1e-6 && t.value < clipEnd(c) - 1e-6)
  .sort((a, b) => a.lane - b.lane));
/** What Delete and Speed act on. */
const target = computed<AlbumAudioClip | null>(() => selected.value ?? underPlayhead.value[0] ?? null);
/** What Split acts on: the selected clip when the playhead is on it, else the clip under the playhead (its lane first). */
const splitTarget = computed<AlbumAudioClip | null>(() => {
  const s = selected.value; const under = underPlayhead.value;
  if (s && under.some((c) => c.id === s.id)) return s;
  return (s ? under.find((c) => c.lane === s.lane) : undefined) ?? under[0] ?? null;
});
const canSplit = computed(() => { const c = splitTarget.value; return !!c && t.value > c.at + MIN_CLIP && t.value < clipEnd(c) - MIN_CLIP; });
const splitHint = computed(() => (locked.value ? 'The AI agent is editing this album'
  : !clips.value.length ? 'Add audio first (+ Audio)'
  : !splitTarget.value ? 'Put the playhead on a clip to split it there'
  : 'Too close to the clip’s edge — move the playhead further in'));
const targetHint = computed(() => (locked.value ? 'The AI agent is editing this album' : !clips.value.length ? 'Add audio first (+ Audio)' : 'Click a clip, or put the playhead on one'));
function splitAtPlayhead() {
  const c = splitTarget.value;
  if (!c || locked.value || !canSplit.value) return;
  const id = project.splitAlbumAudioClip(c.id, t.value);
  if (!id) return;
  selectClip(id);
  // The cut is stored on the ms grid: put a stopped playhead exactly on it, so the clip under the
  // playhead is the right-hand piece (not a hair before it).
  const cut = clips.value.find((o) => o.id !== c.id && o.lane === c.lane && Math.abs(o.at - t.value) < 0.002);
  if (cut && !playing.value) t.value = cut.at;
}
function deleteTarget() {
  const c = target.value;
  if (!c || locked.value) return;
  project.removeAlbumAudioClip(c.id);
  selectedId.value = null;
}
// Speed (same presets / range as video parts; pitch kept)
const speedPop = ref(false);
const speedAnchor = ref<HTMLElement | null>(null);
const speedNow = computed(() => (target.value ? clipSpeed(target.value) : 1));
const speedLabel = (v: number) => `${+v.toFixed(2)}×`;
const customSpeed = ref('');
watch(target, (c) => { if (!c) speedPop.value = false; });
function setSpeed(v: number) {
  const c = target.value;
  if (!c || locked.value || !Number.isFinite(v)) return;
  const sp = Math.max(SPEED_MIN, Math.min(SPEED_MAX, Math.round(v * 100) / 100));
  selectClip(c.id);
  if (Math.abs(sp - clipSpeed(c)) < 1e-6) return;
  const dur = trackInfo[c.track]?.dur ?? 0;
  // Keeps its start; slower = longer: up to the next clip in its lane / the album end, then shortened.
  const next = applyClipPatch(clips.value, c.id, { speed: sp }, total.value, dur);
  if (!next) { app.toast(`Can’t play this clip at ${sp}× here — it would be too short.`, 'info', 2600); return; }
  if (!project.updateAlbumAudioClip(c.id, { speed: sp }, { trackDuration: dur, description: `Audio speed ${sp}×` })) return;
  if (clipSrcLen(next) < Math.min(clipSrcLen(c), dur > 0 ? dur - c.from : Infinity) - 0.01) {
    app.toast(clipEnd(next) >= total.value - 0.01
      ? `At ${sp}× it was longer than the album: shortened to end with the last page.`
      : `At ${sp}× it ran into the next clip in its lane: shortened to stop there.`, 'info', 3800);
  }
}
function applyCustom() {
  const v = Number(String(customSpeed.value).replace(',', '.').replace(/[x×]/gi, '').trim());
  if (Number.isFinite(v) && v > 0) setSpeed(v);
  customSpeed.value = '';
}
// The selected clip's pitch-kept copy (made in the background; until then it plays pitch-shifted).
const stretchRev = ref(0);
const offStretch = onStretchChange(() => { stretchRev.value += 1; });
const pitch = computed(() => {
  void stretchRev.value;
  const c = selected.value;
  if (!c || clipSpeed(c) === 1) return null;
  const dur = trackInfo[c.track]?.dur;
  return stretchState(c.track, clipSpeed(c), c.from, dur ? Math.min(c.to, dur) : c.to);
});
/** Which page a show time falls on (for the inspector). */
const pageOf = (s: number) => slotAt(slots.value, s) + 1;

// ── + Audio ─────────────────────────────────────────────────────────────────────
const pickerOpen = ref(false);
const tracks = ref<MusicTrack[]>([]);
const showYouTube = ref(false);
// The tray clips its content: the menu is teleported to <body> and placed above the button.
const addBtn = ref<HTMLElement | null>(null);
const picker = useTrayPopover(addBtn, 256);
async function openPicker() {
  pickerOpen.value = !pickerOpen.value;
  if (pickerOpen.value) picker.place();
  if (pickerOpen.value) { try { tracks.value = await window.pebble.listMusic(); } catch { tracks.value = []; } }
}
async function addTrack(tr: MusicTrack) {
  pickerOpen.value = false;
  if (locked.value || !project.meta) return;
  const dur = await ensureTrack(tr.path);
  if (!(dur > 0)) { app.toast('Could not read this track.', 'error', 3000); return; }
  const clip = project.addAlbumAudioClip({ path: tr.path, name: tr.name }, t.value, dur);
  if (!clip) { app.toast('No free lane at the playhead — move the playhead or free some room.', 'info', 3500); return; }
  selectClip(clip.id);
}
async function fromComputer() {
  pickerOpen.value = false;
  try {
    const added = await window.pebble.addMusic();
    if (added.length) await addTrack(added[0]);
  } catch { app.toast('Could not add music.', 'error'); }
}
function fromYouTube() { pickerOpen.value = false; showYouTube.value = true; }

// ── Keys: Space = play/stop, Delete = remove the selected clip, S = split at the playhead ──
function onKey(e: KeyboardEvent) {
  if (!props.active || isTextEntry(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (editor.cutoutRequest) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId.value && !editor.hasSelection) { e.preventDefault(); deleteTarget(); }
  else if ((e.key === 's' || e.key === 'S') && !e.repeat && clips.value.length) { e.preventDefault(); splitAtPlayhead(); }
  else if (e.key === 'Escape' && selectedId.value) selectedId.value = null;
}

onMounted(() => {
  window.addEventListener('keydown', onKey);
  if (scroller.value && typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => { if (scroller.value && scroller.value.clientWidth > 0) viewW.value = scroller.value.clientWidth; });
    ro.observe(scroller.value);
    if (scroller.value.clientWidth > 0) viewW.value = scroller.value.clientWidth;
  }
  try { audio = new AlbumAudio(); void audio.load(clips.value); } catch (e) { console.warn('[AudioTimeline] audio', e); }
  for (const c of clips.value) void ensureTrack(c.track);
  const s = slots.value[editor.activePageIndex];
  if (s) t.value = s.start; // start at the page being edited
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  offStretch();
  stop();
  ro?.disconnect();
  dropVp('all'); // the page shows its poster again
  audio?.dispose(); audio = null;
});
defineExpose({ togglePlay, seek });
</script>

<template>
  <div class="h-full flex flex-col" data-audio-timeline>
    <!-- Toolbar: transport · + Audio · zoom -->
    <div class="flex items-center gap-1 h-9 border-b border-pebble-border shrink-0 pl-2 pr-1.5">
      <AppIconButton size="sm" :icon="playing ? 'pause' : 'play'" :label="playing ? 'Stop' : 'Play the show from the playhead (as in Preview)'" shortcut="Space" placement="top" data-at-play @click="togglePlay" />
      <span class="text-xs tabular-nums text-pebble-text-dim w-24 shrink-0" data-at-time>{{ fmtTime(t, true) }} / {{ fmtTime(total, true) }}</span>
      <div class="w-px h-5 bg-pebble-border mx-1" />
      <div class="relative">
        <button ref="addBtn" type="button" class="pa-btn !h-7 !px-2" :disabled="locked" title="Add music at the playhead (up to 3 layers, over any pages)" data-at-add @click="openPicker">
          <AppIcon name="music" :size="14" />+ Audio
        </button>
        <Teleport to="body">
        <div v-if="pickerOpen" class="fixed inset-0 z-[60]" @click="pickerOpen = false" />
        <div v-if="pickerOpen" :style="picker.style.value" class="z-[61] w-64 overflow-auto p-1 rounded-lg bg-pebble-surface-2 border border-pebble-border-strong/50 shadow-pop text-xs" role="menu" data-at-picker>
          <button v-for="tr in tracks" :key="tr.path" type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" :title="tr.path" @click="addTrack(tr)">
            <AppIcon name="music" :size="13" class="text-pebble-text-dim shrink-0" /><span class="truncate flex-1">{{ tr.name }}</span>
            <span v-if="tr.source === 'bundled'" class="text-2xs text-pebble-text-off">built-in</span>
          </button>
          <div v-if="!tracks.length" class="px-2 py-1.5 text-pebble-text-dim">Your music library is empty.</div>
          <div class="border-t border-pebble-border my-1" />
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="fromComputer"><AppIcon name="folder" :size="13" class="text-pebble-text-dim" />From computer…</button>
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="fromYouTube"><AppIcon name="link" :size="13" class="text-pebble-text-dim" />From YouTube link…</button>
        </div>
        </Teleport>
      </div>
      <div class="w-px h-5 bg-pebble-border mx-1" />
      <!-- Clip tools (like the Video tab): the selected clip, else the clip under the playhead -->
      <AppIconButton size="sm" icon="scissors" :label="splitTarget ? `Split “${splitTarget.name}” at the playhead` : 'Split at the playhead'" shortcut="S" placement="top"
                     :disabled="!canSplit || locked" :disabled-hint="splitHint" data-at-split @click="splitAtPlayhead" />
      <AppIconButton size="sm" icon="trash" :label="target ? `Delete “${target.name}”` : 'Delete the clip'" shortcut="Del" placement="top"
                     :disabled="!target || locked" :disabled-hint="targetHint" data-at-delete @click="deleteTarget" />
      <span ref="speedAnchor" class="inline-flex">
        <button type="button" class="pa-iconbtn !h-7 !w-auto px-1.5 gap-1 text-2xs tabular-nums" :class="speedPop || (target && speedNow !== 1) ? '!text-pebble-accent-soft' : ''"
                :disabled="!target || locked" :title="!target || locked ? targetHint : `Speed of “${target.name}” (pitch kept)`" aria-label="Speed" data-at-speed @click="speedPop = !speedPop">
          <AppIcon name="gauge" :size="15" />{{ speedLabel(speedNow) }}
        </button>
      </span>
      <span class="flex-1 min-w-0 truncate text-2xs text-pebble-text-off ml-1 hidden lg:inline">
        {{ clips.length }} clip{{ clips.length === 1 ? '' : 's' }} · drag a clip to move it, its edges to trim
      </span>
      <div class="flex-1 lg:hidden" />
      <AppIconButton size="sm" icon="zoom-out" label="Zoom out" placement="top" :disabled="zoomK <= 1" @click="zoom(1 / 1.6)" />
      <AppIconButton size="sm" icon="maximize" label="Fit the whole album" placement="top" @click="zoom(0)" />
      <AppIconButton size="sm" icon="zoom-in" label="Zoom in" placement="top" data-at-zoomin @click="zoom(1.6)" />
    </div>
    <VideoPop v-if="speedPop && target" :anchor="speedAnchor" :title="`Speed · ${target.name}`" :width="252" @close="speedPop = false">
      <div class="grid grid-cols-4 gap-1" data-at-speed-pop>
        <button v-for="p in SPEED_PRESETS" :key="p" type="button" class="pa-btn !h-7 !px-0 justify-center tabular-nums"
                :class="Math.abs(speedNow - p) < 1e-6 ? '!border-pebble-accent !text-pebble-accent-soft' : ''"
                :disabled="locked" :data-speed="p" @click="setSpeed(p)">{{ p }}×</button>
      </div>
      <form class="flex items-center gap-1.5" @submit.prevent="applyCustom">
        <input v-model="customSpeed" class="pa-input h-7 !py-0 w-20 text-xs tabular-nums" :placeholder="`${SPEED_MIN}–${SPEED_MAX}`" inputmode="decimal" aria-label="Custom speed" :disabled="locked" data-at-speed-custom />
        <button type="submit" class="pa-btn !h-7 !px-2" :disabled="locked" data-at-speed-set>Set</button>
        <span class="text-2xs text-pebble-text-dim">custom ×</span>
      </form>
      <p class="text-2xs text-pebble-text-dim leading-snug">Keeps its pitch. The clip keeps its start; slower makes it longer — up to the next clip in its lane or the album’s end.</p>
    </VideoPop>

    <div class="flex-1 flex min-h-0">
      <!-- Timeline -->
      <div ref="scroller" class="flex-1 min-w-0 overflow-x-auto overflow-y-hidden relative" @pointerdown="selectClip(null)">
        <div ref="contentEl" class="relative h-full" :style="{ width: contentW + PAD * 2 + 'px' }">
          <!-- Pages (show clock): click = playhead to the page start + open it -->
          <button v-for="b in blocks" :key="b.id" type="button"
                  class="absolute rounded overflow-hidden border text-left select-none bg-pebble-surface-2"
                  :class="b.i === editor.activePageIndex ? 'border-pebble-accent' : 'border-pebble-border hover:border-pebble-border-strong'"
                  :style="{ left: PAD + b.x + 1 + 'px', width: Math.max(3, b.w - 2) + 'px', top: '2px', height: PAGE_H + 'px' }"
                  :title="b.title" :data-page-block="b.i" @pointerdown.stop @click="pickPage(b.i)">
            <div v-if="b.thumb" class="absolute inset-0 bg-repeat-x opacity-80" :style="{ backgroundImage: `url(${b.thumb})`, backgroundSize: 'auto 100%', backgroundColor: b.video ? '#000' : undefined }" />
            <!-- the page turn into it -->
            <div v-if="b.turnW >= 3" class="absolute left-0 top-0 h-full bg-black/35 pointer-events-none" :style="{ width: b.turnW + 'px', clipPath: 'polygon(0 0, 100% 0, 0 100%)' }" />
            <span v-if="b.w > 16" class="absolute left-1 bottom-0.5 inline-flex items-center gap-0.5 px-1 rounded bg-black/65 text-white text-[10px] leading-[14px] tabular-nums pointer-events-none">
              <AppIcon v-if="b.video" name="film" :size="10" />{{ b.i + 1 }}
            </span>
          </button>
          <!-- Ruler -->
          <div class="absolute left-0 right-0 cursor-col-resize select-none" :style="{ top: RULER_TOP + 'px', height: RULER_H + 'px' }" data-at-ruler
               @pointerdown="scrubDown" @pointermove="scrubMove" @pointerup="scrubUp" @pointercancel="scrubUp">
            <div v-for="tk in ticks" :key="tk.x" class="absolute top-0 h-full border-l border-pebble-border-strong/60 pl-0.5 text-[9px] leading-[10px] text-pebble-text-off tabular-nums" :style="{ left: PAD + tk.x + 'px' }">{{ tk.label }}</div>
          </div>
          <!-- Lanes -->
          <div v-for="l in MAX_LANES" :key="'lane' + l" class="absolute rounded bg-pebble-surface-2/60 border border-dashed border-pebble-border"
               :style="{ left: PAD + 'px', width: total * pps + 'px', top: laneTop(l - 1) + 'px', height: LANE_H + 'px' }" />
          <!-- Clips -->
          <div v-for="c0 in clips" :key="c0.id"
               class="absolute rounded-md overflow-hidden border select-none touch-none"
               :class="[shown(c0).invalid ? 'border-pebble-danger bg-pebble-danger/25' : selectedId === c0.id ? 'border-pebble-accent bg-pebble-accent/35 z-10' : 'border-pebble-accent/50 bg-pebble-accent/20',
                        !selectedId && !playing && target?.id === c0.id ? 'ring-1 ring-pebble-accent/70' : '',
                        locked ? 'cursor-default' : 'cursor-grab active:cursor-grabbing', c0.at >= total ? 'opacity-40' : '']"
               :style="clipStyle(shown(c0))" :data-clip-id="c0.id" :data-clip-speed="clipSpeed(c0)" :title="`${c0.name}${clipSpeed(c0) !== 1 ? ` · ${speedLabel(clipSpeed(c0))}` : ''} — drag to move, drag the edges to trim`"
               @pointerdown="clipDown($event, c0, 'move')" @pointermove="clipMove" @pointerup="clipUp" @pointercancel="clipUp">
            <svg class="absolute inset-0 w-full h-full pointer-events-none text-pebble-accent-soft" :viewBox="`0 0 ${wavePath(shown(c0)).n} 1`" preserveAspectRatio="none" aria-hidden="true">
              <path :d="wavePath(shown(c0)).d" stroke="currentColor" stroke-width="1.2" vector-effect="non-scaling-stroke" opacity="0.75" />
            </svg>
            <!-- fades: shaded ramps (InShot-style) -->
            <div v-if="c0.fadeIn > 0" class="absolute left-0 top-0 h-full bg-black/50 pointer-events-none" style="clip-path: polygon(0 0, 100% 0, 0 100%)" :style="{ width: c0.fadeIn * pps + 'px' }" data-fade="in" />
            <div v-if="c0.fadeOut > 0" class="absolute right-0 top-0 h-full bg-black/50 pointer-events-none" style="clip-path: polygon(0 0, 100% 0, 100% 100%)" :style="{ width: c0.fadeOut * pps + 'px' }" data-fade="out" />
            <span class="absolute left-2 top-0.5 right-2 truncate text-2xs font-medium text-white drop-shadow pointer-events-none"><span v-if="clipSpeed(c0) !== 1" class="px-1 mr-1 rounded bg-black/70 text-[9px] leading-[13px] tabular-nums" data-speed-badge>{{ speedLabel(clipSpeed(c0)) }}</span>{{ c0.name }}</span>
            <div v-if="!locked" class="absolute left-0 top-0 h-full w-2 cursor-ew-resize bg-white/0 hover:bg-white/30" data-edge="left"
                 @pointerdown="clipDown($event, c0, 'left')" @pointermove="clipMove" @pointerup="clipUp" @pointercancel="clipUp" />
            <div v-if="!locked" class="absolute right-0 top-0 h-full w-2 cursor-ew-resize bg-white/0 hover:bg-white/30" data-edge="right"
                 @pointerdown="clipDown($event, c0, 'right')" @pointermove="clipMove" @pointerup="clipUp" @pointercancel="clipUp" />
          </div>
          <!-- Playhead -->
          <div class="absolute top-0 bottom-0 w-px bg-pebble-danger pointer-events-none z-20" :style="{ left: PAD + t * pps + 'px' }" data-at-playhead>
            <div class="absolute -left-[5px] w-[11px] h-[7px] bg-pebble-danger" :style="{ top: RULER_TOP + 'px' }" style="clip-path: polygon(0 0, 100% 0, 50% 100%)" />
          </div>
        </div>
      </div>

      <!-- Selected clip -->
      <div class="w-56 shrink-0 border-l border-pebble-border p-2 overflow-auto text-xs" data-at-inspector>
        <template v-if="selected">
          <div class="flex items-center gap-1 mb-1">
            <AppIcon name="music" :size="13" class="text-pebble-text-dim shrink-0" />
            <span class="font-medium truncate flex-1" :title="selected.track">{{ selected.name }}</span>
          </div>
          <div class="text-2xs text-pebble-text-dim tabular-nums mb-1">at {{ fmtTime(selected.at, true) }} (page {{ pageOf(selected.at) }}) · {{ fmtTime(clipLen(selected), true) }} long{{ clipSpeed(selected) !== 1 ? ` at ${speedLabel(clipSpeed(selected))}` : '' }} · track {{ fmtTime(selected.from, true) }}–{{ fmtTime(selected.to, true) }} · lane {{ selected.lane + 1 }}</div>
          <div v-if="pitch && pitch.state !== 'ready'" class="text-2xs leading-snug mb-1" :class="pitch.state === 'failed' ? 'text-pebble-warning' : 'text-pebble-text-dim'" :data-at-pitch="pitch.state">
            <template v-if="pitch.state === 'failed'">Plays with a pitch change: {{ pitch.error }}</template>
            <template v-else>Keeping the pitch… (pitch-shifted until ready)</template>
          </div>
          <AppSlider v-model="volPct" label="Volume" :min="0" :max="100" :step="1" unit="%" :reset-to="100" :disabled="locked" />
          <AppSlider v-model="fadeIn" label="Fade in" :min="0" :max="fadeMax" :step="0.1" unit="s" :reset-to="0" :disabled="locked" />
          <AppSlider v-model="fadeOut" label="Fade out" :min="0" :max="fadeMax" :step="0.1" unit="s" :reset-to="0" :disabled="locked" />
        </template>
        <p v-else class="pa-hint">Music for the whole album, placed on the show’s time line (each page: its turn + its time on screen). Click a page or the ruler to move the playhead; “+ Audio” adds music there (a song can span many pages). Split (S), Delete and Speed in the toolbar act on the selected clip, or the one under the playhead. Play to hear it as in Preview.</p>
      </div>
    </div>
    <!-- The modal fills its positioned parent: give it the whole window (the tray clips). -->
    <Teleport to="body">
      <div v-if="showYouTube" class="fixed inset-0 z-[90]">
        <YouTubeAudioModal v-model:open="showYouTube" @use="addTrack" />
      </div>
    </Teleport>
  </div>
</template>
