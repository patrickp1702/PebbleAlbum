<script setup lang="ts">
/**
 * EnhanceCompare.vue — the AI Enhance studio's compare window (in-app, floating).
 *
 * Original photo next to one of its AI versions (or an Image Editor output), with
 * synchronised zoom/pan (wheel = zoom at the cursor, drag = pan, double-click =
 * fit) and two views: Side by side, or Slider (drag the divider over one picture).
 * The strip lists every version of the photo (ai-generated + ai-edited); the
 * photo's OWN prompt is edited here (blank = the studio's shared prompt).
 *
 * Window chrome: drag the title bar to move, Maximize/Restore, Minimize (the
 * studio keeps a chip at the bottom to bring it back — state is kept), Close.
 * Actions are emitted; the studio owns files, generation and navigation.
 */
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import type { ImageRecord } from '@shared/pebble.types';
import type { EnhanceResultFile } from '@shared/ipc.types';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import SavedPrompts from '@/components/enhance/SavedPrompts.vue';

const props = defineProps<{
  photo: ImageRecord;
  versions: EnhanceResultFile[];
  /** The photo's own prompt ('' = uses the shared one). */
  prompt: string;
  sharedPrompt: string;
  /** Generation in progress for this photo (status line) or null. */
  busy: string | null;
  /** A run is going on (Regenerate disabled). */
  jobRunning: boolean;
  /** Version to show first (relativePath). */
  initial?: string | null;
}>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'minimize'): void;
  (e: 'set-prompt', text: string): void;
  (e: 'regenerate', variations: number): void;
  (e: 'trash', v: EnhanceResultFile): void;
  (e: 'open-editor', v: EnhanceResultFile | null): void;
  (e: 'reveal', path: string): void;
}>();

// ── Selection + image data ──────────────────────────────────────────────────
const selected = ref<string | null>(null);
const current = computed(() => props.versions.find((v) => v.relativePath === selected.value) ?? null);
watch(() => props.versions.map((v) => v.relativePath).join('|'), () => {
  if (selected.value && props.versions.some((v) => v.relativePath === selected.value)) return;
  const want = props.initial && props.versions.find((v) => v.relativePath === props.initial);
  // Default: the newest AI version (or the newest edit).
  selected.value = (want || [...props.versions].sort((a, b) => b.mtimeMs - a.mtimeMs)[0])?.relativePath ?? null;
}, { immediate: true });

const full = reactive<Record<string, string>>({});
const thumbs = reactive<Record<string, string>>({});
async function loadFull(abs: string) {
  if (full[abs] !== undefined) return;
  full[abs] = '';
  try { full[abs] = await window.pebble.readImageBase64(abs); } catch (e) { console.warn('[compare] full', abs, e); }
}
async function loadThumb(abs: string) {
  if (thumbs[abs] !== undefined) return;
  thumbs[abs] = '';
  try { thumbs[abs] = await window.pebble.readImageBase64(await window.pebble.generateThumbnail(abs, 160)); } catch (e) { console.warn('[compare] thumb', abs, e); }
}
const origAbs = computed(() => props.photo.absolutePath);
watch(origAbs, (a) => { if (a) void loadFull(a); }, { immediate: true });
watch(() => current.value?.absolutePath, (a) => { if (a) void loadFull(a); }, { immediate: true });
watch(() => props.versions.map((v) => `${v.absolutePath}@${v.mtimeMs}`).join('|'), () => {
  for (const v of props.versions) void loadThumb(v.absolutePath);
  if (props.photo.absolutePath) void loadThumb(props.photo.absolutePath);
}, { immediate: true });

