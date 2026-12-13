<script setup lang="ts">
/**
 * PixartView.vue — standalone photo editor "Pixart" (no saved project / no .pebble).
 *
 * The THIRD consumer of the album's image-editing module (after AlbumEditorView and
 * CollageView): AlbumCanvas + PropertiesPanel + TextPropertiesPanel + PagePanel +
 * CutoutEditor, reused unchanged — no forked editing logic. Two phases:
 *   1. start — an empty state with one "Open photo…" call to action.
 *   2. edit  — the photo IS the page: move/resize/rotate, Add photo overlays,
 *              adjust/filter/frame/shadow/caption, Erase / restore with a brush,
 *              then Save image (full-resolution PNG).
 *
 * Chrome (same shape as the album editor): a slim top bar — home, title, undo/
 * redo, zoom, then "Open another…" and the ONE primary action, Save image — and
 * an insert bar above the canvas holding the Add actions (Photo / Text /
 * Sticker). Text and Sticker open the matching tab of the page panel, whose
 * active tab this view owns (`pageTab`) so it survives select → back.
 *
 * Model: a one-page in-memory project exactly like Collage (`autoSave:false`, save
 * path null ⇒ nothing is ever written as a .pebble). The page is sized to the BASE
 * photo's pixels (long side capped at 4000 px, proportional) and built by hand —
 * no `composePage`, so no theme decorations or text — with the base as a slotted,
 * full-page `cover` photo (layout `cover_full_bleed`, whose only slot is the whole
 * page, so "Not placed" re-adds it full-bleed again). Overlays are FREE photos.
 *
 * Files: `window.pebble.addPhotos(<Pebble folder>/Pixart)` copies picked photos into
 * `<workspace>/added/`; erase masks land in `<workspace>/.pebble_masks/` (the
 * workspace is `meta.sourceFolder`). Edits live only in memory — kept until the
 * user leaves Pixart or opens another photo (no session-resume file in v1).
 *
 * **From AI Enhance** (`/pixart?folder=…&source=<photo>&base=<ai version>`): the
 * page is built in the PHOTO folder itself (sourceFolder = that folder) with the AI
 * version as the base and the original on top — aligned, with a fully painted-out
 * erase mask, selected, Blend tab open — so the AI version shows and the original
 * is ready for Paint in / Face restore. "Save to ai-edited" writes
 * `<folder>/ai-edited/<stem>__editNN.<png|jpg>`; "‹ AI Enhance" goes back to the
 * studio's compare window on that photo.
 *
 * **Blend Studio** (`…&detached=1`): the same AI mode in its OWN window (opened by
 * window.pebble.openBlendWindow from AI Enhance and from the album's photo version
 * bar). The AI version is the page BACKGROUND, locked (clicks pass through to the
 * original above; Move → "Unlock" frees it). Saving broadcasts `blend:saved`, so the
 * album and AI Enhance pick the new ai-edited file up; closing with unsaved edits asks.
 *
 * Any album open in the shared project store is stashed on entry and restored on
 * leave — together with ITS undo/redo stacks, so Pixart commands can never be
 * applied to the album (nor album commands to the Pixart page) and the album's
 * history is intact on return.
 */
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { v4 as uuid } from 'uuid';
import { useAppStore } from '@/stores/appStore';
import { useProjectStore, createDefaultMeta } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore, type Command } from '@/stores/historyStore';
import { useAddPhoto, buildFreePhotos } from '@/composables/useAddPhoto';
import { MOD } from '@/composables/keyboard';
import { defaultEffects } from '@/engine/collageComposer';
import { renderPageStatic } from '@/engine/pageRenderer';
import { clearImageCache } from '@/engine/imageLoader';
import type { AlbumPage, ImageRecord, Orientation, PageImage, PebbleProject } from '@shared/pebble.types';
import { useResizablePanel } from '@/composables/useResizablePanel';
import { useCanvasGuides } from '@/composables/useCanvasGuides';
import { setFacePhotos } from '@/composables/facePhotos';
import PanelResizeHandle from '@/components/editor/PanelResizeHandle.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppEmptyState from '@/components/ui/AppEmptyState.vue';
import AlbumCanvas from '@/components/canvas/AlbumCanvas.vue';
import PropertiesPanel from '@/components/editor/PropertiesPanel.vue';
import TextPropertiesPanel from '@/components/editor/TextPropertiesPanel.vue';
import PagePanel from '@/components/editor/PagePanel.vue';
import CutoutEditor from '@/components/editor/CutoutEditor.vue';

