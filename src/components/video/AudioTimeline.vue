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
 *    `from` and `at` together so the audio stays aligned). A selected clip: volume, fades,
 *    split at the playhead, delete. Zoom fit / in / out; Space = play, Delete = remove the clip.
 *  • Play = the show from the playhead, as Preview will sound: the editor canvas follows the page
 *    under the playhead, video pages play IN THE PAGE (their cuts and own sound), the timeline
 *    clips play (albumAudio.ts), and the slideshow playlist plays (ducked under video pages).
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
import { trackDuration, trackPeaks } from '@/engine/videoMix';
import { SlideshowPlaylist, hasPlayableVideo } from '@/engine/slideshowMedia';
import { showSlots, showTotal, slotAt, restAt } from '@/engine/showClock';
import { applyClipPatch, clipLen, fmtTime, MAX_LANES, MIN_CLIP } from '@/engine/videoPages';
import { isTextEntry } from '@/composables/keyboard';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import YouTubeAudioModal from '@/components/editor/YouTubeAudioModal.vue';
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
let playlist: SlideshowPlaylist | null = null;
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
  if (which !== 'next' && vp) { vp.p.dispose(); vp = null; playlist?.duck(false); }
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
        if (want < v.p.cuts.length - 0.05) { void v.p.cuts.play(want > 0.25 ? want : 0); playlist?.duck(true); }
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

async function play() {
  if (playing.value || !project.meta) return;
  if (t.value >= total.value - 0.05) t.value = 0;
  selectClip(null);
  playing.value = true;
  clock = { t0: t.value, w0: performance.now() };
  if (vp) vp.started = false;
  audio?.update(clips.value);
  audio?.start(t.value);
  raf = requestAnimationFrame(tick);
  // The slideshow playlist (Preview's "Music"), from where the show is.
  const paths = project.meta.slideshowMusic ?? [];
  if (paths.length) {
    const pl = new SlideshowPlaylist(true);
    playlist = pl;
    const n = await pl.load(paths);
    if (playlist !== pl || !playing.value) { pl.dispose(); return; }
    if (n) { pl.start(now()); if (vp?.p.cuts.playing) pl.duck(true, 0.01); } else { pl.dispose(); playlist = null; }
  }
}
function stop() {
  playing.value = false;
  clock = null;
  if (raf) cancelAnimationFrame(raf); raf = 0;
  audio?.stop(0.08);
  if (playlist) { const pl = playlist; playlist = null; pl.stop(0.3); setTimeout(() => pl.dispose(), 400); }
  if (vp) { vp.p.cuts.pause(); vp.started = false; } // the frame stays in the page
  dropVp('next');
}
function togglePlay() { if (playing.value) stop(); else void play(); }

