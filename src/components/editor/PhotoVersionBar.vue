<script setup lang="ts">
/**
 * PhotoVersionBar.vue — Original ⇄ AI for the selected photo (Properties panel).
 *
 * Shown only when the photo has AI Enhance versions (ai-generated / ai-edited). The
 * versions belong to the photo: picking one shows it in the photo's place on EVERY
 * page that uses the photo (same frame and look). One click toggles back to the
 * original and again to the version. A pick is pinned; "Follow newest" returns to
 * the default (newest edit, else newest AI version). Undoable.
 */
import { computed, reactive, watch } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAppStore } from '@/stores/appStore';
import { loadImageDataUrl } from '@/engine/imageLoader';
import { sortVersions, preferredVersion, versionLabel, autoFor } from '@/engine/aiVersions';
import type { PageImage } from '@shared/pebble.types';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps<{ image: PageImage }>();
const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();
const app = useAppStore();
const router = useRouter();
/** The real album editor (not Pixart / Blend Studio / Collage, whose projects are in-memory). */
const route = useRoute();
const inAlbum = computed(() => route.path === '/editor' && project.meta?.autoSave !== false);

const versions = computed(() => sortVersions(project.aiVersionsBy.get(props.image.filename) ?? []));
const current = computed(() => versions.value.find((f) => f.relativePath === props.image.version) ?? null);
const auto = computed(() => !props.image.versionPinned);

const thumbs = reactive<Record<string, string>>({});
function thumb(rel: string): string {
  if (thumbs[rel] === undefined && project.meta) {
    thumbs[rel] = '';
    loadImageDataUrl(project.meta.sourceFolder, rel, 160).then((u) => { thumbs[rel] = u; }, () => {});
  }
  return thumbs[rel];
}

/** Last version shown per photo, so the toggle goes back to it (this session). */
const lastShown = new Map<string, { version: string; pinned: boolean }>();
watch(() => [props.image.filename, props.image.version, props.image.versionPinned] as const, ([f, v, p]) => {
  if (v) lastShown.set(f, { version: v, pinned: !!p });
}, { immediate: true });

type State = { version?: string; versionPinned?: boolean };
/** Every placement of this photo (both halves of a spread included). */
function placements(): PageImage[] {
  const out: PageImage[] = [];
  for (const pg of project.pages) for (const pi of pg.images) if (pi.filename === props.image.filename) out.push(pi);
  return out;
}
function setState(next: State, description: string) {
  const targets = placements();
  const before = targets.map((pi) => ({ pi, s: { version: pi.version, versionPinned: pi.versionPinned } as State }));
  const apply = (pi: PageImage, s: State) => {
    if (s.version) pi.version = s.version; else delete pi.version;
    if (s.versionPinned) pi.versionPinned = true; else delete pi.versionPinned;
  };
  const done = () => { project.markDirty(); editor.requestRender(); };
  history.run({
    type: 'version', description,
    execute: () => { for (const pi of targets) apply(pi, next); done(); },
    undo: () => { for (const b of before) apply(b.pi, b.s); done(); },
  });
}

function showOriginal() { setState({ versionPinned: true }, 'Show the original photo'); }
function showVersion(rel: string) {
  const f = versions.value.find((v) => v.relativePath === rel);
  setState({ version: rel, versionPinned: true }, `Show ${f ? versionLabel(f) : 'AI version'}`);
}
function followNewest() {
  setState({ version: preferredVersion(autoFor(versions.value, project.meta?.name))?.relativePath }, 'Follow the newest AI version');
}
/** One click: version → original; original → the version shown before (else the newest). */
function toggle() {
  if (props.image.version) { showOriginal(); return; }
  const last = lastShown.get(props.image.filename);
  if (last && versions.value.some((f) => f.relativePath === last.version)) {
    if (last.pinned) showVersion(last.version); else followNewest();
  } else followNewest();
}
/** Blend Studio window on this photo: the version shown here (else the newest AI version) as the locked background. */
async function openBlend() {
  const folder = project.meta?.sourceFolder; if (!folder) return;
  const base = props.image.version ?? preferredVersion(autoFor(versions.value, project.meta?.name))?.relativePath ?? versions.value[0]?.relativePath ?? null;
  try { await window.pebble.openBlendWindow({ folder, source: props.image.filename, base, album: project.meta?.name ?? '' }); }
  catch (e) { app.toast(`Couldn't open Blend Studio: ${(e as Error).message || e}`, 'error', 5000); }
}
/**
 * Delete AI versions (move the files to the Trash): the one shown here, or all of this
 * photo's. Every placement falls back to the original (or the next version). The files
 * are the photo folder's — other albums on the same folder lose them too, so it asks.
 */
const deleting = reactive({ busy: false });
async function deleteVersions(all: boolean) {
  const list = all ? versions.value : (current.value ? [current.value] : []);
  const folder = project.meta?.sourceFolder;
  if (!list.length || !folder || deleting.busy) return;
  const what = all ? `all ${list.length} AI version${list.length === 1 ? '' : 's'} of this photo` : `“${versionLabel(list[0])}” (${list[0].file})`;
  // eslint-disable-next-line no-alert
  if (!window.confirm(`Move ${what} to the Trash?\n\nThe photo shows the original again here and in every album that uses this photo folder. You can make new ones in AI Enhance.`)) return;
  deleting.busy = true;
  try {
    for (const f of list) await window.pebble.enhanceTrashResult(folder, f.absolutePath); // eslint-disable-line no-await-in-loop
    const gone = new Set(list.map((f) => f.relativePath));
    for (const pi of placements()) if (pi.version && gone.has(pi.version)) { delete pi.version; delete pi.versionPinned; }
    await project.refreshAiVersions();
    project.markDirty(); editor.requestRender();
    app.toast(all ? 'AI versions moved to the Trash — the original photo shows again.' : `${list[0].file} moved to the Trash.`, 'info', 4500);
  } catch (e) { app.toast(`Couldn't delete: ${(e as Error).message || e}`, 'error', 6000); }
  finally { deleting.busy = false; }
}
function openInEnhance() {
  void router.push({ path: '/enhance', query: { from: 'editor', photo: props.image.filename, show: props.image.version ?? '' } });
}
</script>