const router = useRouter();
const route = useRoute();
const app = useAppStore();
const project = useProjectStore();
const editor = useEditorStore();
const rightPanel = useResizablePanel();
const history = useHistoryStore();
const { adding, addPhotos } = useAddPhoto();
const { gridOnDrag, smartGuides } = useCanvasGuides();

const MAX_SIDE = 4000;          // long-side cap of the page (= saved image) in px
const BASE_LAYOUT = 'cover_full_bleed'; // single slot `main` at 0,0,1,1 — the whole page
const BASE_SLOT = 'main';

const phase = ref<'start' | 'edit'>('start');
const opening = ref(false);
const saving = ref(false);
/** `<Pebble folder>/Pixart` — sourceFolder of every Pixart page (resolved on mount). */
const workspace = ref('');
/** File name of the base photo, for the saved image's default name. */
const baseName = ref('');
const baseId = ref<string | null>(null);

/** Active tab of the page panel — owned here so the insert bar can open it. */
const pageTab = ref<'layers' | 'layout' | 'design' | 'proverb' | 'settings' | 'faces'>('layers');
/** Insert bar → Text / Sticker: leave the selection panel and show that tab. */
function openPageTab(t: 'proverb' | 'design' | 'faces') {
  editor.cropImageId = null;
  editor.propertiesOpen = false;
  editor.requestRender();
  pageTab.value = t;
}

/** Opened from AI Enhance: the photo folder, the original and the AI version used as base. */
const enhanceCtx = ref<{ folder: string; source: string; base: string | null; album?: string } | null>(null);
/** Running as Blend Studio in its own window (not inside the main window's router). */
const detached = route.query.detached === '1';
const lastSaved = ref<string | null>(null);
const saveFormat = ref<'png' | 'jpg'>('png');

const sizeLabel = computed(() => (project.meta ? `${project.meta.albumWidth} × ${project.meta.albumHeight}px` : ''));

// ── Stash any album already open (project + its undo/redo), so this tool never clobbers it ──
let stashed: {
  project: PebbleProject | null; path: string | null; pageIndex: number; dirty: boolean;
  undo: Command[]; redo: Command[];
} | null = null;
let entered = false; // has a Pixart page replaced the store's project at least once?

async function ensureWorkspace(): Promise<string> {
  if (!workspace.value) workspace.value = `${await window.pebble.getPebbleFolderPath()}/Pixart`;
  return workspace.value;
}

/** Page size from the base photo's pixels: long side ≤ MAX_SIDE, proportional. */
function pageSize(rec: ImageRecord): { w: number; h: number } {
  let w = rec.width || 3000; let h = rec.height || 2000;
  const k = Math.min(1, MAX_SIDE / Math.max(w, h));
  w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
  return { w, h };
}

/** The base photo: slotted, full-page frame, auto cover-fit (aspect matches ⇒ no crop). */
function makeBase(rec: ImageRecord, W: number, H: number): PageImage {
  return {
    id: uuid(), filename: rec.relativePath, slotId: BASE_SLOT, free: false,
    slotRect: { x: 0, y: 0, width: W, height: H }, fit: 'cover', manual: false,
    position: { x: 0, y: 0, width: W, height: H, rotation: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false },
    crop: { x: 0, y: 0, width: 1, height: 1 },
    parsedLabels: rec.parsedLabels ?? {}, overrides: {}, effects: defaultEffects(),
    border: null, shadow: null,
    opacity: 1, zIndex: 0, visible: true,
  };
}

