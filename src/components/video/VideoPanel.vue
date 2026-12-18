<script setup lang="ts">
/**
 * VideoPanel.vue — the right panel of a VIDEO PAGE (add-on; contract
 * src/types/video.types.ts), shown instead of the photo tabs. Compact on purpose:
 * the video (add / replace / remove, size + the length it plays, "Convert to MP4" when
 * the codec can't play here) and the page's texts. Cutting and the video's own sound
 * are in the Video tab below the canvas (VideoTimeline.vue); music for the album is in
 * the Audio tab (AudioTimeline.vue).
 */
import { computed, ref, watch } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppButton from '@/components/ui/AppButton.vue';
import CollapsibleSection from '@/components/ui/CollapsibleSection.vue';
import { useCollapseState } from '@/components/ui/useCollapseState';
import { useVideoPageActions } from './useVideoPageActions';
import { playability, playKey } from './videoState';
import { fmtTime, videoOutputLength } from '@/engine/videoPages';

const project = useProjectStore();
const editor = useEditorStore();
const actions = useVideoPageActions();
const sections = useCollapseState('videoPanelSections');

const index = computed(() => editor.activePageIndex);
const page = computed(() => project.pages[index.value]);
const video = computed(() => page.value?.video);
const locked = computed(() => !!page.value?.locked);
const fileName = computed(() => video.value?.file.split('/').pop() ?? '');
const needsConvert = computed(() => !!video.value && playability[playKey(project.meta?.sourceFolder, video.value.file)] === 'error');

// Poster (data URL) for the little preview at the top.
const poster = ref('');
watch(() => [project.meta?.sourceFolder, video.value?.poster] as const, async ([folder, p]) => {
  poster.value = '';
  if (!folder || !p) return;
  try { poster.value = await window.pebble.readVideoPoster(folder, p); } catch { /* missing */ }
}, { immediate: true });

/** What the page plays (its cuts; read-only here — cut it in the Video tab). */
const plays = computed(() => videoOutputLength(video.value));
const isCut = computed(() => !!video.value && Math.abs(plays.value - video.value.durationSec) > 0.01);

// Texts (same text blocks as photo pages; white by default on the black page).
const texts = computed(() => page.value?.textBlocks ?? []);
function addText() { actions.addText(index.value); }
function removeText(id: string) {
  const pg = page.value;
  if (!pg || pg.locked) return;
  pg.textBlocks = pg.textBlocks.filter((t) => t.id !== id);
  if (editor.selectedObjectId === id) editor.selectObject(null);
  project.markDirty();
  editor.requestRender();
}
</script>

