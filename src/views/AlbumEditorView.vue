<script setup lang="ts">
/**
 * AlbumEditorView.vue
 * -----------------------------------------------------------------------------
 * The main editor. Layout (the convention shared by layout/photo tools):
 *   top bar     project name · undo/redo · zoom · utilities · ONE primary (Export)
 *   left        PageStrip (structure)
 *   centre      insert bar (Add photo / text / sticker + page stepper) above the
 *               Fabric canvas; album-wide tray below (Images / Themes)
 *   right       context panel: the selection's properties, else the page panel
 *   overlay     fullscreen slideshow preview (Three.js)
 *   AI chat     optional right dock (agent/AgentChatPanel). While the agent runs it
 *               edits the FILE, so the canvas + side panel are locked (overlay,
 *               keys, top-bar edits) and the album reloads from disk as it changes;
 *               page navigation stays usable (stores/agentStore.ts).
 * Implements the core keyboard shortcuts and the save/export actions.
 */
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAppStore } from '@/stores/appStore';
import { isMergedFile } from '@/engine/aiVersions';
import AlbumCanvas from '@/components/canvas/AlbumCanvas.vue';
import PageTurnScene from '@/components/canvas/PageTurnScene.vue';
import PageStrip from '@/components/editor/PageStrip.vue';
import PropertiesPanel from '@/components/editor/PropertiesPanel.vue';
import TextPropertiesPanel from '@/components/editor/TextPropertiesPanel.vue';
import ThemePanel from '@/components/editor/ThemePanel.vue';
import YouTubeAudioModal from '@/components/editor/YouTubeAudioModal.vue';
import ImageStrip from '@/components/editor/ImageStrip.vue';
import PagePanel from '@/components/editor/PagePanel.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppTabs from '@/components/ui/AppTabs.vue';
import type { IconName } from '@/components/ui/icons';
import AppModal from '@/components/ui/AppModal.vue';
import AiConnectModal from '@/components/editor/AiConnectModal.vue';
import PhotoSelectionView from '@/components/editor/PhotoSelectionView.vue';
import CutoutEditor from '@/components/editor/CutoutEditor.vue';
import { SlideshowPlaylist, recordSlideshow, cancelRecording, slideshowTotalSec, hasPlayableVideo, type RecordProgress, type SceneHandle } from '@/engine/slideshowMedia';
import { showSlots, restAt, type ShowSlot } from '@/engine/showClock';
import { AlbumAudio } from '@/engine/albumAudio';
import { renderPageStatic } from '@/engine/pageRenderer';
import { runExport } from '@/engine/exportEngine';
import type { MusicTrack } from '@shared/ipc.types';
import { useResizablePanel } from '@/composables/useResizablePanel';
import PanelResizeHandle from '@/components/editor/PanelResizeHandle.vue';
import { useUiPref } from '@/composables/useUiPref';
import { useCanvasGuides } from '@/composables/useCanvasGuides';
import { useAddPhoto } from '@/composables/useAddPhoto';
import { usePageImageActions } from '@/composables/usePageImageActions';
import { movePayloadFromDrop, isPageImageDrag } from '@/engine/dragMove';
import { runImagesTransaction } from '@/engine/pageImageMoves';
import { MOD, isTextEntry, isRangeInput } from '@/composables/keyboard';
import { useAgentStore } from '@/stores/agentStore';
import AgentChatPanel from '@/components/agent/AgentChatPanel.vue';
import AiSettingsModal from '@/components/ai/AiSettingsModal.vue';
// ── Video pages (add-on, part A: editor only — panel + timeline swap, canvas rules) ──
import VideoPanel from '@/components/video/VideoPanel.vue';
import VideoTimeline from '@/components/video/VideoTimeline.vue';
import AudioTimeline from '@/components/video/AudioTimeline.vue';
import { isVideoPage } from '@/engine/videoPages';
import { useVideoPageActions } from '@/components/video/useVideoPageActions';

const router = useRouter();
const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();
const app = useAppStore();
const agent = useAgentStore();

// --- AI chat (album agent) ----------------------------------------------------
const showAiSettings = ref(false);
/** The agent is editing THIS album's file: no edits here until it finishes. */
const locked = computed(() => agent.locked);
const LOCK_HINT = 'The AI agent is editing this album — wait for it or press Stop';
// Show (and, if a run is going, lock) the chat of the album that is open. Also
// after the first save, when an unsaved album gets its path.
watch(() => project.savePath, (p) => { void agent.attach(p); }, { immediate: true });
/** Page strip while locked: navigation only (no reorder, drop, context menu, Add page). */
function guardStrip(e: Event) {
  if (!locked.value) return;
  if (e.type === 'click' && !(e.target as HTMLElement | null)?.closest('button')) return; // a page thumbnail
  e.preventDefault(); e.stopPropagation();
}

const previewMode = ref(false);
const showShortcuts = ref(false);
const showAi = ref(false);
const showSelect = ref(false);
const currentSkipped = computed(() => project.images.filter((r) => r.skipped).map((r) => r.relativePath));

/** Apply a culling selection: keep only chosen photos; park any now-skipped placed photos. */
function applySelection(skipped: string[]) {
  const skip = new Set(skipped);
  for (const r of project.images) r.skipped = skip.has(r.relativePath);
  for (const pg of project.pages) for (const im of pg.images) if (skip.has(im.filename) && im.visible !== false) im.visible = false;
  project.markDirty();
  editor.requestRender();
  app.toast(`Kept ${project.images.filter((r) => !r.skipped).length} photos`, 'success', 1800);
}
const showStats = ref(false);
const turnScene = ref<InstanceType<typeof PageTurnScene> | null>(null);

// --- Slideshow (preview) controls -------------------------------------------
const autoplay = ref(false);
const loopShow = ref(true);
const kenBurns = ref(true);

/** Album-wide default seconds per page (each page can override). Persisted. */
const intervalSec = computed({
  get: () => project.meta?.slideshowInterval ?? 4,
  set: (v: number) => { if (project.meta && !locked.value) { project.meta.slideshowInterval = Math.max(1, v); project.markDirty(); } },
});

/** Named transition styles (persisted in meta.pageTurnStyle). */
const TURN_STYLES = [
  { id: 'curl', label: 'Page curl' }, { id: 'slide', label: 'Slide' },
  { id: 'push', label: 'Push' }, { id: 'fade', label: 'Fade' },
  { id: 'zoom', label: 'Zoom' }, { id: 'flip_up', label: 'Flip up' },
  { id: 'hard', label: 'Hard flip' },
] as const;
const turnStyle = computed({
  get: () => project.meta?.pageTurnStyle ?? 'curl',
  set: (v) => { if (project.meta && !locked.value) { project.meta.pageTurnStyle = v; project.markDirty(); } },
});