/**
 * Build the one-page in-memory project from the picked records (first = base,
 * rest = free overlays on top) and enter the editor. Built by hand — NOT
 * `composePage` — so there are no theme decorations / text blocks.
 */
function build(recs: ImageRecord[], folder: string) {
  const base = recs[0];
  const { w: W, h: H } = pageSize(base);
  const orientation: Orientation = W > H ? 'landscape' : W < H ? 'portrait' : 'square';
  const meta = createDefaultMeta({
    name: 'Pixart', sourceFolder: folder, albumWidth: W, albumHeight: H,
    theme: 'modern_minimal', orientation, pageBackgroundColor: '#ffffff',
    dpi: 72, bleedMargin: 0, safeMargin: 0, gutterWidth: 0,
    autoSave: false, // ⬅ never autosaves to a .pebble file
  });
  const basePi = makeBase(base, W, H);
  const page: AlbumPage = {
    id: uuid(), index: 0, type: 'single', layoutId: BASE_LAYOUT,
    backgroundColor: '#ffffff', images: [basePi], decorations: [], textBlocks: [], locked: false,
  };
  // Photos 2..n of the same dialog: the shared add-photo placement (centred,
  // staggered, true aspect, on top) — part of the starting state, not an undo step.
  page.images.push(...buildFreePhotos(recs.slice(1), page, W, H));

  if (!entered) {
    stashed = {
      project: project.project, path: project.savePath, pageIndex: editor.activePageIndex, dirty: project.dirty,
      undo: [...history.undoStack], redo: [...history.redoStack],
    };
    entered = true;
  }
  // Same relative names (e.g. `added/IMG_1.jpg`) can exist in another album's folder;
  // the shared thumbnail cache is keyed by filename, so start clean.
  clearImageCache();
  const p: PebbleProject = { version: '1.0', meta: { ...meta, pageCount: 1 }, pages: [page], imageRegistry: [...recs] };
  project.setProject(p, null); // path=null ⇒ no save target
  if (project.project) project.syncUsage(project.project);
  history.clear();
  baseId.value = basePi.id;
  baseName.value = base.filename;
  setFacePhotos([]); // a new photo → a new list of face photos
  editor.closeCutout();
  editor.cropImageId = null;
  editor.setPage(0);
  editor.selectObject(null);
  editor.resetZoom();
  editor.requestRender();
  phase.value = 'edit';
}

/** Open photo… / Open another… — asks before discarding an edited photo. */
async function openPhoto() {
  if (opening.value || adding.value) return;
  if (!window.pebble?.addPhotos) { app.toast('File bridge unavailable — restart the app.', 'error'); return; }
  // eslint-disable-next-line no-alert
  if (phase.value === 'edit' && project.dirty && !window.confirm('Open another photo? Your current edit will be discarded.')) return;
  opening.value = true;
  try {
    const folder = await ensureWorkspace();
    const recs = await window.pebble.addPhotos(folder);
    if (!recs.length) return; // cancelled — keep the current edit
    build(recs, folder);
    if (recs.length > 1) app.toast(`Opened ${recs[0].filename} + ${recs.length - 1} photo${recs.length > 2 ? 's' : ''} on top.`, 'success', 2500);
  } catch (e) {
    app.toast(`Couldn't open photo: ${(e as Error).message || e}`, 'error', 5000);
  } finally { opening.value = false; }
}

/**
 * Select the ORIGINAL (top photo that isn't the AI base or a face layer), open Blend and
 * scroll to Face restore. Retries until the canvas has really selected it — right after
 * opening, a big photo may still be loading and a single request is lost.
 */
