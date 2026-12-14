<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import NumberField from './NumberField.vue';
import Row from './Row.vue';
import Section from './Section.vue';
import Seg from './Seg.vue';
import { INPUT, num, useTargets } from './util';

const { doc, targets, primary, live } = useTargets();

/** Text elements affected: selected text/tspan/textPath, or the text descendants of a selected group. */
const texts = computed<Element[]>(() => {
  const out: Element[] = [];
  for (const t of targets.value) {
    if (['text', 'tspan', 'textPath'].includes(t.localName)) out.push(t);
    else t.querySelectorAll('text').forEach((x) => out.push(x));
  }
  return out;
});
const first = computed(() => texts.value[0] ?? null);
const g = (p: string, d = '') => { void doc.rev; return first.value ? doc.getStyle(first.value, p) || d : d; };

const family = live(() => g('font-family', 'sans-serif'));
const size = live(() => num(g('font-size', '16'), 16));
const weight = live(() => g('font-weight', 'normal'));
const style = live(() => g('font-style', 'normal'));
const letter = live(() => num(g('letter-spacing', '0')));
const word = live(() => num(g('word-spacing', '0')));
const anchor = live(() => g('text-anchor', 'start'));
const deco = live(() => g('text-decoration-line', '') || g('text-decoration', 'none'));

const FAMILIES = ['sans-serif', 'serif', 'monospace', 'cursive', 'Georgia, serif', 'Times New Roman, serif', 'Helvetica, Arial, sans-serif', 'Palatino, serif', 'Didot, serif', 'Baskerville, serif', 'Avenir, sans-serif', 'Futura, sans-serif', 'Gill Sans, sans-serif', 'Courier New, monospace', 'Brush Script MT, cursive', 'Snell Roundhand, cursive', 'Zapfino, cursive'];
const WEIGHTS = ['100', '200', '300', '400', '500', '600', '700', '800', '900'];

function set(prop: string, v: string | number | null, label?: string, live = false): void {
  doc.setStyle(texts.value, prop, v, live ? { commit: false } : { label: label ?? `Text ${prop}` });
}
const done = (l: string) => doc.commit(l);

function setDecoration(v: string): void {
  for (const t of texts.value) {
    (t as SVGElement).style.removeProperty('text-decoration');
    if (v === 'none') t.removeAttribute('text-decoration'); else t.setAttribute('text-decoration', v);
  }
  doc.commit('Text decoration');
}

// ── content ────────────────────────────────────────────────────────────────
const single = computed(() => (texts.value.length === 1 ? texts.value[0] : null));
let textDirty = false;
function host(t: Element): Element { return t.querySelector(':scope > textPath') ?? t; }
function readContent(t: Element): string {
  const h = host(t);
  const spans = Array.from(h.children).filter((c) => c.localName === 'tspan');
  if (spans.length) return spans.map((s) => s.textContent ?? '').join('\n');
  return h.textContent ?? '';
}
const content = ref('');
const focused = ref(false);
watch([single, () => doc.rev], () => { if (!focused.value) content.value = single.value ? readContent(single.value) : ''; }, { immediate: true });

function writeContent(live: boolean): void {
  const t = single.value; if (!t) return;
  const h = host(t);
  const lines = content.value.split('\n');
  const spans = Array.from(h.children).filter((c) => c.localName === 'tspan');
  if (!spans.length && lines.length === 1) {
    // keep non-text children (title/desc/…): replace only text nodes
    Array.from(h.childNodes).filter((n) => n.nodeType === 3).forEach((n) => n.remove());
    h.appendChild(h.ownerDocument.createTextNode(lines[0]));
  } else {
    const x = t.getAttribute('x');
    const tpl = spans[spans.length - 1] ?? null;
    Array.from(h.childNodes).filter((n) => n.nodeType === 3).forEach((n) => n.remove());
    lines.forEach((line, i) => {
      let s = spans[i];
      if (!s) {
        s = (tpl ? tpl.cloneNode(false) : doc.createEl('tspan')) as Element;
        if (x !== null && !s.hasAttribute('x')) s.setAttribute('x', x);
        if (i > 0) s.setAttribute('dy', '1.2em'); else s.removeAttribute('dy');
        h.appendChild(s);
      }
      s.textContent = line;
    });
    for (const extra of spans.slice(lines.length)) extra.remove();
  }
  if (live) { textDirty = true; doc.touch(); } else if (textDirty) { textDirty = false; doc.commit('Edit text'); }
}

