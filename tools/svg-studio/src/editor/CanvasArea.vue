<script setup lang="ts">
/**
 * CanvasArea — rulers, the canvas viewport (the live document root mounted
 * directly, a white artboard = the viewBox on the dark canvas, the reference
 * PNG underneath), the selection overlay, breadcrumbs, the inline text editor,
 * the XML source view, the bottom Elements/Animations dock and a status bar.
 * Routes pointer events to the active tool (tools/*), wheel = pan,
 * ⌘/ctrl+wheel or pinch = zoom at the cursor, Space-drag / middle-drag = pan.
 */
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useDocStore, type ToolId } from '@studio/stores/doc';
import { ed, clientToScreen, toUser, zoomAt, fitView, resetTransient } from './state';
import { TOOLS, panTool, type Tool, type PointerCtx } from './tools';
import { syncNodeTarget } from './tools/node';
import { commitText, cancelText } from './tools/text';
import { installShortcuts } from './shortcuts';
import { beginGuideDrag } from './guides';
import SelectionOverlay from './SelectionOverlay.vue';
import Rulers from './Rulers.vue';
import Breadcrumbs from './Breadcrumbs.vue';
import BottomDock from './BottomDock.vue';
import XmlSourceView from './XmlSourceView.vue';
import ContextMenu from './ContextMenu.vue';

const doc = useDocStore();
const viewport = ref<HTMLDivElement>();
const host = ref<HTMLDivElement>();
const textInput = ref<HTMLInputElement>();
const ctxMenu = ref<InstanceType<typeof ContextMenu>>();

// ── mounting the document ──
// The live root is mounted inside a SHADOW ROOT on the host div: the document's own <style>
// rules stay inside it (they cannot restyle the editor UI) and the app's CSS cannot leak in.
// The view transform sizes/positions a wrapper div; the root's own `style` attribute is never
// touched (it belongs to the document and is saved as is).
const SHADOW_CSS = `
:host { all: initial; display: block; }
#studio-doc > svg {
  position: absolute !important; left: 0 !important; top: 0 !important; right: auto !important; bottom: auto !important;
  width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; border: 0 !important;
  display: block !important; transform: none !important; max-width: none !important; max-height: none !important;
  box-sizing: border-box !important; overflow: visible;
}`;
let wrap: HTMLDivElement | null = null;
let fitted = false;
function ensureShadow(): HTMLDivElement | null {
  if (wrap) return wrap;
  const h = host.value;
  if (!h) return null;
  const sr = h.shadowRoot ?? h.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = SHADOW_CSS;
  wrap = document.createElement('div');
  wrap.id = 'studio-doc';
  sr.replaceChildren(style, wrap);
  ed.shadow = markRaw(sr);
  return wrap;
}
function applyDisplay(): void {
  const w = wrap;
  if (!w) return;
  const vb = doc.viewBox();
  const set = (k: string, v: string) => w.style.setProperty(k, v, 'important');
  set('position', 'absolute');
  set('display', 'block');
  set('left', `${doc.panX + vb.x * doc.zoom}px`);
  set('top', `${doc.panY + vb.y * doc.zoom}px`);
  set('width', `${vb.width * doc.zoom}px`);
  set('height', `${vb.height * doc.zoom}px`);
  set('margin', '0');
  set('padding', '0');
  set('transform', 'none');
  set('visibility', 'visible');
  set('opacity', '1');
}
function mount(): void {
  const w = ensureShadow();
  if (!w) return;
  if (w.firstChild !== doc.root) w.replaceChildren(doc.root);
  applyDisplay();
  try { doc.root.pauseAnimations(); doc.root.setCurrentTime(ed.animTime); } catch { /* */ }
  const fresh = !doc.undoStack.length && !doc.redoStack.length;
  if ((fresh || !fitted) && ed.vw) { fitView(); fitted = true; }
  if (doc.tool === 'node') syncNodeTarget(doc);
}
// Mount synchronously: undo / load / applyXml bump `rev` right after replacing the root, and the
// overlay's getBBox() reads need the new root to be in the page by then.
watch(() => doc.root, () => { cancelActive(); resetTransient(); mount(); }, { flush: 'sync' });
watch(() => [doc.rev, doc.zoom, doc.panX, doc.panY], applyDisplay, { flush: 'sync' });

// ── tool switching ──
watch(() => doc.tool, (n: ToolId, o: ToolId) => {
  TOOLS[o]?.cancel?.();
  ed.hover = null; ed.cutPoint = null;
  if (n === 'triangle' || n === 'polygon' || n === 'star') ed.lastPolyTool = n;
  if (n === 'node') {
    syncNodeTarget(doc);
    if (!ed.node.el) doc.setStatus('Node tool: select a path or shape to edit its nodes');
  }
});
watch(() => [doc.selection, doc.rev], () => { if (doc.tool === 'node' && !ed.dragging) syncNodeTarget(doc); });

