<script setup lang="ts">
/**
 * ColorPicker — swatch-set dropdown, display format select, hue bar, saturation/value
 * square, alpha bar, hex/rgb()/hsl() field, eyedropper, swatches.
 * `color` = any CSS colour (shown as hex), `alpha` 0..1. Emits `input` (hex, alpha) while
 * dragging / typing and `commit` when a gesture ends.
 */
import { computed, reactive, ref, watch } from 'vue';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import { useDocStore } from '@studio/stores/doc';
import { INPUT, docColors, formatColor, hsvToRgb, parseColor, rgbToHsv, toHex, usePersisted, type ColorFormat } from './util';

const props = withDefaults(defineProps<{ color: string; alpha?: number; showAlpha?: boolean; compact?: boolean }>(), { alpha: 1, showAlpha: true });
const emit = defineEmits<{ input: [hex: string, alpha: number]; commit: [] }>();
const doc = useDocStore();

const st = reactive({ h: 0, s: 1, v: 1, a: 1 });
const hex = computed(() => toHex(hsvToRgb(st.h, st.s, st.v)));
let changed = false;

function syncFromProps(): void {
  const c = parseColor(props.color) ?? { r: 0, g: 0, b: 0, a: 1 };
  if (toHex(c) !== hex.value) {
    const { h, s, v } = rgbToHsv(c.r, c.g, c.b);
    st.s = s; st.v = v;
    if (s > 0 && v > 0) st.h = h; // keep the hue on greys / black
  }
  st.a = props.alpha ?? 1;
}
watch(() => [props.color, props.alpha], syncFromProps, { immediate: true });

function emitInput(): void { changed = true; emit('input', hex.value, st.a); }
function finish(): void { if (changed) { changed = false; emit('commit'); } }

// Drag helpers (pointer capture on the element)
function drag(e: PointerEvent, fn: (x: number, y: number) => void): void {
  const el = e.currentTarget as HTMLElement;
  el.setPointerCapture(e.pointerId);
  const run = (ev: PointerEvent) => {
    const r = el.getBoundingClientRect();
    fn(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)));
  };
  run(e);
  const mv = (ev: PointerEvent) => run(ev);
  const up = () => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); finish(); };
  el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
}
const onSV = (e: PointerEvent) => drag(e, (x, y) => { st.s = x; st.v = 1 - y; emitInput(); });
const onHue = (e: PointerEvent) => drag(e, (x) => { st.h = x * 360; emitInput(); });
const onAlpha = (e: PointerEvent) => drag(e, (x) => { st.a = Math.round(x * 100) / 100; emitInput(); });

