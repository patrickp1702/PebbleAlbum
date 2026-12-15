<script setup lang="ts">
/**
 * Rulers — horizontal + vertical rulers in user units following zoom/pan, with
 * the selection's extent highlighted and a cursor tick. The corner button fits
 * the artboard. Lives in the 20 px gutter left/top of the viewport.
 */
import { onBeforeUnmount, onMounted, ref, watchEffect } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import { ed, fitView } from './state';
import { beginGuideDrag } from './guides';

const SIZE = 20;
const doc = useDocStore();
const top = ref<HTMLCanvasElement>();
const left = ref<HTMLCanvasElement>();

function cssColor(name: string, alpha = 1): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(`--ui-${name}`).trim();
  return v ? `rgb(${v} / ${alpha})` : alpha < 1 ? `rgba(128,128,128,${alpha})` : '#888';
}

function niceStep(zoom: number): number {
  const minPx = 60;
  const raw = minPx / zoom;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

function fmtLabel(v: number): string {
  const r = Math.round(v * 1000) / 1000;
  return String(Object.is(r, -0) ? 0 : r);
}

function draw(): void {
  const z = doc.zoom, px = doc.panX, py = doc.panY;
  void doc.rev; void doc.selection;
  const cur = ed.cursor;
  const sel = doc.selectionBBox();
  const dpr = window.devicePixelRatio || 1;
  const bg = cssColor('panel'), fg = cssColor('text-dim'), line = cssColor('border-strong'), accent = cssColor('accent', 0.28), accentLine = cssColor('accent');
  const step = niceStep(z);
  const minor = step * z >= 100 ? step / 10 : step / 5;
  for (const [cv, horiz] of [[top.value, true], [left.value, false]] as const) {
    if (!cv) continue;
    const len = horiz ? ed.vw : ed.vh;
    const w = horiz ? len : SIZE, h = horiz ? SIZE : len;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.max(1, Math.round(w * dpr)); cv.height = Math.max(1, Math.round(h * dpr));
      cv.style.width = `${w}px`; cv.style.height = `${h}px`;
    }
    const g = cv.getContext('2d');
    if (!g) continue;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = bg; g.fillRect(0, 0, w, h);
    const off = horiz ? px : py;
    // selection band
    if (sel) {
      const a = (horiz ? sel.x : sel.y) * z + off, b = (horiz ? sel.x + sel.width : sel.y + sel.height) * z + off;
      g.fillStyle = accent;
      if (horiz) g.fillRect(a, 0, b - a, SIZE); else g.fillRect(0, a, SIZE, b - a);
    }
    g.strokeStyle = line; g.lineWidth = 1;
    g.beginPath();
    if (horiz) { g.moveTo(0, SIZE - 0.5); g.lineTo(w, SIZE - 0.5); } else { g.moveTo(SIZE - 0.5, 0); g.lineTo(SIZE - 0.5, h); }
    g.stroke();
    const u0 = -off / z, u1 = (len - off) / z;
    g.beginPath();
    g.strokeStyle = fg;
    for (let v = Math.floor(u0 / minor) * minor; v <= u1; v += minor) {
      const s = Math.round(v * z + off) + 0.5;
      const major = Math.abs(v / step - Math.round(v / step)) < 1e-6;
      const t = major ? 10 : (Math.abs((v * 2) / step - Math.round((v * 2) / step)) < 1e-6 ? 6 : 4);
      if (horiz) { g.moveTo(s, SIZE); g.lineTo(s, SIZE - t); } else { g.moveTo(SIZE, s); g.lineTo(SIZE - t, s); }
    }
    g.stroke();
    g.fillStyle = fg;
    g.font = '9px system-ui, -apple-system, sans-serif';
    for (let v = Math.floor(u0 / step) * step; v <= u1; v += step) {
      const s = Math.round(v * z + off);
      const label = fmtLabel(v);
      if (horiz) { g.fillText(label, s + 3, 9); }
      else { g.save(); g.translate(9, s - 3); g.rotate(-Math.PI / 2); g.fillText(label, 0, 0); g.restore(); }
    }
    if (cur) {
      const s = Math.round((horiz ? cur.x : cur.y) * z + off) + 0.5;
      g.strokeStyle = accentLine; g.beginPath();
      if (horiz) { g.moveTo(s, 0); g.lineTo(s, SIZE); } else { g.moveTo(0, s); g.lineTo(SIZE, s); }
      g.stroke();
    }
  }
}

let stop: (() => void) | null = null;
onMounted(() => { stop = watchEffect(draw, { flush: 'post' }); });
onBeforeUnmount(() => stop?.());
</script>

<template>
  <button type="button" class="absolute left-0 top-0 w-5 h-5 bg-pebble-surface border-r border-b border-pebble-border-strong hover:bg-pebble-hover"
          title="Fit artboard (⌘0)" aria-label="Fit artboard" @click="fitView()" />
  <canvas ref="top" class="absolute top-0" style="left: 20px; cursor: row-resize" title="Drag down to add a guide" data-ruler="top" @pointerdown="beginGuideDrag('y', $event)" />
  <canvas ref="left" class="absolute left-0" style="top: 20px; cursor: col-resize" title="Drag right to add a guide" data-ruler="left" @pointerdown="beginGuideDrag('x', $event)" />
</template>