// Music: the selected playlist lives in meta.slideshowMusic; it plays during
// autoplay (the ▶ button) and loops back to the first track when it runs out.
const showMusic = ref(false);
const musicTracks = ref<MusicTrack[]>([]);
let playlist: SlideshowPlaylist | null = null;
const selectedMusic = computed(() => project.meta?.slideshowMusic ?? []);
async function loadMusicList() {
  try { musicTracks.value = await window.pebble.listMusic(); } catch { musicTracks.value = []; }
}
function toggleTrack(p: string) {
  if (!project.meta || locked.value) return;
  const cur = [...(project.meta.slideshowMusic ?? [])];
  const i = cur.indexOf(p);
  if (i >= 0) cur.splice(i, 1); else cur.push(p);
  project.meta.slideshowMusic = cur;
  project.markDirty();
}
/** "From YouTube link…": the user's yt-dlp fetches one video's audio into the library. */
const showYouTube = ref(false);
function useYouTubeTrack(t: MusicTrack) {
  if (!selectedMusic.value.includes(t.path)) toggleTrack(t.path);
}
async function addMusicFiles() {
  try {
    const added = await window.pebble.addMusic();
    if (added.length) { await loadMusicList(); app.toast(`Added ${added.length} track(s) to your music library.`, 'success'); }
  } catch { app.toast('Could not add music.', 'error'); }
}
// ── The show clock drives autoplay (add-on: src/engine/showClock.ts) ────────────
// Every page has a slot (turn into it + its dwell; a video page: the length of its cuts).
// A wall clock runs from the rest time of the page Play was pressed on; when it passes the
// slot end of the page on screen, the page turns. The SAME slots place the album audio clips
// (albumAudio.ts) and drive "Save video", so the file sounds like the preview. Manual turns
// (arrows) re-anchor the clock on the new page. Albums without video pages or audio clips
// just turn every page after its dwell, as before.
let show: { slots: ShowSlot[]; t0: number; w0: number; expect: number; turningAt: number } | null = null;
let showTimer: ReturnType<typeof setInterval> | null = null;
let albumAudio: AlbumAudio | null = null;
let lastAudioSync = 0;
/** Show time now (seconds), or null when autoplay is off. */
function showNow(): number | null { return show ? show.t0 + (performance.now() - show.w0) / 1000 : null; }
/** Re-anchor the clock at page `i`'s rest time (+ `extra` seconds into it). */
function anchorShow(i: number, extra = 0) {
  const slots = showSlots(project.pages, project.meta);
  const slot = slots[i];
  if (!slot) { show = null; return; }
  show = { slots, t0: restAt(slot) + Math.max(0, extra), w0: performance.now(), expect: i, turningAt: 0 };
  albumAudio?.seek(show.t0);
}
async function startMusic(at: number) {
  stopMusic();
  const paths = selectedMusic.value;
  const clips = project.meta?.audioClips ?? [];
  if (clips.length) {
    const aa = new AlbumAudio();
    albumAudio = aa;
    await aa.load(clips);
    if (albumAudio !== aa) { aa.dispose(); return; } // stopped while loading
    aa.start(showNow() ?? at);
  }
  if (!paths.length) return;
  const pl = new SlideshowPlaylist(true);
  playlist = pl;
  const n = await pl.load(paths);
  if (playlist !== pl) { pl.dispose(); return; } // stopped while loading
  // Started mid-album: the (looping) playlist starts where it would be at this point of the show
  // (`at` = where Play was pressed — on page 1 the music starts at its very beginning, as before,
  // not skipped ahead by the time the tracks took to decode).
  if (n) { pl.start(at); if (videoPlaying) pl.duck(true, 0.01); } else { pl.dispose(); playlist = null; }
}
function stopMusic() {
  if (playlist) { playlist.stop(0.6); const p = playlist; setTimeout(() => p.dispose(), 800); playlist = null; }
  if (albumAudio) { albumAudio.stop(0.3); const a = albumAudio; setTimeout(() => a.dispose(), 400); albumAudio = null; }
}

function stopAutoplay() {
  if (showTimer) { clearInterval(showTimer); showTimer = null; }
  show = null;
  turnScene.value?.setShowClock(null);
  stopMusic();
}
/** Every 50 ms: turn the page when the clock passes its slot end (or loop / stop at the end). */
function tickShow() {
  const t = showNow();
  if (!show || t === null || !previewMode.value || !autoplay.value) return;
  const i = editor.activePageIndex;
  const slot = show.slots[i];
  if (!slot) return;
  // Clips follow the wall clock (their own AudioContext drifts a little over minutes).
  if (albumAudio?.playing && performance.now() - lastAudioSync > 1000) {
    lastAudioSync = performance.now();
    const p = albumAudio.position();
    if (p !== null && Math.abs(p - t) > 0.15) albumAudio.seek(t);
  }
  if (show.turningAt && performance.now() - show.turningAt > (slot.turnIn + 5) * 1000) show.turningAt = 0; // a turn that never came
  if (t < slot.end - 0.01 || show.turningAt) return;
  if (i < project.pages.length - 1) {
    show.expect = i + 1;
    show.turningAt = performance.now();
    turnScene.value?.next();
  } else if (loopShow.value) {
    show.expect = 0;
    // A one-page album: setPage(0) changes nothing, so a video page would not play again.
    if (editor.activePageIndex === 0 && isVideoPage(project.pages[0])) void turnScene.value?.jumpTo(0);
    else editor.setPage(0);
    anchorShow(0); // the playlist keeps playing (as before); clips start again at 0
  } else {
    autoplay.value = false;
  }
}
// Video pages in the preview: the album music fades out under the video and back after it.
let videoPlaying = false;
function onVideoPlaying(on: boolean) {
  videoPlaying = on;
  playlist?.duck(on);
}
watch(previewMode, (on) => { if (!on) videoPlaying = false; });
function startAutoplay() {
  stopAutoplay();
  const i = editor.activePageIndex;
  // Play pressed on a video page that is already playing: the clock continues from where it is.
  const extra = isVideoPage(project.pages[i]) ? (turnScene.value?.liveOutTime() ?? 0) : 0;
  anchorShow(i, extra);
  if (!show) return;
  const setClock = () => turnScene.value?.setShowClock(() => showNow() ?? 0);
  // Entering Preview with Play still on: the scene mounts after this watcher — set it then.
  if (turnScene.value) setClock(); else void nextTick(() => { if (show) setClock(); });
  showTimer = setInterval(tickShow, 50);
  void startMusic(show.t0);
}
watch([autoplay, () => previewMode.value], () => {
  if (previewMode.value && autoplay.value) startAutoplay(); else stopAutoplay();
});
// "Every" (or the turn speed) changed while playing: the slots are cached at the anchor, so
// re-anchor on the page on screen (same time into it) — the new timing applies from now on,
// as it did before the show clock (not only after the next loop / manual turn).
watch(() => [project.meta?.slideshowInterval, project.meta?.pageTurnSpeed], () => {
  if (!show || !previewMode.value || !autoplay.value) return;
  const i = editor.activePageIndex;
  const t = showNow(); const old = show.slots[i];
  anchorShow(i, t !== null && old ? t - restAt(old) : 0);
});
// A page change while playing: the clock's own turn (expected) carries on; a manual one
// (arrows, page buttons) re-anchors the clock at the new page.
watch(() => editor.activePageIndex, (i) => {
  if (!show || !previewMode.value || !autoplay.value) return;
  if (i === show.expect) {
    show.turningAt = 0;
    // No album audio clips and no video to keep in step with: as before the show clock, the
    // page rests its whole dwell from the moment its turn ended (a slow turn — big pages to
    // render — does not eat into it). Shift the clock back by how late the turn ended.
    const slot = show.slots[i]; const t = showNow();
    if (slot && t !== null && !project.meta?.audioClips?.length && !project.pages.some(hasPlayableVideo) && t > restAt(slot)) {
      show.w0 += (t - restAt(slot)) * 1000;
    }
    return;
  }
  anchorShow(i);
});