/** Move the playhead (playing: the show jumps there). */
function seek(sec: number) {
  const s = Math.max(0, Math.min(total.value, sec));
  t.value = s;
  if (playing.value) {
    clock = { t0: s, w0: performance.now() };
    audio?.seek(s);
    playlist?.seek(s);
    if (vp) { vp.p.cuts.pause(); vp.started = false; playlist?.duck(false); }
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
  if (d.mode === 'move') {
    d.patch = { at: Math.max(0, o.at + dx), lane: Math.max(0, Math.min(MAX_LANES - 1, o.lane + Math.round(dy / (LANE_H + GAP)))) };
  } else if (d.mode === 'left') {
    let from = Math.max(0, Math.min(o.to - MIN_CLIP, o.from + dx));
    let at = o.at + (from - o.from);
    if (at < 0) { from -= at; at = 0; }
    d.patch = { from, at };
  } else {
    d.patch = { to: Math.max(o.from + MIN_CLIP, Math.min(trackDur > 0 ? trackDur : Infinity, o.to + dx)) };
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

// ── Selected clip: volume, fades, split, delete ─────────────────────────────────
const edit = (patch: Partial<AlbumAudioClip>, coalesce: string, description: string) => {
  const c = selected.value;
  if (c && !locked.value) project.updateAlbumAudioClip(c.id, patch, { trackDuration: trackInfo[c.track]?.dur ?? 0, coalesce, description });
};
const volPct = computed({ get: () => Math.round((selected.value?.volume ?? 1) * 100), set: (v: number) => edit({ volume: v / 100 }, 'volume', 'Audio clip volume') });
const fadeIn = computed({ get: () => selected.value?.fadeIn ?? 0, set: (v: number) => edit({ fadeIn: v }, 'fadeIn', 'Audio fade in') });
const fadeOut = computed({ get: () => selected.value?.fadeOut ?? 0, set: (v: number) => edit({ fadeOut: v }, 'fadeOut', 'Audio fade out') });
const fadeMax = computed(() => Math.max(0.1, Math.min(10, Math.floor((selected.value ? clipLen(selected.value) : 1) * 10) / 10)));
const canSplit = computed(() => { const c = selected.value; return !!c && t.value > c.at + MIN_CLIP && t.value < c.at + clipLen(c) - MIN_CLIP; });
function splitSelected() {
  const c = selected.value;
  if (!c || locked.value) return;
  const id = project.splitAlbumAudioClip(c.id, t.value);
  if (id) selectedId.value = id;
}
function deleteSelected() {
  const c = selected.value;
  if (!c || locked.value) return;
  project.removeAlbumAudioClip(c.id);
  selectedId.value = null;
}
/** Which page a show time falls on (for the inspector). */
const pageOf = (s: number) => slotAt(slots.value, s) + 1;

// ── + Audio ─────────────────────────────────────────────────────────────────────
const pickerOpen = ref(false);
const tracks = ref<MusicTrack[]>([]);
const showYouTube = ref(false);
async function openPicker() {
  pickerOpen.value = !pickerOpen.value;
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

// ── Keys: Space = play/stop, Delete = remove the selected clip ──────────────────
function onKey(e: KeyboardEvent) {
  if (!props.active || isTextEntry(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (editor.cutoutRequest) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId.value && !editor.hasSelection) { e.preventDefault(); deleteSelected(); }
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
        <button type="button" class="pa-btn !h-7 !px-2" :disabled="locked" title="Add music at the playhead (up to 3 layers, over any pages)" data-at-add @click="openPicker">
          <AppIcon name="music" :size="14" />+ Audio
        </button>
        <div v-if="pickerOpen" class="fixed inset-0 z-[60]" @click="pickerOpen = false" />
        <div v-if="pickerOpen" class="absolute bottom-full mb-1 left-0 z-[61] w-64 max-h-64 overflow-auto p-1 rounded-lg bg-pebble-surface-2 border border-pebble-border-strong/50 shadow-pop text-xs" role="menu" data-at-picker>
          <button v-for="tr in tracks" :key="tr.path" type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" :title="tr.path" @click="addTrack(tr)">
            <AppIcon name="music" :size="13" class="text-pebble-text-dim shrink-0" /><span class="truncate flex-1">{{ tr.name }}</span>
            <span v-if="tr.source === 'bundled'" class="text-2xs text-pebble-text-off">built-in</span>
          </button>
          <div v-if="!tracks.length" class="px-2 py-1.5 text-pebble-text-dim">Your music library is empty.</div>
          <div class="border-t border-pebble-border my-1" />
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="fromComputer"><AppIcon name="folder" :size="13" class="text-pebble-text-dim" />From computer…</button>
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="fromYouTube"><AppIcon name="link" :size="13" class="text-pebble-text-dim" />From YouTube link…</button>
        </div>
      </div>
      <span class="flex-1 min-w-0 truncate text-2xs text-pebble-text-off ml-1 hidden lg:inline">
        {{ clips.length }} clip{{ clips.length === 1 ? '' : 's' }} · {{ project.pages.length }} pages · {{ project.meta?.slideshowMusic?.length ? 'Preview music plays under it' : 'no Preview music' }} · drag a clip to move it, its edges to trim
      </span>
      <div class="flex-1 lg:hidden" />
      <AppIconButton size="sm" icon="zoom-out" label="Zoom out" placement="top" :disabled="zoomK <= 1" @click="zoom(1 / 1.6)" />
      <AppIconButton size="sm" icon="maximize" label="Fit the whole album" placement="top" @click="zoom(0)" />
      <AppIconButton size="sm" icon="zoom-in" label="Zoom in" placement="top" data-at-zoomin @click="zoom(1.6)" />
    </div>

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
                        locked ? 'cursor-default' : 'cursor-grab active:cursor-grabbing', c0.at >= total ? 'opacity-40' : '']"
               :style="clipStyle(shown(c0))" :data-clip-id="c0.id" :title="`${c0.name} — drag to move, drag the edges to trim`"
               @pointerdown="clipDown($event, c0, 'move')" @pointermove="clipMove" @pointerup="clipUp" @pointercancel="clipUp">
            <svg class="absolute inset-0 w-full h-full pointer-events-none text-pebble-accent-soft" :viewBox="`0 0 ${wavePath(shown(c0)).n} 1`" preserveAspectRatio="none" aria-hidden="true">
              <path :d="wavePath(shown(c0)).d" stroke="currentColor" stroke-width="1.2" vector-effect="non-scaling-stroke" opacity="0.75" />
            </svg>
            <!-- fades: shaded ramps (InShot-style) -->
            <div v-if="c0.fadeIn > 0" class="absolute left-0 top-0 h-full bg-black/50 pointer-events-none" style="clip-path: polygon(0 0, 100% 0, 0 100%)" :style="{ width: c0.fadeIn * pps + 'px' }" data-fade="in" />
            <div v-if="c0.fadeOut > 0" class="absolute right-0 top-0 h-full bg-black/50 pointer-events-none" style="clip-path: polygon(0 0, 100% 0, 100% 100%)" :style="{ width: c0.fadeOut * pps + 'px' }" data-fade="out" />
            <span class="absolute left-2 top-0.5 right-2 truncate text-2xs font-medium text-white drop-shadow pointer-events-none">{{ c0.name }}</span>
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
            <AppIconButton size="sm" icon="scissors" label="Split at playhead" placement="top" :disabled="!canSplit || locked" disabled-hint="Put the playhead inside this clip to split it" data-at-split @click="splitSelected" />
            <AppIconButton size="sm" icon="trash" label="Delete clip" shortcut="Del" placement="top" :disabled="locked" data-at-delete @click="deleteSelected" />
          </div>
          <div class="text-2xs text-pebble-text-dim tabular-nums mb-1">at {{ fmtTime(selected.at, true) }} (page {{ pageOf(selected.at) }}) · {{ fmtTime(clipLen(selected), true) }} long · track {{ fmtTime(selected.from, true) }}–{{ fmtTime(selected.to, true) }} · lane {{ selected.lane + 1 }}</div>
          <AppSlider v-model="volPct" label="Volume" :min="0" :max="100" :step="1" unit="%" :reset-to="100" :disabled="locked" />
          <AppSlider v-model="fadeIn" label="Fade in" :min="0" :max="fadeMax" :step="0.1" unit="s" :reset-to="0" :disabled="locked" />
          <AppSlider v-model="fadeOut" label="Fade out" :min="0" :max="fadeMax" :step="0.1" unit="s" :reset-to="0" :disabled="locked" />
        </template>
        <p v-else class="pa-hint">Music for the whole album, placed on the show’s time line (each page: its turn + its time on screen). Click a page or the ruler to move the playhead; “+ Audio” adds music there. Play to hear it as in Preview.</p>
      </div>
    </div>
    <YouTubeAudioModal v-model:open="showYouTube" @use="addTrack" />
  </div>
</template>
