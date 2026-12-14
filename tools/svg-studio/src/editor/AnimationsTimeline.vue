<script setup lang="ts">
/**
 * AnimationsTimeline — a SMIL subset: lists <animate>, <animateTransform>,
 * <animateMotion>, <set> grouped by target; "Add" presets for the selected
 * element (fade in/out, move, rotate, scale, colour); per-animation fields
 * (attribute, from/to/values, begin, dur, repeatCount, freeze); a timeline
 * with a time ruler, bars (begin → begin+dur), a scrubbable playhead
 * (root.pauseAnimations + setCurrentTime) and play / pause / stop.
 */
import { computed, markRaw, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import IconBtn from '@studio/ui/IconBtn.vue';
import { ed } from './state';
import { elementLabel, tagLabel } from './labels';

const doc = useDocStore();
const ANIM_TAGS = ['animate', 'animateTransform', 'animateMotion', 'set'];

/** SMIL clock value → seconds (NaN when not a plain offset). */
function clock(v: string | null): number {
  if (!v) return NaN;
  const s = v.trim().split(';')[0].trim();
  let m = /^([+-]?[\d.]+)\s*(ms|s|min|h)?$/.exec(s);
  if (m) { const n = parseFloat(m[1]); return m[2] === 'ms' ? n / 1000 : m[2] === 'min' ? n * 60 : m[2] === 'h' ? n * 3600 : n; }
  m = /^(?:(\d+):)?(\d+):([\d.]+)$/.exec(s);
  if (m) return (parseInt(m[1] || '0', 10) * 3600) + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
  return NaN;
}

interface Anim { el: Element; target: Element | null; begin: number; dur: number; repeat: string; label: string; key: number }
interface Group { target: Element | null; label: string; anims: Anim[] }

const groups = computed<Group[]>(() => {
  void doc.rev;
  const root = doc.root;
  const map = new Map<Element | null, Anim[]>();
  let key = 0;
  for (const el of Array.from(root.querySelectorAll(ANIM_TAGS.join(',')))) {
    const href = el.getAttribute('href') || el.getAttribute('xlink:href');
    const target = href?.startsWith('#') ? root.querySelector(`#${CSS.escape(href.slice(1))}`) : el.parentElement;
    const b = clock(el.getAttribute('begin'));
    const d = clock(el.getAttribute('dur'));
    const attr = el.localName === 'animateMotion' ? 'motion' : el.getAttribute('attributeName') || '?';
    const type = el.localName === 'animateTransform' ? ` ${el.getAttribute('type') || 'translate'}` : '';
    const a: Anim = { el, target, begin: Number.isFinite(b) ? b : 0, dur: Number.isFinite(d) ? d : el.localName === 'set' ? 0 : 1, repeat: el.getAttribute('repeatCount') || el.getAttribute('repeatDur') || '', label: `${attr}${type}`, key: key++ };
    if (!map.has(target)) map.set(target, []);
    map.get(target)!.push(a);
  }
  return [...map.entries()].map(([t, anims]) => ({ target: t, label: t ? elementLabel(t, root) : '(missing target)', anims }));
});

const total = computed(() => {
  let end = 5;
  for (const g of groups.value) for (const a of g.anims) {
    const reps = a.repeat === 'indefinite' ? 1 : Math.max(1, parseFloat(a.repeat) || 1);
    end = Math.max(end, a.begin + a.dur * Math.min(reps, 10));
  }
  return Math.ceil(end);
});

const current = shallowRef<Element | null>(null);
const currentAnim = computed(() => { void doc.rev; return current.value && doc.root.contains(current.value) ? current.value : null; });

// select the animation when the selection is an animation element
watch(() => doc.selection, (s) => { if (s[0] && ANIM_TAGS.includes(s[0].localName)) current.value = markRaw(s[0]); });

// ── timeline geometry ──
const track = ref<HTMLElement>();
const trackW = ref(400);
let ro: ResizeObserver | null = null;
watch(track, (t) => { ro?.disconnect(); if (t) { ro = new ResizeObserver(() => { trackW.value = t.clientWidth; }); ro.observe(t); trackW.value = t.clientWidth; } });
const pps = computed(() => Math.max(10, (trackW.value - 16) / total.value));
const ticks = computed(() => {
  const step = pps.value >= 80 ? 0.5 : pps.value >= 30 ? 1 : pps.value >= 12 ? 2 : 5;
  const out: number[] = [];
  for (let t = 0; t <= total.value + 1e-9; t += step) out.push(Math.round(t * 100) / 100);
  return out;
});

// ── playback ──
function root(): SVGSVGElement { return doc.root; }
function seek(t: number): void {
  ed.animTime = Math.max(0, t);
  try { root().pauseAnimations(); root().setCurrentTime(ed.animTime); } catch { /* not mounted */ }
}
let raf = 0;
function loop(): void {
  if (!ed.animPlaying) return;
  ed.animTime = root().getCurrentTime();
  if (ed.animTime >= total.value) { seek(total.value); ed.animPlaying = false; return; }
  raf = requestAnimationFrame(loop);
}
function play(): void {
  if (ed.animPlaying) { ed.animPlaying = false; cancelAnimationFrame(raf); seek(root().getCurrentTime()); return; }
  if (ed.animTime >= total.value) seek(0);
  ed.animPlaying = true;
  try { root().setCurrentTime(ed.animTime); root().unpauseAnimations(); } catch { /* */ }
  raf = requestAnimationFrame(loop);
}
function stop(): void { ed.animPlaying = false; cancelAnimationFrame(raf); seek(0); }
onBeforeUnmount(() => { if (ed.animPlaying) { ed.animPlaying = false; cancelAnimationFrame(raf); seek(ed.animTime); } ro?.disconnect(); });
// the root is rebuilt on undo: keep it paused where the playhead is
watch(() => doc.root, () => { if (ed.animPlaying) { ed.animPlaying = false; cancelAnimationFrame(raf); } });

let scrubbing = false;
function scrubAt(e: PointerEvent): void {
  const r = track.value?.getBoundingClientRect();
  if (!r) return;
  if (ed.animPlaying) { ed.animPlaying = false; cancelAnimationFrame(raf); }
  seek(Math.min(total.value, Math.max(0, (e.clientX - r.left - 8) / pps.value)));
}
function onScrubDown(e: PointerEvent): void { scrubbing = true; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); scrubAt(e); }
function onScrubMove(e: PointerEvent): void { if (scrubbing) scrubAt(e); }
function onScrubUp(): void { scrubbing = false; }