async function focusFaces(): Promise<boolean> {
  const page = project.pages[0];
  const orig = page ? [...page.images].filter((i) => i.id !== baseId.value && !i.filename.includes('__face_') && i.visible !== false)
    .sort((a, b) => b.zIndex - a.zIndex)[0] : null;
  if (!orig) { app.toast('Put the original photo on top first (Add → Photo).', 'info', 4500); return false; }
  for (let k = 0; k < 50; k += 1) {
    editor.propertiesTabRequest = 'blend';
    editor.requestSelect(orig.id, true);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 160));
    if (editor.selectedObjectId === orig.id && editor.propertiesOpen) {
      editor.propertiesTabRequest = 'blend';
      setTimeout(() => document.querySelector('[data-face-restore]')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 120);
      return true;
    }
  }
  return false;
}

/** A fully transparent erase mask (photo hidden until painted in), ≤ 2048 px. */
function emptyMaskDataUrl(rec: ImageRecord | undefined): string {
  const w0 = rec?.width || 2048; const h0 = rec?.height || 2048;
  const k = Math.min(1, 2048 / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w0 * k)); c.height = Math.max(1, Math.round(h0 * k));
  return c.toDataURL('image/png');
}

/** AI Enhance → "Open in Image Editor": AI version as the base, the original on top.
 *  A MERGED picture (merged-…) brings EVERY photo it was made from: photo 1 on top (selected),
 *  the others stacked under it, all painted out — face restore finds each person in any of them. */
async function openFromEnhance(folder: string, source: string, base: string | null, album?: string) {
  opening.value = true;
  try {
    let extras: string[] = [];
    if (base) {
      const results = await window.pebble.enhanceResults(folder).catch(() => []);
      const merged = results.find((r) => r.relativePath === base)?.merged ?? [];
      extras = merged.filter((m, k) => m !== source && merged.indexOf(m) === k);
    }
    // Stack order = rels order: base, the other photos, then photo 1 on top.
    const rels = base ? [base, ...extras, source] : [source];
    const recs = await window.pebble.enhanceRecords(folder, rels);
    if (recs[0]?.relativePath !== rels[0] || !recs.some((r) => r.relativePath === source)) throw new Error('Could not read the photos (moved or deleted?).');
    build(recs, folder);
    enhanceCtx.value = { folder, source, base, album };
    baseName.value = source.split('/').pop() || source;
    if (!base) return;
    const page = project.pages[0]; const meta = project.meta;
    if (!page || !meta) return;
    // The AI version is the final picture: lock it as the page background — only the
    // original's faces go on top of it. (Move → Unlock if it ever needs nudging.)
    const baseImg = page.images.find((i) => i.id === baseId.value);
    if (baseImg) { baseImg.background = true; baseImg.locked = true; }
    const W = meta.albumWidth; const H = meta.albumHeight;
    for (const orig of page.images.filter((i) => i.id !== baseId.value)) {
      const rec = recs.find((r) => r.relativePath === orig.filename);
      // Same box as the base when the framing matches (AI versions keep it), else fit inside.
      const ar = rec?.width && rec?.height ? rec.width / rec.height : W / H;
      let w = W; let h = H;
      if (Math.abs(ar - W / H) > 0.02) { if (ar > W / H) h = W / ar; else w = H * ar; }
      orig.position = { ...orig.position, x: (W - w) / 2, y: (H - h) / 2, width: w, height: h, rotation: 0 };
      // eslint-disable-next-line no-await-in-loop
      const { relativePath } = await window.pebble.saveEraseMask(folder, orig.id, emptyMaskDataUrl(rec), 'erase');
      orig.eraseMask = relativePath;
    }
    // The original(s) are the first face photos (Faces tab) — more can be added there.
    setFacePhotos([source, ...extras]);
    // Several source photos → the several-people face restore (it searches all of them).
    if (extras.length) localStorage.setItem('pebble.blend.severalPeople', '1');
    project.dirty = false;
    editor.requestRender();
    void focusFaces();
    app.toast(extras.length ? `All ${extras.length + 1} photos are in Faces — Blend → Restore all faces.` : 'Original is in Faces — Blend → Face restore.', 'info', 4500);
  } catch (e) {
    app.toast(`Couldn't open in the Image Editor: ${(e as Error).message || e}`, 'error', 6000);
  } finally { opening.value = false; }
}

