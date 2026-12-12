<script setup lang="ts">
/**
 * BlendPanel.vue — the "Blend" tab of PropertiesPanel (selected photo layer).
 *
 * Works in every editor that uses PropertiesPanel (Pixart / Image Editor, album
 * editor, collage), on the selected photo and the photo directly BELOW it:
 *  • Blend mode + opacity + send to back — how this layer mixes with what is below.
 *  • Align to the photo below (same box) · Swap order.
 *  • Face restore — this photo's face, aligned (5 landmarks) and skin-tone matched
 *    onto the photo below, added as a NEW layer with a soft face mask (refine it
 *    with Erase / Restore); this layer moves to the back. One undo step.
 *    "Several people" (checkbox): every face below is matched by identity to a person
 *    in this photo or in other originals stacked in the frame, and each gets its OWN
 *    aligned face layer — the AI rarely keeps the distances between people. The
 *    single-person path is untouched when the box is off.
 *    "Change photo" (on a face layer): pick another photo of that person (one stacked in the
 *    frame, or any file) → their face there is found and fitted onto the same spot,
 *    replacing the layer — e.g. a photo where they look at the camera.
 *  • Paint in / paint out — reveal this layer only where you brush (Restore brush
 *    on a fully-hidden mask), or brush parts away.
 *  • AI edit — this photo + a prompt to the saved Image API / MCP tool (the same
 *    provider as AI Enhance), result added as a new layer on top, same box.
 * Heavy work runs in the main process (electron/ipc/blend.ipc.ts).
 *
 * WHERE: the face / paint / AI-edit tools exist only in the separate editors (Blend
 * Studio and Pixart, route /pixart). In the ALBUM a photo is one finished picture — its
 * AI version or blended edit from ai-generated / ai-edited — so there the tab keeps the
 * simple layer look (mode, opacity) and offers "Open in Blend Studio" instead.
 */
import { displayFile } from '@/engine/aiVersions';
import { useRoute } from 'vue-router';
import { ref, computed, reactive } from 'vue';
import { v4 as uuid } from 'uuid';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAppStore } from '@/stores/appStore';
import { computeImagePlacement } from '@/engine/pageRenderer';
import { defaultEffects } from '@/engine/collageComposer';
import AppSlider from '@/components/ui/AppSlider.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import type { AlbumPage, ImageBlendMode, ImageRecord, PageImage } from '@shared/pebble.types';

const project = useProjectStore();
/** Advanced blending only in the separate editors (Blend Studio / Pixart), never in the album. */
const advanced = useRoute().path === '/pixart';
const editor = useEditorStore();
const history = useHistoryStore();
const app = useAppStore();

const sel = computed(() => (editor.selectedObjectId ? project.findImage(editor.selectedObjectId) : null));
const img = computed(() => sel.value?.image ?? null);
const page = computed<AlbumPage | null>(() => sel.value?.page ?? null);
const folder = computed(() => project.meta?.sourceFolder ?? '');
const recOf = (pi: PageImage): ImageRecord | undefined => project.images.find((r) => r.relativePath === pi.filename);

/** The visible photo directly below the selected one (highest zIndex under it). */
const below = computed<PageImage | null>(() => {
  const pi = img.value; const pg = page.value;
  if (!pi || !pg) return null;
  return [...pg.images].filter((i) => i.id !== pi.id && i.visible !== false && i.zIndex <= pi.zIndex)
    .sort((a, b) => b.zIndex - a.zIndex)[0] ?? null;
});

const MODES: { value: ImageBlendMode; label: string; hint: string }[] = [
  { value: 'normal', label: 'Normal', hint: 'Covers what is below' },
  { value: 'multiply', label: 'Multiply', hint: 'Darkens — whites disappear' },
  { value: 'screen', label: 'Screen', hint: 'Lightens — blacks disappear' },
  { value: 'overlay', label: 'Overlay', hint: 'Contrast mix' },
  { value: 'soft-light', label: 'Soft light', hint: 'Gentle contrast mix' },
  { value: 'hard-light', label: 'Hard light', hint: 'Strong contrast mix' },
  { value: 'darken', label: 'Darken', hint: 'Keeps the darker pixel' },
  { value: 'lighten', label: 'Lighten', hint: 'Keeps the lighter pixel' },
  { value: 'color-dodge', label: 'Colour dodge', hint: 'Bright glow' },
  { value: 'color-burn', label: 'Colour burn', hint: 'Deep burn' },
  { value: 'difference', label: 'Difference', hint: 'Shows what changed' },
  { value: 'exclusion', label: 'Exclusion', hint: 'Softer difference' },
  { value: 'hue', label: 'Hue', hint: 'Hue of this layer only' },
  { value: 'saturation', label: 'Saturation', hint: 'Saturation of this layer only' },
  { value: 'color', label: 'Colour', hint: 'Colour of this layer, light of below' },
  { value: 'luminosity', label: 'Luminosity', hint: 'Light of this layer, colour of below' },
];

