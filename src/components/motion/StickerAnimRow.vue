<script setup lang="ts">
/**
 * StickerAnimRow.vue — a sticker's ANIMATION row (add-on; src/types/motion.types.ts):
 * preset (None, Pulse, Bounce, …) + speed, for the selected sticker(s). One undo step per
 * change (speed drags coalesce). Plays in Preview / Save video and with the editor's
 * "Play motion"; print and the still editor show the sticker at rest.
 */
import { computed } from 'vue';
import type { Decoration } from '@shared/pebble.types';
import type { StickerAnimPreset } from '@shared/motion.types';
import { useEditorStore } from '@/stores/editorStore';
import { STICKER_ANIMS } from '@/engine/motion/stickerAnim';
import AppDropdown from '@/components/ui/AppDropdown.vue';
import AppSlider from '@/components/ui/AppSlider.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { motionUi } from './motionState';
import { useMotionEdits } from './useMotionEdits';

const props = defineProps<{ decos: Decoration[] }>();
const editor = useEditorStore();
const edits = useMotionEdits();

const ids = computed(() => props.decos.map((d) => d.id));
const first = computed(() => props.decos[0]);
const preset = computed(() => first.value?.anim?.preset ?? '');
const OPTIONS = [{ value: '', label: 'None' }, ...STICKER_ANIMS.map((a) => ({ value: a.id, label: a.label }))];
function setPreset(v: string | number) {
  const p = String(v) as StickerAnimPreset | '';
  edits.setStickerAnim(editor.activePageIndex, ids.value, p ? { preset: p, speed: first.value?.anim?.speed } : null);
}
const speed = computed({
  get: () => Math.round((first.value?.anim?.speed ?? 1) * 100),
  set: (v: number) => { if (preset.value) edits.setStickerAnim(editor.activePageIndex, ids.value, { preset: preset.value as StickerAnimPreset, speed: v / 100 }, 'speed'); },
});
</script>

<template>
  <section class="space-y-1.5" data-sticker-anim>
    <div class="flex items-end gap-1.5">
      <div class="flex-1 min-w-0"><AppDropdown label="Animation" :model-value="preset" :options="OPTIONS" @update:model-value="setPreset" /></div>
      <button v-if="preset" type="button" class="pa-iconbtn !h-8 !w-8 shrink-0" :aria-pressed="motionUi.playing"
              :class="motionUi.playing ? '!bg-pebble-accent/20 !text-pebble-accent-soft' : ''"
              :title="motionUi.playing ? 'Stop the motion preview' : 'Play the motion on the page'" @click="motionUi.playing = !motionUi.playing">
        <AppIcon :name="motionUi.playing ? 'pause' : 'play'" :size="15" />
      </button>
    </div>
    <AppSlider v-if="preset" v-model="speed" label="Speed" :min="25" :max="300" unit="%" :reset-to="100" />
  </section>
</template>