/** PNG data URL → JPEG (white behind transparency) for the standalone Save image. */
async function toJpeg(dataUrl: string, quality = 0.92): Promise<string> {
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = dataUrl; });
  const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const ctx = c.getContext('2d')!; ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(img, 0, 0);
  return c.toDataURL('image/jpeg', quality);
}

async function saveToEnhance() {
  const ctx = enhanceCtx.value; const page = project.pages[0];
  if (!ctx || !page || !project.meta || !project.theme || saving.value) return;
  saving.value = true;
  try {
    const dataUrl = await renderPageStatic(page, project.meta, project.theme, reader, 1);
    const saved = await window.pebble.enhanceSaveEdited(ctx.folder, ctx.source, dataUrl, { from: ctx.base ?? ctx.source, format: saveFormat.value, quality: 92, album: ctx.album });
    lastSaved.value = saved.relativePath;
    project.dirty = false;
    // Other windows (the album, AI Enhance) refresh their AI versions.
    await window.pebble.blendSaved({ folder: ctx.folder, source: ctx.source, relativePath: saved.relativePath, album: ctx.album, from: ctx.base }).catch(() => {});
    if (detached) {
      // Blend Studio's job is done: close it and bring the album / AI Enhance back (they show the result).
      window.onbeforeunload = null;
      void window.pebble.focusMainWindow().finally(() => window.close());
      return;
    }
    app.toast(`Saved ${saved.relativePath}`, 'success', 4500);
  } catch (e) { app.toast(`Save failed: ${(e as Error).message}`, 'error'); }
  finally { saving.value = false; }
}

function window_focusMain() { void window.pebble.focusMainWindow(); }
/** Blend Studio window: close it (asks first when there are unsaved edits). */
function closeWindow() {
  // eslint-disable-next-line no-alert
  if (project.dirty && !window.confirm('Close Blend Studio without saving? Your blend will be discarded.')) return;
  window.onbeforeunload = null;
  window.close();
}

function backToEnhance() {
  if (detached) { closeWindow(); return; }
  const ctx = enhanceCtx.value;
  // eslint-disable-next-line no-alert
  if (project.dirty && !window.confirm('Go back without saving? Your changes in the editor will be discarded.')) return;
  void router.push({ path: '/enhance', query: { from: 'pixart', photo: ctx?.source ?? '', ...(lastSaved.value || ctx?.base ? { show: lastSaved.value ?? ctx?.base ?? '' } : {}) } });
}

/** Full-resolution source for export (registry absolutePath; never the thumbnail). */
function reader(filename: string): Promise<string> {
  const rec = project.images.find((r) => r.relativePath === filename);
  return window.pebble.readImageBase64(rec?.absolutePath || `${workspace.value}/${filename}`);
}

async function saveImage() {
  const page = project.pages[0];
  if (!page || !project.meta || !project.theme || saving.value) return;
  saving.value = true;
  try {
    let dataUrl = await renderPageStatic(page, project.meta, project.theme, reader, 1);
    if (saveFormat.value === 'jpg') dataUrl = await toJpeg(dataUrl);
    const stem = (baseName.value.replace(/\.[^.]+$/, '') || 'photo').replace(/[^a-z0-9_\- ]/gi, '');
    const saved = await window.pebble.saveImage(dataUrl, `${stem || 'photo'}_pixart.${saveFormat.value}`);
    if (saved) app.toast(`Saved ${saved}`, 'success', 4000);
  } catch (e) { app.toast(`Save failed: ${(e as Error).message}`, 'error'); }
  finally { saving.value = false; }
}

/** ‹ Home — edits only live in memory, so ask before dropping an edited photo. */
function goHome() {
  if (detached) { closeWindow(); return; }
  if (enhanceCtx.value) { backToEnhance(); return; }
  // eslint-disable-next-line no-alert
  if (phase.value === 'edit' && project.dirty && !window.confirm('Leave Pixart? Your current edit will be discarded — save the image first to keep it.')) return;
  void router.push('/');
}

