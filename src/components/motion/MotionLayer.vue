<script setup lang="ts">
/**
 * MotionLayer.vue — PAGE MOTION on the editor canvas (add-on; src/types/motion.types.ts).
 * -----------------------------------------------------------------------------
 * A 2D canvas slotted INTO Fabric's wrapper, between its lower (page) and upper (selection
 * handles) canvases, so selection handles stay on top. pointer-events: none — except in
 * the overlay erase / restore BRUSH mode, where it lifts above Fabric and takes the pointer.
 *
 *  • Not playing: the page's overlays at their FIRST FRAME (where they sit), stickers at
 *    rest (Fabric draws them as usual). Redrawn after each Fabric render (zoom, edits).
 *  • "Play motion" (motionUi.playing): overlays, animated stickers (their Fabric objects are
 *    made transparent while playing; drawn here with their pose) and the camera move,
 *    looping over the page's time on screen. A camera move draws the whole page from
 *    Fabric's lower canvas through the camera window (clamped: never past the page edge).
 *  • Brush: dabs like the photo eraser (size in screen px, hardness, opacity — committed
 *    once per stroke); each stroke saves a NEW mask PNG (alpha = keep) under
 *    .pebble_masks/ and points the overlay at it as one undo step. Erased areas are tinted.
 * A page without motion: the layer is hidden and does nothing (editing cost unchanged).
 */
import { computed, onBeforeUnmount, onMounted, watch } from 'vue';
import type { Canvas, FabricObject } from 'fabric';
import type { Decoration } from '@shared/pebble.types';
import type { OverlaySpec } from '@shared/motion.types';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useAppStore } from '@/stores/appStore';
import { loadEraseMask } from '@/engine/pageRenderer';
import { pageDuration } from '@/engine/showClock';
import { OverlayRenderer } from '@/engine/motion/overlayDraw';
import { OVERLAY_KINDS } from '@/engine/motion/overlays';
import { cameraView, pageCamera, isCameraMove } from '@/engine/motion/camera';
import { stickerAnimAt } from '@/engine/motion/stickerAnim';
import { animatedStickers, drawStickerPose, pageOverlays } from '@/engine/motion/motionCompositor';
import { isTextEntry } from '@/composables/keyboard';
import { motionRevision, motionUi } from './motionState';
import { useMotionEdits } from './useMotionEdits';

const props = defineProps<{ getCanvas: () => Canvas | null }>();
const project = useProjectStore();
const editor = useEditorStore();
const app = useAppStore();
const edits = useMotionEdits();

const page = computed(() => project.pages[editor.activePageIndex]);
const overlays = computed<OverlaySpec[]>(() => pageOverlays(page.value));
const animDecos = computed<Decoration[]>(() => animatedStickers(page.value));
const camera = computed(() => {
  const c = pageCamera(page.value, project.meta); // own, else the album default, else none
  return isCameraMove(c) ? c : undefined;
});
/** The overlay under the brush (on this page), or null. */
const brushOverlay = computed(() => (motionUi.brush.on ? page.value?.motion?.overlays?.find((o) => o.id === motionUi.selectedOverlay) ?? null : null));
const active = computed(() => !!page.value && page.value.type !== 'video' && (overlays.value.length > 0 || !!brushOverlay.value || (motionUi.playing && (animDecos.value.length > 0 || !!camera.value))));
/** An overlay that blends with the page (screen / lighter: light leak, bokeh, sparkles, fireflies):
 *  the layer then starts from a copy of the page so the blend shows as in Preview / print
 *  (on a transparent layer it would read as a plain, much stronger overlay). */
const blends = computed(() => overlays.value.some((o) => !!OVERLAY_KINDS[o.kind]?.blend));