/** One undoable change of a layer's fields. */
function change(pi: PageImage, next: Partial<PageImage>, description: string) {
  const prev: Partial<PageImage> = {};
  for (const k of Object.keys(next) as (keyof PageImage)[]) (prev as Record<string, unknown>)[k] = JSON.parse(JSON.stringify(pi[k] ?? null));
  const apply = (v: Partial<PageImage>) => {
    for (const [k, val] of Object.entries(v)) {
      if (val === null || val === undefined) delete (pi as unknown as Record<string, unknown>)[k];
      else (pi as unknown as Record<string, unknown>)[k] = JSON.parse(JSON.stringify(val));
    }
    project.markDirty(); editor.requestRender();
  };
  history.run({ type: 'blend', description, execute: () => apply(next), undo: () => apply(prev) });
}
function setMode(m: ImageBlendMode) { if (img.value) change(img.value, { blendMode: m === 'normal' ? undefined : m }, `Blend: ${m}`); }
let opTimer: ReturnType<typeof setTimeout> | null = null;
function setOpacity(v: number) {
  const pi = img.value; if (!pi) return;
  pi.opacity = v / 100; project.markDirty();
  editor.requestLiveUpdate(pi.id);
  if (opTimer) clearTimeout(opTimer);
  opTimer = setTimeout(() => editor.requestRender(), 250);
}
/** Send a layer to the very back (behind everything) — "hidden" but still in Layers, alignment kept. */
function sendToBack(pi: PageImage) {
  const pg = page.value; if (!pg) return;
  const minZ = Math.min(...pg.images.map((i) => i.zIndex));
  if (pi.zIndex <= minZ && pg.images.filter((i) => i.zIndex === minZ).length === 1) return;
  change(pi, { zIndex: minZ - 1 }, 'Send layer to back');
}

/** Display box of a layer on the page (un-clipped, rotation ignored). */
function boxOf(pi: PageImage) {
  const r = recOf(pi);
  const w = r?.width || pi.position.width; const h = r?.height || pi.position.height;
  const { scale, left, top } = computeImagePlacement(pi, w, h);
  return { x: left, y: top, width: w * Math.abs(scale), height: h * Math.abs(scale), w, h, scale: Math.abs(scale) };
}
const canAlign = computed(() => !!img.value && !!below.value && !!img.value.free);
function alignToBelow() {
  const pi = img.value; const b = below.value; if (!pi || !b) return;
  const bb = boxOf(b); const rec = recOf(pi);
  const ar = rec?.width && rec?.height ? rec.width / rec.height : bb.width / bb.height;
  // Same box when the aspect matches (AI versions keep the framing); else fit inside it.
  let w = bb.width; let h = bb.height;
  if (Math.abs(ar - bb.width / bb.height) > 0.02) { if (ar > bb.width / bb.height) h = w / ar; else w = h * ar; }
  change(pi, { position: { ...pi.position, x: bb.x + (bb.width - w) / 2, y: bb.y + (bb.height - h) / 2, width: w, height: h, rotation: 0 }, manual: true }, 'Align to photo below');
}
function swapOrder() {
  const pi = img.value; const b = below.value; if (!pi || !b) return;
  const za = pi.zIndex; const zb = b.zIndex;
  const set = (a: number, c: number) => { pi.zIndex = a; b.zIndex = c; project.markDirty(); editor.requestRender(); };
  history.run({ type: 'blend', description: 'Swap layer order', execute: () => set(za === zb ? zb - 1 : zb, za), undo: () => set(za, zb) });
}

// ── Face restore ───────────────────────────────────────────────────────────
const feather = ref(14);
const tone = ref(85);
const faceSize = ref(108);
const forehead = ref(40);
const faceBusy = ref(false);
const showFaceOpts = ref(false);
const lastFace = ref<{ newId: string; srcId: string } | null>(null);
/**
 * One undo step: add `pi` on top; optionally send one layer behind everything (the face
 * source — kept in Layers with its alignment, unlike "not placed") and drop another
 * (the face layer a re-run replaces).
 */
