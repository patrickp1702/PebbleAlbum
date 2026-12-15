<script setup lang="ts">
/**
 * TracePreview — inside a chat result card: the live vectorised preview of the source
 * image (debounced ~250 ms, one request in flight, the latest settings win) with
 * collapsible "Vectorise" settings, then Open in editor / Add to Pebble.
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw, watch } from 'vue';
import { defaultTraceOptions, type TraceOptions, type TraceResult } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import CollapsibleSection from '@/components/ui/CollapsibleSection.vue';
import { useCollapseState } from '@/components/ui/useCollapseState';
import { ai, errText, slugify, svgDataUrl, targetForKind, type ChatResult } from './aiState';

const props = defineProps<{ entry: ChatResult }>();
const doc = useDocStore();
const collapse = useCollapseState('svgStudio.trace', () => false);

const src = computed(() => props.entry.source!);
const opts = reactive<TraceOptions>({ ...(props.entry.options ?? defaultTraceOptions(props.entry.kind, props.entry.style)) });
const result = shallowRef<TraceResult | null>(null);
const error = ref('');
const busy = ref(false);
const showSource = ref(false);

let timer: ReturnType<typeof setTimeout> | null = null;
let inflight = false;
let again = false;
let alive = true;

async function run(): Promise<void> {
  if (inflight) { again = true; return; }
  inflight = true; busy.value = true;
  try {
    const options = { ...toRaw(opts) };
    const r = await studio.trace({ sourceId: src.value.id, kind: props.entry.kind, options });
    if (!alive) return;
    result.value = r; error.value = '';
    props.entry.options = options;
  } catch (e) {
    if (alive) error.value = errText(e);
  } finally {
    inflight = false; busy.value = false;
    if (again && alive) { again = false; void run(); }
  }
}
function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; void run(); }, 250);
}
watch(opts, schedule, { deep: true });
onMounted(() => { void run(); });
onBeforeUnmount(() => { alive = false; if (timer) clearTimeout(timer); });

const autoThreshold = computed({
  get: () => opts.threshold < 0,
  set: (v: boolean) => { opts.threshold = v ? -1 : 140; },
});
const separate = computed({ get: () => opts.separateShapes !== false, set: (v: boolean) => { opts.separateShapes = v; } });
const holes = computed({ get: () => opts.clearHoles !== false, set: (v: boolean) => { opts.clearHoles = v; } });
const stats = computed(() => {
  const r = result.value;
  if (!r) return '';
  return `${r.paths} path${r.paths === 1 ? '' : 's'} · ${r.layers} layer${r.layers === 1 ? '' : 's'} · ${(r.bytes / 1024).toFixed(r.bytes < 10240 ? 1 : 0)} KB · ${r.ms} ms`;
});
const previewUrl = computed(() => (result.value ? svgDataUrl(result.value.svg) : ''));

const MODE = [{ value: 'line', label: 'Line' }, { value: 'color', label: 'Colours' }] as const;
const BG = [{ value: 'none', label: 'None' }, { value: 'auto', label: 'Auto' }, { value: 'ai', label: 'AI', title: 'AI background removal (slower; loads a model)' }] as const;
const RECOLOR = [{ value: 'none', label: 'Original' }, { value: 'gold', label: 'Gold', title: "Pebble's gold foil (follows the album's art colour)" }, { value: 'solid', label: 'Solid' }] as const;
const SIZES = [1024, 1536, 2048, 3072, 4096];
const FRAME_SRC = [
  { value: 'corner', label: 'Corner → frame', title: 'The image is one top-left corner: mirror it into all four corners' },
  { value: 'quarter', label: 'Mirror quarter', title: 'The image is a whole frame: mirror its top-left quarter' },
] as const;
const ASPECTS = [
  { label: '1:1', value: 1, title: 'Square' },
  { label: '3:2', value: 1.5, title: 'Landscape 3:2' },
  { label: '2:3', value: 2 / 3, title: 'Portrait 2:3' },
  { label: '4:3', value: 4 / 3, title: 'Landscape 4:3' },
  { label: '3:4', value: 3 / 4, title: 'Portrait 3:4' },
];
const isFrame = computed(() => props.entry.kind === 'frame');
const frameSource = computed<'corner' | 'quarter'>({
  get: () => opts.frameSource ?? 'quarter',
  set: (v) => {
    opts.frameSource = v;
    if (v === 'quarter' && !opts.frameWindow) { opts.frameWindow = 0.62; opts.mirrorCorners = true; }
    if (v === 'corner') opts.frameWindow = 0;
  },
});
const cornerSize = computed({ get: () => Math.round((opts.frameCornerSize ?? 0.42) * 100), set: (v: number) => { opts.frameCornerSize = v / 100; } });
const border = computed({ get: () => !!opts.frameBorder, set: (v: boolean) => { opts.frameBorder = v; } });

function resetDefaults(): void {
  Object.assign(opts, defaultTraceOptions(props.entry.kind, props.entry.style), { clearHoles: undefined });
}

function openInEditor(): void {
  const r = result.value;
  if (!r) return;
  // Undoable: the previous drawing stays one ⌘Z away (and the tab counts as unsaved work).
  doc.applyXml(r.svg, 'Open traced SVG');
  doc.fileName = `${slugify(props.entry.prompt, 'traced')}.svg`;
  doc.dirty = true;
  doc.reference = { dataUrl: r.cleanedDataUrl || src.value.dataUrl, x: 0, y: 0, width: r.width, height: r.height, visible: false, opacity: 0.5 };
  ai.lastKind = props.entry.kind;
  ai.lastPrompt = props.entry.prompt;
  doc.setStatus(`Traced SVG opened — ${stats.value}. The source image is the (hidden) reference layer.`);
}
function addToPebble(): void {
  const r = result.value;
  if (!r) return;
  ai.lastKind = props.entry.kind;
  ai.lastPrompt = props.entry.prompt;
  ai.addDialog = { open: true, svg: r.svg, target: targetForKind(props.entry.kind) };
}
</script>

<template>
  <div class="mt-2 space-y-2" data-trace-preview>
    <!-- Live vector preview on a checkerboard -->
    <div class="relative rounded-md border border-pebble-border overflow-hidden studio-checker aspect-square flex items-center justify-center">
      <img v-if="showSource" :src="src.dataUrl" alt="Source image" class="max-w-full max-h-full object-contain" />
      <img v-else-if="previewUrl" :src="previewUrl" alt="Vector preview" class="max-w-full max-h-full object-contain" data-trace-img />
      <span v-else-if="!error" class="pa-hint">Vectorising…</span>
      <div v-if="busy" class="absolute top-1.5 right-1.5 h-1 w-10 rounded-full bg-pebble-border overflow-hidden">
        <div class="h-full w-1/3 bg-pebble-accent pa-indeterminate" />
      </div>
      <button type="button" class="absolute bottom-1.5 left-1.5 pa-iconbtn !h-7 !w-7 bg-pebble-surface/80"
              :class="showSource ? '!text-pebble-accent-soft' : ''"
              :title="showSource ? 'Show the vector' : 'Show the source image'" :aria-pressed="showSource"
              @click="showSource = !showSource">
        <StudioIcon name="ai-compare" :size="15" />
      </button>
    </div>
    <div class="flex items-center justify-between gap-2 min-h-[16px]">
      <span class="text-2xs tabular-nums text-pebble-text-dim truncate" data-trace-stats>{{ stats }}</span>
      <span v-if="error" class="text-2xs text-pebble-danger truncate" :title="error">{{ error }}</span>
    </div>

    <CollapsibleSection title="Vectorise" level="group" :open="collapse.isOpen('settings')" @toggle="collapse.toggle('settings')">
      <template #aside>
        <span class="text-pebble-text-off">{{ opts.mode === 'line' ? 'line' : `${opts.colors} colours` }} · {{ opts.recolor === 'none' ? 'original' : opts.recolor }}</span>
      </template>
      <div class="space-y-2.5 pb-1">
        <AppSegmented v-model="opts.mode" :options="MODE" />
        <template v-if="opts.mode === 'line'">
          <div class="flex items-center justify-between">
            <span class="pa-label">Threshold</span>
            <label class="flex items-center gap-1.5 text-xs text-pebble-text-dim"><input v-model="autoThreshold" type="checkbox" /> Auto</label>
          </div>
          <AppSlider v-if="!autoThreshold" v-model="opts.threshold" :min="1" :max="254" :reset-to="140" />
          <label class="flex items-center gap-1.5 text-xs text-pebble-text-dim" title="Trace light-on-dark art">
            <input v-model="opts.invert" type="checkbox" /> Invert (light art on dark)
          </label>
        </template>
        <AppSlider v-else v-model="opts.colors" label="Colours" :min="2" :max="16" :reset-to="6" />
        <label class="flex items-center gap-1.5 text-xs text-pebble-text-dim" title="One path per shape (outline with its holes) instead of one big path per colour">
          <input v-model="separate" type="checkbox" data-separate-shapes /> Separate shapes
        </label>
        <AppSlider v-model="opts.smoothing" label="Smoothing" :min="0" :max="1.33" :step="0.01" :reset-to="1" />
        <AppSlider v-model="opts.simplify" label="Simplify" :min="0" :max="1" :step="0.05" :reset-to="0.2" />
        <AppSlider v-model="opts.turdSize" label="Speck size" :min="0" :max="200" unit=" px²" :reset-to="props.entry.kind === 'sketch' ? 4 : 8" />
        <div>
          <div class="pa-label mb-1">Background</div>
          <AppSegmented v-model="opts.background" :options="BG" />
          <label v-if="opts.background === 'auto'" class="mt-1.5 flex items-center gap-1.5 text-xs text-pebble-text-dim"
                 title="Also clear white areas enclosed by the art (between strings, inside rings). Turn off for art with large white fills.">
            <input v-model="holes" type="checkbox" /> Clear enclosed background
          </label>
        </div>
        <div>
          <div class="pa-label mb-1">Colour</div>
          <AppSegmented v-model="opts.recolor" :options="RECOLOR" />
          <label v-if="opts.recolor === 'solid'" class="mt-1.5 flex items-center gap-2 text-xs text-pebble-text-dim">
            <input v-model="opts.solidColor" type="color" class="h-6 w-8 rounded border border-pebble-border bg-transparent" /> {{ opts.solidColor }}
          </label>
        </div>
        <template v-if="isFrame">
          <div>
            <div class="pa-label mb-1">Frame from</div>
            <AppSegmented v-model="frameSource" :options="FRAME_SRC" />
          </div>
          <template v-if="frameSource === 'corner'">
            <div class="flex gap-1">
              <button v-for="a in ASPECTS" :key="a.label" type="button" :title="a.title" :aria-pressed="Math.abs((opts.frameAspect ?? 1.5) - a.value) < 0.01"
                      class="flex-1 h-6 rounded text-2xs border transition-colors"
                      :class="Math.abs((opts.frameAspect ?? 1.5) - a.value) < 0.01 ? 'border-pebble-accent text-pebble-accent-soft' : 'border-pebble-border text-pebble-text-dim hover:text-pebble-text'"
                      @click="opts.frameAspect = a.value">{{ a.label }}</button>
            </div>
            <AppSlider v-model="cornerSize" label="Corner size" :min="15" :max="50" unit="%" :reset-to="42" />
            <label class="flex items-center gap-1.5 text-xs text-pebble-text-dim" title="A thin line linking the four corners">
              <input v-model="border" type="checkbox" /> Border line
            </label>
          </template>
          <label v-else class="flex items-center gap-1.5 text-xs text-pebble-text-dim" title="Rebuild all four corners from the top-left quarter">
            <input v-model="opts.mirrorCorners" type="checkbox" /> Mirror corners
          </label>
          <AppSlider v-model="opts.frameWindow" label="Clear centre" :min="0" :max="0.9" :step="0.01" :reset-to="frameSource === 'corner' ? 0 : 0.62" />
        </template>
        <div class="flex items-center justify-between gap-2">
          <span class="pa-label">Trace size</span>
          <select v-model.number="opts.maxSize" class="pa-input !py-0.5 !px-1.5 !text-xs w-24">
            <option v-for="s in SIZES" :key="s" :value="s">{{ s }} px</option>
          </select>
        </div>
        <button type="button" class="text-2xs text-pebble-text-dim hover:text-pebble-text underline-offset-2 hover:underline" @click="resetDefaults">Reset to defaults</button>
      </div>
    </CollapsibleSection>

    <div class="flex gap-1.5">
      <button type="button" class="pa-btn flex-1 !bg-pebble-accent !text-pebble-on-accent !border-transparent hover:!bg-pebble-accent-hover"
              :disabled="!result" data-open-editor @click="openInEditor">
        <StudioIcon name="ai-trace" :size="15" /> Open in editor
      </button>
      <button type="button" class="pa-btn" :disabled="!result" title="Add this vector to Pebble" data-trace-add @click="addToPebble">
        <StudioIcon name="ai-pebble" :size="15" /> Add
      </button>
    </div>
  </div>
</template>

<style scoped>
.studio-checker {
  background-color: #fff;
  background-image: conic-gradient(#e7e7e7 25%, transparent 0 50%, #e7e7e7 0 75%, transparent 0);
  background-size: 16px 16px;
}
</style>
