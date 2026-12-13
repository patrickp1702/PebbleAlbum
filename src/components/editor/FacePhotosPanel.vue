<script setup lang="ts">
/**
 * FacePhotosPanel.vue — the photo editor's "Faces" tab: photos kept only to take faces
 * from (see composables/facePhotos.ts). Add any photos of the people; then select the
 * main photo (or a face) → Blend → Faces.
 */
import { reactive, ref } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useAppStore } from '@/stores/appStore';
import { facePhotos, pickFacePhotos, removeFacePhoto } from '@/composables/facePhotos';
import AppIcon from '@/components/ui/AppIcon.vue';

const project = useProjectStore();
const app = useAppStore();
const adding = ref(false);
const thumbs = reactive<Record<string, string>>({});
function thumbOf(rel: string): string {
  const t = project.images.find((r) => r.relativePath === rel)?.thumbnailPath;
  if (t && thumbs[t] === undefined) { thumbs[t] = ''; window.pebble.readImageBase64(t).then((d) => { thumbs[t] = d; }).catch(() => {}); }
  return t ? thumbs[t] : '';
}
async function add() {
  if (adding.value) return;
  adding.value = true;
  try { await pickFacePhotos(); } catch (e) { app.toast(String((e as Error).message || e), 'error', 5000); }
  finally { adding.value = false; }
}
</script>

<template>
  <div class="p-3 space-y-3" data-face-photos>
    <div class="flex items-center justify-between">
      <div class="pa-section">Face photos <span class="font-normal text-pebble-text-off">{{ facePhotos.length }}</span></div>
      <button type="button" class="pa-btn !h-7 !px-2" :disabled="adding" title="Add photos of the people — only their faces are used" @click="add">
        <AppIcon name="plus" :size="14" />{{ adding ? 'Adding…' : 'Add' }}
      </button>
    </div>
    <div v-if="facePhotos.length" class="grid gap-1.5" style="grid-template-columns: repeat(auto-fill, minmax(72px, 1fr))">
      <div v-for="rel in facePhotos" :key="rel" class="group relative aspect-square rounded-md overflow-hidden border border-pebble-border bg-pebble-bg" :title="rel.split('/').pop()">
        <img v-if="thumbOf(rel)" :src="thumbOf(rel)" class="w-full h-full object-cover pointer-events-none" />
        <span v-else class="absolute inset-0 p-1 text-[9px] leading-3 break-all text-pebble-text-dim">{{ rel.split('/').pop() }}</span>
        <button type="button" class="absolute top-0.5 right-0.5 w-5 h-5 rounded bg-black/60 text-white grid place-items-center opacity-0 group-hover:opacity-100 focus:opacity-100"
                title="Remove from face photos" @click="removeFacePhoto(rel)"><AppIcon name="x" :size="12" /></button>
      </div>
    </div>
    <p class="pa-hint">{{ facePhotos.length ? 'Select the main photo → Blend → Faces.' : 'Add photos to take faces from — e.g. one where someone looks at the camera.' }}</p>
  </div>
</template>
