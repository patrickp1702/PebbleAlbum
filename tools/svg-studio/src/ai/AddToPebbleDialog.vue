<script setup lang="ts">
/**
 * AddToPebbleDialog — writes the drawing (or a trace preview's SVG) into Pebble's user
 * library as a sticker, corner or frame (electron/pebble.ts), then shows the written path.
 * Opened through `ai.addDialog` (header button, File menu, trace preview).
 */
import { computed, ref, watch } from 'vue';
import type { AddToPebbleResult, PebbleTarget } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import AppModal from '@/components/ui/AppModal.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import { ai, displayName, errText, looksGold, svgDataUrl, targetForKind } from './aiState';

const doc = useDocStore();

const target = ref<PebbleTarget>('sticker');
const name = ref('');
const gold = ref(true);
const svg = ref('');
const busy = ref(false);
const error = ref('');
const done = ref<AddToPebbleResult | null>(null);

const TARGETS = [
  { value: 'sticker', label: 'Sticker', title: 'A PNG in My Stickers' },
  { value: 'corner', label: 'Corner', title: 'A corner ornament (drawn for the top-left corner; the album rotates it)' },
  { value: 'frame', label: 'Frame', title: 'A full-page frame with a transparent centre' },
] as const;

const open = computed({
  get: () => ai.addDialog.open,
  set: (v: boolean) => { ai.addDialog.open = v; },
});

watch(open, (o) => {
  if (!o) return;
  svg.value = ai.addDialog.svg ?? doc.serialize();
  target.value = ai.addDialog.target ?? targetForKind(ai.lastKind);
  const base = ai.lastPrompt || doc.fileName.replace(/\.svg$/i, '').replace(/[-_]+/g, ' ');
  name.value = displayName(base === 'Untitled' ? '' : base, target.value === 'sticker' ? 'My sticker' : target.value === 'corner' ? 'My corner' : 'My frame');
  gold.value = looksGold(svg.value);
  error.value = ''; done.value = null; busy.value = false;
});

const preview = computed(() => (svg.value ? svgDataUrl(svg.value) : ''));
const note = computed(() => {
  const r = done.value;
  if (!r) return '';
  return r.target === 'sticker'
    ? 'No restart needed: Pebble re-reads My Stickers when the Decorations panel opens — reopen it to find the sticker.'
    : `No restart needed: Pebble re-reads your corners & frames when the Decorations panel opens — reopen it; it is listed under “My corners & frames” (${r.id}).`;
});

async function add(): Promise<void> {
  if (busy.value || !svg.value) return;
  busy.value = true; error.value = '';
  try {
    done.value = await studio.addToPebble({ svg: svg.value, target: target.value, name: name.value.trim() || 'Untitled', goldArt: target.value !== 'sticker' && gold.value });
  } catch (e) {
    error.value = errText(e);
  } finally { busy.value = false; }
}
</script>

<template>
  <AppModal v-model:open="open" title="Add to Pebble" width="460px">
    <div class="space-y-3" data-add-dialog>
      <template v-if="!done">
        <AppSegmented v-model="target" :options="TARGETS" />
        <div class="flex gap-3">
          <div class="w-28 h-28 shrink-0 rounded-md border border-pebble-border studio-checker flex items-center justify-center overflow-hidden">
            <img v-if="preview" :src="preview" alt="Preview" class="max-w-full max-h-full object-contain" />
          </div>
          <div class="flex-1 min-w-0 space-y-2">
            <label class="block">
              <span class="pa-label">Name</span>
              <input v-model="name" type="text" maxlength="80" class="pa-input w-full mt-0.5" data-add-name @keydown.enter="add" />
            </label>
            <label v-if="target !== 'sticker'" class="flex items-start gap-1.5 text-xs text-pebble-text-dim">
              <input v-model="gold" type="checkbox" class="mt-0.5" data-add-gold />
              <span>Gold art (follows the album's art colour)</span>
            </label>
            <p class="pa-hint">
              <template v-if="target === 'sticker'">Saved as a transparent PNG (long side ~1200 px) in My Stickers; the SVG source is kept next to it.</template>
              <template v-else-if="target === 'corner'">Drawn for the top-left corner; the album rotates it for the other corners. The box is trimmed to the art.</template>
              <template v-else>A full-page frame; keep the centre transparent.</template>
            </p>
          </div>
        </div>
        <p v-if="error" class="text-xs text-pebble-danger" data-add-error>{{ error }}</p>
      </template>
      <template v-else>
        <div class="flex items-start gap-2">
          <StudioIcon name="check" :size="18" class="text-pebble-success mt-0.5" />
          <div class="min-w-0 space-y-1">
            <p class="text-sm text-pebble-text">Added to Pebble as {{ done.target }}.</p>
            <p class="text-2xs font-mono text-pebble-text-dim break-all" data-add-path>{{ done.path }}</p>
            <p class="pa-hint">{{ note }}</p>
          </div>
        </div>
      </template>
    </div>
    <template #footer>
      <template v-if="!done">
        <button type="button" class="pa-btn" @click="open = false">Cancel</button>
        <button type="button" class="pa-btn !bg-pebble-accent !text-pebble-on-accent !border-transparent hover:!bg-pebble-accent-hover"
                :disabled="busy || !svg" data-add-confirm @click="add">
          <StudioIcon name="ai-pebble" :size="15" /> {{ busy ? 'Adding…' : 'Add' }}
        </button>
      </template>
      <template v-else>
        <button type="button" class="pa-btn" @click="studio.revealPath(done.path)"><StudioIcon name="ai-reveal" :size="15" /> Reveal</button>
        <button type="button" class="pa-btn !bg-pebble-accent !text-pebble-on-accent !border-transparent" @click="open = false">Done</button>
      </template>
    </template>
  </AppModal>
</template>

<style scoped>
.studio-checker {
  background-color: #fff;
  background-image: conic-gradient(#e7e7e7 25%, transparent 0 50%, #e7e7e7 0 75%, transparent 0);
  background-size: 12px 12px;
}
</style>