function addLayer(pi: PageImage, backId: string | null, description: string, removeId: string | null = null) {
  const pg = page.value!;
  const back = backId ? pg.images.find((i) => i.id === backId) ?? null : null;
  const oldZ = back?.zIndex ?? 0;
  const removed = removeId ? pg.images.find((i) => i.id === removeId) ?? null : null;
  const sync = (selectId: string | null) => { if (project.project) project.syncUsage(project.project); project.markDirty(); editor.selectObject(selectId); editor.requestRender(); };
  history.run({
    type: 'blend', description,
    execute: () => {
      pg.images = pg.images.filter((i) => i.id !== removed?.id).concat(pi);
      if (back) back.zIndex = Math.min(...pg.images.filter((i) => i.id !== back.id).map((i) => i.zIndex)) - 1;
      sync(pi.id);
    },
    undo: () => { pg.images = pg.images.filter((i) => i.id !== pi.id); if (removed) pg.images.push(removed); if (back) back.zIndex = oldZ; sync(back?.id ?? null); },
  });
}
function newFreeLayer(rec: ImageRecord, box: { x: number; y: number; width: number; height: number }, z: number): PageImage {
  return {
    id: uuid(), filename: rec.relativePath, slotId: 'free', free: true,
    position: { x: box.x, y: box.y, width: box.width, height: box.height, rotation: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false },
    crop: { x: 0, y: 0, width: 1, height: 1 }, parsedLabels: rec.parsedLabels ?? {}, overrides: {}, effects: defaultEffects(),
    border: null, shadow: null, opacity: 1, zIndex: z, visible: true,
  };
}
function register(rec: ImageRecord) {
  const reg = project.project?.imageRegistry;
  if (reg && !reg.some((r) => r.relativePath === rec.relativePath)) reg.push(rec);
}
async function faceRestore() {
  const pi = img.value; const b = restoreTarget.value; const pg = page.value;
  if (!pi || !b || !pg || !folder.value || faceBusy.value) return;
  faceBusy.value = true;
  try {
    const r = await window.pebble.editorFaceLayer({
      sourceFolder: folder.value, sourceRel: displayFile(pi), targetRel: displayFile(b), // what each layer shows
      feather: feather.value / 100, toneMatch: tone.value / 100, expand: faceSize.value / 100, maskTop: forehead.value / 100,
    });
    if (!r.ok || !r.record || !r.box || !r.targetWidth) { app.toast(r.error || 'Face restore failed.', 'error', 6000); return; }
    const bb = boxOf(b);
    const k = bb.width / r.targetWidth; // target photo px → page px
    const top = Math.max(...pg.images.map((i) => i.zIndex)) + 1;
    register(r.record);
    const layer = newFreeLayer(r.record, { x: bb.x + r.box.x * k, y: bb.y + r.box.y * k, width: r.box.width * k, height: r.box.height * k }, top);
    const { relativePath } = await window.pebble.saveEraseMask(folder.value, layer.id, r.maskDataUrl!, 'erase');
    layer.eraseMask = relativePath;
    // Re-running with new settings replaces the previous face layer made from this photo.
    const prev = lastFace.value && lastFace.value.srcId === pi.id ? pg.images.find((i) => i.id === lastFace.value!.newId) : null;
    addLayer(layer, pi.id, prev ? 'Face restore again' : 'Face restore', prev?.id ?? null);
    lastFace.value = { newId: layer.id, srcId: pi.id };
    app.toast(`Face restored${r.residualPx != null ? ` (alignment error ${r.residualPx}px)` : ''} — refine the edge with Erase / restore.`, 'success', 4000);
  } catch (e) { app.toast(String((e as Error).message || e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ''), 'error', 6000); }
  finally { faceBusy.value = false; }
}
const faceSource = computed(() => (lastFace.value ? page.value?.images.find((i) => i.id === lastFace.value!.srcId) ?? null : null));