<template>
  <div v-if="page" class="flex flex-col h-full" data-video-panel>
    <div class="px-3 h-12 flex flex-col justify-center border-b border-pebble-border shrink-0">
      <div class="text-sm font-semibold truncate flex items-center gap-1.5"><AppIcon name="film" :size="14" class="text-pebble-text-dim" />Page {{ index + 1 }} · Video</div>
      <div class="text-2xs text-pebble-text-dim tabular-nums" data-video-length>{{ video ? `On screen ${fmtTime(plays, true)}${isCut ? ` (cut from ${fmtTime(video.durationSec, true)})` : ''}${video.volume === 0 ? ' · muted' : ''}` : 'No video yet' }}</div>
    </div>

    <div class="flex-1 overflow-auto p-3 space-y-4 text-sm">
      <!-- The video -->
      <section v-if="!video" class="rounded-lg border border-dashed border-pebble-border-strong p-4 flex flex-col items-center gap-2 text-center">
        <AppIcon name="film" :size="26" class="text-pebble-text-dim" />
        <AppButton size="md" icon="plus" :disabled="!!actions.busy.value || locked" data-video-add @click="actions.chooseVideo(index)">
          {{ actions.busy.value === 'pick' ? 'Adding…' : 'Add a video' }}
        </AppButton>
        <p class="pa-hint">From any folder. It fits the page (full width or height) on a colour you choose — or fills it.</p>
      </section>
      <section v-else class="space-y-2">
        <div class="relative rounded-md overflow-hidden bg-black aspect-video flex items-center justify-center">
          <img v-if="poster" :src="poster" class="max-w-full max-h-full object-contain" alt="" />
          <span class="absolute right-1 bottom-1 px-1 rounded bg-black/70 text-white text-2xs tabular-nums">{{ fmtTime(plays) }}</span>
        </div>
        <div class="flex items-center gap-1">
          <div class="min-w-0 flex-1">
            <div class="text-xs truncate" :title="video.file">{{ fileName }}</div>
            <div class="text-2xs text-pebble-text-dim tabular-nums" data-video-info>{{ video.width }}×{{ video.height }} · {{ fmtTime(video.durationSec, true) }}{{ video.hasAudio ? '' : ' · no sound' }}</div>
          </div>
          <AppIconButton size="sm" icon="upload" label="Replace video" :disabled="!!actions.busy.value || locked" @click="actions.chooseVideo(index)" />
          <AppIconButton size="sm" icon="trash" label="Remove video from this page" :disabled="!!actions.busy.value || locked" @click="actions.removeVideo(index)" />
        </div>
        <div v-if="needsConvert || actions.busy.value === 'convert'" class="rounded-md bg-pebble-warning/10 border border-pebble-warning/40 p-2 space-y-1.5" data-video-convert>
          <p class="text-2xs text-pebble-text">This video’s format can’t play here. Convert it to MP4 (H.264) — the original stays.</p>
          <AppButton size="sm" variant="secondary" icon="repeat" :disabled="!!actions.busy.value || locked" @click="actions.convertToMp4(index)">
            {{ actions.busy.value === 'convert' ? `Converting… ${actions.convertPct.value}%` : 'Convert to MP4' }}
          </AppButton>
        </div>
      </section>

      <div v-if="video" class="pa-hint flex items-start gap-1.5"><AppIcon name="scissors" :size="13" class="mt-0.5 shrink-0" /><span>Trim, split, duplicate parts, their speed, sound, filter, stabilizing, transitions and the page look (fit, rotate, colour) are in the <b class="font-medium">Video</b> tab below. Music for the album: the <b class="font-medium">Audio</b> tab.</span></div>

      <!-- Texts -->
      <CollapsibleSection title="Text" :count="texts.length" :open="sections.isOpen('text')" @toggle="sections.toggle('text')">
        <div class="space-y-0.5">
          <div v-for="t in texts" :key="t.id"
               class="flex items-center gap-1 h-8 pl-2 pr-1 rounded-md border-l-2 cursor-pointer transition-colors"
               :class="editor.selectedObjectId === t.id ? 'bg-pebble-accent/15 border-pebble-accent' : 'border-transparent hover:bg-pebble-hover'"
               @click="editor.requestSelect(t.id, true)">
            <span class="flex-1 truncate text-xs" :style="{ fontFamily: t.style.fontFamily }">{{ t.content || 'Empty text' }}</span>
            <button type="button" class="pa-iconbtn !h-7 !w-7 hover:!text-pebble-danger" title="Remove text" aria-label="Remove text" :disabled="locked" @click.stop="removeText(t.id)"><AppIcon name="trash" :size="14" /></button>
          </div>
        </div>
        <button type="button" class="pa-btn !h-7 !px-2 mt-1" :disabled="locked" data-video-addtext @click="addText"><AppIcon name="type" :size="14" />Add text</button>
      </CollapsibleSection>

      <div class="pt-2 border-t border-pebble-border">
        <button type="button" class="pa-btn !h-7 !px-2 text-pebble-text-dim" :disabled="locked" title="Make this an empty photo page again (texts stay; the video file stays in the album folder)" @click="actions.convertToPhoto(index)">
          <AppIcon name="image" :size="14" />Convert to photo page
        </button>
      </div>
    </div>
  </div>
</template>
