<script setup lang="ts">
/**
 * PageStrip.vue — Left sidebar list of pages. Click to navigate, drag to
 * reorder, right-click for page actions. Shows type badge + proverb/lock icons.
 * The active page is marked by a 2px accent outline only (no glow).
 *
 * Image drops: dropping a photo ON a thumbnail assigns it to that page as "Not
 * placed" (one undo step). Hovering a thumbnail with a photo for DWELL_MS opens
 * that page, so the drag can continue onto its canvas — for HTML5 drags (tray,
 * Not-placed tiles) here, and for canvas photo drags via `editor.crossDrag`
 * (driven by AlbumCanvas; each item carries `data-page-index` for its hit-test).
 */
import { ref, reactive, onMounted, watch } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { v4 as uuid } from 'uuid';
import { renderPageStatic } from '@/engine/pageRenderer';
import { loadImageDataUrl } from '@/engine/imageLoader';
import { movePayloadFromDrop, isImageDrag } from '@/engine/dragMove';
import { usePageImageActions } from '@/composables/usePageImageActions';
import { useHistoryStore } from '@/stores/historyStore';
import type { AlbumPage } from '@shared/pebble.types';
import AppIcon from '@/components/ui/AppIcon.vue';
// Video pages (add-on): menu items, thumbnail badge, no photo drops.
import { useVideoPageActions } from '@/components/video/useVideoPageActions';
import { isVideoPage, canBecomeVideoPage, fmtTime, videoOutputLength, videoLook, firstFrame } from '@/engine/videoPages';
import type { PageVideo } from '@shared/video.types';
/** What a video page's thumbnail shows: the page look + the first part's first frame (and its filter). */
const videoStillKey = (v: PageVideo) => { const f = firstFrame(v); return JSON.stringify([videoLook(v), f.file, f.at, f.part?.filter ?? null]); };
import { pageThumbs } from '@/components/video/videoState';
// Page motion (add-on): thumbnails show the first frame (overlays at frame 0) + a motion badge.
import { withOverlaysFrame0, pageUsesMotion } from '@/engine/motion/motionCompositor';
import { useAppStore } from '@/stores/appStore';

const project = useProjectStore();
const editor = useEditorStore();
const actions = usePageImageActions();
const history = useHistoryStore();
const videoActions = useVideoPageActions();
const app = useAppStore();
/** Hover time over a page thumbnail (while dragging a photo) before it opens. */
const DWELL_MS = 450;
const dragFrom = ref<number | null>(null);
const dropTarget = ref<number | null>(null);
/** Floating context menu anchored at the cursor (rendered to <body> so it is
 *  never clipped by the page-strip's scroll container). */
const menu = ref<{ x: number; y: number; index: number } | null>(null);
function openMenu(e: MouseEvent, i: number) {
  menu.value = { x: Math.min(e.clientX, window.innerWidth - 180), y: Math.min(e.clientY, window.innerHeight - 200), index: i };
}
function closeMenu() { menu.value = null; }
function toggleLock(i: number) { const p = project.pages[i]; if (p) { p.locked = !p.locked; project.markDirty(); editor.requestRender(); } }

const badge: Record<string, string> = {
  cover: 'Cover', back_cover: 'Back', spread: 'Spread', single: 'Single', divider: 'Divider', video: 'Video',
};

/** Count of images assigned to a page but not placed in its layout. */
function unplacedCount(p: AlbumPage): number {
  return p.images.filter((im) => !im.visible).length;
}