// ── Face restore: several people ──────────────────────────────────────────────
const MULTI_KEY = 'pebble.blend.severalPeople';
const multi = ref(localStorage.getItem(MULTI_KEY) === '1');
function setMulti(v: boolean) { multi.value = v; localStorage.setItem(MULTI_KEY, v ? '1' : '0'); }
/** How many people the user says are in the photo (blank = find them). */
const peopleCount = ref<number | null>(null);
const lastMulti = ref<{ ids: string[]; srcId: string } | null>(null);
type Box = { x: number; y: number; width: number; height: number };
function overlapRatio(a: Box, b: Box) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.min(a.width * a.height, b.width * b.height) : 0;
}
/** Originals: this photo first, then other photos stacked over the same spot (not face layers). */
const multiSources = computed<PageImage[]>(() => {
  const pi = img.value; const b = restoreTarget.value; const pg = page.value;
  if (!pi || !b || !pg) return [];
  const bb = boxOf(b);
  const seen = new Set([displayFile(pi), displayFile(b)]);
  const others = pg.images.filter((i) => {
    if (i.id === pi.id || i.id === b.id || i.visible === false || i.filename.includes('__face_')) return false;
    if (overlapRatio(boxOf(i), bb) <= 0.5) return false;
    const f = displayFile(i); if (seen.has(f)) return false; seen.add(f); return true;
  });
  return [pi, ...others];
});
/** One undo step: add several layers on top, send the used originals behind, drop a previous run's layers. */
function addLayers(layers: PageImage[], backIds: string[], description: string, removeIds: string[]) {
  const pg = page.value!;
  const backs = backIds.map((id) => pg.images.find((i) => i.id === id)).filter((i): i is PageImage => !!i);
  // Layer order can be renumbered after a change, so undo restores EVERY layer's zIndex.
  const before = new Map(pg.images.map((i) => [i, i.zIndex] as const));
  const removed = pg.images.filter((i) => removeIds.includes(i.id));
  const sync = (selectId: string | null) => { if (project.project) project.syncUsage(project.project); project.markDirty(); editor.selectObject(selectId); editor.requestRender(); };
  history.run({
    type: 'blend', description,
    execute: () => {
      pg.images = pg.images.filter((i) => !removeIds.includes(i.id)).concat(layers);
      const rest = pg.images.filter((i) => !backs.includes(i));
      let z = Math.min(...rest.map((i) => i.zIndex)) - 1;
      for (const b of [...backs].reverse()) { b.zIndex = z; z -= 1; }
      sync(layers[0]?.id ?? null);
    },
    undo: () => {
      const ids = new Set(layers.map((l) => l.id));
      pg.images = pg.images.filter((i) => !ids.has(i.id)).concat(removed);
      for (const [i, z] of before) i.zIndex = z;
      sync(backs[0]?.id ?? null);
    },
  });
}
async function faceRestoreMulti() {
  const pi = img.value; const b = restoreTarget.value; const pg = page.value;
  if (!pi || !b || !pg || !folder.value || faceBusy.value) return;
  const srcs = multiSources.value;
  faceBusy.value = true;
  try {
    const n = Math.round(Number(peopleCount.value) || 0);
    const r = await window.pebble.editorFaceLayers({
      sourceFolder: folder.value, sourceRels: srcs.map(displayFile), targetRel: displayFile(b), count: n > 0 ? n : undefined,
      feather: feather.value / 100, toneMatch: tone.value / 100, expand: faceSize.value / 100, maskTop: forehead.value / 100,
    });
    if (!r.ok || !r.layers?.length || !r.targetWidth) { app.toast(r.error || 'Face restore failed.', 'error', 7000); return; }
    const bb = boxOf(b);
    const k = bb.width / r.targetWidth; // target photo px → page px
    let z = Math.max(...pg.images.map((i) => i.zIndex)) + 1;
    const layers: PageImage[] = [];
    for (const l of r.layers) {
      register(l.record);
      const layer = newFreeLayer(l.record, { x: bb.x + l.box.x * k, y: bb.y + l.box.y * k, width: l.box.width * k, height: l.box.height * k }, z);
      z += 1;
      // eslint-disable-next-line no-await-in-loop
      const { relativePath } = await window.pebble.saveEraseMask(folder.value, layer.id, l.maskDataUrl, 'erase');
      layer.eraseMask = relativePath;
      layers.push(layer);
    }
    // Re-running replaces the previous set of face layers made from this photo.
    const prev = lastMulti.value && lastMulti.value.srcId === pi.id ? lastMulti.value.ids.filter((id) => pg.images.some((i) => i.id === id)) : [];
    const usedSrc = new Set(r.layers.map((l) => l.sourceRel));
    const backIds = srcs.filter((s) => s.id === pi.id || usedSrc.has(displayFile(s))).map((s) => s.id);
    addLayers(layers, backIds, prev.length ? 'Restore faces again' : `Face restore (${layers.length} people)`, prev);
    lastMulti.value = { ids: layers.map((l) => l.id), srcId: pi.id };
    const found = r.facesBelow ?? layers.length;
    const byPos = r.layers.filter((l) => l.matchedBy === 'position').length;
    const parts = [`Restored ${layers.length} of ${found} face${found === 1 ? '' : 's'}`];
    if (byPos) parts.push(`${byPos} matched by position — the AI changed ${byPos === 1 ? 'that face' : 'those faces'} a lot, check ${byPos === 1 ? 'it' : 'them'}`);
    if (r.unmatched) parts.push(`${r.unmatched} not found in the original${srcs.length > 1 ? 's' : ''}`);
    if (n > 0 && found < n) parts.push(`only ${found} of ${n} people were found below`);
    app.toast(`${parts.join(' · ')}. Each face is its own layer — refine edges with Erase / restore.`, r.unmatched || byPos || (n > 0 && found < n) ? 'info' : 'success', 8000);
  } catch (e) { app.toast(String((e as Error).message || e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ''), 'error', 6000); }
  finally { faceBusy.value = false; }
}

const isFaceLayer = computed(() => !!img.value && img.value.filename.includes('__face_'));
// ── One face at a time: restore in an area · match lighting ───────────────────
const isFace = (i: PageImage) => i.filename.includes('__face_');
/** Blend Studio's AI picture: the locked background under the selection (null elsewhere). */
const lockedBase = computed<PageImage | null>(() => {
  const pi = img.value; const pg = page.value;
  if (!pi || !pg) return null;
  const box = boxOf(pi);
  return pg.images.find((i) => i.id !== pi.id && i.background && i.locked && i.visible !== false && !isFace(i) && overlapRatio(boxOf(i), box) > 0.5) ?? null;
});
/** The AI image the faces go onto: Blend Studio's locked background (several originals may be
 *  stacked over it — a merge), else the highest visible NON-face photo under the selection. */
const faceBase = computed<PageImage | null>(() => {
  const pi = img.value; const pg = page.value;
  if (!pi || !pg) return null;
  if (lockedBase.value) return lockedBase.value;
  const under = [...pg.images].filter((i) => i.id !== pi.id && i.visible !== false && i.zIndex <= pi.zIndex && !isFace(i))
    .sort((a, b) => b.zIndex - a.zIndex)[0];
  if (under) return under;
  // The ORIGINAL after a restore sits BEHIND the AI picture: target the picture over it
  // (the locked background first, else the lowest photo covering it).
  const box = boxOf(pi);
  const over = pg.images.filter((i) => i.id !== pi.id && i.visible !== false && !isFace(i) && overlapRatio(boxOf(i), box) > 0.5);
  return over.find((i) => i.background || i.locked) ?? over.sort((a, b) => a.zIndex - b.zIndex)[0] ?? null;
});
/**
 * What face restore puts faces ONTO: the photo directly below when that is a normal photo
 * (the first run — unchanged), else the AI picture found above (the original was moved
 * behind it by an earlier restore).
 */