// ── pointer routing ──
let active: Tool | null = null;
let pointerId = -1;

function ctx(e: PointerEvent | MouseEvent, target?: Element | null): PointerCtx {
  const s = clientToScreen(e.clientX, e.clientY);
  return { e, s, u: toUser(s.x, s.y), target: target ?? (e.target as Element | null) };
}

function isUi(t: EventTarget | null): boolean {
  return !!(t as Element | null)?.closest?.('[data-ui], input, textarea, button');
}

function onPointerDown(e: PointerEvent): void {
  if (isUi(e.target)) return;
  if (e.button === 2) return;
  const gi = (e.target as Element | null)?.closest?.('[data-guide]');
  if (gi && e.button === 0 && !ed.spaceDown && doc.tool !== 'pan') {
    const g = ed.userGuides[+gi.getAttribute('data-guide')!];
    if (g) { beginGuideDrag(gi.getAttribute('data-guide-axis') as 'x' | 'y', e, g); return; }
  }
  if (ed.text) {
    // a click outside the inline editor finishes the text (and only that, with the text tools)
    commitText();
    if (doc.tool === 'text' || doc.tool === 'textPath') { e.preventDefault(); return; }
  }
  const usePan = e.button === 1 || ed.spaceDown || doc.tool === 'pan';
  if (e.button !== 0 && !usePan) return;
  e.preventDefault();
  (document.activeElement as HTMLElement | null)?.blur?.();
  active = usePan ? panTool : TOOLS[doc.tool];
  pointerId = e.pointerId;
  viewport.value?.setPointerCapture(e.pointerId);
  active.down?.(ctx(e));
}

let hoverFrame = 0;
function onPointerMove(e: PointerEvent): void {
  const c = ctx(e);
  ed.cursor = c.u;
  if (active) { active.drag?.(c); return; }
  if (hoverFrame) return;
  hoverFrame = requestAnimationFrame(() => {
    hoverFrame = 0;
    if (!active && !ed.spaceDown) TOOLS[doc.tool].hover?.(c);
  });
}

function onPointerUp(e: PointerEvent): void {
  if (!active) return;
  const t = active;
  active = null;
  try { viewport.value?.releasePointerCapture(e.pointerId); } catch { /* */ }
  t.up?.(ctx(e));
}

function cancelActive(): void {
  if (active) { active.cancel?.(); active = null; }
  if (pointerId >= 0) { try { viewport.value?.releasePointerCapture(pointerId); } catch { /* */ } pointerId = -1; }
}

function onDblClick(e: MouseEvent): void {
  if (isUi(e.target)) return;
  if (ed.spaceDown) return;
  const under = document.elementFromPoint(e.clientX, e.clientY);
  TOOLS[doc.tool].dblclick?.(ctx(e, under));
}

function onLeave(): void { ed.cursor = null; if (!active) { ed.hover = null; ed.cutPoint = null; } }