// --- Live page thumbnails (rendered at low resolution) ----------------------
const thumbs = reactive<Record<string, string>>({});
pageThumbs.value = thumbs; // shared with the Audio tab's page blocks (add-on)
const queue: number[] = [];
let running = false;
async function renderThumb(i: number) {
  const page = project.pages[i];
  if (!page || !project.meta || !project.theme) return;
  try {
    const url = await renderPageStatic(
      page, project.meta, project.theme,
      (f) => loadImageDataUrl(project.meta!.sourceFolder, f, 600), 0.12,
    );
    thumbs[page.id] = page.motion?.overlays?.length ? await withOverlaysFrame0(url, page, project.meta) : url;
  } catch { /* leave previous thumb */ }
}
function enqueue(i: number) { if (!queue.includes(i)) queue.push(i); void pump(); }
async function pump() {
  if (running) return; running = true;
  while (queue.length) { const i = queue.shift()!; /* eslint-disable-next-line no-await-in-loop */ await renderThumb(i); }
  running = false;
}
onMounted(() => project.pages.forEach((_, i) => enqueue(i)));
// Re-render the active page's thumbnail after structural edits (debounced).
let t: ReturnType<typeof setTimeout> | null = null;
watch(() => editor.canvasRevision, () => { if (t) clearTimeout(t); t = setTimeout(() => enqueue(editor.activePageIndex), 600); });
// Capture edits on the page we just left.
watch(() => editor.activePageIndex, (_n, old) => { if (old != null) enqueue(old); });
// Erase / filter-brush mask changes on ANY page (e.g. undo/redo of an erase
// while another page is active) — only the active page is re-thumbnailed above,
// so watch a cheap per-page signature of mask paths and enqueue just the pages
// whose masks changed. (Mask files are unique per save, so a path change == a
// pixel change.)
// The signature also carries each image's id + visibility, so a photo moved /
// swapped / sent to Unused across pages (and its undo) re-thumbnails BOTH pages.
// …and its AI version, so switching Original ⇄ AI (or a new version) re-thumbnails the page.
const maskSig = (p: AlbumPage) => p.images.map((im) => `${im.id}:${im.visible ? 1 : 0}:${im.eraseMask ?? ''}>${im.filterMask ?? ''}~${im.version ?? ''}`).join('|');
watch(
  () => project.pages.map((p) => `${p.id}\n${maskSig(p)}`),
  (now, before) => {
    const prev = new Map((before ?? []).map((k) => [k.slice(0, k.indexOf('\n')), k]));
    now.forEach((k, i) => {
      const old = prev.get(k.slice(0, k.indexOf('\n')));
      if (old !== undefined && old !== k) enqueue(i);
    });
  },
);
// The album was replaced from disk (the AI agent wrote it — projectStore.reloadFromDisk):
// re-thumbnail only the pages whose content changed (the old thumb stays until then).
watch(() => project.project, (now, before) => {
  if (!now || !before || now === before) return;
  const metaSig = (m: typeof now.meta) => JSON.stringify({ ...m, updatedAt: '' });
  const all = metaSig(now.meta) !== metaSig(before.meta); // album-wide look (theme, background…)
  const old = new Map(before.pages.map((p) => [p.id, JSON.stringify(p)]));
  now.pages.forEach((p, i) => { if (all || old.get(p.id) !== JSON.stringify(p) || !thumbs[p.id]) enqueue(i); });
});
// Video pages: their video / poster / type / look / first frame changed (incl. undo of a
// conversion on another page) → re-thumbnail those pages.
watch(
  () => project.pages.map((p) => `${p.id}\n${p.type}|${p.video?.poster ?? ''}|${p.video?.width ?? ''}|${p.video ? videoStillKey(p.video) : ''}`),
  (now, before) => {
    const prev = new Map((before ?? []).map((k) => [k.slice(0, k.indexOf('\n')), k]));
    now.forEach((k, i) => { const old = prev.get(k.slice(0, k.indexOf('\n'))); if (old !== undefined && old !== k) enqueue(i); });
  },
);
// Page motion (add-on): overlays / their masks changed on a page (incl. undo on another page).
watch(
  () => project.pages.map((p) => `${p.id}\n${JSON.stringify(p.motion?.overlays ?? null)}`),
  (now, before) => {
    const prev = new Map((before ?? []).map((k) => [k.slice(0, k.indexOf('\n')), k]));
    now.forEach((k, i) => { const old = prev.get(k.slice(0, k.indexOf('\n'))); if (old !== undefined && old !== k) enqueue(i); });
  },
);
// A theme change recolours every page (backgrounds + un-overridden decoration art).
watch(() => project.meta?.theme, (n, o) => { if (o !== undefined && n !== o) project.pages.forEach((_, i) => enqueue(i)); });
// Decoration art colour on ANY page (e.g. "Whole album", or its undo while
// another page is open): re-thumbnail just the pages whose colours changed.
const artSig = (p: AlbumPage) => p.decorations.map((d) => `${String(d.params?.color ?? '')}/${String(d.params?.finish ?? '')}`).join('|');
watch(
  () => project.pages.map((p) => `${p.id}\n${artSig(p)}`),
  (now, before) => {
    const prev = new Map((before ?? []).map((k) => [k.slice(0, k.indexOf('\n')), k]));
    now.forEach((k, i) => {
      const old = prev.get(k.slice(0, k.indexOf('\n')));
      if (old !== undefined && old !== k && i !== editor.activePageIndex) enqueue(i);
    });
  },
);
// Whenever the set of pages changes — add/delete/reorder and especially
// Re-generate (which assigns brand-new page ids) — render any page that is
// missing a thumbnail. Without this, regenerated pages stay blank white until
// individually clicked.
watch(
  () => project.pages.map((p) => p.id).join('|'),
  () => project.pages.forEach((_, i) => { if (!thumbs[project.pages[i].id]) enqueue(i); }),
);