const restoreTarget = computed<PageImage | null>(() => lockedBase.value ?? (below.value && !isFace(below.value) ? below.value : faceBase.value));
const targetName = computed(() => (restoreTarget.value ? restoreTarget.value.filename.split('/').pop() : ''));
/** Original photos for `base`: the selection first (when it is one), then others stacked over it. */
function originalsFor(base: PageImage): PageImage[] {
  const pi = img.value; const pg = page.value;
  if (!pg) return [];
  const bb = boxOf(base);
  const seen = new Set([displayFile(base)]);
  const out: PageImage[] = [];
  const add = (i: PageImage) => { const f = displayFile(i); if (seen.has(f)) return; seen.add(f); out.push(i); };
  if (pi && pi.id !== base.id && !isFace(pi)) add(pi);
  for (const i of [...pg.images].sort((a, b) => b.zIndex - a.zIndex)) {
    if (i.id === base.id || isFace(i) || overlapRatio(boxOf(i), bb) <= 0.5) continue;
    add(i);
  }
  return out;
}
const areaBusy = ref(false);
/** Draw a box on the canvas → the ONE face inside it gets (back) its face layer. Replaces a face layer already there. */
async function restoreFaceInArea() {
  const base = faceBase.value; const pg = page.value;
  if (!base || !pg || !folder.value || faceBusy.value || areaBusy.value) return;
  const srcs = originalsFor(base);
  if (!srcs.length) { app.toast('No original photo in this frame — add the original on top first.', 'info', 5000); return; }
  const rect = await editor.pickRegion('Drag a box around the face to restore');
  if (!rect) return;
  const bb = boxOf(base);
  const region = { x: (rect.x - bb.x) / bb.width, y: (rect.y - bb.y) / bb.height, width: rect.width / bb.width, height: rect.height / bb.height };
  areaBusy.value = true;
  try {
    const r = await window.pebble.editorFaceLayers({
      sourceFolder: folder.value, sourceRels: srcs.map(displayFile), targetRel: displayFile(base), region,
      feather: feather.value / 100, toneMatch: tone.value / 100, expand: faceSize.value / 100, maskTop: forehead.value / 100,
    });
    if (!r.ok || !r.layers?.length || !r.targetWidth) { app.toast(r.error || 'Face restore failed.', 'error', 7000); return; }
    const l = r.layers[0];
    const k = bb.width / r.targetWidth;
    register(l.record);
    const box = { x: bb.x + l.box.x * k, y: bb.y + l.box.y * k, width: l.box.width * k, height: l.box.height * k };
    const layer = newFreeLayer(l.record, box, Math.max(...pg.images.map((i) => i.zIndex)) + 1);
    const { relativePath } = await window.pebble.saveEraseMask(folder.value, layer.id, l.maskDataUrl, 'erase');
    layer.eraseMask = relativePath;
    // A face layer already sitting on that face is replaced (same undo step).
    const replace = pg.images.filter((i) => isFace(i) && overlapRatio(boxOf(i), box) > 0.5).map((i) => i.id);
    const usedSrc = srcs.filter((s) => displayFile(s) === l.sourceRel && s.zIndex > base.zIndex).map((s) => s.id);
    addLayers([layer], usedSrc, replace.length ? 'Restore face in area (replace)' : 'Restore face in area', replace);
    app.toast(`Face restored${l.matchedBy === 'position' ? ' (matched by position — the AI changed this face a lot, check it)' : ''}. Match lighting is in this panel for the new face.`, l.matchedBy === 'position' ? 'info' : 'success', 6000);
  } catch (e) { app.toast(String((e as Error).message || e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ''), 'error', 6000); }
  finally { areaBusy.value = false; }
}

// ── Change photo: the same person's face from ANOTHER photo, same spot ──────────
const changeBusy = ref(false);
/** Photos stacked in this frame the face could come from (the merge's sources, other originals). */
const changeChoices = computed<PageImage[]>(() => (isFaceLayer.value && faceBase.value ? originalsFor(faceBase.value) : []));
const thumbs = reactive<Record<string, string>>({});
function thumbOf(pi: PageImage): string {
  const t = recOf(pi)?.thumbnailPath;
  if (t && thumbs[t] === undefined) { thumbs[t] = ''; window.pebble.readImageBase64(t).then((d) => { thumbs[t] = d; }).catch(() => {}); }
  return t ? thumbs[t] : '';
}
/**
 * Replace the selected face layer with this person's face from `rel` (or a photo picked now):
 * the face in the middle of the layer is found on the AI picture, the most similar face of
 * the chosen photo is fitted onto it (5-point alignment, mask, skin tone). One undo step.
 */