const el = document.createElement('canvas');
el.setAttribute('data-motion-layer', '');
Object.assign(el.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none', display: 'none', touchAction: 'none' });
const renderer = new OverlayRenderer();
let fabric: Canvas | null = null;
let raf = 0;
let pending = 0;
let playStart = performance.now();
const dpr = () => Math.min(2, window.devicePixelRatio || 1);

// ── Attach to Fabric ────────────────────────────────────────────────────────────
function attach(): boolean {
  if (fabric) return true;
  const c = props.getCanvas();
  if (!c || !c.wrapperEl || !c.upperCanvasEl) return false;
  fabric = c;
  c.wrapperEl.insertBefore(el, c.upperCanvasEl);
  c.on('after:render', onFabricRender);
  schedule();
  return true;
}
let attachTries = 0;
function tryAttach() { if (!attach() && attachTries++ < 600) requestAnimationFrame(tryAttach); }
/** After each Fabric render (zoom, edits): redraw the first frame — nothing at all on pages without motion. */
function onFabricRender() {
  if (motionUi.playing || !(active.value || el.style.display !== 'none')) return;
  // A layer holding a copy of the page is redrawn at once (a frame late it would show the old page).
  if (blends.value && active.value) { if (pending) { cancelAnimationFrame(pending); pending = 0; } frame(); } else schedule();
}
function schedule() { if (!pending) pending = requestAnimationFrame(() => { pending = 0; frame(); }); }

// ── Animated stickers: hidden in Fabric while playing, drawn here ───────────────
const hidden = new Map<FabricObject, number>(); // object → its real opacity
type PebbleObj = FabricObject & { pebbleId?: string; pebbleType?: string };
function stickerObjects(): Map<string, PebbleObj> {
  const out = new Map<string, PebbleObj>();
  for (const o of (fabric?.getObjects() ?? []) as PebbleObj[]) if (o.pebbleType === 'decoration' && o.pebbleId) out.set(o.pebbleId, o);
  return out;
}
function hideAnimated(ids: Set<string>, objs: Map<string, PebbleObj>) {
  let changed = false;
  for (const [id, o] of objs) {
    if (ids.has(id)) {
      if (o.opacity !== 0) { hidden.set(o, o.opacity); o.opacity = 0; changed = true; }
    } else if (hidden.has(o)) { o.opacity = hidden.get(o)!; hidden.delete(o); changed = true; }
  }
  if (changed) fabric?.requestRenderAll();
}
function restoreHidden() {
  if (!hidden.size) return;
  for (const [o, op] of hidden) o.opacity = op;
  hidden.clear();
  fabric?.requestRenderAll();
}
const rasters = new WeakMap<FabricObject, { key: string; img: HTMLCanvasElement }>();
function rasterOf(o: PebbleObj, zoom: number): HTMLCanvasElement | null {
  const op = hidden.get(o) ?? o.opacity;
  const w = o.getScaledWidth(); const sx = Math.abs(o.scaleX || 1);
  const mult = Math.max(0.05, Math.min(4, (w * zoom * dpr()) / Math.max(1, o.width || 1) / 1));
  const key = `${o.width}|${o.height}|${sx}|${o.scaleY}|${mult.toFixed(3)}|${op}|${(o as unknown as { text?: string }).text ?? ''}`;
  const hit = rasters.get(o);
  if (hit && hit.key === key) return hit.img;
  const cur = o.opacity;
  try {
    o.opacity = op;
    const img = o.toCanvasElement({ withoutTransform: true, multiplier: mult });
    rasters.set(o, { key, img });
    return img;
  } catch { return null; } finally { o.opacity = cur; }
}

// ── Masks ───────────────────────────────────────────────────────────────────────
const maskImgs = new Map<string, HTMLImageElement | null>(); // by path (unique per save)
function maskImage(path: string | undefined): HTMLImageElement | null {
  if (!path) return null;
  if (maskImgs.has(path)) return maskImgs.get(path) ?? null;
  maskImgs.set(path, null);
  void loadEraseMask(project.meta?.sourceFolder, path).then((url) => {
    if (!url) return;
    const img = new Image();
    img.onload = () => { maskImgs.set(path, img); if (maskImgs.size > 24) maskImgs.delete(maskImgs.keys().next().value as string); schedule(); };
    img.src = url;
  });
  return null;
}

// ── Brush: the working mask of the overlay under the brush ──────────────────────
interface Working { overlayId: string; pageId: string; path: string | undefined; mask: HTMLCanvasElement; stroke: HTMLCanvasElement; ready: boolean }
let working: Working | null = null;
const MASK_MAX = 1400;
function maskSize() {
  const W = project.meta?.albumWidth ?? 3600; const H = project.meta?.albumHeight ?? 2400;
  const k = MASK_MAX / Math.max(W, H);
  return { w: Math.max(1, Math.round(W * k)), h: Math.max(1, Math.round(H * k)), k };
}
function mk(w: number, h: number) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
/** (Re)load the working mask when the brushed overlay or its stored mask changed (undo…). */
function syncWorking() {
  const ov = brushOverlay.value; const pg = page.value;
  if (!ov || !pg) { working = null; return; }
  if (working && working.overlayId === ov.id && working.pageId === pg.id && working.path === ov.mask) return;
  const { w, h } = maskSize();
  const wk: Working = { overlayId: ov.id, pageId: pg.id, path: ov.mask, mask: mk(w, h), stroke: mk(w, h), ready: !ov.mask };
  const g = wk.mask.getContext('2d')!;
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  working = wk;
  if (ov.mask) {
    void loadEraseMask(project.meta?.sourceFolder, ov.mask).then((url) => {
      if (working !== wk) return;
      if (!url) { wk.ready = true; schedule(); return; }
      const img = new Image();
      img.onload = () => { if (working !== wk) return; g.clearRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h); wk.ready = true; schedule(); };
      img.onerror = () => { wk.ready = true; };
      img.src = url;
    });
  }
}
let drawing = false; let strokeErase = true; let strokeAlpha = 1; let strokeHard = 0.4; let strokeR = 10;
let lastX = 0; let lastY = 0;
let cursor: { x: number; y: number } | null = null;
let strokeDirty = false;
let saveChain: Promise<void> = Promise.resolve();
/** Page px → mask px. */
function toMask(clientX: number, clientY: number) {
  const r = el.getBoundingClientRect();
  const vt = fabric?.viewportTransform ?? [1, 0, 0, 1, 0, 0];
  const { k } = maskSize();
  return { x: ((clientX - r.left - vt[4]) / vt[0]) * k, y: ((clientY - r.top - vt[5]) / vt[3]) * k };
}
function dab(x: number, y: number) {
  if (!working) return;
  const c = working.stroke.getContext('2d')!;
  const r = strokeR; const hard = strokeHard;
  if (hard >= 0.995) c.fillStyle = '#fff';
  else {
    const g = c.createRadialGradient(x, y, r * hard, x, y, r);
    for (let i = 0; i <= 8; i++) { const t = i / 8; g.addColorStop(t, `rgba(255,255,255,${((1 - t) * (1 - t)).toFixed(4)})`); }
    c.fillStyle = g;
  }
  c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
  strokeDirty = true;
}
function onDown(e: PointerEvent) {
  if (!brushOverlay.value || e.button !== 0) return;
  const why = edits.refusal(page.value);
  if (why) { app.toast(why, 'info', 2500); return; }
  syncWorking();
  if (!working?.ready) return;
  e.preventDefault(); e.stopPropagation();
  el.setPointerCapture(e.pointerId);
  drawing = true;
  strokeErase = motionUi.brush.mode === 'erase';
  strokeAlpha = Math.max(0.01, motionUi.brush.opacity / 100);
  strokeHard = Math.max(0, Math.min(1, motionUi.brush.hardness / 100));
  const zoom = fabric?.viewportTransform?.[0] ?? 1;
  strokeR = Math.max(0.5, (motionUi.brush.size / 2 / zoom) * maskSize().k);
  const p = toMask(e.clientX, e.clientY);
  dab(p.x, p.y); lastX = p.x; lastY = p.y;
  schedule();
}
function onMove(e: PointerEvent) {
  const r = el.getBoundingClientRect();
  cursor = { x: e.clientX - r.left, y: e.clientY - r.top };
  if (drawing) {
    const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const step = Math.max(0.35, strokeR * (0.12 + 0.18 * (1 - strokeHard)));
    for (const q of evs.length ? evs : [e]) {
      const p = toMask(q.clientX, q.clientY);
      const dx = p.x - lastX; const dy = p.y - lastY; const dist = Math.hypot(dx, dy);
      if (dist < step) continue;
      const n = Math.floor(dist / step);
      for (let i = 1; i <= n; i++) dab(lastX + (dx * i * step) / dist, lastY + (dy * i * step) / dist);
      lastX += (dx * n * step) / dist; lastY += (dy * n * step) / dist;
    }
  }
  schedule();
}
function onLeave() { cursor = null; schedule(); }
function isFullyOpaque(c: HTMLCanvasElement): boolean {
  const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return false;
  return true;
}
/** Commit the stroke ONCE at the brush opacity, then save the mask as a new file (one undo step). */
function onUp() {
  if (!drawing || !working) return;
  drawing = false;
  const wk = working;
  const mc = wk.mask.getContext('2d')!;
  mc.save();
  mc.globalAlpha = strokeAlpha;
  mc.globalCompositeOperation = strokeErase ? 'destination-out' : 'source-over';
  mc.drawImage(wk.stroke, 0, 0);
  mc.restore();
  wk.stroke.getContext('2d')!.clearRect(0, 0, wk.stroke.width, wk.stroke.height);
  strokeDirty = false;
  schedule();
  const folder = project.meta?.sourceFolder;
  if (!folder) return;
  const opaque = isFullyOpaque(wk.mask);
  const dataUrl = opaque ? '' : wk.mask.toDataURL('image/png');
  const restoring = !strokeErase;
  saveChain = saveChain.then(async () => {
    try {
      const next = opaque ? undefined : (await window.pebble.saveEraseMask(folder, `ov_${wk.overlayId}`, dataUrl, 'erase')).relativePath;
      if (working === wk) wk.path = next; // the working copy already is this mask: no reload
      edits.setOverlayMask(wk.pageId, wk.overlayId, next, restoring ? 'Restore overlay' : 'Erase overlay');
    } catch {
      app.toast('Could not save the overlay mask.', 'error');
    }
  });
}
function onKey(e: KeyboardEvent) {
  if (!motionUi.brush.on || isTextEntry(e.target)) return;
  if (e.key === '[') { motionUi.brush.size = Math.max(4, Math.round(motionUi.brush.size / 1.15)); schedule(); }
  else if (e.key === ']') { motionUi.brush.size = Math.min(500, Math.round(motionUi.brush.size * 1.15)); schedule(); }
  else if (e.key.toLowerCase() === 'e' && !e.metaKey && !e.ctrlKey) motionUi.brush.mode = 'erase';
  else if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey) motionUi.brush.mode = 'restore';
  else if (e.key === 'Escape') { motionUi.brush.on = false; e.stopImmediatePropagation(); } // (not: deselect / leave Preview)
}
el.addEventListener('pointerdown', onDown);
el.addEventListener('pointermove', onMove);
el.addEventListener('pointerup', onUp);
el.addEventListener('pointercancel', onUp);
el.addEventListener('pointerleave', onLeave);