// --- Download slideshow as video ---------------------------------------------
const recording = ref<null | RecordProgress>(null);
async function downloadVideo() {
  if (!project.meta || !turnScene.value || recording.value) return;
  const scene = turnScene.value as unknown as SceneHandle;
  const wasAutoplay = autoplay.value;
  autoplay.value = false;
  stopAutoplay();
  recording.value = { page: 1, total: project.pages.length, sec: 0, totalSec: slideshowTotalSec(project.pages as never, project.meta) };
  try {
    const result = await recordSlideshow(scene, project.pages as never, project.meta, selectedMusic.value, (p) => { recording.value = p; });
    if (!result) { app.toast('Video export cancelled.', 'info'); return; }
    const buf = await result.blob.arrayBuffer();
    const name = `${(project.meta.name || 'slideshow').replace(/[^a-z0-9_\- ]/gi, '')}_slideshow.${result.ext}`;
    const saved = await window.pebble.saveVideo(buf, name);
    if (saved) {
      app.toast(`Saved ${result.ext.toUpperCase()} video: ${saved}`, 'success', 6000);
      if (result.ext === 'webm') app.toast('MP4 not supported by this system encoder — saved WebM instead.', 'info', 6000);
    }
  } catch (e) {
    app.toast(`Video export failed: ${(e as Error).message || e}`, 'error', 6000);
  } finally {
    recording.value = null;
    void turnScene.value?.jumpTo(editor.activePageIndex);
    if (wasAutoplay) autoplay.value = wasAutoplay;
  }
}

// --- Download album as PDF (one click, from Preview) --------------------------
// Same pipeline and defaults as the Export screen (all pages, album DPI); the
// Export screen stays the place for ranges, bleed marks and image formats.
const pdfExport = ref<null | { pct: number; step: string }>(null);
async function downloadPdf() {
  if (!project.project || !project.meta || !project.theme || pdfExport.value || recording.value) return;
  const wasAutoplay = autoplay.value;
  autoplay.value = false;
  stopAutoplay();
  pdfExport.value = { pct: 0, step: 'Preparing…' };
  try {
    const base = await window.pebble.getPebbleFolderPath();
    const outputDir = `${base.replace(/[\\/]projects$/, '')}/exports/${project.meta.name ?? 'Album'}`;
    const saved = await runExport(
      project.project,
      { format: 'pdf', quality: 95, includeBleedMarks: false, includePageNumbers: false,
        range: 'all', rangeStart: 1, rangeEnd: project.pages.length, outputDir, openAfter: true },
      editor.activePageIndex,
      (page, scale) => renderPageStatic(page, project.meta!, project.theme!,
        (f) => window.pebble.readImageBase64(`${project.meta!.sourceFolder}/${f}`),
        scale),
      (pct, step) => { pdfExport.value = { pct, step }; },
    );
    const path = Array.isArray(saved) ? saved[0] : saved;
    app.toast(`Saved PDF: ${path}`, 'success', 6000);
    await window.pebble.revealInExplorer(path);
  } catch (e) {
    app.toast(`PDF export failed: ${(e as Error).message || e}`, 'error', 6000);
  } finally {
    pdfExport.value = null;
    if (wasAutoplay) autoplay.value = wasAutoplay;
  }
}

const pageLabel = computed(() => `Page ${editor.activePageIndex + 1} of ${project.pages.length}`);
// Bottom tray tabs. Audio (add-on) is album-wide: the audio timeline over every page.
// On a video page, Images / Themes make way for its Video tab (cutting, its own sound).
type TrayTab = 'images' | 'themes' | 'audio' | 'video';
const BOTTOM_TABS: readonly { id: TrayTab; label: string; icon: IconName }[] = [
  { id: 'images', label: 'Images', icon: 'images' },
  { id: 'themes', label: 'Themes', icon: 'palette' },
  { id: 'audio', label: 'Audio', icon: 'music' },
];
const VIDEO_TRAY_TABS: readonly { id: TrayTab; label: string; icon: IconName }[] = [
  { id: 'video', label: 'Video', icon: 'film' },
  { id: 'audio', label: 'Audio', icon: 'music' },
];

// --- Insert bar (above the canvas) -------------------------------------------
/** Add photo: the ONE shared implementation (also used by PagePanel / Pixart). */
const { adding, addPhotos } = useAddPhoto();
const pageImageActions = usePageImageActions();
const activePage = computed(() => project.pages[editor.activePageIndex]);

// ── Video pages (add-on, part A: editor side only) ──────────────────────────────
// A video page swaps the photo tray for the audio TIMELINE and the page panel for
// the VIDEO panel; Photo / Sticker are off there (Text still works). Undo / redo of
// a video edit re-renders the canvas.
const isVideoActive = computed(() => isVideoPage(activePage.value));
/** Remount the timeline per page + video (its <video> element is bound to one mixer). */
const timelineKey = computed(() => `${activePage.value?.id ?? ''}|${activePage.value?.video?.file ?? ''}`);
const VIDEO_HINT = 'This is a video page — it holds a video and text only';
const videoActions = useVideoPageActions();
/** Insert-bar Text: on a video page it adds a text block right away (the Video panel's Add text). */
function insertText() {
  if (isVideoActive.value) videoActions.addText(editor.activePageIndex);
  else openPageTab('proverb');
}
watch(() => project.videoRevision, () => editor.requestRender());
/** The page panel's active tab is owned here so the insert bar can open one. */
const pageTab = ref<'layers' | 'layout' | 'design' | 'proverb' | 'settings'>('layers');
/** Show the page panel on `tab` (leaves any selection panel, like its Back button). */
function openPageTab(tab: 'design' | 'proverb') {
  editor.cropImageId = null;
  editor.propertiesOpen = false;
  editor.requestRender();
  pageTab.value = tab;
}
/** Page stepper — the same navigation as the ← / → keys. */
function stepPage(d: 1 | -1) {
  const n = editor.activePageIndex + d;
  if (n >= 0 && n < project.pages.length) editor.setPage(n);
}

const stats = computed(() => {
  const pages = project.pages;
  const used = new Set<string>();
  pages.forEach((p) => p.images.forEach((i) => used.add(i.filename)));
  return {
    pages: pages.length,
    used: used.size,
    unused: project.unusedImages.length,
    avg: (pages.reduce((s, p) => s + p.images.length, 0) / Math.max(1, pages.length)).toFixed(1),
  };
});

/** Re-flow the WHOLE album with the smart layout engine (album-wide action). */
function regenerateAlbum() {
  // eslint-disable-next-line no-alert
  if (!window.confirm(`Re-generate all pages with smart layouts? Images are kept; the arrangement is replaced.${project.videoPageCount ? ` Video pages are kept (${project.videoPageCount}), at the same places in the album.` : ''}`)) return;
  const n = project.regenerate();
  history.clear();
  editor.setPage(0);
  editor.requestRender();
  app.toast(`Re-generated ${n} pages with aspect-aware layouts.`, 'success', 2500);
}

