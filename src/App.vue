<script setup lang="ts">
/**
 * App.vue — Root shell. Hosts the router view and global overlays (toasts).
 */
import { onMounted, onBeforeUnmount } from 'vue';
import { useAppStore } from '@/stores/appStore';
import { useProjectStore } from '@/stores/projectStore';
import AppToast from '@/components/ui/AppToast.vue';

const app = useAppStore();
const project = useProjectStore();
let offBlend: (() => void) | null = null;
onMounted(() => {
  document.documentElement.classList.toggle('light', app.preferences.uiTheme === 'light');
  // A Blend Studio window saved a result for the open album's folder → pick it up
  // (the photo shows its newest edit unless a version was pinned in its version bar).
  offBlend = window.pebble.onBlendSaved?.((info) => {
    if (project.meta?.sourceFolder !== info.folder) return;
    void project.refreshAiVersions().then((changed) => {
      if (changed) app.toast(`Blend saved: ${info.relativePath.split('/').pop()} is now in the album's AI versions.`, 'success', 4000);
    });
  }) ?? null;
});
onBeforeUnmount(() => { offBlend?.(); });
</script>

<template>
  <div class="h-full w-full text-pebble-text">
    <router-view v-slot="{ Component }">
      <transition name="fade" mode="out-in">
        <component :is="Component" />
      </transition>
    </router-view>
    <AppToast />
  </div>
</template>