// ── Keyboard shortcuts (edit phase) ─────────────────────────────────────────
/** Delete: a free photo is removed (undoable); the base photo is never removable. */
function deleteSelected() {
  const id = editor.selectedObjectId;
  const page = project.pages[0];
  if (!id || !page) return;
  const img = page.images.find((i) => i.id === id);
  if (img) {
    if (!img.free || id === baseId.value) { app.toast('The base photo can’t be removed — use “Open another…” to start over.', 'info', 2500); return; }
    const at = page.images.indexOf(img);
    const sync = () => { if (project.project) project.syncUsage(project.project); project.markDirty(); editor.requestRender(); };
    history.run({
      type: 'remove', description: 'Remove photo',
      execute: () => { page.images = page.images.filter((i) => i.id !== id); editor.selectObject(null); sync(); },
      undo: () => { page.images.splice(Math.min(at, page.images.length), 0, img); sync(); },
    });
    return;
  }
  const dIdx = page.decorations.findIndex((d) => d.id === id);
  if (dIdx >= 0) page.decorations.splice(dIdx, 1);
  else { const tIdx = page.textBlocks.findIndex((t) => t.id === id); if (tIdx >= 0) page.textBlocks.splice(tIdx, 1); }
  project.markDirty();
  editor.selectObject(null);
  editor.requestRender();
}

function onKey(e: KeyboardEvent) {
  if (phase.value !== 'edit') return;
  // The Erase/restore studio is modal and owns the keyboard (its own undo/Esc/
  // Space) — Pixart shortcuts must not fire underneath it.
  if (editor.cutoutRequest) return;
  const target = e.target as HTMLElement;
  if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return; // don't hijack typing
  const meta = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') { if (editor.cropImageId) { editor.cropImageId = null; editor.requestRender(); } else editor.selectObject(null); }
  else if (meta && e.key === 'z') { e.preventDefault(); e.shiftKey ? history.redo() : history.undo(); }
  else if (meta && e.key === 'y') { e.preventDefault(); history.redo(); }
  else if (meta && e.key === '0') { e.preventDefault(); editor.resetZoom(); }
  else if (meta && e.key === '1') { e.preventDefault(); editor.setZoom(1); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && editor.hasSelection) { e.preventDefault(); deleteSelected(); }
}

/** Put back whatever album (and its undo/redo history) was open before Pixart ran. */
function restoreStashed() {
  editor.closeCutout();
  editor.cropImageId = null;
  if (!entered) return;
  clearImageCache(); // drop Pixart's `added/…` thumbnails so the album can't hit a same-named entry
  if (stashed?.project) {
    project.setProject(stashed.project, stashed.path); // (resets dirty …)
    editor.setPage(stashed.pageIndex);
    if (stashed.dirty) project.markDirty(); // … so re-flag unsaved album edits (+ re-arm its autosave)
  } else { project.project = null; project.savePath = null; editor.setPage(0); }
  history.clear();
  if (stashed) { history.undoStack = stashed.undo; history.redoStack = stashed.redo; }
  editor.selectObject(null);
  editor.requestRender();
  entered = false; stashed = null;
}

onMounted(() => {
  window.addEventListener('keydown', onKey);
  const q = route.query;
  if (detached) {
    document.title = `Blend Studio — ${typeof q.source === 'string' ? q.source.split('/').pop() : ''}`;
    // The OS close button: the main process asks when this guard is set (will-prevent-unload).
    watch(() => project.dirty, (d) => { window.onbeforeunload = d ? (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; return ''; } : null; }, { immediate: true });
  }
  if (typeof q.folder === 'string' && typeof q.source === 'string') void openFromEnhance(q.folder, q.source, typeof q.base === 'string' ? q.base : null, typeof q.album === 'string' && q.album ? q.album : undefined);
  void ensureWorkspace().catch(() => {});
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  restoreStashed();
});
</script>