/** Save, and on the first save tell the user where the file landed. */
async function saveAndAnnounce() {
  try {
    const firstPath = await project.save();
    if (firstPath) app.toast(`Saved to ${firstPath}`, 'success', 5000);
    else app.toast('Saved', 'success', 1200);
  } catch (e) {
    app.toast(`Could not save: ${(e as Error).message || e}`, 'error', 6000);
  }
}

function deleteSelected() {
  const id = editor.selectedObjectId;
  if (!id) return;
  const page = project.pages[editor.activePageIndex];
  if (!page) return;
  const img = page.images.find((i) => i.id === id);
  if (img) {
    // ONE undo step (restores the page's photos exactly).
    const free = !!img.free;
    runImagesTransaction(project, history, {
      pageIds: [page.id], description: free ? 'Remove photo' : 'Photo to Not placed',
      onApplied: () => editor.requestRender(),
      mutate: () => {
        // Free-floating photos are removed entirely; slot images move to "Not
        // placed" so they stay assigned to the page.
        if (free) page.images = page.images.filter((i) => i.id !== id);
        else img.visible = false;
        return true;
      },
    });
    if (free) app.toast('Removed image', 'info', 1200);
    else app.toast('Moved to “Not placed”. Re-add it from the right panel anytime (Shift+Delete sends a photo straight to Unused).', 'info', 3000);
  } else {
    const decoIdx = page.decorations.findIndex((d) => d.id === id);
    if (decoIdx >= 0) page.decorations.splice(decoIdx, 1);
    else {
      const tIdx = page.textBlocks.findIndex((t) => t.id === id);
      if (tIdx >= 0) { page.textBlocks.splice(tIdx, 1); app.toast('Removed text', 'info', 1200); }
    }
  }
  project.markDirty();
  editor.selectObject(null);
  editor.requestRender();
}

/**
 * Shift+Delete on a selected photo: take it OFF the page entirely, back to the
 * Images tray's "Unused" (undoable) — Delete alone keeps a slot photo assigned
 * to the page as "Not placed". Anything else selected: same as Delete.
 */
function removeSelectedToUnused() {
  const id = editor.selectedObjectId;
  const page = project.pages[editor.activePageIndex];
  if (!id || !page) return;
  if (!page.images.some((i) => i.id === id)) { deleteSelected(); return; }
  pageImageActions.sendToUnused(page.id, id);
}

// --- Preview chrome auto-hide (presentation only) ----------------------------
// In the fullscreen slideshow the control bar, Exit button and page arrows fade
// out after a few seconds without pointer movement so nothing covers the page,
// and come back on any move / click / keyboard focus. They stay while the
// pointer rests on the bar, the music picker is open or a recording is running.
const chromeVisible = ref(true);
let chromeTimer: ReturnType<typeof setTimeout> | null = null;
let chromeHeld = false;
function pokeChrome() {
  chromeVisible.value = true;
  if (chromeTimer) clearTimeout(chromeTimer);
  chromeTimer = setTimeout(() => {
    if (!chromeHeld && !showMusic.value && !recording.value) chromeVisible.value = false;
  }, 3000);
}
function holdChrome(on: boolean) { chromeHeld = on; pokeChrome(); }
watch(previewMode, (on) => { if (on) pokeChrome(); else if (chromeTimer) clearTimeout(chromeTimer); });

const rightPanel = useResizablePanel();
const trayCollapsed = useUiPref<boolean>('albumTrayCollapsed', false);
const { gridOnDrag, smartGuides } = useCanvasGuides();
/** The Audio tab is open (album-wide; stays open across page changes, also onto / off video pages). */
const audioTab = ref(false);
const trayTab = computed<TrayTab>(() => (audioTab.value ? 'audio' : isVideoActive.value ? 'video' : editor.bottomPanel === 'themes' ? 'themes' : 'images'));
const trayTabs = computed(() => (isVideoActive.value ? VIDEO_TRAY_TABS : BOTTOM_TABS));
function pickTrayTab(v: string) {
  audioTab.value = v === 'audio';
  if (v === 'images' || v === 'themes') editor.bottomPanel = v;
  trayCollapsed.value = false;
}

// --- Tray as a drop zone when the Images strip itself isn't showing ----------
// (collapsed, or on the Themes tab). The Images strip has its own drop overlay;
// this covers the bar: highlight, dwell-to-expand, and drop → Unused.
const TRAY_DWELL_MS = 450;
const stripTrayVisible = computed(() => !trayCollapsed.value && trayTab.value === 'images');
const trayHtmlHover = ref(false);
const trayDropActive = computed(() => trayHtmlHover.value || !!editor.crossDrag?.overTray);
let trayDwell: ReturnType<typeof setTimeout> | null = null;
watch(trayDropActive, (on) => {
  if (trayDwell) { clearTimeout(trayDwell); trayDwell = null; }
  if (on && !stripTrayVisible.value) {
    trayDwell = setTimeout(() => { trayDwell = null; if (trayDropActive.value) { editor.bottomPanel = 'images'; audioTab.value = false; trayCollapsed.value = false; } }, TRAY_DWELL_MS);
  }
});
function onTrayBarDragOver(e: DragEvent) {
  if (stripTrayVisible.value || !isPageImageDrag(e)) return; // the strip handles its own drops
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  trayHtmlHover.value = true;
}
function onTrayBarDragLeave(e: DragEvent) {
  const to = e.relatedTarget as Node | null;
  if (!to || !(e.currentTarget as HTMLElement).contains(to)) trayHtmlHover.value = false;
}
function onTrayBarDrop(e: DragEvent) {
  trayHtmlHover.value = false;
  if (e.defaultPrevented) return; // already handled by the Images strip
  const move = movePayloadFromDrop(e);
  if (!move?.fromImageId) return;
  e.preventDefault();
  const pageId = move.fromPageId ?? project.findImage(move.fromImageId)?.page.id;
  if (pageId) pageImageActions.sendToUnused(pageId, move.fromImageId);
}