// tspan line spacing
const tspans = live(() => (single.value ? Array.from(host(single.value).children).filter((c) => c.localName === 'tspan') : []));
const lineGap = live(() => { const s = tspans.value[1]; return s ? num(s.getAttribute('dy'), 1.2) : 1.2; });
function setLineGap(v: number): void {
  tspans.value.slice(1).forEach((s) => s.setAttribute('dy', `${Math.round(v * 100) / 100}em`));
  doc.touch();
}
</script>

<template>
  <div v-if="!texts.length" class="px-2.5 py-2 text-2xs text-pebble-text-off">Select a text element (or a group containing text).</div>
  <template v-else>
    <Section id="typo.font" title="Font">
      <Row label="Family">
        <input :value="family" :class="INPUT" class="flex-1" list="pn-fonts" spellcheck="false" @change="set('font-family', ($event.target as HTMLInputElement).value || null, 'Font family')" />
        <datalist id="pn-fonts"><option v-for="f in FAMILIES" :key="f" :value="f" /></datalist>
      </Row>
      <Row label="Size"><NumberField :model-value="size" unit="px" :min="1" wide @update:model-value="(v) => set('font-size', v, '', true)" @commit="done('Font size')" /></Row>
      <Row label="Weight">
        <select :value="weight === 'normal' ? '400' : weight === 'bold' ? '700' : weight" :class="INPUT" class="flex-1" @change="set('font-weight', ($event.target as HTMLSelectElement).value, 'Font weight')">
          <option v-for="w in WEIGHTS" :key="w" :value="w">{{ w }}</option>
        </select>
        <Seg :model-value="style === 'italic' || style === 'oblique' ? 'italic' : 'normal'" :options="[{ value: 'normal', label: 'Aa' }, { value: 'italic', label: 'Aa' }]" @update:model-value="(v) => set('font-style', v === 'normal' ? null : 'italic', 'Font style')">
          <template #item="{ option }"><span :class="option.value === 'italic' ? 'italic' : ''">{{ option.label }}</span></template>
        </Seg>
      </Row>
      <Row label="Align">
        <Seg :model-value="anchor" :options="[{ value: 'start', icon: 'align-left', title: 'Start' }, { value: 'middle', icon: 'align-center', title: 'Middle' }, { value: 'end', icon: 'align-right', title: 'End' }]" @update:model-value="(v) => set('text-anchor', v === 'start' ? null : v, 'Text anchor')" />
      </Row>
      <Row label="Decor">
        <Seg :model-value="deco.includes('underline') ? 'underline' : deco.includes('line-through') ? 'line-through' : deco.includes('overline') ? 'overline' : 'none'"
             :options="[{ value: 'none', label: '—', title: 'None' }, { value: 'underline', label: 'U' }, { value: 'line-through', label: 'S' }, { value: 'overline', label: 'O' }]" @update:model-value="setDecoration" />
      </Row>
    </Section>
    <Section id="typo.spacing" title="Spacing">
      <Row label="Letter"><NumberField :model-value="letter" :step="0.1" wide @update:model-value="(v) => set('letter-spacing', v || null, '', true)" @commit="done('Letter spacing')" /></Row>
      <Row label="Word"><NumberField :model-value="word" :step="0.5" wide @update:model-value="(v) => set('word-spacing', v || null, '', true)" @commit="done('Word spacing')" /></Row>
      <Row v-if="tspans.length > 1" label="Lines"><NumberField :model-value="lineGap" :step="0.05" unit="em" wide @update:model-value="setLineGap" @commit="done('Line spacing')" /></Row>
    </Section>
    <Section v-if="single" id="typo.content" title="Content">
      <textarea v-model="content" rows="4" :class="INPUT" class="w-full h-auto py-1 resize-y font-sans" spellcheck="false"
                @focus="focused = true" @input="writeContent(true)" @blur="focused = false; writeContent(false)" />
    </Section>
  </template>
</template>