// ── presets ──
const target = computed(() => { void doc.rev; const s = doc.selection; return s.length === 1 && isGraphic(s[0]) ? s[0] : null; });

function addPreset(kind: 'fadeIn' | 'fadeOut' | 'move' | 'rotate' | 'scale' | 'colour'): void {
  const el = target.value;
  if (!el) return;
  let a: Element;
  const base = { begin: '0s', dur: '1s', fill: 'freeze' };
  if (kind === 'fadeIn' || kind === 'fadeOut') a = doc.createEl('animate', { attributeName: 'opacity', from: kind === 'fadeIn' ? 0 : 1, to: kind === 'fadeIn' ? 1 : 0, ...base });
  else if (kind === 'colour') {
    const from = doc.getStyle(el, 'fill') || '#000000';
    a = doc.createEl('animate', { attributeName: 'fill', from: from === 'none' ? '#000000' : from, to: '#e5533d', ...base });
  } else {
    let cx = 0, cy = 0;
    try { const b = (el as SVGGraphicsElement).getBBox(); cx = Math.round((b.x + b.width / 2) * 100) / 100; cy = Math.round((b.y + b.height / 2) * 100) / 100; } catch { /* */ }
    const t = kind === 'move' ? { type: 'translate', from: '0 0', to: '100 0' } : kind === 'rotate' ? { type: 'rotate', from: `0 ${cx} ${cy}`, to: `360 ${cx} ${cy}` } : { type: 'scale', from: '1', to: '1.5' };
    a = doc.createEl('animateTransform', { attributeName: 'transform', ...t, additive: 'sum', ...base });
  }
  el.appendChild(a);
  current.value = markRaw(a);
  doc.commit('Add animation');
  doc.setStatus(`Added ${kind === 'fadeIn' ? 'fade in' : kind === 'fadeOut' ? 'fade out' : kind} animation`);
  seek(ed.animTime);
}