// --- Dwell-to-open while an HTML5 image drag hovers a thumbnail -------------
let dwellTimer: ReturnType<typeof setTimeout> | null = null;
let dwellIndex: number | null = null;
let lastOverAt = 0;
function stopDwell() { if (dwellTimer) clearTimeout(dwellTimer); dwellTimer = null; dwellIndex = null; }
function onDragOver(e: DragEvent, i: number) {
  dropTarget.value = i;
  if (!isImageDrag(e)) return; // page reorder: no dwell
  if (isVideoPage(project.pages[i])) return; // a video page takes no photos: don't open it
  lastOverAt = performance.now();
  if (dwellIndex === i) return;
  stopDwell();
  if (i === editor.activePageIndex) return;
  dwellIndex = i;
  dwellTimer = setTimeout(() => {
    // Still hovering this thumbnail? (dragover fires every ~50 ms while it is.)
    if (dwellIndex === i && performance.now() - lastOverAt < 200 && dropTarget.value === i) editor.setPage(i);
    dwellTimer = null;
  }, DWELL_MS);
}
function onDragLeave(i: number) {
  if (dropTarget.value === i) dropTarget.value = null;
  if (dwellIndex === i && performance.now() - lastOverAt > 120) stopDwell();
}

/** Handle a drop on page index `to`: either an image move/place or a reorder. */
function onDrop(e: DragEvent, to: number) {
  dropTarget.value = null;
  stopDwell();
  const move = movePayloadFromDrop(e);
  if (move && isVideoPage(project.pages[to])) {
    app.toast(`Page ${to + 1} is a video page — it holds a video and text, no photos.`, 'error', 3000);
    return;
  }
  if (move) {
    actions.assignToPage(move, to); // undoable; thumbnails refresh via maskSig
    return;
  }
  if (dragFrom.value !== null && dragFrom.value !== to) {
    // Undoable; keeps the page that is open in the editor open after the
    // reorder (the index alone would now point at a different page). Moves by
    // page id so undo/redo stay right even if indices shifted meanwhile.
    const movedId = project.pages[dragFrom.value]?.id;
    const from = dragFrom.value;
    const moveTo = (idx: number) => {
      const cur = project.pages.findIndex((p) => p.id === movedId);
      if (cur < 0 || cur === idx) return;
      const openId = project.pages[editor.activePageIndex]?.id;
      project.reorderPage(cur, Math.min(idx, project.pages.length - 1));
      const now = project.pages.findIndex((p) => p.id === openId);
      if (now >= 0 && now !== editor.activePageIndex) editor.setPage(now);
    };
    history.run({ type: 'page', description: 'Reorder pages', execute: () => moveTo(to), undo: () => moveTo(from) });
  }
  dragFrom.value = null;
}