<template>
  <div class="h-full w-full flex flex-col bg-pebble-bg">
    <!-- ─────────────────────────── START PHASE ─────────────────────────── -->
    <template v-if="phase === 'start'">
      <header class="pa-topbar">
        <AppIconButton icon="home" label="Back to home" @click="router.push('/')" />
        <span class="font-semibold">Pixart</span>
        <span class="text-xs text-pebble-text-dim">Photo editor</span>
      </header>

      <section class="flex-1 flex items-center justify-center overflow-auto">
        <AppEmptyState icon="image" title="Open a photo to start"
                       text="Add photos on top, move, resize and rotate them, erase and restore with a brush, adjust, filter and frame — then save the result as an image.">
          <AppButton size="lg" icon="folder" :disabled="opening" @click="openPhoto">{{ opening ? 'Opening…' : 'Open photo…' }}</AppButton>
          <template #hint>
            Pick several at once: the first becomes the base, the rest are placed on top.
            Edits are kept until you close Pixart or open another photo.
          </template>
        </AppEmptyState>
      </section>
    </template>

    <!-- ─────────────────────────── EDIT PHASE ──────────────────────────── -->
    <template v-else>
      <header class="pa-topbar">
        <AppIconButton :icon="detached ? 'x' : enhanceCtx ? 'chevron-left' : 'home'" :label="detached ? 'Close Blend Studio' : enhanceCtx ? 'Back to AI Enhance' : 'Back to home'" @click="goHome" />
        <span class="font-semibold">{{ detached ? 'Blend Studio' : enhanceCtx ? 'Image Editor' : 'Pixart' }}</span>
        <span class="text-pebble-text-dim text-xs truncate max-w-[16rem]" :title="baseName">{{ baseName }} · {{ sizeLabel }}</span>

        <div class="flex items-center ml-3">
          <AppIconButton icon="undo" :label="history.undoLabel || 'Undo'" :shortcut="`${MOD}Z`"
                         :disabled="!history.canUndo" disabled-hint="Nothing to undo" @click="history.undo()" />
          <AppIconButton icon="redo" :label="history.redoLabel || 'Redo'" :shortcut="`${MOD}Shift+Z`"
                         :disabled="!history.canRedo" disabled-hint="Nothing to redo" @click="history.redo()" />
        </div>
        <div class="w-px h-5 bg-pebble-border mx-1" />
        <div class="flex items-center">
          <AppIconButton icon="zoom-out" label="Zoom out" @click="editor.zoomOut()" />
          <span class="w-12 text-center text-xs tabular-nums">{{ editor.zoomPercent }}%</span>
          <AppIconButton icon="zoom-in" label="Zoom in" @click="editor.zoomIn()" />
          <AppIconButton icon="maximize" label="Fit to window" :shortcut="`${MOD}0`" @click="editor.resetZoom()" />
        </div>
        <div class="w-px h-5 bg-pebble-border mx-1" />
        <!-- Drag aids — off by default here (free, small moves); remembered per machine. -->
        <div class="flex items-center">
          <AppIconButton icon="grid-lines" toggle :active="gridOnDrag" :label="gridOnDrag ? 'Grid while dragging: on' : 'Grid while dragging: off'" @click="gridOnDrag = !gridOnDrag" />
          <AppIconButton icon="magnet" toggle :active="smartGuides" :label="smartGuides ? 'Snapping: on' : 'Snapping: off — moves follow the mouse exactly'" @click="smartGuides = !smartGuides" />
        </div>

        <div class="flex-1" />
        <AppButton v-if="!enhanceCtx" size="sm" variant="ghost" icon="folder" :disabled="opening"
                   title="Open a different photo (asks before discarding this edit)" @click="openPhoto">Open another…</AppButton>
        <AppButton v-else-if="detached" size="sm" variant="ghost" icon="book" title="Bring the album / AI Enhance window to the front (this window stays open)" @click="window_focusMain">Main window</AppButton>
        <AppButton v-else size="sm" variant="ghost" icon="chevron-left" title="Back to the AI Enhance compare window" @click="backToEnhance">AI Enhance</AppButton>
        <select v-model="saveFormat" class="pa-input !h-8 !py-0 w-20 text-xs" title="File format">
          <option value="png">PNG</option><option value="jpg">JPG</option>
        </select>
        <AppButton v-if="enhanceCtx" size="sm" icon="save" :disabled="saving"
                   :title="detached ? 'Save the result into the photo folder\'s ai-edited/ (photo__edit01…) and close Blend Studio — the album shows it as one picture' : 'Save the result into the photo folder\'s ai-edited/ (photo__edit01…)'"
                   @click="saveToEnhance">{{ saving ? 'Saving…' : detached ? 'Save & close' : 'Save to ai-edited' }}</AppButton>
        <AppButton v-if="enhanceCtx" size="sm" variant="ghost" icon="download" :disabled="saving" title="Save a copy anywhere" @click="saveImage">Save as…</AppButton>
        <AppButton v-else size="sm" icon="download" :disabled="saving" title="Save at full resolution" @click="saveImage">{{ saving ? 'Saving…' : 'Save image' }}</AppButton>
      </header>

      <div class="flex-1 flex min-h-0">
        <!-- Center: the photo IS the canvas (reused) -->
        <section class="flex-1 flex flex-col min-w-0 relative">
          <!-- Insert bar: the Add actions, always in the same place above the photo -->
          <div class="h-10 shrink-0 flex items-center gap-1.5 px-3 bg-pebble-surface border-b border-pebble-border">
            <span class="pa-section mr-1">Add</span>
            <button type="button" class="pa-btn !h-7" :disabled="adding" title="Add photos from your computer on top" @click="addPhotos">
              <AppIcon name="image-plus" :size="15" />{{ adding ? 'Adding…' : 'Photo' }}
            </button>
            <button type="button" class="pa-btn !h-7" title="Add text — opens the Text tab" @click="openPageTab('proverb')">
              <AppIcon name="type" :size="15" />Text
            </button>
            <button type="button" class="pa-btn !h-7" title="Add stickers and patterns — opens the Design tab" @click="openPageTab('design')">
              <AppIcon name="sticker" :size="15" />Sticker
            </button>
            <button type="button" class="pa-btn !h-7" title="Face photos — photos kept only to take faces from" @click="openPageTab('faces')">
              <AppIcon name="smile" :size="15" />Faces
            </button>
            <template v-if="enhanceCtx && enhanceCtx.base">
              <span class="w-px h-5 bg-pebble-border mx-1" />
              <button type="button" class="pa-btn !h-7 !border-pebble-accent/60" title="Put the original's faces onto the AI version — one person or several (Blend → Face restore)" @click="focusFaces">
                <AppIcon name="sparkles" :size="15" />Face restore
              </button>
            </template>
          </div>
          <AlbumCanvas />
        </section>

        <!-- Right: per-object properties / layers (reused) -->
        <aside class="relative shrink-0 bg-pebble-surface border-l border-pebble-border" :style="{ width: rightPanel.width.value + 'px' }">
          <PanelResizeHandle :panel="rightPanel" />
          <TextPropertiesPanel v-if="editor.hasSelection && editor.propertiesOpen && editor.selectedType === 'text'" />
          <PropertiesPanel v-else-if="editor.hasSelection && editor.propertiesOpen && editor.selectedType === 'image'" />
          <PagePanel v-else v-model:tab="pageTab" variant="photo" />
        </aside>
      </div>

      <!-- Erase / restore studio (same in-context mask editor as the album) -->
      <CutoutEditor v-if="editor.cutoutRequest" :filename="editor.cutoutRequest.filename"
                    :image-id="editor.cutoutRequest.imageId" :mode="editor.cutoutRequest.mode" @close="editor.closeCutout()" />
    </template>
  </div>
</template>
