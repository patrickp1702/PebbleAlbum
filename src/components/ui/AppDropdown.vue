<script setup lang="ts">
/** AppDropdown — labelled native select (keyboard + screen-reader friendly) with the system chevron replaced by ours. */
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps<{ label?: string; modelValue: string | number; options: { value: string | number; label: string; group?: string }[] }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: string | number): void }>();

/** Group options by their optional `group` (keeps first-seen order); ungrouped ones come first. */
function groupOptions<T extends { group?: string }>(opts: T[]): { group: string; items: T[] }[] {
  const out: { group: string; items: T[] }[] = [];
  for (const o of opts) {
    const g = o.group ?? '';
    let e = out.find((x) => x.group === g);
    if (!e) { e = { group: g, items: [] }; out.push(e); }
    e.items.push(o);
  }
  return out.sort((a, b) => (a.group === '' ? -1 : 0) - (b.group === '' ? -1 : 0));
}
</script>

<template>
  <label class="block">
    <span v-if="label" class="pa-label block mb-1">{{ label }}</span>
    <span class="relative block">
      <select :value="modelValue" class="pa-input w-full h-8 !py-0 pr-8 appearance-none cursor-pointer"
              @change="emit('update:modelValue', (($event.target as HTMLSelectElement).value))">
        <template v-for="g in groupOptions(options)" :key="g.group">
          <option v-for="o in g.items.filter(() => !g.group)" :key="o.value" :value="o.value">{{ o.label }}</option>
          <optgroup v-if="g.group" :label="g.group">
            <option v-for="o in g.items" :key="o.value" :value="o.value">{{ o.label }}</option>
          </optgroup>
        </template>
      </select>
      <AppIcon name="chevron-down" :size="14" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-pebble-text-dim pointer-events-none" />
    </span>
  </label>
</template>