/** Delete a page and keep the editor on a valid page: the same page when an
 *  earlier one is removed, else its neighbour (deleting the open LAST page used
 *  to leave "Page 8 of 7" / "No page selected"). */
function deletePageAt(index: number) {
  const active = editor.activePageIndex;
  project.deletePage(index);
  const n = project.pages.length;
  const next = index < active ? active - 1 : Math.min(active, n - 1);
  if (next !== active || index === active) editor.setPage(Math.max(0, next)); // also drops a selection on the deleted page
  editor.requestRender();
}

function addPage() {
  const blank: AlbumPage = {
    id: uuid(), index: project.pages.length, type: 'spread', layoutId: 'two_equal',
    images: [], decorations: [], textBlocks: [], locked: false,
    backgroundColor: project.meta?.pageBackgroundColor,
  };
  project.addPage(project.pages.length, blank);
  editor.setPage(project.pages.length - 1);
}
</script>

<template>
  <aside class="w-44 shrink-0 bg-pebble-surface border-r border-pebble-border flex flex-col">
    <div class="px-3 h-10 flex items-center justify-between border-b border-pebble-border shrink-0">
      <span class="pa-section">Pages</span>
      <span class="text-2xs text-pebble-text-dim tabular-nums">{{ project.pages.length }}</span>
    </div>
    <div class="flex-1 overflow-auto p-2.5 space-y-2.5" data-page-strip-scroll>
      <div v-for="(p, i) in project.pages" :key="p.id"
           draggable="true" :data-page-index="i"
           @dragstart="dragFrom = i" @dragover.prevent="onDragOver($event, i)" @dragenter="dropTarget = i" @dragleave="onDragLeave(i)" @drop="onDrop($event, i)" @dragend="stopDwell(); dropTarget = null"
           @click="editor.setPage(i)" @contextmenu.prevent="openMenu($event, i)"
           class="relative cursor-pointer group">
        <div :class="['relative aspect-[3/2] rounded overflow-hidden flex items-center justify-center text-pebble-text-off outline outline-2 outline-offset-2 transition-[outline-color]',
                      dropTarget === i || editor.crossDrag?.hoverPage === i ? (p.locked ? 'outline-pebble-danger outline-dashed' : 'outline-pebble-accent-soft outline-dashed') :
                      i === editor.activePageIndex ? 'outline-pebble-accent' : 'outline-transparent group-hover:outline-pebble-border-strong']"
             :style="{ background: p.backgroundColor || '#fff' }">
          <img v-if="thumbs[p.id]" :src="thumbs[p.id]" class="w-full h-full object-contain" :alt="`Page ${i + 1}`" />
          <AppIcon v-else name="image" :size="20" class="animate-pulse" />
          <!-- Video page: film badge + length (or "no video yet"). -->
          <span v-if="p.type === 'video'" class="absolute left-1 bottom-1 h-[18px] px-1 rounded bg-black/70 text-white text-2xs font-medium inline-flex items-center gap-1 tabular-nums"
                :title="p.video ? `Video page · plays ${fmtTime(videoOutputLength(p.video))}` : 'Video page — no video yet'" data-video-badge>
            <AppIcon name="film" :size="11" />{{ p.video ? fmtTime(videoOutputLength(p.video)) : '—' }}
          </span>
          <!-- Page motion (add-on): overlays / animated stickers / camera move. -->
          <span v-if="pageUsesMotion(p, project.meta)" class="absolute left-1 bottom-1 h-[18px] w-[18px] rounded bg-black/70 text-white inline-flex items-center justify-center"
                title="This page moves in Preview (overlays, animated stickers or a camera move)" data-motion-badge>
            <AppIcon name="motion" :size="12" />
          </span>
          <!-- Warning badge: images assigned to this page but not placed in the layout. -->
          <span v-if="unplacedCount(p) > 0"
                class="absolute top-1 right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-pebble-warning text-pebble-on-warning text-2xs font-bold flex items-center justify-center"
                :title="`${unplacedCount(p)} image(s) assigned but not placed`">
            {{ unplacedCount(p) }}
          </span>
        </div>
        <div class="flex items-center justify-between pt-1.5 px-0.5 text-2xs"
             :class="unplacedCount(p) > 0 ? 'text-pebble-warning' : i === editor.activePageIndex ? 'text-pebble-text' : 'text-pebble-text-dim'">
          <span><span class="tabular-nums font-medium">{{ i + 1 }}</span> · {{ badge[p.type] }}</span>
          <span class="flex items-center gap-1 text-pebble-text-dim">
            <span v-if="p.proverb" title="Has proverb"><AppIcon name="quote" :size="12" /></span>
            <span v-if="p.locked" title="Locked"><AppIcon name="lock" :size="12" /></span>
            <span v-if="p.notes" title="Has note"><AppIcon name="note" :size="12" /></span>
          </span>
        </div>
      </div>
    </div>
    <div class="p-2 border-t border-pebble-border shrink-0">
      <button type="button" class="w-full h-8 inline-flex items-center justify-center gap-1.5 rounded-md border border-dashed border-pebble-border-strong text-xs font-medium text-pebble-text-dim transition-colors hover:border-pebble-accent-soft hover:text-pebble-text hover:bg-pebble-hover"
              title="Add a blank page at the end" @click="addPage">
        <AppIcon name="plus" :size="14" />Add page
      </button>
    </div>

    <!-- Context menu (teleported to body so it can't be clipped) -->
    <Teleport to="body">
      <div v-if="menu" class="fixed inset-0 z-[200]" @click="closeMenu" @contextmenu.prevent="closeMenu">
        <div class="absolute w-44 p-1 rounded-lg bg-pebble-surface-2 border border-pebble-border-strong/50 shadow-pop text-xs"
             :style="{ left: menu.x + 'px', top: menu.y + 'px' }" role="menu" @click.stop>
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="project.duplicatePage(menu.index); editor.requestRender(); closeMenu()"><AppIcon name="copy" :size="14" class="text-pebble-text-dim" />Duplicate page</button>
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="editor.setPage(menu.index); closeMenu()"><AppIcon name="arrow-right" :size="14" class="text-pebble-text-dim" />Go to page</button>
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="toggleLock(menu.index); closeMenu()"><AppIcon :name="project.pages[menu.index]?.locked ? 'unlock' : 'lock'" :size="14" class="text-pebble-text-dim" />{{ project.pages[menu.index]?.locked ? 'Unlock page' : 'Lock page' }}</button>
          <!-- Video pages (add-on) -->
          <button v-if="canBecomeVideoPage(project.pages[menu.index])" type="button" role="menuitem" data-menu="to-video" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="videoActions.convertToVideo(menu.index); closeMenu()"><AppIcon name="film" :size="14" class="text-pebble-text-dim" />Convert to video page</button>
          <button v-else-if="isVideoPage(project.pages[menu.index])" type="button" role="menuitem" data-menu="to-photo" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded hover:bg-pebble-hover" @click="videoActions.convertToPhoto(menu.index); closeMenu()"><AppIcon name="image" :size="14" class="text-pebble-text-dim" />Convert to photo page</button>
          <div class="border-t border-pebble-border my-1" />
          <button type="button" role="menuitem" class="flex items-center gap-2 w-full text-left px-2 h-7 rounded text-pebble-danger hover:bg-pebble-danger/15" @click="deletePageAt(menu.index); closeMenu()"><AppIcon name="trash" :size="14" />Delete page</button>
        </div>
      </div>
    </Teleport>
  </aside>
</template>
