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
import { useRouter } from 'vue-router';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAppStore } from '@/stores/appStore';
import { loadImageDataUrl } from '@/engine/imageLoader';
import { sortVersions, preferredVersion, versionLabel, autoFor } from '@/engine/aiVersions';
import type { PageImage } from '@shared/pebble.types';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';

const props = defineProps<{ image: PageImage }>();
const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();
const app = useAppStore();
const router = useRouter();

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
function openInEnhance() {
  void router.push({ path: '/enhance', query: { from: 'editor', photo: props.image.filename, show: props.image.version ?? '' } });
}
</script>

<template>
  <div v-if="versions.length" class="px-3 py-2 border-b border-pebble-border shrink-0 space-y-1.5">
    <div class="flex items-center gap-1.5">
      <AppIcon name="sparkles" :size="13" class="text-pebble-accent-soft" />
      <span class="pa-section whitespace-nowrap">AI versions</span>
      <span class="min-w-0 text-2xs text-pebble-text-dim truncate" :title="auto ? 'Shows the newest edit, else the newest AI version, and follows new ones' : 'Your pick — new versions won\'t replace it'">
        · {{ current ? versionLabel(current) : 'Original' }}{{ auto ? ' (newest)' : '' }}
      </span>
      <button type="button" class="pa-btn !h-6 !px-2 ml-auto text-2xs"
              :title="image.version ? 'Show the original photo here (undoable)' : 'Show the AI version again (undoable)'" @click="toggle">
        <AppIcon name="rotate-cw" :size="11" />{{ image.version ? 'Original' : 'AI' }}
      </button>
      <AppIconButton icon="brush" size="sm" label="Blend Studio — put the original faces onto this AI version (own window)" @click="openBlend" />
      <AppIconButton icon="sparkles" size="sm" label="Compare and edit the versions in AI Enhance" @click="openInEnhance" />
    </div>
    <div class="flex gap-1 overflow-x-auto pb-0.5">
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
  </div>
</template>
