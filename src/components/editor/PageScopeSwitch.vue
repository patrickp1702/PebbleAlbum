<script setup lang="ts">
/**
 * PageScopeSwitch.vue — "This page | All pages" for page options (Page tab, Motion tab camera).
 * In All pages mode: an "Override pages' own settings" checkbox (off by default, not saved —
 * it turns off again whenever the switch goes back to This page). Off: pages with their own
 * value keep it; on: every page gets it. Each section says how many pages an edit changes
 * (useAllPagesEdit.ts scopeCountText).
 * data-*: [data-scope] on the root (`data-scope="page|all"`), [data-scope-page] / [data-scope-all]
 * on the two buttons, [data-scope-override] on the checkbox.
 */
import { watch } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps<{
  /** What the options are called, for the tooltips ("background and time on screen", "camera"). */
  what: string;
  /** Locked pages (never changed by All pages). */
  locked: number;
  disabled?: boolean;
}>();
const scope = defineModel<'page' | 'all'>('scope', { required: true });
const override = defineModel<boolean>('override', { required: true });
watch(scope, (s) => { if (s === 'page') override.value = false; });
</script>

<template>
  <div class="space-y-1" :data-scope="scope">
    <div class="pa-seg" role="group" aria-label="Apply to">
      <button type="button" class="pa-seg-item" :aria-pressed="scope === 'page'" :disabled="disabled" title="Edit this page only" data-scope-page @click="scope = 'page'">
        <AppIcon name="page" :size="14" /><span class="truncate">This page</span>
      </button>
      <button type="button" class="pa-seg-item" :aria-pressed="scope === 'all'" :disabled="disabled" :title="`Set the ${what} for every page at once`" data-scope-all @click="scope = 'all'">
        <AppIcon name="layers" :size="14" /><span class="truncate">All pages</span>
      </button>
    </div>
    <template v-if="scope === 'all'">
      <label class="flex items-center gap-2 text-xs h-6 cursor-pointer" :title="`On: every page gets the new ${what}, replacing its own. Off: pages with their own ${what} keep it.`">
        <input v-model="override" type="checkbox" :disabled="disabled" data-scope-override />
        <span>Override pages’ own settings</span>
      </label>
      <p v-if="locked" class="pa-hint">{{ locked }} locked page{{ locked === 1 ? ' is' : 's are' }} left as {{ locked === 1 ? 'it is' : 'they are' }}.</p>
    </template>
  </div>
</template>