<template>
  <!-- Album only: the AI row is on EVERY photo, so AI Enhance / Blend Studio are always findable. -->
  <div v-if="inAlbum" class="px-3 py-2 border-b border-pebble-border shrink-0 space-y-1.5">
    <div class="flex items-center gap-1.5">
      <AppIcon name="sparkles" :size="13" class="text-pebble-accent-soft" />
      <span class="pa-section whitespace-nowrap">{{ versions.length ? 'AI versions' : 'AI' }}</span>
      <span v-if="versions.length" class="min-w-0 text-2xs text-pebble-text-dim truncate" :title="auto ? 'Shows the newest edit, else the newest AI version, and follows new ones' : 'Your pick — new versions won\'t replace it'">
        · {{ current ? versionLabel(current) : 'Original' }}{{ auto ? ' (newest)' : '' }}
      </span>
      <span v-else class="min-w-0 text-2xs text-pebble-text-dim truncate">· no AI version yet</span>
      <button v-if="versions.length" type="button" class="pa-btn !h-6 !px-2 ml-auto text-2xs"
              :title="image.version ? 'Show the original photo here (undoable)' : 'Show the AI version again (undoable)'" @click="toggle">
        <AppIcon name="rotate-cw" :size="11" />{{ image.version ? 'Original' : 'AI' }}
      </button>
    </div>
    <div v-if="versions.length" class="flex gap-1 overflow-x-auto pb-0.5">
      <button type="button" class="relative shrink-0 w-11 h-11 rounded overflow-hidden border-2"
              :class="!image.version ? 'border-pebble-accent' : 'border-transparent hover:border-pebble-border-strong'"
              title="Original photo" @click="!image.version || showOriginal()">
        <img v-if="thumb(image.filename)" :src="thumb(image.filename)" class="w-full h-full object-cover" alt="" draggable="false" />
        <span class="absolute inset-x-0 bottom-0 text-[9px] leading-3 text-center bg-black/60 text-white">Orig</span>
      </button>
      <button v-for="f in versions" :key="f.relativePath" type="button" class="relative shrink-0 w-11 h-11 rounded overflow-hidden border-2"
              :class="image.version === f.relativePath ? 'border-pebble-accent' : 'border-transparent hover:border-pebble-border-strong'"
              :title="`${versionLabel(f)}${f.prompt ? ' — ' + f.prompt : ''}`" @click="image.version === f.relativePath && image.versionPinned || showVersion(f.relativePath)">
        <img v-if="thumb(f.relativePath)" :src="thumb(f.relativePath)" class="w-full h-full object-cover" alt="" draggable="false" />
        <span class="absolute inset-x-0 bottom-0 text-[9px] leading-3 text-center text-white" :class="f.kind === 'edit' ? 'bg-pebble-success/80' : 'bg-black/60'">{{ versionLabel(f) }}</span>
      </button>
    </div>
    <button v-if="!auto && versions.length" type="button" class="text-2xs text-pebble-text-dim hover:text-pebble-text underline-offset-2 hover:underline" @click="followNewest">
      Follow newest version
    </button>
    <!-- The two AI tools, labelled -->
    <div class="flex gap-2">
      <button type="button" class="pa-btn flex-1 !h-7 text-xs" :title="versions.length ? 'Make another AI version of this photo, or compare the ones you have (AI Enhance)' : 'Re-imagine this photo — new scene / outfit, real faces kept (AI Enhance)'"
              @click="openInEnhance"><AppIcon name="sparkles" :size="13" />AI Enhance</button>
      <button type="button" class="pa-btn flex-1 !h-7 text-xs" :disabled="!versions.length"
              :title="versions.length ? 'Blend Studio (own window): put the original faces onto the AI version, match lighting… — saves back here as one picture' : 'Make an AI version in AI Enhance first — then blend the real faces in here'"
              @click="openBlend"><AppIcon name="brush" :size="13" />Blend Studio</button>
    </div>
    <p v-if="!versions.length" class="pa-hint">AI Enhance makes the new picture; Blend Studio puts the real faces back. The album then shows it as one photo, with an Original ⇄ AI switch here.</p>
    <div v-if="versions.length" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs">
      <button v-if="current" type="button" class="flex items-center gap-1 text-pebble-text-dim hover:text-pebble-danger" :disabled="deleting.busy"
              :title="`Move ${current.file} to the Trash`" @click="deleteVersions(false)"><AppIcon name="trash" :size="11" />Delete shown version</button>
      <button type="button" class="flex items-center gap-1 text-pebble-text-dim hover:text-pebble-danger" :disabled="deleting.busy"
              title="Move every AI version of this photo to the Trash and use the original" @click="deleteVersions(true)"><AppIcon name="trash" :size="11" />Delete all AI versions</button>
    </div>
  </div>
</template>