// ── Drawing ─────────────────────────────────────────────────────────────────────
let buffer: HTMLCanvasElement | null = null;
let tint: HTMLCanvasElement | null = null;
let eff: HTMLCanvasElement | null = null;
/** The brushed overlay's mask as shown now (committed ± the stroke in progress). */
function liveMask(): HTMLCanvasElement | null {
  if (!working) return null;
  if (!drawing || !strokeDirty) return working.mask;
  if (!eff || eff.width !== working.mask.width || eff.height !== working.mask.height) eff = mk(working.mask.width, working.mask.height);
  const g = eff.getContext('2d')!;
  g.globalCompositeOperation = 'copy'; g.globalAlpha = 1; g.drawImage(working.mask, 0, 0);
  g.globalAlpha = strokeAlpha; g.globalCompositeOperation = strokeErase ? 'destination-out' : 'source-over';
  g.drawImage(working.stroke, 0, 0);
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
  return eff;
}
function maskFor(ov: OverlaySpec): CanvasImageSource | null {
  if (working && working.overlayId === ov.id && brushOverlay.value?.id === ov.id) return liveMask();
  return maskImage(ov.mask);
}

function frame() {
  if (!attach()) return;
  const f = fabric!;
  const show = active.value;
  el.style.display = show ? 'block' : 'none';
  const brush = !!brushOverlay.value;
  el.style.pointerEvents = brush ? 'auto' : 'none';
  el.style.zIndex = brush ? '3' : '';
  el.style.cursor = brush ? 'none' : '';
  const playing = motionUi.playing && show;
  if (!playing) restoreHidden();
  if (!show) return;
  const meta = project.meta;
  const pg = page.value;
  if (!meta || !pg) return;
  // Size: Fabric's CSS size, backing store at the device ratio.
  const cw = f.getWidth(); const ch = f.getHeight(); const r = dpr();
  const bw = Math.max(1, Math.round(cw * r)); const bh = Math.max(1, Math.round(ch * r));
  if (el.width !== bw || el.height !== bh) { el.width = bw; el.height = bh; }
  el.style.width = `${cw}px`; el.style.height = `${ch}px`;
  const vt = f.viewportTransform; const z = vt[0]; const ox = vt[4]; const oy = vt[5];
  const W = meta.albumWidth; const H = meta.albumHeight;
  const g = el.getContext('2d')!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
  g.clearRect(0, 0, bw, bh);

  const dur = Math.max(1, pageDuration(pg, meta));
  const t = playing ? ((performance.now() - playStart) / 1000) % dur : 0;
  const objs = playing && animDecos.value.length ? stickerObjects() : null;
  if (playing) hideAnimated(new Set(animDecos.value.map((d) => d.id)), objs ?? new Map());

  // The page frame in device px.
  const pw = Math.max(1, Math.round(W * z * r)); const ph = Math.max(1, Math.round(H * z * r));
  const useCamera = playing && !!camera.value && !brush;
  let target = g;
  if (useCamera) {
    if (!buffer || buffer.width !== pw || buffer.height !== ph) buffer = mk(pw, ph);
    target = buffer.getContext('2d')!;
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.globalAlpha = 1; target.globalCompositeOperation = 'source-over';
    target.clearRect(0, 0, pw, ph);
    const lr = f.getRetinaScaling();
    target.drawImage(f.lowerCanvasEl, ox * lr, oy * lr, W * z * lr, H * z * lr, 0, 0, pw, ph);
  } else {
    // Clip to the page: in crop mode Fabric's canvas is larger than the page (light leak / fog spill past it).
    g.save();
    g.translate(ox * r, oy * r);
    g.beginPath(); g.rect(0, 0, pw, ph); g.clip();
    if (blends.value) { const lr = f.getRetinaScaling(); g.drawImage(f.lowerCanvasEl, ox * lr, oy * lr, W * z * lr, H * z * lr, 0, 0, pw, ph); }
  }
  // Animated stickers (page px space).
  if (playing && objs) {
    target.save();
    target.scale((z * r), (z * r));
    for (const d of animDecos.value) {
      const o = objs.get(d.id);
      if (!o) continue;
      const pose = stickerAnimAt(d.anim, t);
      if (pose.alpha <= 0 || pose.scale <= 0) continue;
      const img = rasterOf(o, z);
      if (!img) continue;
      const w = o.getScaledWidth(); const h = o.getScaledHeight();
      const free = !o.group;
      const pos = free ? { x: o.left ?? d.position.x, y: o.top ?? d.position.y, rotation: o.angle ?? 0 } : d.position;
      target.save();
      drawStickerPose(target, { position: { ...d.position, x: pos.x, y: pos.y, rotation: pos.rotation } }, w, h, pose, () => target.drawImage(img, 0, 0, w, h));
      target.restore();
    }
    target.restore();
  }
  // Overlays (page frame px).
  renderer.draw(target, overlays.value, pw, ph, t, maskFor);
  // Brush: tint what is erased, so it can be seen even where the overlay is sparse.
  if (brush && working?.ready) {
    const m = liveMask();
    if (m) {
      if (!tint || tint.width !== pw || tint.height !== ph) tint = mk(pw, ph);
      const tg = tint.getContext('2d')!;
      tg.globalCompositeOperation = 'copy'; tg.fillStyle = 'rgba(255,48,96,0.28)'; tg.fillRect(0, 0, pw, ph);
      tg.globalCompositeOperation = 'destination-out'; tg.drawImage(m, 0, 0, pw, ph);
      tg.globalCompositeOperation = 'source-over';
      target.drawImage(tint, 0, 0);
    }
  }
  if (!useCamera) g.restore();
  if (useCamera && buffer) {
    const v = cameraView(camera.value, t, dur, W, H);
    g.save();
    g.translate(ox * r, oy * r);
    g.beginPath(); g.rect(0, 0, pw, ph); g.clip();
    g.translate(pw / 2, ph / 2); g.scale(v.s, v.s); g.rotate(-v.rot); g.translate(-v.cx * pw, -v.cy * ph);
    g.drawImage(buffer, 0, 0);
    g.restore();
  }
  // Brush cursor (screen px).
  if (brush && cursor) {
    g.setTransform(r, 0, 0, r, 0, 0);
    g.lineWidth = 1.5; g.strokeStyle = 'rgba(255,255,255,0.95)';
    g.beginPath(); g.arc(cursor.x, cursor.y, motionUi.brush.size / 2, 0, Math.PI * 2); g.stroke();
    g.lineWidth = 1; g.strokeStyle = 'rgba(0,0,0,0.7)';
    g.beginPath(); g.arc(cursor.x, cursor.y, motionUi.brush.size / 2 + 1.2, 0, Math.PI * 2); g.stroke();
    if (motionUi.brush.hardness < 95) {
      g.setLineDash([3, 3]); g.strokeStyle = 'rgba(255,255,255,0.6)';
      g.beginPath(); g.arc(cursor.x, cursor.y, (motionUi.brush.size / 2) * (motionUi.brush.hardness / 100), 0, Math.PI * 2); g.stroke();
      g.setLineDash([]);
    }
  }
}