async function changeFacePhoto(rel?: string) {
  const pi = img.value; const base = faceBase.value; const pg = page.value;
  if (!pi || !base || !pg || !folder.value || changeBusy.value || faceBusy.value || areaBusy.value) return;
  const srcRel = rel ?? await window.pebble.editorPickFacePhoto(folder.value);
  if (!srcRel) return;
  const bb = boxOf(base); const lb = boxOf(pi);
  // The face sits in the middle of its layer: look only there (neighbours' faces stay out).
  const cx = lb.x + lb.width / 2; const cy = lb.y + lb.height / 2;
  const rw = lb.width * 0.6; const rh = lb.height * 0.6;
  const region = { x: (cx - rw / 2 - bb.x) / bb.width, y: (cy - rh / 2 - bb.y) / bb.height, width: rw / bb.width, height: rh / bb.height };
  changeBusy.value = true;
  try {
    const r = await window.pebble.editorFaceLayers({
      sourceFolder: folder.value, sourceRels: [srcRel], targetRel: displayFile(base), region, anyFace: true,
      feather: feather.value / 100, toneMatch: tone.value / 100, expand: faceSize.value / 100, maskTop: forehead.value / 100,
    });
    if (!r.ok || !r.layers?.length || !r.targetWidth) { app.toast(r.error || 'Could not use that photo.', 'error', 7000); return; }
    const l = r.layers[0];
    const k = bb.width / r.targetWidth;
    register(l.record);
    const layer = newFreeLayer(l.record, { x: bb.x + l.box.x * k, y: bb.y + l.box.y * k, width: l.box.width * k, height: l.box.height * k }, pi.zIndex);
    const { relativePath } = await window.pebble.saveEraseMask(folder.value, layer.id, l.maskDataUrl, 'erase');
    layer.eraseMask = relativePath;
    addLayers([layer], [], 'Change face photo', [pi.id]);
    const name = srcRel.split('/').pop();
    app.toast(l.matchedBy === 'closest'
      ? `Face taken from ${name} (not recognised for sure — the most similar face in it). Match lighting if it needs it.`
      : `Face taken from ${name}. Match lighting if it needs it.`, l.matchedBy === 'closest' ? 'info' : 'success', 6000);
  } catch (e) { app.toast(String((e as Error).message || e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ''), 'error', 6000); }
  finally { changeBusy.value = false; }
}

const lightStrength = ref(100);
const lightBusy = ref(false);
const isLit = computed(() => !!img.value && /_lit_\d+\.png$/i.test(img.value.filename));
/** Match the selected face layer's lighting, temperature and saturation to the AI face under it. */
async function matchLighting() {
  const pi = img.value; const base = faceBase.value;
  if (!pi || !base || !folder.value || !isFaceLayer.value || lightBusy.value) return;
  const bb = boxOf(base); const lb = boxOf(pi);
  lightBusy.value = true;
  try {
    const r = await window.pebble.editorFaceRelight({
      sourceFolder: folder.value, faceRel: pi.filename, maskRel: pi.eraseMask ?? null, targetRel: displayFile(base),
      region: { x: (lb.x - bb.x) / bb.width, y: (lb.y - bb.y) / bb.height, width: lb.width / bb.width, height: lb.height / bb.height },
      strength: lightStrength.value / 100,
    });
    if (!r.ok || !r.record) { app.toast(r.error || 'Match lighting failed.', 'error', 6000); return; }
    register(r.record);
    change(pi, { filename: r.record.relativePath }, 'Match lighting');
    if (project.project) project.syncUsage(project.project);
    app.toast('Lighting matched to the AI image — undo to compare, or change the strength and match again.', 'success', 4000);
  } catch (e) { app.toast(String((e as Error).message || e), 'error', 6000); }
  finally { lightBusy.value = false; }
}
/** Back to the face as restored (before Match lighting). */
function unlight() {
  const pi = img.value; if (!pi || !isLit.value) return;
  const base = pi.filename.replace(/_lit_\d+(\.png)$/i, '$1');
  const known = project.project?.imageRegistry.some((r) => r.relativePath === base);
  if (!known) { app.toast('The un-lit face file is not in this project any more.', 'info', 4000); return; }
  change(pi, { filename: base }, 'Undo match lighting');
}


// ── Paint in / out ─────────────────────────────────────────────────────────
async function paintIn() {
  const pi = img.value; if (!pi || !folder.value) return;
  const rec = recOf(pi);
  const k = Math.min(1, 2048 / Math.max(rec?.width || 2048, rec?.height || 2048));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round((rec?.width || 2048) * k)); c.height = Math.max(1, Math.round((rec?.height || 2048) * k));
  const { relativePath } = await window.pebble.saveEraseMask(folder.value, pi.id, c.toDataURL('image/png'), 'erase');
  editor.setEraseMask(pi, relativePath, 'Hide layer to paint it in');
  editor.openCutout(pi.filename, pi.id);
  app.toast('The layer is hidden — choose Restore and paint where it should show.', 'info', 4500);
}
function paintOut() { const pi = img.value; if (pi) editor.openCutout(pi.filename, pi.id); }

