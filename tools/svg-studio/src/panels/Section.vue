<script setup lang="ts">
/** Collapsible section; open state is remembered in localStorage (`id`). */
import StudioIcon from '@studio/ui/StudioIcon.vue';
import { usePersisted } from './util';

const props = withDefaults(defineProps<{ id: string; title: string; open?: boolean }>(), { open: true });
const isOpen = usePersisted(`sec.${props.id}`, props.open);
</script>

<template>
  <section class="border-b border-pebble-border">
    <button type="button" class="w-full flex items-center gap-1 px-2.5 h-7 text-2xs font-medium uppercase tracking-wide text-pebble-text-dim hover:text-pebble-text"
            @click="isOpen = !isOpen">
      <StudioIcon name="chevron-right" :size="12" class="transition-transform" :class="isOpen ? 'rotate-90' : ''" />
      <span class="flex-1 text-left">{{ title }}</span>
      <span v-if="$slots.actions" class="flex items-center gap-1 normal-case" @click.stop><slot name="actions" /></span>
    </button>
    <div v-show="isOpen" class="px-2.5 pb-2.5 flex flex-col gap-1.5"><slot /></div>
  </section>
</template>
