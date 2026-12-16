<script setup lang="ts">
/**
 * WelcomeView.vue — Launch screen, ordered by what the user came to do:
 *   1. Start    — the ONE primary action, "New album" (+ the Resume-collage row
 *                 when an unfinished collage session exists).
 *   2. Tools    — the standalone tools (no project needed): Collage Creator,
 *                 Duplicate Finder, Duplicate Folders, Pixart, AI Enhance
 *                 (AI Enhance works on a saved project: it opens/creates one);
 *                 under "Design tools": SVG Studio (a separate app, own window).
 *   3. Albums   — "Your albums": every SAVED project (read from the Pebble
 *                 projects folder), as compact cards showing the album's FIRST
 *                 page. A card opens its project; its trash button deletes it
 *                 (after a confirm dialog). Empty state says what to do.
 */
import { ref, reactive, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { useAppStore } from '@/stores/appStore';
import { useProjectStore } from '@/stores/projectStore';
import type { RecentProject } from '@shared/editor.types';
import AppButton from '@/components/ui/AppButton.vue';
import AppModal from '@/components/ui/AppModal.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppEmptyState from '@/components/ui/AppEmptyState.vue';
import type { IconName } from '@/components/ui/icons';
import { renderPageStatic } from '@/engine/pageRenderer';
import { resolveTheme } from '@/engine/themeEngine';
import AiSettingsModal from '@/components/ai/AiSettingsModal.vue';
import { useAgentStore } from '@/stores/agentStore';

const router = useRouter();
const app = useAppStore();
const project = useProjectStore();

const saved = ref<RecentProject[]>([]);
const loading = ref(true);
const confirmDelete = ref<RecentProject | null>(null);
const collageResume = ref<{ photos: number; editing: boolean } | null>(null);
/** AI settings (connections, image generation, album agent) — header gear. */
const showAiSettings = ref(false);

const folder = ref('');

/** Standalone tools: icon, name and ONE line of purpose each. */
const TOOLS: { to: string; icon: IconName; title: string; text: string }[] = [
  { to: '/collage', icon: 'collage', title: 'Collage Creator', text: 'Arrange a few photos into one image and download it.' },
  { to: '/pixart', icon: 'brush', title: 'Pixart — Photo Editor', text: 'Edit one photo: layer, erase, adjust, filter, save.' },
  { to: '/duplicates', icon: 'search', title: 'Duplicate Finder', text: 'Group similar and burst photos, then move the extras aside.' },
  { to: '/folder-duplicates', icon: 'folders', title: 'Duplicate Folders', text: 'Find folders and files duplicated across drives.' },
  { to: '/enhance', icon: 'sparkles', title: 'AI Enhance', text: 'Re-imagine the scene and wardrobe with your AI agent — the real face stays.' },
];

/** SVG Studio: a separate app in its own window (the main process builds it first when stale). */
const studioBusy = ref(false);
const offStudio = window.pebble.onSvgStudioStatus((s) => {
  if (s.state === 'building' || s.state === 'opening') app.toast(s.message ?? '', 'info', 2500);
  else if (s.state === 'error' && s.message) app.toast(s.message, 'error', 9000);
});
onBeforeUnmount(offStudio);
async function openSvgStudio() {
  if (studioBusy.value) return;
  studioBusy.value = true;
  try {
    const r = await window.pebble.openSvgStudio();
    if (!r.ok) app.toast(r.error ?? 'Could not open SVG Studio.', 'error', 9000);
  } finally { studioBusy.value = false; }
}

async function refresh() {
  loading.value = true;
  try {
    saved.value = await window.pebble.listSavedProjects();
    folder.value = await window.pebble.getPebbleFolderPath();
  } catch { saved.value = []; }
  await refreshCollage();
  loading.value = false;
  void drawMissingThumbs();
}

/* --- First-page thumbnails ----------------------------------------------------
 * project:list returns the cached thumbnail when the album has not changed
 * since it was drawn. Albums without one are drawn here, one at a time (the
 * same page renderer as the editor's page strip, at low resolution), and the
 * result is handed back to main to cache. */
const thumbs = reactive<Record<string, string>>({});
const drawing = ref<string | null>(null);
let alive = true;
let drawRun = 0;
onBeforeUnmount(() => { alive = false; });

/** Load a photo for the thumbnail by ABSOLUTE path (the shared image cache is
 *  keyed by filename only, and two albums may share a filename). */
async function photoUrl(folder: string, filename: string): Promise<string> {
  const abs = `${folder}/${filename}`;
  try { return await window.pebble.readImageBase64(await window.pebble.generateThumbnail(abs, 400)); } catch { return window.pebble.readImageBase64(abs); }
}

async function drawMissingThumbs() {
  const run = ++drawRun;
  for (const r of saved.value) {
    if (!alive || run !== drawRun) return;
    if (r.coverThumbnail || thumbs[r.path]) continue;
    drawing.value = r.path;
    try {
      // eslint-disable-next-line no-await-in-loop
      const p = await window.pebble.loadProject(r.path);
      const page = p.pages?.[0];
      if (!page || !p.meta) continue;
      const scale = Math.min(1, 480 / Math.max(1, p.meta.albumWidth));
      // eslint-disable-next-line no-await-in-loop
      const url = await renderPageStatic(page, p.meta, resolveTheme(p.meta), (f) => photoUrl(p.meta.sourceFolder, f), scale);
      if (!alive || run !== drawRun) return;
      thumbs[r.path] = url;
      void window.pebble.setAlbumThumbnail(r.path, r.lastOpened, url);
    } catch { /* leave the placeholder */ }
  }
  if (run === drawRun) drawing.value = null;
}

/** Detect a resumable collage session (the single hidden temp file). */
async function refreshCollage() {
  try {
    const s = await window.pebble.collageLoadTemp?.();
    if (s && s.v) {
      const editing = s.collage.phase === 'edit' && !!s.project;
      const photos = editing
        ? (s.project?.pages?.[0]?.images?.filter((i) => i.visible !== false).length ?? 0)
        : (s.collage.selected?.length ?? 0);
      collageResume.value = { photos, editing };
    } else collageResume.value = null;
  } catch { collageResume.value = null; }
}

async function discardCollage() {
  try { await window.pebble.collageClearTemp?.(); } catch { /* ignore */ }
  collageResume.value = null;
  app.toast('Collage session discarded.', 'info', 1500);
}
onMounted(refresh);
const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const thumbOf = (r: RecentProject) => r.coverThumbnail || thumbs[r.path] || '';

async function open(path: string) {
  try {
    const p = await window.pebble.loadProject(path);
    project.setProject(p, path);
    await window.pebble.addRecentProject(path, p.meta.name);
    router.push('/editor');
  } catch {
    app.toast('Could not open project. The file may be corrupt — try its .bak backup.', 'error', 5000);
  }
}

function revealFolder() { if (folder.value) void window.pebble.revealInExplorer(folder.value); }

/** The AI agent (editor chat) may be writing an album right now: never delete it then. */
const agent = useAgentStore();
async function refuseIfAgentRuns(r: RecentProject): Promise<boolean> {
  if (!(await agent.isAlbumRunning(r.path))) return false;
  app.toast(`The AI agent is editing “${r.name}” — delete it after the run has finished.`, 'info', 4500);
  return true;
}
async function askDelete(r: RecentProject) {
  if (!(await refuseIfAgentRuns(r))) confirmDelete.value = r;
}

async function doDelete() {
  if (!confirmDelete.value) return;
  const r = confirmDelete.value;
  const p = r.path;
  confirmDelete.value = null;
  if (await refuseIfAgentRuns(r)) return;
  try { await window.pebble.deleteProject(p); app.toast('Project deleted.', 'info', 1500); }
  catch (e) { app.toast(`Could not delete project: ${String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')}`, 'error', 5000); }
  await refresh();
}
</script>

<template>
  <div class="h-full w-full overflow-auto bg-pebble-bg">
    <div class="mx-auto w-full max-w-[1320px] px-10 py-8">
      <!-- Header: identity, quiet -->
      <header class="flex items-center gap-3 mb-8">
        <div class="h-9 w-9 shrink-0 rounded-lg bg-pebble-accent text-pebble-on-accent grid place-items-center">
          <AppIcon name="book" :size="19" />
        </div>
        <div class="min-w-0">
          <h1 class="text-lg font-semibold leading-tight">PebbleAlbum</h1>
          <p class="text-xs text-pebble-text-dim">Photo album studio</p>
        </div>
        <span class="ml-auto text-xs text-pebble-text-dim tabular-nums">v{{ app.appVersion }}</span>
        <AppIconButton icon="settings" label="AI settings" data-ai-settings @click="showAiSettings = true" />
      </header>

      <!-- 1. START -->
      <section class="mb-8">
        <div class="flex items-center gap-4 flex-wrap">
          <AppButton size="lg" icon="plus" @click="router.push('/setup')">New album</AppButton>
          <p class="text-sm text-pebble-text-dim">Pick a folder of photos — pages are laid out for you, then you fine-tune.</p>
        </div>

        <!-- Resume collage (only when an unfinished session exists) -->
        <div v-if="collageResume" class="mt-4 flex items-center gap-3 rounded-lg bg-pebble-surface border border-pebble-border border-l-2 border-l-pebble-accent pl-3.5 pr-2 py-2.5">
          <AppIcon name="collage" :size="18" class="text-pebble-accent-soft" />
          <div class="flex-1 min-w-0">
            <div class="text-sm font-medium">Unfinished collage</div>
            <div class="text-xs text-pebble-text-dim">
              {{ collageResume.editing ? 'Continue editing your collage' : 'Pick up where you left off' }}<span v-if="collageResume.photos"> · {{ collageResume.photos }} photo{{ collageResume.photos === 1 ? '' : 's' }}</span>
            </div>
          </div>
          <AppButton size="sm" variant="secondary" @click="router.push('/collage')">Resume</AppButton>
          <AppButton size="sm" variant="ghost" title="Discard the saved collage" @click="discardCollage">Discard</AppButton>
        </div>
      </section>

      <!-- 2. TOOLS (standalone, no project) -->
      <section class="mb-8">
        <h2 class="text-base font-semibold mb-3">Tools</h2>
        <div class="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-2.5">
          <button v-for="t in TOOLS" :key="t.to" type="button"
                  class="group flex items-center gap-2.5 text-left rounded-lg bg-pebble-surface border border-pebble-border px-3 py-2.5 transition-colors hover:bg-pebble-hover hover:border-pebble-border-strong"
                  :title="t.text" @click="router.push(t.to)">
            <div class="h-8 w-8 shrink-0 rounded-md bg-pebble-surface-2 border border-pebble-border text-pebble-text grid place-items-center group-hover:text-pebble-accent-soft">
              <AppIcon :name="t.icon" :size="18" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-sm font-medium flex items-center gap-1">
                <span class="truncate">{{ t.title }}</span>
                <AppIcon name="chevron-right" :size="14" class="text-pebble-text-off group-hover:text-pebble-text" />
              </div>
              <div class="text-xs text-pebble-text-dim truncate">{{ t.text }}</div>
            </div>
          </button>
        </div>
        <!-- Design tools: separate apps, each in its own window -->
        <h3 class="text-xs font-medium text-pebble-text-dim uppercase tracking-wide mt-4 mb-2">Design tools</h3>
        <div class="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-2.5">
          <button type="button" :disabled="studioBusy" data-open-svg-studio
                  class="group flex items-center gap-2.5 text-left rounded-lg bg-pebble-surface border border-pebble-border px-3 py-2.5 transition-colors hover:bg-pebble-hover hover:border-pebble-border-strong disabled:opacity-60"
                  title="Draw or AI-generate vector stickers, icons, corners and frames — opens in its own window" @click="openSvgStudio">
            <div class="h-8 w-8 shrink-0 rounded-md bg-pebble-surface-2 border border-pebble-border text-pebble-text grid place-items-center group-hover:text-pebble-accent-soft">
              <AppIcon name="pencil" :size="18" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-sm font-medium flex items-center gap-1">
                <span class="truncate">SVG Studio</span>
                <AppIcon name="external" :size="13" class="text-pebble-text-off group-hover:text-pebble-text" />
              </div>
              <div class="text-xs text-pebble-text-dim truncate">Vector stickers, icons, corners, frames</div>
            </div>
          </button>
        </div>
      </section>

      <!-- 3. ALBUMS: saved projects (compact cards, first page as thumbnail) -->
      <section>
        <div class="flex items-center gap-2 mb-3">
          <h2 class="text-base font-semibold">Your albums</h2>
          <span v-if="saved.length" class="text-xs text-pebble-text-dim tabular-nums">{{ saved.length }}</span>
          <span class="ml-auto text-xs text-pebble-text-dim truncate max-w-[22rem] font-mono" :title="folder">{{ folder || 'Documents/Pebble' }}</span>
          <AppIconButton v-if="folder" icon="folder" label="Reveal the albums folder" size="sm" @click="revealFolder" />
          <AppIconButton icon="rotate-cw" label="Refresh the list" size="sm" @click="refresh" />
        </div>

        <div v-if="loading" class="rounded-lg border border-pebble-border bg-pebble-surface py-10 text-center text-sm text-pebble-text-dim">Loading albums…</div>

        <div v-else-if="saved.length" class="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(150px,1fr))]">
          <div v-for="r in saved" :key="r.path" role="button" tabindex="0"
               class="group relative rounded-lg bg-pebble-surface border border-pebble-border cursor-pointer overflow-hidden transition-colors hover:bg-pebble-hover hover:border-pebble-border-strong"
               :title="`Open ${r.name}`"
               @click="open(r.path)" @keydown.enter.self="open(r.path)">
            <div class="aspect-[4/3] bg-pebble-hover flex items-center justify-center text-pebble-text-off overflow-hidden p-1.5">
              <img v-if="thumbOf(r)" :src="thumbOf(r)" class="max-w-full max-h-full object-contain shadow-sm" alt="" />
              <AppIcon v-else name="image" :size="22" :stroke="1.5" :class="{ 'animate-pulse': drawing === r.path }" />
            </div>
            <div class="px-2.5 py-1.5">
              <div class="text-xs font-medium truncate" :title="r.name">{{ r.name }}</div>
              <div class="text-[11px] text-pebble-text-dim truncate" :title="`${r.pageCount} pages · ${r.imageCount} photos · saved ${new Date(r.lastOpened).toLocaleString()}`">{{ r.pageCount }} page{{ r.pageCount === 1 ? '' : 's' }} · {{ shortDate(r.lastOpened) }}</div>
            </div>
            <button type="button"
                    class="absolute top-1.5 right-1.5 h-6 w-6 rounded-md grid place-items-center bg-black/60 text-white/85 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-pebble-danger-fill hover:text-white"
                    title="Delete album…" aria-label="Delete album" @click.stop="askDelete(r)">
              <AppIcon name="trash" :size="13" />
            </button>
          </div>
        </div>

        <div v-else class="rounded-lg border border-dashed border-pebble-border-strong/60">
          <AppEmptyState icon="book" title="No albums yet"
                         text="Create your first album — it is saved here automatically and you can pick it up any time."
                         class="!py-7">
            <AppButton variant="secondary" icon="plus" @click="router.push('/setup')">New album</AppButton>
          </AppEmptyState>
        </div>
      </section>
    </div>

    <AiSettingsModal v-model:open="showAiSettings" tab="connections" />
    <AppModal :open="!!confirmDelete" title="Delete album?" width="420px" @update:open="(v) => { if (!v) confirmDelete = null; }">
      <p class="text-sm">Delete <b>{{ confirmDelete?.name }}</b> permanently? This removes the .pebble file. Your source photos are not affected.</p>
      <template #footer>
        <AppButton variant="ghost" @click="confirmDelete = null">Cancel</AppButton>
        <AppButton variant="danger" icon="trash" @click="doDelete">Delete</AppButton>
      </template>
    </AppModal>
  </div>
</template>