// ── AI edit ────────────────────────────────────────────────────────────────
const aiPrompt = ref('');
const aiBusy = ref(false);
async function aiEdit() {
  const pi = img.value; const pg = page.value;
  if (!pi || !pg || !folder.value || aiBusy.value || !aiPrompt.value.trim()) return;
  aiBusy.value = true;
  try {
    const r = await window.pebble.editorAiEdit({ sourceFolder: folder.value, rel: displayFile(pi), prompt: aiPrompt.value.trim() });
    if (!r.ok || !r.record) { app.toast(r.error || 'AI edit failed.', 'error', 7000); return; }
    register(r.record);
    const bb = boxOf(pi);
    const top = Math.max(...pg.images.map((i) => i.zIndex)) + 1;
    addLayer(newFreeLayer(r.record, { x: bb.x, y: bb.y, width: bb.width, height: bb.height }, top), null, 'AI edit');
    app.toast(`AI edit added as a new layer${r.elapsedMs ? ` (${Math.round(r.elapsedMs / 1000)} s)` : ''}.`, 'success', 3500);
  } catch (e) { app.toast(String((e as Error).message || e), 'error', 6000); }
  finally { aiBusy.value = false; }
}
</script>

<template>
  <div v-if="img" class="space-y-4">
    <section class="space-y-2">
      <div class="pa-section">Blend mode</div>
      <select class="pa-input w-full" :value="img.blendMode ?? 'normal'" @change="setMode(($event.target as HTMLSelectElement).value as ImageBlendMode)">
        <option v-for="m in MODES" :key="m.value" :value="m.value">{{ m.label }} — {{ m.hint }}</option>
      </select>
      <AppSlider label="Opacity" :min="0" :max="100" :reset-to="100" :model-value="Math.round(img.opacity * 100)" unit="%" @update:model-value="setOpacity" />
      <button type="button" class="pa-btn w-full" title="Put this layer behind everything — it stays in Layers, drag it up there to bring it back" @click="sendToBack(img)">
        <AppIcon name="arrow-down" :size="14" />Send to back
      </button>
    </section>

    <!-- Album: one finished picture per photo — blending happens in Blend Studio. -->
    <p v-if="!advanced" class="pa-hint">Face blending (real faces onto an AI version, lighting, AI edit) is done outside the album: with this photo selected, click <b class="text-pebble-text">Enhance</b> in the top bar → Blend Studio. The result comes back here as one picture.</p>

    <template v-if="advanced">
    <section class="space-y-2">
      <div class="pa-section">Paint it in or out</div>
      <div class="flex gap-2">
        <button type="button" class="pa-btn flex-1" title="Hide this layer, then paint it back only where you want it (Restore brush)" @click="paintIn"><AppIcon name="brush" :size="14" />Paint in</button>
        <button type="button" class="pa-btn flex-1" title="Brush parts of this layer away (Erase brush) — restore anytime" @click="paintOut"><AppIcon name="eraser" :size="14" />Paint out</button>
      </div>
      <p class="pa-hint">Blend two versions by hand: put one on top, then paint where it shows.</p>
    </section>

    <section class="space-y-2">
      <div class="pa-section">With the photo below</div>
      <template v-if="below || restoreTarget">
        <span data-face-restore />
        <div v-if="isFaceLayer" class="rounded-md border border-pebble-border p-2 space-y-1.5">
          <div class="text-xs font-medium text-pebble-text">This face</div>
          <div class="space-y-1">
            <div class="text-2xs text-pebble-text-dim">Change photo — take this person's face from:</div>
            <div class="flex flex-wrap gap-1">
              <button v-for="c in changeChoices" :key="c.id" type="button" data-face-choice
                      class="w-11 h-11 rounded border border-pebble-border hover:border-pebble-accent overflow-hidden bg-pebble-bg disabled:opacity-50"
                      :disabled="changeBusy" :title="`Use this person's face from ${c.filename.split('/').pop()}`" @click="changeFacePhoto(displayFile(c))">
                <img v-if="thumbOf(c)" :src="thumbOf(c)" class="w-full h-full object-cover pointer-events-none" />
                <span v-else class="text-[9px] leading-3 px-0.5 break-all">{{ c.filename.split('/').pop() }}</span>
              </button>
              <button type="button" data-face-upload class="w-11 h-11 rounded border border-dashed border-pebble-border hover:border-pebble-accent flex items-center justify-center disabled:opacity-50"
                      :disabled="changeBusy" title="Pick any photo of this person (e.g. one where they look at the camera) — their face is found and put in this exact spot"
                      @click="changeFacePhoto()"><AppIcon name="image-plus" :size="14" /></button>
            </div>
            <p v-if="changeBusy" class="pa-hint">Finding the face and fitting it…</p>
          </div>
          <AppButton class="w-full" size="sm" icon="sun" :disabled="lightBusy || !faceBase"
                     title="Match this face's light, warmth and colour to the AI picture under it — the AI's own rendering of this person is the reference, so the face sits in the new scene"
                     @click="matchLighting">{{ lightBusy ? 'Matching…' : isLit ? 'Match lighting again' : 'Match lighting' }}</AppButton>
          <AppSlider label="Strength" :min="0" :max="100" :reset-to="100" v-model="lightStrength" unit="%" />
          <button v-if="isLit" type="button" class="text-2xs text-pebble-text-dim hover:text-pebble-text underline-offset-2 hover:underline" @click="unlight">Back to the face as restored</button>
          <p class="pa-hint">Brightness, warmth, saturation and the light's direction (a brighter side, a warm cast) are taken from the AI face below; the original's eyes, smile and detail stay. Always from the restored face — matching again never stacks.</p>
        </div>
        <p v-if="restoreTarget" class="pa-hint truncate" :title="restoreTarget.filename">{{ restoreTarget === below ? 'Below' : 'Faces go onto' }}: <b class="text-pebble-text">{{ targetName }}</b></p>
        <div v-if="below" class="flex gap-2">
          <button type="button" class="pa-btn flex-1" :disabled="!canAlign" :title="canAlign ? 'Same position and size as the photo below' : 'Only for photos placed on top (free photos)'" @click="alignToBelow"><AppIcon name="align-center" :size="14" />Align</button>
          <button type="button" class="pa-btn flex-1" title="Swap this layer with the one below" @click="swapOrder"><AppIcon name="layers" :size="14" />Swap order</button>
        </div>
        <label class="flex items-center gap-2 text-xs text-pebble-text cursor-pointer select-none"
               title="For group photos: every person below gets their own face layer, matched by who they are and aligned on their own">
          <input type="checkbox" :checked="multi" @change="setMulti(($event.target as HTMLInputElement).checked)" />Several people in the photo
        </label>
        <div v-if="multi" class="space-y-1 pl-5">
          <label class="flex items-center gap-2 text-xs text-pebble-text-dim">People in the photo
            <input v-model.number="peopleCount" type="number" min="2" max="40" step="1" class="pa-input w-16 text-xs" placeholder="Auto"
                   title="How many people are in the photo — helps find small or turned faces and makes it faster. Leave blank to find them automatically." />
          </label>
          <p class="pa-hint">Originals: <b class="text-pebble-text">{{ multiSources.length }}</b> photo{{ multiSources.length === 1 ? '' : 's' }} (this one{{ multiSources.length > 1 ? ' + others stacked in this frame' : '' }}). If someone is missing from this photo, stack another original that has them in this frame too.</p>
        </div>
        <AppButton v-if="multi" class="w-full" icon="sparkles" :disabled="faceBusy || isFaceLayer"
                   :title="isFaceLayer ? 'This layer is already a restored face' : 'Find every face below, match each person to the original(s) and fit each face on its own'"
                   @click="faceRestoreMulti">{{ faceBusy ? 'Finding and matching faces…' : lastMulti && lastMulti.srcId === img.id ? 'Restore faces again' : 'Restore all faces onto photo below' }}</AppButton>
        <AppButton v-else class="w-full" icon="sparkles" :disabled="faceBusy || isFaceLayer"
                   :title="isFaceLayer ? 'This layer is already a restored face' : 'Put THIS photo\'s face onto the photo below — aligned, skin tone matched, soft edge'"
                   @click="faceRestore">{{ faceBusy ? 'Finding faces…' : lastFace && faceSource?.id === img.id ? 'Restore face again' : 'Face restore onto photo below' }}</AppButton>
        <button type="button" class="pa-btn w-full" :disabled="areaBusy || faceBusy || !faceBase"
                title="Draw a box around one face on the picture — that face is found, matched to the right person in the original and put back (replaces a face layer already there)"
                @click="restoreFaceInArea"><AppIcon name="crop" :size="14" />{{ areaBusy ? 'Restoring that face…' : 'Restore a face in an area…' }}</button>
        <button type="button" class="flex items-center gap-1 text-2xs text-pebble-text-dim hover:text-pebble-text" @click="showFaceOpts = !showFaceOpts">
          <AppIcon :name="showFaceOpts ? 'chevron-down' : 'chevron-right'" :size="12" />Face options
        </button>
        <div v-if="showFaceOpts" class="space-y-1.5 pl-3">
          <AppSlider label="Soft edge" :min="0" :max="40" :reset-to="14" v-model="feather" unit="%" />
          <AppSlider label="Skin tone match" :min="0" :max="100" :reset-to="85" v-model="tone" unit="%" />
          <AppSlider label="Face area" :min="85" :max="150" :reset-to="108" v-model="faceSize" unit="%" />
          <AppSlider label="Forehead" :min="0" :max="80" :reset-to="40" v-model="forehead" unit="%" />
          <p class="pa-hint">Change, then “Restore again” — it replaces the previous face layer(s).</p>
        </div>
        <p class="pa-hint">Needs a face in both photos. The face becomes a new layer with a soft mask (refine it with Erase / restore); this photo moves to the back.</p>
      </template>
      <p v-else class="pa-hint">Put this photo on top of another one to align, swap or restore a face.</p>
    </section>

    <section class="space-y-2">
      <div class="pa-section">AI edit</div>
      <textarea v-model="aiPrompt" class="pa-input w-full min-h-[60px] resize-y text-xs" placeholder="e.g. make the sky a dramatic sunset · remove the people in the background" />
      <AppButton class="w-full" variant="secondary" icon="sparkles" :disabled="aiBusy || !aiPrompt.trim()" @click="aiEdit">{{ aiBusy ? 'Editing… (up to a minute)' : 'AI edit → new layer' }}</AppButton>
      <p class="pa-hint">Uses the Image API / MCP tool saved in AI Enhance. The result lands on top, same size — blend it with the tools above.</p>
    </section>
    </template>
  </div>
</template>
