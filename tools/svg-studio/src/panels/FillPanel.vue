<script setup lang="ts">
import { computed } from 'vue';
import NumberField from './NumberField.vue';
import PaintEditor from './PaintEditor.vue';
import Row from './Row.vue';
import Section from './Section.vue';
import Seg from './Seg.vue';
import Slider from './Slider.vue';
import { num, useTargets } from './util';

const { doc, targets, primary, live } = useTargets();
const opacity = live(() => (primary.value ? num(doc.getStyle(primary.value, 'fill-opacity'), 1) : 1));
const rule = live(() => (primary.value ? doc.getStyle(primary.value, 'fill-rule') || 'nonzero' : 'nonzero'));
const has = computed(() => !!primary.value);
function setOpacity(v: number): void { doc.setStyle(targets.value, 'fill-opacity', v >= 1 ? null : Math.round(v * 1000) / 1000, { commit: false }); }
</script>

<template>
  <Section id="fill.paint" title="Paint"><PaintEditor prop="fill" /></Section>
  <Section v-if="has" id="fill.opts" title="Options">
    <Row label="Opacity">
      <Slider :model-value="opacity" @update:model-value="setOpacity" @commit="doc.commit('Fill opacity')" />
      <NumberField :model-value="Math.round(opacity * 100)" unit="%" :min="0" :max="100" class="w-16" @update:model-value="setOpacity($event / 100)" @commit="doc.commit('Fill opacity')" />
    </Row>
    <Row label="Rule">
      <Seg :model-value="rule" :options="[{ value: 'nonzero', label: 'nonzero' }, { value: 'evenodd', label: 'evenodd' }]"
           @update:model-value="(v) => doc.setStyle(targets, 'fill-rule', v === 'nonzero' ? null : v, { label: 'Fill rule' })" />
    </Row>
  </Section>
  <div v-else class="px-2.5 py-2 text-2xs text-pebble-text-off">Nothing selected: editing the colour for new shapes.</div>
</template>