function loop() {
  raf = 0;
  if (!motionUi.playing || !active.value) return;
  frame();
  raf = requestAnimationFrame(loop);
}
watch(() => motionUi.playing, (on) => {
  if (on) { playStart = performance.now(); if (!raf) raf = requestAnimationFrame(loop); } else { if (raf) cancelAnimationFrame(raf); raf = 0; restoreHidden(); schedule(); }
});
watch(active, (on) => { if (on && motionUi.playing && !raf) raf = requestAnimationFrame(loop); schedule(); });
watch(() => editor.activePageIndex, () => { playStart = performance.now(); restoreHidden(); cursor = null; schedule(); });
watch([motionRevision, () => motionUi.brush.on, () => motionUi.selectedOverlay, () => JSON.stringify(page.value?.motion ?? null)], () => { syncWorking(); schedule(); });
// Leaving the page or the overlay ends the brush.
watch(() => [page.value?.id, motionUi.selectedOverlay], () => { if (motionUi.brush.on && !brushOverlay.value) motionUi.brush.on = false; });

onMounted(() => { tryAttach(); window.addEventListener('keydown', onKey, true); });
onBeforeUnmount(() => {
  if (raf) cancelAnimationFrame(raf);
  if (pending) cancelAnimationFrame(pending);
  restoreHidden();
  fabric?.off('after:render', onFabricRender);
  el.remove();
  window.removeEventListener('keydown', onKey, true);
  motionUi.brush.on = false;
});
</script>

<template>
  <span class="hidden" aria-hidden="true" />
</template>