function onWheel(e: WheelEvent): void {
  e.preventDefault();
  const s = clientToScreen(e.clientX, e.clientY);
  if (e.ctrlKey || e.metaKey) {
    const k = e.deltaMode === 1 ? 0.05 : 0.0025;
    zoomAt(Math.exp(-e.deltaY * k * (e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 50 ? 4 : 1)), s.x, s.y);
  } else {
    const f = e.deltaMode === 1 ? 16 : 1;
    doc.panX -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * f;
    doc.panY -= (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * f;
  }
}

const cursor = computed(() => {
  if (ed.spaceDown || doc.tool === 'pan') return ed.panning ? 'grabbing' : 'grab';
  if (doc.tool === 'zoom') return 'zoom-in';
  return TOOLS[doc.tool].cursor?.() ?? 'default';
});

// ── artboard + reference ──
const artboard = computed(() => {
  void doc.rev;
  const v = doc.viewBox();
  return { left: `${doc.panX + v.x * doc.zoom}px`, top: `${doc.panY + v.y * doc.zoom}px`, width: `${v.width * doc.zoom}px`, height: `${v.height * doc.zoom}px` };
});
const reference = computed(() => {
  const r = doc.reference;
  if (!r || !r.visible) return null;
  return { src: r.dataUrl, style: { left: `${doc.panX + r.x * doc.zoom}px`, top: `${doc.panY + r.y * doc.zoom}px`, width: `${r.width * doc.zoom}px`, height: `${r.height * doc.zoom}px`, opacity: String(r.opacity) } };
});

// ── inline text editor ──
watch(() => !!ed.text, (on) => { if (on) void nextTick(() => { textInput.value?.focus(); textInput.value?.select(); }); });
const textStyle = computed(() => {
  const t = ed.text;
  if (!t) return {};
  return {
    left: `${t.x}px`, top: `${t.y - t.fontPx * 0.95}px`, fontSize: `${t.fontPx}px`, lineHeight: `${t.fontPx * 1.2}px`, height: `${t.fontPx * 1.25}px`,
    color: t.color && t.color !== 'none' && !t.color.startsWith('url') ? t.color : '#111', width: `${Math.max(3, t.value.length + 2)}ch`,
  };
});

// ── status ──
const zoomPct = computed(() => `${Math.round(doc.zoom * 1000) / 10}%`);
const cursorText = computed(() => (ed.cursor ? `${Math.round(ed.cursor.x * 10) / 10}, ${Math.round(ed.cursor.y * 10) / 10}` : ''));
const selText = computed(() => { void doc.rev; const n = doc.selection.length; return n === 0 ? '' : n === 1 ? `<${doc.selection[0].localName}>` : `${n} selected`; });

// ── lifecycle ──
let ro: ResizeObserver | null = null;
let offKeys: (() => void) | null = null;
onMounted(() => {
  ed.viewport = viewport.value ?? null;
  ro = new ResizeObserver(() => {
    const v = viewport.value; if (!v) return;
    const first = !ed.vw;
    ed.vw = v.clientWidth; ed.vh = v.clientHeight;
    if (first || !fitted) { fitView(); fitted = ed.vw > 0; }
  });
  if (viewport.value) ro.observe(viewport.value);
  ed.vw = viewport.value?.clientWidth ?? 0; ed.vh = viewport.value?.clientHeight ?? 0;
  mount();
  offKeys = installShortcuts();
  // QA hook (no app data): lets the test driver reach the editor state.
  (window as unknown as { __studioEditor?: unknown }).__studioEditor = { doc, ed, fitView };
});
onBeforeUnmount(() => { ro?.disconnect(); offKeys?.(); ed.viewport = null; });
</script>

<template>
  <div class="relative flex flex-col min-h-0 min-w-0 h-full" data-canvas-area>
    <div class="flex-1 min-h-0 flex">
      <div class="relative flex-1 min-w-0 overflow-hidden bg-pebble-surface">
        <Rulers />
        <div ref="viewport" class="absolute overflow-hidden select-none" data-viewport
             style="left: 20px; top: 20px; right: 0; bottom: 0; contain: layout paint; background: var(--studio-canvas-bg, rgb(var(--ui-canvas))); touch-action: none"
             :style="{ cursor }"
             @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp" @pointercancel="onPointerUp"
             @pointerleave="onLeave" @dblclick="onDblClick" @wheel="onWheel" @contextmenu="ctxMenu?.show($event)">
          <div class="absolute bg-white pointer-events-none" :style="artboard" style="box-shadow: 0 2px 14px rgba(0,0,0,0.45), 0 0 0 1px rgba(0,0,0,0.25)" />
          <img v-if="reference" :src="reference.src" alt="" class="absolute pointer-events-none max-w-none" :style="reference.style" draggable="false" />
          <div ref="host" class="absolute inset-0" />
          <SelectionOverlay />
          <input v-if="ed.text" ref="textInput" v-model="ed.text.value" data-text-editor
                 class="absolute bg-white/70 border border-dashed border-blue-500 outline-none px-0.5 font-[sans-serif]" :style="textStyle"
                 @keydown.enter.prevent="commitText()" @keydown.esc.prevent="cancelText()" @blur="commitText()" @pointerdown.stop />
          <Breadcrumbs class="absolute left-2 top-2" />
        </div>
      </div>
      <XmlSourceView v-if="doc.xmlOpen" />
    </div>
    <ContextMenu ref="ctxMenu" />
    <BottomDock />
    <div class="h-6 shrink-0 flex items-center gap-3 px-2 text-2xs text-pebble-text-dim bg-pebble-surface border-t border-pebble-border tabular-nums" data-statusbar>
      <button type="button" class="hover:text-pebble-text" title="Fit (⌘0)" @click="fitView()">{{ zoomPct }}</button>
      <span class="w-24">{{ cursorText }}</span>
      <span>{{ selText }}</span>
      <span class="flex-1 truncate text-right" data-status>{{ doc.status }}</span>
    </div>
  </div>
</template>
