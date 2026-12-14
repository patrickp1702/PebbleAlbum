<script setup lang="ts">
/** Per-element <title>/<desc> and document-level title/description + <metadata> (Dublin Core, no RDF). */
import { ref, watch } from 'vue';
import Section from './Section.vue';
import { INPUT, useTargets } from './util';

const { doc, primary } = useTargets();
const DC = 'http://purl.org/dc/elements/1.1/';

const direct = (el: Element, name: string): Element | null => Array.from(el.children).find((c) => c.localName === name && c.namespaceURI === 'http://www.w3.org/2000/svg') ?? null;
function writeChild(parent: Element, name: 'title' | 'desc', text: string): void {
  let c = direct(parent, name);
  if (!text.trim()) { c?.remove(); return; }
  if (!c) {
    c = doc.createEl(name);
    if (name === 'title') parent.insertBefore(c, parent.firstChild);
    else { const t = direct(parent, 'title'); parent.insertBefore(c, t ? t.nextSibling : parent.firstChild); }
  }
  c.textContent = text;
}

// element
const elTitle = ref(''); const elDesc = ref('');
function readEl(): void { elTitle.value = primary.value ? direct(primary.value, 'title')?.textContent ?? '' : ''; elDesc.value = primary.value ? direct(primary.value, 'desc')?.textContent ?? '' : ''; }
// document
const dTitle = ref(''); const dDesc = ref('');
const author = ref(''); const licence = ref(''); const keywords = ref('');
function metaEl(): Element | null { return direct(doc.root, 'metadata'); }
function dcGet(name: string): string {
  const m = metaEl(); if (!m) return '';
  return Array.from(m.getElementsByTagNameNS(DC, name)).map((e) => e.textContent ?? '').join(', ');
}
function readDoc(): void {
  dTitle.value = direct(doc.root, 'title')?.textContent ?? ''; dDesc.value = direct(doc.root, 'desc')?.textContent ?? '';
  author.value = dcGet('creator'); licence.value = dcGet('rights'); keywords.value = dcGet('subject');
}
const active = ref<string | null>(null);
watch([primary, () => doc.rev], () => { if (!active.value) { readEl(); readDoc(); } }, { immediate: true });

function saveEl(): void {
  active.value = null;
  if (!primary.value) return;
  const t = direct(primary.value, 'title')?.textContent ?? ''; const d = direct(primary.value, 'desc')?.textContent ?? '';
  if (t === elTitle.value && d === elDesc.value) return;
  writeChild(primary.value, 'title', elTitle.value); writeChild(primary.value, 'desc', elDesc.value);
  doc.commit('Edit title / description');
}
function writeDc(m: Element, name: string, values: string[]): void {
  for (const e of Array.from(m.getElementsByTagNameNS(DC, name))) e.remove();
  for (const v of values) { const e = m.ownerDocument.createElementNS(DC, `dc:${name}`); e.textContent = v; m.appendChild(e); }
}
function saveDoc(): void {
  active.value = null;
  const before = [direct(doc.root, 'title')?.textContent ?? '', direct(doc.root, 'desc')?.textContent ?? '', dcGet('creator'), dcGet('rights'), dcGet('subject')].join('\u0001');
  const after = [dTitle.value, dDesc.value, author.value, licence.value, keywords.value].join('\u0001');
  if (before === after) return;
  writeChild(doc.root, 'title', dTitle.value); writeChild(doc.root, 'desc', dDesc.value);
  let m = metaEl();
  const hasAny = author.value.trim() || licence.value.trim() || keywords.value.trim();
  if (!m && hasAny) { m = doc.createEl('metadata'); doc.root.insertBefore(m, direct(doc.root, 'desc')?.nextSibling ?? direct(doc.root, 'title')?.nextSibling ?? doc.root.firstChild); }
  if (m) {
    writeDc(m, 'creator', author.value.trim() ? [author.value.trim()] : []);
    writeDc(m, 'rights', licence.value.trim() ? [licence.value.trim()] : []);
    writeDc(m, 'subject', keywords.value.split(',').map((k) => k.trim()).filter(Boolean));
    if (!m.children.length) m.remove();
  }
  doc.commit('Edit document metadata');
}
</script>

<template>
  <Section id="com.el" :title="primary ? `<${primary.localName}> title & description` : 'Element'">
    <template v-if="primary">
      <input v-model="elTitle" :class="INPUT" placeholder="Title (tooltip / accessible name)" @focus="active = 'el'" @blur="saveEl" @keydown.enter="($event.target as HTMLInputElement).blur()" />
      <textarea v-model="elDesc" rows="3" :class="INPUT" class="h-auto py-1 resize-y" placeholder="Description" @focus="active = 'el'" @blur="saveEl" />
    </template>
    <div v-else class="text-2xs text-pebble-text-off">Select an element.</div>
  </Section>
  <Section id="com.doc" title="Document">
    <input v-model="dTitle" :class="INPUT" placeholder="Document title" @focus="active = 'doc'" @blur="saveDoc" @keydown.enter="($event.target as HTMLInputElement).blur()" />
    <textarea v-model="dDesc" rows="3" :class="INPUT" class="h-auto py-1 resize-y" placeholder="Document description" @focus="active = 'doc'" @blur="saveDoc" />
    <input v-model="author" :class="INPUT" placeholder="Author" @focus="active = 'doc'" @blur="saveDoc" @keydown.enter="($event.target as HTMLInputElement).blur()" />
    <input v-model="licence" :class="INPUT" placeholder="Licence (e.g. CC BY 4.0)" @focus="active = 'doc'" @blur="saveDoc" @keydown.enter="($event.target as HTMLInputElement).blur()" />
    <input v-model="keywords" :class="INPUT" placeholder="Keywords, comma separated" @focus="active = 'doc'" @blur="saveDoc" @keydown.enter="($event.target as HTMLInputElement).blur()" />
  </Section>
</template>