// ── fields ──
const fields = computed(() => {
  const a = currentAnim.value;
  void doc.rev;
  if (!a) return null;
  const g = (n: string) => a.getAttribute(n) ?? '';
  return {
    tag: a.localName, attributeName: g('attributeName'), type: g('type'), from: g('from'), to: g('to'), values: g('values'),
    begin: g('begin'), dur: g('dur'), repeatCount: g('repeatCount'), freeze: g('fill') === 'freeze', path: g('path'),
  };
});

function setField(name: string, value: string): void {
  const a = currentAnim.value;
  if (!a) return;
  if ((a.getAttribute(name) ?? '') === value) return;
  doc.setAttr(a, name, value || null, { label: 'Edit animation' });
  seek(ed.animTime);
}
function onInput(name: string, e: Event): void { setField(name, (e.target as HTMLInputElement).value.trim()); }
function setFreeze(on: boolean): void { setField('fill', on ? 'freeze' : ''); }
function removeCurrent(): void { const a = currentAnim.value; if (!a) return; current.value = null; doc.remove(a, { label: 'Delete animation' }); }
function pick(a: Anim): void { current.value = markRaw(a.el); }
</script>

<template>
  <div class="h-full min-h-0 flex flex-col text-xs" data-animations>
    <!-- toolbar -->
    <div class="flex items-center gap-1 h-8 px-2 border-b border-pebble-border shrink-0">
      <IconBtn :icon="ed.animPlaying ? 'pause' : 'play'" :label="ed.animPlaying ? 'Pause' : 'Play'" :size="15" data-anim="play" @click="play" />
      <IconBtn icon="ed-stop" label="Stop (back to 0)" :size="15" @click="stop" />
      <span class="tabular-nums text-pebble-text-dim w-14" data-anim-time>{{ ed.animTime.toFixed(2) }}s</span>
      <div class="w-px h-5 bg-pebble-border mx-1" />
      <span class="text-pebble-text-off mr-1">Add:</span>
      <button v-for="p in ([['fadeIn','Fade in','ed-fade'],['fadeOut','Fade out','ed-fade'],['move','Move','ed-anim-move'],['rotate','Rotate','ed-rot-cw'],['scale','Scale','ed-anim-scale'],['colour','Colour','ed-anim-colour']] as const)" :key="p[0]"
              type="button" :disabled="!target" :data-preset="p[0]"
              class="h-6 px-1.5 rounded inline-flex items-center gap-1 text-pebble-text-dim hover:bg-pebble-hover hover:text-pebble-text disabled:opacity-35 disabled:pointer-events-none"
              :title="target ? `Add a ${p[1].toLowerCase()} animation to the selected element` : 'Select one element first'" @click="addPreset(p[0])">
        <StudioIcon :name="p[2]" :size="13" />{{ p[1] }}
      </button>
    </div>
    <div class="flex-1 min-h-0 flex">
      <!-- list + bars -->
      <div class="flex-1 min-w-0 overflow-auto studio-scroll">
        <div class="flex sticky top-0 z-10 bg-pebble-surface border-b border-pebble-border">
          <div class="w-48 shrink-0 h-6 px-2 flex items-center text-pebble-text-off">Target / attribute</div>
          <div ref="track" class="relative flex-1 h-6 cursor-ew-resize" data-anim-ruler @pointerdown="onScrubDown" @pointermove="onScrubMove" @pointerup="onScrubUp">
            <template v-for="t in ticks" :key="t">
              <div class="absolute bottom-0 w-px h-2 bg-pebble-border-strong" :style="{ left: 8 + t * pps + 'px' }" />
              <div class="absolute top-0.5 text-[10px] text-pebble-text-off -translate-x-1/2" :style="{ left: 8 + t * pps + 'px' }">{{ t }}s</div>
            </template>
            <div class="absolute top-0 bottom-0 w-0.5 bg-pebble-danger pointer-events-none" :style="{ left: 8 + ed.animTime * pps + 'px' }" />
          </div>
        </div>
        <div v-if="!groups.length" class="p-3 text-pebble-text-off">No animations. Select an element and use Add.</div>
        <template v-for="g in groups" :key="g.label + g.anims[0].key">
          <div class="flex h-6 items-center px-2 text-pebble-text font-medium bg-pebble-surface-2/50">{{ g.label }}</div>
          <div v-for="a in g.anims" :key="a.key" class="flex h-6 items-center cursor-default"
               :class="currentAnim === a.el ? 'bg-pebble-accent/15' : 'hover:bg-pebble-hover'" data-anim-row @click="pick(a)">
            <div class="w-48 shrink-0 pl-5 pr-2 truncate text-pebble-text-dim">
              <StudioIcon name="ed-keyframe" :size="11" class="mr-1 -mt-0.5" />{{ tagLabel(a.el.localName) }} · {{ a.label }}
            </div>
            <div class="relative flex-1 h-full">
              <div class="absolute top-1 bottom-1 rounded-sm"
                   :class="currentAnim === a.el ? 'bg-pebble-accent' : 'bg-pebble-accent/50'"
                   :style="{ left: 8 + a.begin * pps + 'px', width: Math.max(3, a.dur * pps) + 'px' }" />
              <div v-if="a.repeat" class="absolute top-2 bottom-2 rounded-sm bg-pebble-accent/25"
                   :style="{ left: 8 + (a.begin + a.dur) * pps + 'px', width: a.repeat === 'indefinite' ? `calc(100% - ${8 + (a.begin + a.dur) * pps}px)` : Math.max(0, (parseFloat(a.repeat) - 1) * a.dur * pps) + 'px' }" />
              <div class="absolute top-0 bottom-0 w-px bg-pebble-danger/60 pointer-events-none" :style="{ left: 8 + ed.animTime * pps + 'px' }" />
            </div>
          </div>
        </template>
      </div>
      <!-- editor -->
      <div class="w-64 shrink-0 border-l border-pebble-border overflow-auto studio-scroll p-2 space-y-1.5" data-anim-editor>
        <template v-if="fields">
          <div class="flex items-center gap-1">
            <span class="font-medium flex-1">{{ tagLabel(fields.tag) }}</span>
            <IconBtn icon="trash" label="Delete animation" :size="14" @click="removeCurrent" />
          </div>
          <label v-if="fields.tag !== 'animateMotion'" class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Attribute</span>
            <input class="studio-field" :value="fields.attributeName" data-field="attributeName" @change="onInput('attributeName', $event)" /></label>
          <label v-if="fields.tag === 'animateTransform'" class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Type</span>
            <select class="studio-field" :value="fields.type || 'translate'" @change="onInput('type', $event)">
              <option v-for="t in ['translate', 'rotate', 'scale', 'skewX', 'skewY']" :key="t" :value="t">{{ t }}</option>
            </select></label>
          <label v-if="fields.tag === 'animateMotion'" class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Path</span>
            <input class="studio-field" :value="fields.path" @change="onInput('path', $event)" /></label>
          <label v-if="fields.tag !== 'set'" class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">From</span>
            <input class="studio-field" :value="fields.from" data-field="from" @change="onInput('from', $event)" /></label>
          <label class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">To</span>
            <input class="studio-field" :value="fields.to" data-field="to" @change="onInput('to', $event)" /></label>
          <label v-if="fields.tag !== 'set'" class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Values</span>
            <input class="studio-field" :value="fields.values" placeholder="a;b;c (overrides from/to)" @change="onInput('values', $event)" /></label>
          <label class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Begin</span>
            <input class="studio-field" :value="fields.begin" placeholder="0s" data-field="begin" @change="onInput('begin', $event)" /></label>
          <label class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Duration</span>
            <input class="studio-field" :value="fields.dur" placeholder="1s" data-field="dur" @change="onInput('dur', $event)" /></label>
          <label v-if="fields.tag !== 'set'" class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Repeat</span>
            <input class="studio-field" :value="fields.repeatCount" placeholder="1, 3, indefinite" @change="onInput('repeatCount', $event)" /></label>
          <label class="flex items-center gap-2"><span class="w-20 text-pebble-text-dim">Keep end</span>
            <input type="checkbox" :checked="fields.freeze" @change="setFreeze(($event.target as HTMLInputElement).checked)" />
            <span class="text-pebble-text-off">fill="freeze"</span></label>
        </template>
        <div v-else class="text-pebble-text-off">Pick an animation to edit it.</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.studio-field {
  flex: 1; min-width: 0; height: 22px; padding: 0 6px; border-radius: 4px;
  background: rgb(var(--ui-canvas)); border: 1px solid rgb(var(--ui-border)); color: rgb(var(--ui-text)); font-size: 12px; outline: none;
}
.studio-field:focus { border-color: rgb(var(--ui-accent)); }
</style>