// ── View: side by side / slider, shared zoom + pan ─────────────────────────
const view = ref<'side' | 'slider'>('side');
const viewOptions = [
  { value: 'side' as const, label: 'Side by side', icon: 'compare' as const },
  { value: 'slider' as const, label: 'Slider', icon: 'sliders' as const },
];
const zoom = ref(1);
const pan = ref({ x: 0, y: 0 });
const split = ref(50); // slider position, % of the pane width
function fit() { zoom.value = 1; pan.value = { x: 0, y: 0 }; }
watch(selected, () => { /* keep zoom/pan so the same spot can be compared across versions */ });
const imgStyle = computed(() => ({ transform: `translate(${pan.value.x}px, ${pan.value.y}px) scale(${zoom.value})` }));
function onWheel(e: WheelEvent) {
  const el = e.currentTarget as HTMLElement;
  const r = el.getBoundingClientRect();
  const cx = e.clientX - r.left - r.width / 2; const cy = e.clientY - r.top - r.height / 2;
  const z0 = zoom.value;
  const z1 = Math.min(12, Math.max(1, z0 * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
  if (z1 === z0) return;
  // Keep the point under the cursor fixed.
  pan.value = { x: cx - ((cx - pan.value.x) * z1) / z0, y: cy - ((cy - pan.value.y) * z1) / z0 };
  if (z1 === 1) pan.value = { x: 0, y: 0 };
  zoom.value = z1;
}
let drag: { x: number; y: number; px: number; py: number; mode: 'pan' | 'split'; w: number; left: number } | null = null;
function onDown(e: PointerEvent, mode: 'pan' | 'split' = 'pan') {
  const el = (e.currentTarget as HTMLElement);
  const r = (mode === 'split' ? el.parentElement! : el).getBoundingClientRect();
  drag = { x: e.clientX, y: e.clientY, px: pan.value.x, py: pan.value.y, mode, w: r.width, left: r.left };
  el.setPointerCapture(e.pointerId);
  e.preventDefault();
}
function onMove(e: PointerEvent) {
  if (!drag) return;
  if (drag.mode === 'split') { split.value = Math.min(100, Math.max(0, ((e.clientX - drag.left) / drag.w) * 100)); return; }
  if (zoom.value <= 1) return;
  pan.value = { x: drag.px + e.clientX - drag.x, y: drag.py + e.clientY - drag.y };
}
function onUp() { drag = null; }

// ── Window chrome: move, maximize, minimize ────────────────────────────────
const maximized = ref(false);
const pos = ref({ x: 0, y: 0 }); // offset from the centred default
let wdrag: { x: number; y: number; ox: number; oy: number } | null = null;
function onTitleDown(e: PointerEvent) {
  if (maximized.value || (e.target as HTMLElement).closest('button, select, input, textarea')) return;
  wdrag = { x: e.clientX, y: e.clientY, ox: pos.value.x, oy: pos.value.y };
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}
function onTitleMove(e: PointerEvent) { if (wdrag) pos.value = { x: wdrag.ox + e.clientX - wdrag.x, y: wdrag.oy + e.clientY - wdrag.y }; }
function onTitleUp() { wdrag = null; }
const winStyle = computed(() => (maximized.value
  ? { inset: '8px' }
  : { width: 'min(1280px, 92vw)', height: 'min(860px, 88vh)', left: '50%', top: '50%', transform: `translate(calc(-50% + ${pos.value.x}px), calc(-50% + ${pos.value.y}px))` }));

// ── Prompt + actions ────────────────────────────────────────────────────────
const promptOpen = ref(false);
const promptDraft = ref(props.prompt);
watch(() => props.prompt, (p) => { if (!promptOpen.value) promptDraft.value = p; });
function commitPrompt() { if (promptDraft.value.trim() !== props.prompt.trim()) emit('set-prompt', promptDraft.value.trim()); }
/** A saved prompt picked (or its Undo): it becomes this photo's own prompt at once. */
function usePrompt(t: string) { promptDraft.value = t; commitPrompt(); }
const variations = ref(1);
const labelOf = (v: EnhanceResultFile) => `${v.merged?.length ? 'Merged ' : ''}${v.kind === 'ai' ? 'AI' : 'Edit'} ${String(v.n).padStart(2, '0')}`;
const aiCount = computed(() => props.versions.filter((v) => v.kind === 'ai').length);
const editCount = computed(() => props.versions.filter((v) => v.kind === 'edit').length);
const fromLabel = computed(() => {
  const f = current.value?.from;
  if (!f) return '';
  const v = props.versions.find((x) => x.relativePath === f);
  return v ? ` · from ${labelOf(v)}` : '';
});

function onKey(e: KeyboardEvent) {
  const t = e.target as HTMLElement;
  if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
  if (e.key === 'Escape') { e.stopPropagation(); emit('close'); return; }
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const i = props.versions.findIndex((v) => v.relativePath === selected.value);
    const j = Math.min(props.versions.length - 1, Math.max(0, i + (e.key === 'ArrowRight' ? 1 : -1)));
    if (props.versions[j]) selected.value = props.versions[j].relativePath;
  }
}
onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <!-- Floating (no backdrop): the studio behind stays usable — click another photo to switch. -->
  <div class="fixed inset-0 z-40 pointer-events-none">
    <div class="pointer-events-auto absolute flex flex-col rounded-xl border border-pebble-border-strong bg-pebble-surface shadow-[0_20px_80px_rgba(0,0,0,0.55)] overflow-hidden" :style="winStyle">
      <!-- Title bar -->
      <div class="h-10 shrink-0 flex items-center gap-2 pl-3 pr-1.5 border-b border-pebble-border bg-pebble-surface-2 select-none"
           :class="maximized ? '' : 'cursor-move'" @pointerdown="onTitleDown" @pointermove="onTitleMove" @pointerup="onTitleUp" @dblclick="maximized = !maximized">
        <AppIcon name="compare" :size="15" class="text-pebble-text-dim" />
        <span class="font-medium text-sm truncate max-w-[18rem]" :title="photo.relativePath">{{ photo.filename }}</span>
        <span class="text-2xs text-pebble-text-dim">{{ aiCount }} AI · {{ editCount }} edited</span>
        <span v-if="busy" class="flex items-center gap-1 text-2xs text-pebble-accent-soft truncate"><AppIcon name="rotate-cw" :size="11" class="animate-spin" />{{ busy }}</span>
        <div class="flex-1" />
        <div class="w-52"><AppSegmented v-model="view" :options="viewOptions" /></div>
        <div class="w-px h-5 bg-pebble-border mx-1" />
        <AppIconButton icon="zoom-out" size="sm" label="Zoom out" :disabled="zoom <= 1" @click="zoom = Math.max(1, zoom / 1.4); if (zoom === 1) pan = { x: 0, y: 0 }" />
        <span class="w-10 text-center text-2xs tabular-nums text-pebble-text-dim">{{ Math.round(zoom * 100) }}%</span>
        <AppIconButton icon="zoom-in" size="sm" label="Zoom in (or scroll over a picture)" @click="zoom = Math.min(12, zoom * 1.4)" />
        <AppIconButton icon="maximize" size="sm" label="Fit (double-click a picture)" @click="fit" />
        <div class="w-px h-5 bg-pebble-border mx-1" />
        <AppIconButton icon="minus" size="sm" label="Minimize — keep it at the bottom of the studio" @click="emit('minimize')" />
        <AppIconButton :icon="maximized ? 'layers' : 'frame'" size="sm" :label="maximized ? 'Restore size' : 'Maximize'" @click="maximized = !maximized" />
        <AppIconButton icon="x" size="sm" label="Close (Esc)" @click="emit('close')" />
      </div>

      <!-- Pictures -->
      <div class="flex-1 min-h-0 flex gap-px bg-pebble-border">
        <template v-if="view === 'side'">
          <div v-for="pane in (['orig', 'ver'] as const)" :key="pane" class="relative flex-1 min-w-0 overflow-hidden bg-pebble-bg"
               :class="zoom > 1 ? 'cursor-grab active:cursor-grabbing' : ''"
               @wheel.prevent="onWheel" @pointerdown="onDown($event)" @pointermove="onMove" @pointerup="onUp" @dblclick="fit">
            <img v-if="pane === 'orig' ? full[origAbs] : current && full[current.absolutePath]"
                 :src="pane === 'orig' ? full[origAbs] : full[current!.absolutePath]"
                 class="absolute inset-0 w-full h-full object-contain pointer-events-none origin-center" :style="imgStyle" draggable="false" alt="" />
            <div v-else class="absolute inset-0 grid place-items-center text-xs text-pebble-text-off">
              {{ pane === 'ver' && !current ? 'No AI version yet — Generate or Regenerate below.' : 'Loading…' }}
            </div>
            <span class="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/60 text-2xs font-medium text-white">
              {{ pane === 'orig' ? 'Original' : current ? labelOf(current) + fromLabel : 'AI version' }}
            </span>
          </div>
        </template>
        <div v-else class="relative flex-1 min-w-0 overflow-hidden bg-pebble-bg" :class="zoom > 1 ? 'cursor-grab active:cursor-grabbing' : ''"
             @wheel.prevent="onWheel" @pointerdown="onDown($event)" @pointermove="onMove" @pointerup="onUp" @dblclick="fit">
          <img v-if="current && full[current.absolutePath]" :src="full[current.absolutePath]" class="absolute inset-0 w-full h-full object-contain pointer-events-none origin-center" :style="imgStyle" draggable="false" alt="" />
          <div class="absolute inset-0 pointer-events-none" :style="{ clipPath: `inset(0 ${100 - split}% 0 0)` }">
            <img v-if="full[origAbs]" :src="full[origAbs]" class="absolute inset-0 w-full h-full object-contain origin-center" :style="imgStyle" draggable="false" alt="" />
          </div>
          <div class="absolute top-0 bottom-0 w-6 -ml-3 cursor-ew-resize flex justify-center" :style="{ left: split + '%' }"
               @pointerdown.stop="onDown($event, 'split')" @pointermove="onMove" @pointerup="onUp">
            <div class="w-0.5 h-full bg-white/90 shadow" />
            <div class="absolute top-1/2 -translate-y-1/2 h-8 w-8 rounded-full bg-white text-black grid place-items-center shadow"><AppIcon name="compare" :size="14" /></div>
          </div>
          <span class="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/60 text-2xs font-medium text-white">Original</span>
          <span class="absolute top-2 right-2 px-2 py-0.5 rounded bg-black/60 text-2xs font-medium text-white">{{ current ? labelOf(current) + fromLabel : 'AI version' }}</span>
        </div>
      </div>

      <!-- Versions strip + actions -->
      <div class="shrink-0 border-t border-pebble-border bg-pebble-surface">
        <div class="flex items-center gap-2 px-3 pt-2 overflow-x-auto">
          <button v-for="v in versions" :key="v.relativePath" type="button"
                  class="relative shrink-0 h-16 w-16 rounded-md overflow-hidden border-2 bg-pebble-hover"
                  :class="v.relativePath === selected ? 'border-pebble-accent' : 'border-transparent hover:border-pebble-border-strong'"
                  :title="`${labelOf(v)} — ${v.file}${v.prompt ? `\n${v.prompt}` : ''}`" @click="selected = v.relativePath">
            <img v-if="thumbs[v.absolutePath]" :src="thumbs[v.absolutePath]" class="w-full h-full object-cover" alt="" draggable="false" />
            <span class="absolute bottom-0 inset-x-0 text-[10px] leading-4 text-center text-white" :class="v.kind === 'ai' ? 'bg-black/60' : 'bg-pebble-success/80'">{{ labelOf(v) }}</span>
          </button>
          <span v-if="!versions.length" class="pa-hint py-5">No versions yet.</span>
        </div>
        <div class="flex items-center gap-1.5 px-3 py-2">
          <AppButton size="sm" icon="brush" :disabled="!current" title="Open Blend Studio in its own window: this version locked as the background, the original on top — face restore (one or several people), blend, erase…" @click="emit('open-editor', current)">Blend Studio</AppButton>
          <AppButton size="sm" variant="ghost" icon="image" title="Edit the original alone in the Image Editor" @click="emit('open-editor', null)">Edit original</AppButton>
          <div class="w-px h-5 bg-pebble-border mx-1" />
          <AppButton size="sm" variant="secondary" icon="sparkles" :disabled="jobRunning" :title="jobRunning ? 'A generation run is in progress' : 'Generate more versions of this photo with its prompt'" @click="emit('regenerate', variations)">Regenerate</AppButton>
          <select v-model.number="variations" class="pa-input !h-7 !py-0 w-14 text-xs" title="How many versions">
            <option v-for="n in 4" :key="n" :value="n">×{{ n }}</option>
          </select>
          <button type="button" class="pa-btn !h-7" :class="promptOpen ? '!bg-pebble-accent/20' : ''" title="This photo's own prompt" @click="promptOpen = !promptOpen">
            <AppIcon name="pencil" :size="13" />Prompt<span v-if="prompt" class="h-1.5 w-1.5 rounded-full bg-pebble-accent" />
          </button>
          <div class="flex-1" />
          <AppIconButton icon="folder" size="sm" label="Show in folder" :disabled="!current" @click="current && emit('reveal', current.absolutePath)" />
          <AppIconButton icon="trash" size="sm" label="Move this version to the Trash" :disabled="!current" @click="current && emit('trash', current)" />
        </div>
        <div v-if="promptOpen" class="px-3 pb-3 space-y-1">
          <textarea v-model="promptDraft" data-compare-prompt class="pa-input w-full min-h-[64px] resize-y text-xs" :placeholder="sharedPrompt ? `Shared prompt: ${sharedPrompt}` : 'Describe what this photo should become'"
                    @blur="commitPrompt" />
          <div class="flex items-center gap-2">
            <SavedPrompts :text="promptDraft" where="enhance-photo" align="left" placement="top" @pick="usePrompt" />
            <span class="pa-hint flex-1">{{ promptDraft.trim() ? 'This photo uses its own prompt.' : 'Empty = the shared prompt from the side panel.' }}</span>
            <button v-if="current?.prompt" type="button" class="text-2xs text-pebble-accent-soft hover:underline" @click="promptDraft = current!.prompt!; commitPrompt()">Use {{ labelOf(current!) }}'s prompt</button>
            <button v-if="promptDraft" type="button" class="text-2xs text-pebble-text-dim hover:text-pebble-text" @click="promptDraft = ''; commitPrompt()">Clear</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