function onKey(e: KeyboardEvent) {
  // The Erase/restore studio is modal and owns the keyboard (its own undo/Esc/
  // Space) — page shortcuts must not fire underneath it.
  if (editor.cutoutRequest) return;
  const meta = e.ctrlKey || e.metaKey;
  // Typing guard: while the user types in a field (caption, text content, X/Y/
  // W/H, hex colour, a select) the keys belong to that field — otherwise
  // Backspace in the Caption box deletes the selected photo. Only Escape and
  // Save pass through. Sliders and checkboxes are not text entry (Delete/undo
  // still work after dragging a slider), but a focused slider keeps its arrows.
  if (isTextEntry(e.target) && !(e.key === 'Escape' || (meta && e.key === 's'))) return;
  if (isRangeInput(e.target) && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
  // AI agent editing the file: only viewing keys (pages, zoom, Esc, ?) — no edit, undo or save.
  if (locked.value && ((meta && ['z', 'y', 's'].includes(e.key.toLowerCase())) || e.key === 'Delete' || e.key === 'Backspace')) {
    e.preventDefault();
    if (meta && e.key.toLowerCase() === 's') app.toast('The AI agent is editing this album — it saves as it goes.', 'info', 2500);
    return;
  }
  if (e.key === 'Escape') { if (previewMode.value) previewMode.value = false; else if (editor.cropImageId) { editor.cropImageId = null; editor.requestRender(); } else editor.selectObject(null); }
  else if (meta && e.key === 'z') { e.preventDefault(); e.shiftKey ? history.redo() : history.undo(); }
  else if (meta && e.key === 'y') { e.preventDefault(); history.redo(); }
  else if (meta && e.key === 's') { e.preventDefault(); void saveAndAnnounce(); }
  else if (meta && e.key === '0') { e.preventDefault(); editor.resetZoom(); }
  else if (meta && e.key === '1') { e.preventDefault(); editor.setZoom(1); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { if (editor.hasSelection && !previewMode.value) { e.preventDefault(); if (e.shiftKey) removeSelectedToUnused(); else deleteSelected(); } }
  else if (e.key === 'ArrowRight') {
    // In preview, arrow keys drive the animated page turn (not an instant jump).
    if (previewMode.value) turnScene.value?.next();
    else if (editor.activePageIndex < project.pages.length - 1) editor.setPage(editor.activePageIndex + 1);
  }
  else if (e.key === 'ArrowLeft') {
    if (previewMode.value) turnScene.value?.prev();
    else if (editor.activePageIndex > 0) editor.setPage(editor.activePageIndex - 1);
  }
  // (Not in Preview: the dialog would open underneath the fullscreen slideshow.)
  else if (e.key === '?' && !previewMode.value) { showShortcuts.value = true; }
}

/**
 * Top-bar Enhance: with a photo selected, AI Enhance opens on THAT photo (its compare
 * window — generate / regenerate, then Blend Studio); with nothing selected, the studio.
 */
const selectedPhoto = computed(() => (editor.selectedObjectId ? project.findImage(editor.selectedObjectId)?.image ?? null : null));
const enhanceTitle = computed(() => (selectedPhoto.value
  ? `AI Enhance this photo (${selectedPhoto.value.filename.split('/').pop()}) — new versions, compare, then Blend Studio for the real faces`
  : 'AI Enhance — re-imagine scene and wardrobe with your agent, keeping the real faces (select a photo first to open it directly)'));
function openEnhance() {
  const pi = selectedPhoto.value;
  // A merged picture (merged-…): in AI Enhance it is a version of its photo 1 → that photo's
  // compare window, showing this picture (Blend Studio from there).
  if (pi && isMergedFile(pi.filename)) {
    const f = project.aiResults.find((r) => r.relativePath === pi.filename);
    const photo1 = f?.merged?.[0] ?? f?.source;
    if (photo1) { void router.push({ path: '/enhance', query: { from: 'editor', photo: photo1, show: pi.filename } }); return; }
  }
  void router.push({ path: '/enhance', query: pi ? { from: 'editor', photo: pi.filename, show: pi.version ?? '' } : { from: 'editor' } });
}

/** AI Enhance versions: show each photo's chosen version in place (rescanned when the
 *  window regains focus, so versions generated meanwhile appear). */
function refreshVersions() { void project.refreshAiVersions().then((changed) => { if (changed) editor.requestRender(); }); }
/** A photo placed, moved, swapped or regenerated shows its version at once (last scan). */
watch(() => project.pages.map((p) => p.images.map((i) => `${i.filename}|${i.version ?? ''}|${i.versionPinned ? 1 : 0}`).join(',')).join(';'), () => {
  if (project.aiResults.length && project.applyAiResults(project.aiResults)) editor.requestRender();
});
onMounted(() => {
  if (!project.project) { router.replace('/'); return; }
  window.addEventListener('keydown', onKey);
  window.addEventListener('focus', refreshVersions);
  refreshVersions();
});
onBeforeUnmount(() => { window.removeEventListener('keydown', onKey); window.removeEventListener('focus', refreshVersions); stopAutoplay(); if (chromeTimer) clearTimeout(chromeTimer); });
</script>

<template>
  <div class="h-full flex flex-col select-none">
    <!-- Top bar: where am I · history · view · utilities · the ONE primary action -->
    <header class="pa-topbar">
      <AppIconButton icon="home" label="Back to home" @click="router.push('/')" />
      <div class="flex items-baseline gap-2 min-w-0 ml-1">
        <span class="font-semibold truncate max-w-[14rem]" :title="project.meta?.name">{{ project.meta?.name }}</span>
        <span class="text-xs shrink-0" :class="project.saveState === 'saved' ? 'text-pebble-success' : project.dirty && project.saveState !== 'saving' ? 'text-pebble-warning' : 'text-pebble-text-dim'">
          {{ project.saveState === 'saving' ? 'Saving…' : project.saveState === 'saved' ? 'Saved' : project.dirty ? 'Unsaved' : '' }}
        </span>
      </div>

      <div class="w-px h-5 bg-pebble-border mx-1.5" />
      <div class="flex items-center">
        <AppIconButton icon="undo" :label="history.undoLabel || 'Undo'" :shortcut="`${MOD}Z`" :disabled="!history.canUndo || locked" :disabled-hint="locked ? LOCK_HINT : 'Nothing to undo'" @click="history.undo()" />
        <AppIconButton icon="redo" :label="history.redoLabel || 'Redo'" :shortcut="`${MOD}Shift+Z`" :disabled="!history.canRedo || locked" :disabled-hint="locked ? LOCK_HINT : 'Nothing to redo'" @click="history.redo()" />
      </div>

      <div class="w-px h-5 bg-pebble-border mx-1.5" />
      <div class="flex items-center">
        <AppIconButton icon="zoom-out" label="Zoom out" @click="editor.zoomOut()" />
        <span class="w-11 text-center text-xs tabular-nums text-pebble-text" title="Zoom">{{ editor.zoomPercent }}%</span>
        <AppIconButton icon="zoom-in" label="Zoom in" @click="editor.zoomIn()" />
        <AppIconButton icon="maximize" label="Fit page to window" :shortcut="`${MOD}0`" @click="editor.resetZoom()" />
      </div>

      <div class="w-px h-5 bg-pebble-border mx-1.5" />
      <!-- Drag aids (persisted per machine; both on by default). -->
      <div class="flex items-center">
        <AppIconButton icon="grid-lines" toggle :active="gridOnDrag" :label="gridOnDrag ? 'Grid while dragging: on' : 'Grid while dragging: off'" @click="gridOnDrag = !gridOnDrag" />
        <AppIconButton icon="magnet" toggle :active="smartGuides" :label="smartGuides ? `Smart guides & snapping: on (hold ${MOD.replace(/\+$/, '')} to place freely)` : 'Smart guides & snapping: off'" @click="smartGuides = !smartGuides" />
      </div>

      <div class="flex-1" />

      <AppIconButton icon="chart" label="Album statistics" @click="showStats = true" />
      <AppIconButton icon="keyboard" label="Keyboard shortcuts" shortcut="?" @click="showShortcuts = true" />
      <div class="w-px h-5 bg-pebble-border mx-1.5" />
      <AppButton size="md" variant="ghost" icon="images" :disabled="locked" :title="locked ? LOCK_HINT : 'Choose which photos from the folder are used in the album'" @click="showSelect = true"><span class="hidden xl:inline">Select images</span></AppButton>
      <AppButton size="md" variant="ghost" icon="bot" title="Let an AI agent edit this album through the built-in MCP server" @click="showAi = true"><span class="hidden xl:inline">Connect AI</span></AppButton>
      <AppButton size="md" variant="ghost" icon="message" :aria-pressed="agent.panelOpen" data-agent-toggle
                 :class="agent.panelOpen || agent.running ? '!text-pebble-accent-soft !bg-pebble-accent/15' : ''"
                 :title="agent.panelOpen ? 'Hide the AI chat' : 'AI chat — ask for a change, the agent edits this album while you watch'"
                 @click="agent.panelOpen = !agent.panelOpen"><span class="hidden xl:inline">AI chat</span></AppButton>
      <AppButton size="md" variant="ghost" icon="sparkles" :disabled="locked" :title="locked ? LOCK_HINT : enhanceTitle" @click="openEnhance"><span class="hidden xl:inline">Enhance</span></AppButton>
      <AppButton size="md" variant="secondary" icon="play" title="Fullscreen slideshow preview" @click="previewMode = !previewMode">{{ previewMode ? 'Edit' : 'Preview' }}</AppButton>
      <AppButton size="md" variant="secondary" icon="save" :disabled="locked" :title="locked ? 'The AI agent saves as it goes' : `Save (${MOD}S)`" @click="saveAndAnnounce">Save</AppButton>
      <AppButton size="md" icon="upload" title="Export the album as PDF or images" @click="router.push('/export')">Export</AppButton>
    </header>

    <!-- Body -->
    <div class="flex-1 flex min-h-0">
      <!-- (capture guards: while the agent edits, the strip only navigates) -->
      <div class="flex shrink-0 min-h-0" @click.capture="guardStrip" @contextmenu.capture="guardStrip"
           @dragstart.capture="guardStrip" @dragover.capture="guardStrip" @drop.capture="guardStrip">
        <PageStrip />
      </div>

      <!-- Center -->
      <section class="flex-1 flex flex-col min-w-0 relative">
        <!-- Insert bar: everything you can ADD to the page, plus the page stepper -->
        <div class="h-10 shrink-0 flex items-center gap-1.5 px-2 bg-pebble-surface border-b border-pebble-border">
          <span class="pa-section mr-1 hidden lg:inline">Add</span>
          <button type="button" class="pa-btn !h-7" :disabled="adding || !!activePage?.locked || locked || isVideoActive"
                  :title="locked ? LOCK_HINT : isVideoActive ? VIDEO_HINT : activePage?.locked ? 'Page is locked — unlock it (right-click the page) to add photos' : 'Add photos from your computer on top of this page'"
                  @click="addPhotos">
            <AppIcon name="image-plus" :size="15" />{{ adding ? 'Adding…' : 'Photo' }}
          </button>
          <button type="button" class="pa-btn !h-7" :disabled="locked" title="Add text or a proverb — opens the Text tab" @click="insertText">
            <AppIcon name="type" :size="15" />Text
          </button>
          <button type="button" class="pa-btn !h-7" :disabled="locked || isVideoActive" :title="isVideoActive ? VIDEO_HINT : 'Add a sticker or pattern — opens the Design tab'" @click="openPageTab('design')">
            <AppIcon name="sticker" :size="15" />Sticker
          </button>
          <div class="flex-1" />
          <AppIconButton size="sm" icon="chevron-left" label="Previous page" shortcut="←" :disabled="editor.activePageIndex <= 0" @click="stepPage(-1)" />
          <span class="text-xs text-pebble-text-dim tabular-nums whitespace-nowrap">{{ pageLabel }}</span>
          <AppIconButton size="sm" icon="chevron-right" label="Next page" shortcut="→" :disabled="editor.activePageIndex >= project.pages.length - 1" @click="stepPage(1)" />
        </div>

        <AlbumCanvas :inert="locked" />

        <!-- Album-wide tray. The WHOLE tray (incl. its header bar, so also when
             collapsed or on Themes) is a drop zone for page photos → Unused;
             hovering it while collapsed expands it after a short dwell. -->
        <!-- (Add-on) Audio tab = the album's audio timeline; on a video page the tabs are Video | Audio. -->
        <div :inert="locked" :class="['relative shrink-0 bg-pebble-surface border-t border-pebble-border flex flex-col', trayCollapsed ? '' : trayTab === 'audio' ? 'h-60' : 'h-48',
                      trayDropActive && !stripTrayVisible ? 'ring-2 ring-inset ring-pebble-accent bg-pebble-accent/10' : '']"
             data-tray-drop
             @dragover="onTrayBarDragOver" @dragleave="onTrayBarDragLeave" @drop="onTrayBarDrop">
          <!-- (A canvas drag already labels its ghost; this chip is for HTML5 drags.) -->
          <div v-if="trayHtmlHover && !stripTrayVisible"
               class="absolute right-24 top-1/2 -translate-y-1/2 z-10 pointer-events-none inline-flex items-center gap-1.5 px-2 h-6 rounded-md bg-pebble-accent text-white text-2xs font-medium">
            <AppIcon name="arrow-down" :size="13" />Drop: back to Unused
          </div>
          <div class="flex items-center border-b border-pebble-border shrink-0">
            <span class="pa-section pl-3 pr-1">{{ isVideoActive && trayTab === 'video' ? 'Page' : 'Album' }}</span>
            <AppTabs :model-value="trayTab" :tabs="trayTabs" class="!border-b-0" @update:model-value="pickTrayTab" />
            <div class="flex-1" />
            <button v-if="trayTab === 'images' || trayTab === 'themes'" type="button" class="pa-btn !h-7 mr-2"
                    title="Re-flow every page with smart layouts (asks first)" @click="regenerateAlbum">
              <AppIcon name="sparkles" :size="14" />Re-generate album
            </button>
            <AppIconButton class="mr-1.5 shrink-0" size="sm" :icon="trayCollapsed ? 'chevron-up' : 'chevron-down'" :label="trayCollapsed ? 'Show album tray' : 'Hide album tray'" placement="top" @click="trayCollapsed = !trayCollapsed" />
          </div>
          <div v-show="!trayCollapsed" class="flex-1 overflow-hidden">
            <AudioTimeline v-if="trayTab === 'audio'" :active="!previewMode" />
            <!-- Not during Preview / Save video: each video page passed would load its video + grab its frames. -->
            <VideoTimeline v-else-if="trayTab === 'video' && !previewMode" :key="timelineKey" :active="!previewMode" />
            <ImageStrip v-else-if="trayTab === 'images'" />
            <ThemePanel v-else-if="trayTab === 'themes'" />
          </div>
        </div>

        <!-- Edit lock: the AI agent is writing the album file (below the insert bar,
             so the page stepper keeps working). -->
        <div v-if="locked" class="absolute inset-x-0 bottom-0 top-10 z-30 bg-pebble-bg/45 cursor-not-allowed flex justify-center items-start pt-6"
             data-agent-lock @pointerdown.stop.prevent @dragover.stop.prevent @drop.stop.prevent @contextmenu.stop.prevent>
          <div class="cursor-default flex items-center gap-2.5 rounded-lg bg-pebble-surface/95 border border-pebble-border-strong/60 shadow-pop pl-3 pr-1.5 h-10 text-sm" role="status">
            <AppIcon name="rotate-cw" :size="15" class="animate-spin text-pebble-accent-soft shrink-0" />
            <span class="font-medium">AI agent is editing…</span>
            <span v-if="agent.statusText" class="text-xs text-pebble-text-dim truncate max-w-[18rem]">{{ agent.statusText }}</span>
            <AppButton size="sm" variant="secondary" icon="stop" :disabled="agent.runState === 'stopping'" @pointerdown.stop @click="agent.stop()">Stop</AppButton>
          </div>
        </div>
      </section>

      <!-- Right panel: the selection's properties, else the page -->
      <aside class="relative shrink-0 bg-pebble-surface border-l border-pebble-border" :style="{ width: rightPanel.width.value + 'px' }" :inert="locked">
        <PanelResizeHandle :panel="rightPanel" />
        <TextPropertiesPanel v-if="editor.hasSelection && editor.propertiesOpen && editor.selectedType === 'text'" />
        <PropertiesPanel v-else-if="editor.hasSelection && editor.propertiesOpen && editor.selectedType === 'image'" />
        <VideoPanel v-else-if="isVideoActive" /><!-- video page (add-on) -->
        <PagePanel v-else v-model:tab="pageTab" />
        <div v-if="locked" class="absolute inset-0 z-30 bg-pebble-bg/45 cursor-not-allowed" :title="LOCK_HINT"
             @pointerdown.stop.prevent @contextmenu.stop.prevent />
      </aside>

      <!-- AI chat (album agent) -->
      <AgentChatPanel v-if="agent.panelOpen" @settings="showAiSettings = true" @close="agent.panelOpen = false" />
    </div>

    <!-- Fullscreen preview (slideshow): only the page is shown, all chrome hidden -->
    <div v-if="previewMode" class="fixed inset-0 z-[80] bg-black flex flex-col" :class="chromeVisible ? '' : 'cursor-none'"
         @pointermove="pokeChrome" @pointerdown="pokeChrome" @focusin="pokeChrome">
      <PageTurnScene ref="turnScene" class="flex-1 min-h-0" :page-index="editor.activePageIndex"
                     :ken-burns="kenBurns" @page-changed="editor.setPage($event)"
                     @video-playing="onVideoPlaying" />
      <button type="button" :class="chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'" class="transition-opacity duration-300 absolute top-4 right-4 h-8 pl-2 pr-3 inline-flex items-center gap-1.5 rounded-md bg-pebble-surface-2/90 border border-pebble-border-strong/50 text-pebble-text text-xs font-medium hover:bg-pebble-hover"
              title="Exit preview (Esc)" @click="previewMode = false"><AppIcon name="x" :size="15" />Exit preview</button>
      <button type="button" :class="chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'" class="absolute inset-y-0 left-0 flex items-center px-3 text-white/60 hover:text-white transition-[color,opacity] duration-300" title="Previous page (←)" aria-label="Previous page" @click="turnScene?.prev()"><AppIcon name="chevron-left" :size="36" /></button>
      <button type="button" :class="chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'" class="absolute inset-y-0 right-0 flex items-center px-3 text-white/60 hover:text-white transition-[color,opacity] duration-300" title="Next page (→)" aria-label="Next page" @click="turnScene?.next()"><AppIcon name="chevron-right" :size="36" /></button>

      <!-- Slideshow control bar -->
      <div :class="chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'" @pointerenter="holdChrome(true)" @pointerleave="holdChrome(false)"
           class="transition-opacity duration-300 absolute bottom-5 left-1/2 -translate-x-1/2 flex items-center gap-3 pl-2 pr-3 h-12 rounded-xl bg-pebble-surface-2/90 border border-pebble-border-strong/50 shadow-pop text-pebble-text text-xs whitespace-nowrap">
        <button type="button" class="h-8 w-8 grid place-items-center rounded-md bg-pebble-accent text-pebble-on-accent hover:bg-pebble-accent-hover"
                :title="autoplay ? 'Pause' : 'Play'" :aria-label="autoplay ? 'Pause' : 'Play'" @click="autoplay = !autoplay"><AppIcon :name="autoplay ? 'pause' : 'play'" :size="15" /></button>
        <span class="tabular-nums text-sm">{{ editor.activePageIndex + 1 }} / {{ project.pages.length }}</span>
        <div class="w-px h-5 bg-pebble-border" />
        <label class="flex items-center gap-1.5 text-pebble-text-dim">
          <span>Every</span>
          <select v-model.number="intervalSec" :disabled="locked" class="pa-input h-7 !py-0 !px-1.5 text-xs" title="Default seconds per page (pages can override in Page settings)">
            <option :value="2">2s</option><option :value="3">3s</option><option :value="4">4s</option><option :value="6">6s</option><option :value="8">8s</option>
          </select>
        </label>
        <label class="flex items-center gap-1.5 text-pebble-text-dim">
          <span>Turn</span>
          <select v-model="turnStyle" :disabled="locked" class="pa-input h-7 !py-0 !px-1.5 text-xs" title="Page transition style">
            <option v-for="s in TURN_STYLES" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </label>
        <button type="button" class="pa-btn !h-7" :class="selectedMusic.length ? '!border-pebble-accent !text-pebble-accent-soft' : ''"
                :disabled="locked" :title="locked ? LOCK_HINT : 'Slideshow music'" @click="showMusic = true; loadMusicList()">
          <AppIcon name="music" :size="14" />Music{{ selectedMusic.length ? ` (${selectedMusic.length})` : '' }}
        </button>
        <label class="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" v-model="loopShow" /> Loop</label>
        <label class="flex items-center gap-1.5 cursor-pointer" title="Slow zoom on each page"><input type="checkbox" v-model="kenBurns" /> Ken Burns</label>
        <div class="w-px h-5 bg-pebble-border" />
        <button type="button" class="pa-btn !h-7" title="Download the slideshow as a video with music"
                :disabled="!!recording || !!pdfExport" @click="downloadVideo"><AppIcon name="film" :size="14" />Save video</button>
        <button type="button" class="pa-btn !h-7" title="Download the whole album as a multi-page PDF"
                :disabled="!!recording || !!pdfExport" @click="downloadPdf"><AppIcon name="download" :size="14" />Save PDF</button>
      </div>

      <!-- Music picker -->
      <div v-if="showMusic" class="absolute inset-0 z-[85] bg-black/60 flex items-center justify-center" @click.self="showMusic = false">
        <div class="w-[26rem] max-h-[70vh] flex flex-col rounded-2xl bg-pebble-surface border border-pebble-border shadow-modal">
          <div class="flex items-center justify-between pl-4 pr-2 h-12 border-b border-pebble-border shrink-0">
            <div class="flex items-center gap-2 text-base font-semibold"><AppIcon name="music" :size="17" class="text-pebble-text-dim" />Slideshow music</div>
            <button type="button" class="pa-iconbtn" aria-label="Close" title="Close" @click="showMusic = false"><AppIcon name="x" /></button>
          </div>
          <div class="p-4 space-y-2 overflow-auto">
            <p class="pa-hint">Pick one or more tracks — they play in order and loop back to the first when the show is longer than the music. Plays with Play and in the exported video.</p>
            <div v-if="!musicTracks.length" class="text-xs text-pebble-text-dim py-2">No tracks found. Add music from your computer or a YouTube link below.</div>
            <button v-for="t in musicTracks" :key="t.path" type="button" @click="toggleTrack(t.path)" :aria-pressed="selectedMusic.includes(t.path)"
                    :class="['pa-tile w-full flex items-center gap-2 px-2 h-9 text-left text-sm', selectedMusic.includes(t.path) ? 'is-active' : '']">
              <span class="w-5 h-5 grid place-items-center rounded text-2xs font-semibold tabular-nums"
                    :class="selectedMusic.includes(t.path) ? 'bg-pebble-accent text-pebble-on-accent' : 'border border-pebble-border-strong'">{{ selectedMusic.indexOf(t.path) >= 0 ? selectedMusic.indexOf(t.path) + 1 : '' }}</span>
              <span class="flex-1 truncate">{{ t.name }}</span>
              <span class="text-2xs text-pebble-text-dim" :title="t.sourceUrl">{{ t.source === 'bundled' ? 'Built-in' : t.origin === 'youtube' ? 'From YouTube' : 'My library' }}</span>
            </button>
            <div class="flex gap-2">
              <AppButton size="md" variant="secondary" icon="plus" class="flex-1 min-w-0" title="Add music from your computer" @click="addMusicFiles">From computer…</AppButton>
              <AppButton size="md" variant="secondary" icon="link" class="flex-1 min-w-0" title="Add audio from a YouTube link" @click="showYouTube = true">From YouTube link…</AppButton>
            </div>
          </div>
        </div>
      </div>
      <YouTubeAudioModal v-model:open="showYouTube" @added="loadMusicList()" @use="useYouTubeTrack" />

      <!-- Recording overlay: status on a surface card so it reads over any page -->
      <div v-if="recording" class="absolute inset-0 z-[86] bg-black/75 flex items-center justify-center p-6">
        <div class="w-full max-w-sm rounded-2xl bg-pebble-surface border border-pebble-border shadow-modal p-5 flex flex-col items-center gap-3 text-center" role="status">
          <div class="flex items-center gap-2 text-base font-semibold"><AppIcon name="film" :size="18" class="text-pebble-accent-soft" />Recording slideshow video…</div>
          <div class="text-sm text-pebble-text-dim tabular-nums">Page {{ recording.page }} / {{ recording.total }} · ~{{ Math.round(recording.totalSec) }}s total</div>
          <div class="w-full h-1.5 rounded-full bg-pebble-pressed overflow-hidden">
            <div class="h-full rounded-full bg-pebble-accent transition-all" :style="{ width: `${Math.min(100, (recording.sec / Math.max(1, recording.totalSec)) * 100)}%` }" />
          </div>
          <p class="pa-hint">The video records the show in real time — exactly what you see, with your music. Keep this window visible.</p>
          <AppButton size="md" variant="secondary" @click="cancelRecording()">Cancel</AppButton>
        </div>
      </div>

      <!-- PDF export overlay: same card, driven by the export progress -->
      <div v-if="pdfExport" class="absolute inset-0 z-[86] bg-black/75 flex items-center justify-center p-6">
        <div class="w-full max-w-sm rounded-2xl bg-pebble-surface border border-pebble-border shadow-modal p-5 flex flex-col items-center gap-3 text-center" role="status">
          <div class="flex items-center gap-2 text-base font-semibold"><AppIcon name="download" :size="18" class="text-pebble-accent-soft" />Saving album as PDF…</div>
          <div class="text-sm text-pebble-text-dim tabular-nums">{{ pdfExport.step }}</div>
          <div class="w-full h-1.5 rounded-full bg-pebble-pressed overflow-hidden">
            <div class="h-full rounded-full bg-pebble-accent transition-all" :style="{ width: `${Math.min(100, pdfExport.pct)}%` }" />
          </div>
        </div>
      </div>
    </div>

    <!-- Erase / restore studio (non-destructive mask) -->
    <CutoutEditor v-if="editor.cutoutRequest" :filename="editor.cutoutRequest.filename"
                  :image-id="editor.cutoutRequest.imageId" :mode="editor.cutoutRequest.mode" @close="editor.closeCutout()" />

    <AiConnectModal v-model:open="showAi" />
    <AiSettingsModal v-model:open="showAiSettings" tab="agent" />
    <PhotoSelectionView v-if="project.meta" :open="showSelect" :folder="project.meta.sourceFolder" :records="project.images"
                        :preselect-skipped="currentSkipped" @update:open="showSelect = $event" @apply="applySelection" />

    <!-- Shortcuts modal -->
    <AppModal v-model:open="showShortcuts" title="Keyboard shortcuts" width="480px">
      <dl class="grid grid-cols-[1fr_auto] gap-x-6 gap-y-2.5 text-sm items-center">
        <dt>Undo</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">Ctrl/⌘</kbd><kbd class="pa-kbd">Z</kbd></dd>
        <dt>Redo</dt><dd class="flex gap-1 justify-end items-center"><kbd class="pa-kbd">Ctrl/⌘</kbd><kbd class="pa-kbd">Shift</kbd><kbd class="pa-kbd">Z</kbd><span class="text-pebble-text-dim text-xs px-0.5">or</span><kbd class="pa-kbd">Ctrl/⌘</kbd><kbd class="pa-kbd">Y</kbd></dd>
        <dt>Save</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">Ctrl/⌘</kbd><kbd class="pa-kbd">S</kbd></dd>
        <dt>Previous / next page</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">←</kbd><kbd class="pa-kbd">→</kbd></dd>
        <dt>Remove selected</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">Delete</kbd></dd>
        <dt>Remove photo to Unused</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">Shift</kbd><kbd class="pa-kbd">Delete</kbd></dd>
        <dt>Deselect / exit preview</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">Esc</kbd></dd>
        <dt>Fit page to window</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">Ctrl/⌘</kbd><kbd class="pa-kbd">0</kbd></dd>
        <dt>Zoom to 100%</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">Ctrl/⌘</kbd><kbd class="pa-kbd">1</kbd></dd>
        <dt>Show this panel</dt><dd class="flex gap-1 justify-end"><kbd class="pa-kbd">?</kbd></dd>
      </dl>
    </AppModal>

    <!-- Stats modal -->
    <AppModal v-model:open="showStats" title="Album statistics" width="480px">
      <div class="grid grid-cols-4 divide-x divide-pebble-border rounded-lg border border-pebble-border bg-pebble-surface-2">
        <div class="px-3 py-3"><div class="text-2xl font-semibold tabular-nums">{{ stats.pages }}</div><div class="pa-label mt-0.5">Pages</div></div>
        <div class="px-3 py-3"><div class="text-2xl font-semibold tabular-nums">{{ stats.used }}</div><div class="pa-label mt-0.5">Images used</div></div>
        <div class="px-3 py-3"><div class="text-2xl font-semibold tabular-nums" :class="stats.unused ? 'text-pebble-warning' : ''">{{ stats.unused }}</div><div class="pa-label mt-0.5">Unused</div></div>
        <div class="px-3 py-3"><div class="text-2xl font-semibold tabular-nums">{{ stats.avg }}</div><div class="pa-label mt-0.5">Avg / page</div></div>
      </div>
    </AppModal>
  </div>
</template>
