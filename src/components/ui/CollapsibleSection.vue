<script setup lang="ts">
/**
 * CollapsibleSection — a Figma/Photoshop-panel style disclosure: a full-width
 * header row (chevron + title + muted item count) that shows/hides its body.
 * The header is a real <button aria-expanded>, so it is keyboard operable
 * (Tab + Enter/Space). Open state is OWNED BY THE PARENT (`open` + `toggle`),
 * typically via useCollapseState so it is remembered per machine.
 *
 * `level="section"` renders the small-caps panel heading (pa-section);
 * `level="group"` the quieter sub-group label (pa-label). The body is only
 * mounted while open, so a collapsed group of 100 stickers costs nothing.
 */
import { useId } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

withDefaults(defineProps<{
  title: string;
  open: boolean;
  /** Muted item count after the title (omit to hide). */
  count?: number | string;
  level?: 'section' | 'group';
}>(), { level: 'section' });
defineEmits<{ toggle: [] }>();

const bodyId = useId();
</script>

<template>
  <section>
    <button type="button" :aria-expanded="open" :aria-controls="open ? bodyId : undefined" @click="$emit('toggle')"
            :class="['w-full flex items-center gap-1 -ml-1 pl-0.5 pr-1 rounded text-left transition-colors hover:text-pebble-text',
                     'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-pebble-accent',
                     level === 'section' ? 'pa-section h-7' : 'pa-label h-6']">
      <AppIcon name="chevron-right" :size="level === 'section' ? 13 : 12" :stroke="2.25"
               :class="['transition-transform text-pebble-text-dim', open ? 'rotate-90' : '']" />
      <span class="truncate">{{ title }}</span>
      <span v-if="count != null" class="shrink-0 tabular-nums font-normal normal-case tracking-normal text-pebble-text-off">{{ count }}</span>
      <span v-if="$slots.aside" class="min-w-0 truncate normal-case tracking-normal font-normal"><slot name="aside" /></span>
    </button>
    <div v-if="open" :id="bodyId" class="pt-1">
      <slot />
    </div>
  </section>
</template>
