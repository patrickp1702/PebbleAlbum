<script setup lang="ts">
/**
 * Number input with a drag-to-scrub label, arrow keys (Shift = ×10, Alt = ×0.1) and
 * mixed-value support (`null`). Events: `update:modelValue` (live: scrub, arrows, typed value)
 * then `commit` once the gesture finishes (release, Enter/blur, arrow key).
 */
import { computed, ref, watch } from 'vue';
import { INPUT } from './util';

const props = withDefaults(defineProps<{
  modelValue: number | null; label?: string; step?: number; min?: number; max?: number;
  precision?: number; unit?: string; disabled?: boolean; scrub?: number; wide?: boolean;
}>(), { step: 1, precision: 2 });
const emit = defineEmits<{ 'update:modelValue': [number]; commit: [] }>();

const text = ref('');
const focused = ref(false);
const fmt = (v: number | null) => (v === null || !Number.isFinite(v) ? '' : String(Math.round(v * 10 ** props.precision) / 10 ** props.precision));
watch(() => props.modelValue, (v) => { if (!focused.value) text.value = fmt(v); }, { immediate: true });

const clampV = (v: number) => Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, v));
function applyText(): void {
  const v = parseFloat(text.value.replace(',', '.'));
  if (Number.isFinite(v)) { emit('update:modelValue', clampV(v)); emit('commit'); }
  text.value = fmt(props.modelValue === null ? v : clampV(v));
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Enter') { applyText(); (e.target as HTMLInputElement).blur(); return; }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    const m = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
    const base = parseFloat(text.value);
    const cur = Number.isFinite(base) ? base : (props.modelValue ?? 0);
    const v = clampV(cur + (e.key === 'ArrowUp' ? 1 : -1) * props.step * m);
    text.value = fmt(v);
    emit('update:modelValue', v); emit('commit');
  }
}
// Scrubbing the label
let startX = 0; let startV = 0; let moved = false;
function down(e: PointerEvent): void {
  if (props.disabled) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  startX = e.clientX; startV = props.modelValue ?? parseFloat(text.value) ?? 0; moved = false;
}
function move(e: PointerEvent): void {
  if (!(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) return;
  const dx = e.clientX - startX;
  if (!moved && Math.abs(dx) < 2) return;
  moved = true;
  const m = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
  const v = clampV(startV + dx * (props.scrub ?? props.step) * m);
  text.value = fmt(v);
  emit('update:modelValue', v);
}
function up(e: PointerEvent): void {
  const el = e.currentTarget as HTMLElement;
  if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
  if (moved) emit('commit');
  moved = false;
}
const ph = computed(() => (props.modelValue === null ? '—' : ''));
</script>

<template>
  <label class="flex items-center gap-1 min-w-0" :class="wide ? 'flex-1' : ''">
    <span v-if="label" class="text-2xs text-pebble-text-dim select-none cursor-ew-resize w-3.5 text-center shrink-0 hover:text-pebble-text"
          :class="label.length > 2 ? 'w-auto px-0.5' : ''"
          @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up">{{ label }}</span>
    <input v-model="text" type="text" inputmode="decimal" :disabled="disabled" :placeholder="ph" :class="INPUT" class="w-full text-right tabular-nums"
           @focus="focused = true; ($event.target as HTMLInputElement).select()"
           @blur="focused = false; applyText()" @keydown="onKey" />
    <span v-if="unit" class="text-2xs text-pebble-text-off shrink-0">{{ unit }}</span>
  </label>
</template>