// Display format + text field
const fmt = usePersisted<ColorFormat>('color.format', 'hex');
const text = ref('');
const editing = ref(false);
const shown = computed(() => formatColor({ ...hsvToRgb(st.h, st.s, st.v), a: st.a }, fmt.value));
watch(shown, (v) => { if (!editing.value) text.value = v; }, { immediate: true });
function applyText(): void {
  editing.value = false;
  const c = parseColor(text.value);
  if (c) {
    const { h, s, v } = rgbToHsv(c.r, c.g, c.b);
    st.s = s; st.v = v; if (s > 0 && v > 0) st.h = h;
    if (/^(rgba|hsla|#[0-9a-f]{8})/i.test(text.value.trim()) || c.a < 1) st.a = c.a;
    emitInput(); finish();
  }
  text.value = shown.value;
}

// Swatches
const PRESETS: Record<string, { label: string; colors: string[] }> = {
  pebble: { label: 'Pebble', colors: ['#B8934F', '#8C6A32', '#C9A96E', '#E3CD94', '#F4EBD7', '#5A4A2F', '#2B2B2B', '#FAF7F0'] },
  basic: { label: 'Basic', colors: ['#000000', '#ffffff', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#00acc1', '#1e88e5', '#5e35b1', '#d81b60'] },
  pastel: { label: 'Pastel', colors: ['#ffd6d6', '#ffe5c2', '#fff6b8', '#d4f0c8', '#c8eef2', '#cfe0ff', '#e2d4f7', '#f9d2e8'] },
  grey: { label: 'Greys', colors: ['#000000', '#222222', '#444444', '#666666', '#888888', '#aaaaaa', '#cccccc', '#eeeeee', '#ffffff'] },
};
const setKey = usePersisted<string>('color.set', 'doc');
const swatches = computed<string[]>(() => {
  if (setKey.value === 'doc') { void doc.rev; return docColors(doc.root).slice(0, 40); }
  return (PRESETS[setKey.value] ?? PRESETS.pebble).colors;
});
function pick(c: string): void {
  const p = parseColor(c); if (!p) return;
  const { h, s, v } = rgbToHsv(p.r, p.g, p.b);
  st.s = s; st.v = v; if (s > 0 && v > 0) st.h = h;
  emitInput(); finish();
}

const canDrop = typeof window !== 'undefined' && 'EyeDropper' in window;
async function eyedrop(): Promise<void> {
  try {
    const ED = (window as unknown as { EyeDropper: new () => { open: () => Promise<{ sRGBHex: string }> } }).EyeDropper;
    const r = await new ED().open();
    pick(r.sRGBHex);
  } catch { /* cancelled */ }
}

const hueBg = 'linear-gradient(to right,#f00 0%,#ff0 16.66%,#0f0 33.33%,#0ff 50%,#00f 66.66%,#f0f 83.33%,#f00 100%)';
const svBg = computed(() => `linear-gradient(to top,#000,rgba(0,0,0,0)),linear-gradient(to right,#fff,hsl(${st.h},100%,50%))`);
const alphaBg = computed(() => `linear-gradient(to right,rgba(0,0,0,0),${hex.value}),repeating-conic-gradient(#bbb 0% 25%,#fff 0% 50%) 0 0/8px 8px`);
const SQ = 140;
</script>

<template>
  <div class="flex flex-col gap-1.5 select-none">
    <div class="flex items-center gap-1">
      <select v-model="setKey" :class="INPUT" class="flex-1" title="Swatch set">
        <option value="doc">Document colours</option>
        <option v-for="(p, k) in PRESETS" :key="k" :value="k">{{ p.label }}</option>
      </select>
      <select v-model="fmt" :class="INPUT" class="w-24" title="Colour format (sRGB)">
        <option value="hex">sRGB hex</option>
        <option value="rgb">rgb()</option>
        <option value="hsl">hsl()</option>
      </select>
    </div>

    <div class="flex flex-wrap gap-1 min-h-4">
      <button v-for="c in swatches" :key="c" type="button" :title="c" class="w-4 h-4 rounded-sm border border-pebble-border-strong/60 hover:scale-110 transition-transform" :style="{ background: c }" @click="pick(c)" />
      <span v-if="!swatches.length" class="text-2xs text-pebble-text-off">No colours yet</span>
    </div>

    <!-- hue -->
    <div class="relative h-3 rounded cursor-pointer touch-none" :style="{ background: hueBg }" @pointerdown="onHue">
      <div class="absolute top-1/2 w-4 h-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow text-[8px] leading-3 text-center font-semibold text-black pointer-events-none"
           :style="{ left: (st.h / 360) * 100 + '%', background: `hsl(${st.h},100%,50%)` }">H</div>
    </div>
    <!-- saturation / value -->
    <div class="relative w-full rounded cursor-crosshair touch-none" :style="{ background: svBg, height: SQ + 'px' }" @pointerdown="onSV">
      <div class="absolute w-3.5 h-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow pointer-events-none"
           :style="{ left: st.s * 100 + '%', top: (1 - st.v) * 100 + '%', background: hex, boxShadow: '0 0 0 1px rgba(0,0,0,.4)' }" />
    </div>
    <!-- alpha -->
    <div v-if="showAlpha" class="relative h-3 rounded cursor-pointer touch-none" :style="{ background: alphaBg }" @pointerdown="onAlpha">
      <div class="absolute top-1/2 w-4 h-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow text-[8px] leading-3 text-center font-semibold text-black pointer-events-none bg-white/70"
           :style="{ left: st.a * 100 + '%' }">A</div>
    </div>

    <div class="flex items-center gap-1">
      <span class="w-6 h-6 rounded border border-pebble-border shrink-0" :style="{ background: `linear-gradient(${hex},${hex}),repeating-conic-gradient(#bbb 0% 25%,#fff 0% 50%) 0 0/8px 8px`, opacity: 1 }">
        <span class="block w-full h-full rounded" :style="{ background: hex, opacity: st.a }" />
      </span>
      <input v-model="text" :class="INPUT" class="flex-1 font-mono" spellcheck="false" @focus="editing = true; ($event.target as HTMLInputElement).select()" @blur="applyText" @keydown.enter="($event.target as HTMLInputElement).blur()" />
      <button v-if="canDrop" type="button" :class="'h-6 w-6 rounded border border-pebble-border text-pebble-text-dim hover:bg-pebble-hover inline-flex items-center justify-center'" title="Pick from screen" @click="eyedrop"><StudioIcon name="pn-eyedrop" :size="14" /></button>
    </div>
  </div>
</template>
