<script setup lang="ts">
/**
 * BlendPanel.vue — blending for the selected photo layer, in two parts:
 *  • part="look" (PropertiesPanel → Style → Blend, every editor): blend mode, opacity,
 *    send to back.
 *  • part="tools" (the Blend tab — photo editors only, route /pixart: Pixart, Image Editor,
 *    Blend Studio):
 *    – Faces. Faces come from the FACE PHOTOS (Faces tab; Blend Studio starts it with the
 *      original(s)) and from originals stacked in the frame, and go onto the target: Blend
 *      Studio's locked AI background, the photo below a photo placed on top (the original
 *      one-person flow, unchanged), or the MAIN photo itself (no AI: swap in better faces).
 *      "Several people" matches each person by identity and fits each face on its own.
 *      "Replace a face in an area" draws a box around one face. On a face layer: Change
 *      photo (click a face photo, or add one — that person's face is fitted onto the same
 *      spot) and Match lighting.
 *    – Paint in / out · Align / Swap with the photo below · AI edit (new layer).
 * Heavy work runs in the main process (electron/ipc/blend.ipc.ts).
 */
import { displayFile } from '@/engine/aiVersions';
import { facePhotos, pickFacePhotos } from '@/composables/facePhotos';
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
import SavedPrompts from '@/components/enhance/SavedPrompts.vue';
import type { AlbumPage, ImageBlendMode, ImageRecord, PageImage } from '@shared/pebble.types';

/** 'look' = blend mode / opacity (Style tab, every editor); 'tools' = faces, paint, AI edit (photo editors). */
const props = withDefaults(defineProps<{ part?: 'look' | 'tools' }>(), { part: 'tools' });
const part = computed(() => props.part);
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

// ── Faces ──────────────────────────────────────────────────────────────────
// Faces come from FACE PHOTOS (the Faces tab — in Blend Studio it starts with the original(s))
// plus any original photo stacked in this frame, and go onto the TARGET:
//  • Blend Studio: the locked AI background (the selection is an original on top of it);
//  • a photo placed on top of another (free): the photo below — the first flow, unchanged;
//  • the main photo itself (photo editor, no AI): faces from the face photos replace its faces.
const feather = ref(14);
const tone = ref(85);
const faceSize = ref(108);
const forehead = ref(40);
const faceBusy = ref(false);
const showFaceOpts = ref(false);
const lastFace = ref<{ newId: string; srcId: string } | null>(null);
const isFace = (i: PageImage) => i.filename.includes('__face_');
const isFaceLayer = computed(() => !!img.value && isFace(img.value));
type Box = { x: number; y: number; width: number; height: number };
function overlapRatio(a: Box, b: Box) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.min(a.width * a.height, b.width * b.height) : 0;
}
/** Blend Studio's AI picture: the locked background under the selection (null elsewhere). */
const lockedBase = computed<PageImage | null>(() => {
  const pi = img.value; const pg = page.value;
  if (!pi || !pg) return null;
  const box = boxOf(pi);
  return pg.images.find((i) => i.id !== pi.id && i.background && i.locked && i.visible !== false && !isFace(i) && overlapRatio(boxOf(i), box) > 0.5) ?? null;
});
/** The photo the faces go ONTO (see above). For a face layer: the photo under it. */
const faceTarget = computed<PageImage | null>(() => {
  const pi = img.value; const pg = page.value;
  if (!pi || !pg) return null;
  if (lockedBase.value) return lockedBase.value;
  const others = pg.images.filter((i) => i.id !== pi.id && i.visible !== false && !isFace(i));
  if (isFace(pi)) return [...others].filter((i) => i.zIndex <= pi.zIndex).sort((a, b) => b.zIndex - a.zIndex)[0] ?? null;
  if (!pi.free) return pi; // the main (slotted) photo
  if (below.value && !isFace(below.value)) return below.value;
  // A photo on top that an earlier restore sent behind: the picture now covering it.
  const box = boxOf(pi);
  return others.filter((i) => overlapRatio(boxOf(i), box) > 0.5).sort((a, b) => a.zIndex - b.zIndex)[0] ?? pi;
});
const targetIsSelf = computed(() => !!img.value && faceTarget.value?.id === img.value.id);
const targetName = computed(() => (faceTarget.value ? faceTarget.value.filename.split('/').pop() : ''));
/** Originals stacked over the target (not face layers) — they hold faces too. */
const stacked = computed<PageImage[]>(() => {
  const t = faceTarget.value; const pg = page.value;
  if (!t || !pg) return [];
  const tb = boxOf(t);
  return [...pg.images].sort((a, b) => b.zIndex - a.zIndex)
    .filter((i) => i.id !== t.id && i.visible !== false && !isFace(i) && overlapRatio(boxOf(i), tb) > 0.5);
});
/** Every photo faces can come from (relative paths, no duplicates, never the target):
 *  the selected original first, then the face photos, then other stacked originals. */
const faceSources = computed<string[]>(() => {
  const pi = img.value; const t = faceTarget.value;
  if (!pi || !t) return [];
  const out: string[] = [];
  const add = (rel: string) => { if (rel && rel !== displayFile(t) && !out.includes(rel)) out.push(rel); };
  if (!isFace(pi) && pi.id !== t.id) add(displayFile(pi));
  for (const r of facePhotos.value) add(r);
  for (const i of stacked.value) add(displayFile(i));
  return out;
});
const thumbs = reactive<Record<string, string>>({});
function thumbOf(rel: string): string {
  const t = project.images.find((r) => r.relativePath === rel)?.thumbnailPath;
  if (t && thumbs[t] === undefined) { thumbs[t] = ''; window.pebble.readImageBase64(t).then((d) => { thumbs[t] = d; }).catch(() => {}); }
  return t ? thumbs[t] : '';
}
const errText = (e: unknown) => String((e as Error)?.message || e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
const addingFaces = ref(false);
async function addFacePhotos(): Promise<string[]> {
  if (addingFaces.value) return [];
  addingFaces.value = true;
  try { return await pickFacePhotos(); } catch (e) { app.toast(errText(e), 'error', 5000); return []; }
  finally { addingFaces.value = false; }
}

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
function newFreeLayer(rec: ImageRecord, box: Box, z: number): PageImage {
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
const faceOpts = () => ({ feather: feather.value / 100, toneMatch: tone.value / 100, expand: faceSize.value / 100, maskTop: forehead.value / 100 });

/** One person: THIS photo's face onto the photo below (the original flow, unchanged). */
async function faceRestore() {
  const pi = img.value; const b = faceTarget.value; const pg = page.value;
  if (!pi || !b || !pg || !folder.value || faceBusy.value) return;
  faceBusy.value = true;
  try {
    const r = await window.pebble.editorFaceLayer({ sourceFolder: folder.value, sourceRel: displayFile(pi), targetRel: displayFile(b), ...faceOpts() });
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
    app.toast('Face restored — refine the edge with Erase / restore.', 'success', 3500);
  } catch (e) { app.toast(errText(e), 'error', 6000); }
  finally { faceBusy.value = false; }
}

// Several people (checkbox) — and the main photo with face photos (always this path).
const MULTI_KEY = 'pebble.blend.severalPeople';
const multi = ref(localStorage.getItem(MULTI_KEY) === '1');
function setMulti(v: boolean) { multi.value = v; localStorage.setItem(MULTI_KEY, v ? '1' : '0'); }
/** How many people the user says are in the photo (blank = find them). */
const peopleCount = ref<number | null>(null);
const lastMulti = ref<{ ids: string[]; srcId: string } | null>(null);
/** Every face on the target (or just the largest, one-person mode on the main photo), each
 *  matched to its person in the face sources and fitted on its own. */
async function faceRestoreMulti() {
  const pi = img.value; const b = faceTarget.value; const pg = page.value;
  if (!pi || !b || !pg || !folder.value || faceBusy.value) return;
  const srcs = faceSources.value;
  if (!srcs.length) { app.toast('Add face photos first (Faces tab, or + here).', 'info', 4500); return; }
  faceBusy.value = true;
  try {
    const n = multi.value ? Math.round(Number(peopleCount.value) || 0) : 1;
    const r = await window.pebble.editorFaceLayers({ sourceFolder: folder.value, sourceRels: srcs, targetRel: displayFile(b), count: n > 0 ? n : undefined, ...faceOpts() });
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
    // Originals on the page that gave a face (and the selection, when it isn't the target) go behind.
    const usedSrc = new Set(r.layers.map((l) => l.sourceRel));
    const backIds = pg.images.filter((s) => s.id !== b.id && !isFace(s) && (s.id === pi.id || (usedSrc.has(displayFile(s)) && s.zIndex > b.zIndex))).map((s) => s.id);
    addLayers(layers, backIds, prev.length ? 'Restore faces again' : `Face restore (${layers.length})`, prev);
    lastMulti.value = { ids: layers.map((l) => l.id), srcId: pi.id };
    const found = r.facesBelow ?? layers.length;
    const byPos = r.layers.filter((l) => l.matchedBy === 'position').length;
    const parts = [`Restored ${layers.length} of ${found} face${found === 1 ? '' : 's'}`];
    if (byPos) parts.push(`${byPos} matched by position — check ${byPos === 1 ? 'it' : 'them'}`);
    if (r.unmatched) parts.push(`${r.unmatched} not in the face photos`);
    if (n > 1 && found < n) parts.push(`only ${found} of ${n} people found`);
    app.toast(`${parts.join(' · ')}.`, r.unmatched || byPos || (n > 1 && found < n) ? 'info' : 'success', 6000);
  } catch (e) { app.toast(errText(e), 'error', 6000); }
  finally { faceBusy.value = false; }
}

const areaBusy = ref(false);
/** Draw a box on the canvas → the ONE face inside it gets (back) its face layer. Replaces a face layer already there. */
async function restoreFaceInArea() {
  const base = faceTarget.value; const pg = page.value;
  if (!base || !pg || !folder.value || faceBusy.value || areaBusy.value) return;
  const srcs = faceSources.value;
  if (!srcs.length) { app.toast('Add face photos first (Faces tab, or + here).', 'info', 4500); return; }
  const rect = await editor.pickRegion('Drag a box around the face');
  if (!rect) return;
  const bb = boxOf(base);
  const region = { x: (rect.x - bb.x) / bb.width, y: (rect.y - bb.y) / bb.height, width: rect.width / bb.width, height: rect.height / bb.height };
  areaBusy.value = true;
  try {
    const r = await window.pebble.editorFaceLayers({ sourceFolder: folder.value, sourceRels: srcs, targetRel: displayFile(base), region, ...faceOpts() });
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
    const usedSrc = pg.images.filter((s) => s.id !== base.id && !isFace(s) && displayFile(s) === l.sourceRel && s.zIndex > base.zIndex).map((s) => s.id);
    addLayers([layer], usedSrc, replace.length ? 'Restore face in area (replace)' : 'Restore face in area', replace);
    app.toast(l.matchedBy === 'position' ? 'Face restored (matched by position — check it).' : 'Face restored.', l.matchedBy === 'position' ? 'info' : 'success', 4000);
  } catch (e) { app.toast(errText(e), 'error', 6000); }
  finally { areaBusy.value = false; }
}

// ── Change photo: the same person's face from ANOTHER photo, same spot ──────────
const changeBusy = ref(false);
/**
 * Replace the selected face layer with this person's face from `rel` (or photos added now):
 * the face in the middle of the layer is found on the target, the most similar face of the
 * chosen photo is fitted onto it (5-point alignment, mask, skin tone). One undo step.
 */
async function changeFacePhoto(rel?: string) {
  const pi = img.value; const base = faceTarget.value; const pg = page.value;
  if (!pi || !base || !pg || !folder.value || changeBusy.value || faceBusy.value || areaBusy.value) return;
  const srcRel = rel ?? (await addFacePhotos())[0];
  if (!srcRel) return;
  const bb = boxOf(base); const lb = boxOf(pi);
  // The face sits in the middle of its layer: look only there (neighbours' faces stay out).
  const cx = lb.x + lb.width / 2; const cy = lb.y + lb.height / 2;
  const rw = lb.width * 0.6; const rh = lb.height * 0.6;
  const region = { x: (cx - rw / 2 - bb.x) / bb.width, y: (cy - rh / 2 - bb.y) / bb.height, width: rw / bb.width, height: rh / bb.height };
  changeBusy.value = true;
  try {
    const r = await window.pebble.editorFaceLayers({ sourceFolder: folder.value, sourceRels: [srcRel], targetRel: displayFile(base), region, anyFace: true, ...faceOpts() });
    if (!r.ok || !r.layers?.length || !r.targetWidth) { app.toast(r.error || 'Could not use that photo.', 'error', 7000); return; }
    const l = r.layers[0];
    const k = bb.width / r.targetWidth;
    register(l.record);
    const layer = newFreeLayer(l.record, { x: bb.x + l.box.x * k, y: bb.y + l.box.y * k, width: l.box.width * k, height: l.box.height * k }, pi.zIndex);
    const { relativePath } = await window.pebble.saveEraseMask(folder.value, layer.id, l.maskDataUrl, 'erase');
    layer.eraseMask = relativePath;
    addLayers([layer], [], 'Change face photo', [pi.id]);
    const name = srcRel.split('/').pop();
    app.toast(l.matchedBy === 'closest' ? `Face from ${name} (the most similar face in it — not recognised for sure).` : `Face from ${name}.`, l.matchedBy === 'closest' ? 'info' : 'success', 4500);
  } catch (e) { app.toast(errText(e), 'error', 6000); }
  finally { changeBusy.value = false; }
}

const lightStrength = ref(100);
const lightBusy = ref(false);
const isLit = computed(() => !!img.value && /_lit_\d+\.png$/i.test(img.value.filename));
/** Match the selected face layer's lighting, temperature and saturation to the picture under it. */
async function matchLighting() {
  const pi = img.value; const base = faceTarget.value;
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
    app.toast('Lighting matched — undo to compare.', 'success', 3000);
  } catch (e) { app.toast(errText(e), 'error', 6000); }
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
    <!-- LOOK (Style tab, every editor): how this layer mixes with what is below -->
    <section v-if="part === 'look'" class="space-y-2">
      <select class="pa-input w-full" :value="img.blendMode ?? 'normal'" title="Blend mode — how this layer mixes with what is below"
              @change="setMode(($event.target as HTMLSelectElement).value as ImageBlendMode)">
        <option v-for="m in MODES" :key="m.value" :value="m.value">{{ m.label }} — {{ m.hint }}</option>
      </select>
      <AppSlider label="Opacity" :min="0" :max="100" :reset-to="100" :model-value="Math.round(img.opacity * 100)" unit="%" @update:model-value="setOpacity" />
      <button type="button" class="pa-btn w-full" title="Put this layer behind everything — it stays in Layers" @click="sendToBack(img)">
        <AppIcon name="arrow-down" :size="14" />Send to back
      </button>
    </section>

    <!-- TOOLS (Blend tab, photo editors only): faces, paint in / out, AI edit -->
    <template v-else-if="advanced">
    <section class="space-y-2">
      <div class="pa-section">Faces</div>
      <span data-face-restore />
      <p v-if="faceTarget" class="pa-hint truncate" :title="faceTarget.filename">Onto: <b class="text-pebble-text">{{ targetIsSelf ? 'this photo' : targetName }}</b></p>

      <!-- Face photos: where faces come from. On a face layer, click one = Change photo. -->
      <div class="space-y-1">
        <div class="text-2xs text-pebble-text-dim">{{ isFaceLayer ? 'Change photo — take this face from:' : `From (${faceSources.length}):` }}</div>
        <div class="flex flex-wrap gap-1">
          <component :is="isFaceLayer ? 'button' : 'div'" v-for="rel in faceSources" :key="rel" type="button" :data-face-choice="isFaceLayer ? '' : undefined"
                     class="w-10 h-10 rounded border border-pebble-border overflow-hidden bg-pebble-bg"
                     :class="isFaceLayer ? 'hover:border-pebble-accent disabled:opacity-50' : ''"
                     :disabled="isFaceLayer ? changeBusy : undefined" :title="isFaceLayer ? `Use this person's face from ${rel.split('/').pop()}` : rel.split('/').pop()"
                     @click="isFaceLayer && changeFacePhoto(rel)">
            <img v-if="thumbOf(rel)" :src="thumbOf(rel)" class="w-full h-full object-cover pointer-events-none" />
            <span v-else class="block text-[9px] leading-3 p-0.5 break-all">{{ rel.split('/').pop() }}</span>
          </component>
          <button type="button" data-face-upload class="w-10 h-10 rounded border border-dashed border-pebble-border hover:border-pebble-accent grid place-items-center disabled:opacity-50"
                  :disabled="addingFaces || changeBusy" :title="isFaceLayer ? 'Pick another photo of this person — the face is found and put in this exact spot' : 'Add face photos (also in the Faces tab)'"
                  @click="isFaceLayer ? changeFacePhoto() : addFacePhotos()"><AppIcon name="image-plus" :size="14" /></button>
        </div>
        <p v-if="changeBusy" class="pa-hint">Finding the face…</p>
      </div>

      <!-- A face layer: its own tools -->
      <template v-if="isFaceLayer">
        <AppButton class="w-full" size="sm" icon="sun" :disabled="lightBusy || !faceTarget"
                   title="Match this face's light, warmth and colour to the picture under it"
                   @click="matchLighting">{{ lightBusy ? 'Matching…' : isLit ? 'Match lighting again' : 'Match lighting' }}</AppButton>
        <AppSlider label="Strength" :min="0" :max="100" :reset-to="100" v-model="lightStrength" unit="%" />
        <button v-if="isLit" type="button" class="text-2xs text-pebble-text-dim hover:text-pebble-text underline-offset-2 hover:underline" @click="unlight">Back to the face as restored</button>
      </template>

      <!-- A photo: restore faces onto the target -->
      <template v-else-if="faceTarget">
        <label class="flex items-center gap-2 text-xs text-pebble-text cursor-pointer select-none" title="Every person gets their own face layer, matched by who they are">
          <input type="checkbox" :checked="multi" @change="setMulti(($event.target as HTMLInputElement).checked)" />Several people
          <input v-if="multi" v-model.number="peopleCount" type="number" min="2" max="40" step="1" class="pa-input w-16 !h-6 text-xs ml-auto" placeholder="Auto"
                 title="How many people — helps find small or turned faces. Blank = find them." />
        </label>
        <AppButton v-if="multi || targetIsSelf" class="w-full" icon="sparkles" :disabled="faceBusy || !faceSources.length"
                   :title="faceSources.length ? 'Find the faces, match each person to the face photos and fit each one' : 'Add face photos first'"
                   @click="faceRestoreMulti">{{ faceBusy ? 'Finding faces…' : lastMulti && lastMulti.srcId === img.id ? 'Restore again' : multi ? 'Restore all faces' : 'Restore face from face photos' }}</AppButton>
        <AppButton v-else class="w-full" icon="sparkles" :disabled="faceBusy"
                   title="Put THIS photo's face onto the photo below — aligned, skin tone matched, soft edge"
                   @click="faceRestore">{{ faceBusy ? 'Finding faces…' : lastFace && lastFace.srcId === img.id ? 'Restore face again' : 'Face restore onto photo below' }}</AppButton>
      </template>
      <button v-if="faceTarget" type="button" class="pa-btn w-full" :disabled="areaBusy || faceBusy || !faceSources.length"
              title="Draw a box around one face — it is matched to the right person in the face photos and replaced"
              @click="restoreFaceInArea"><AppIcon name="crop" :size="14" />{{ areaBusy ? 'Restoring that face…' : 'Replace a face in an area…' }}</button>
      <button type="button" class="flex items-center gap-1 text-2xs text-pebble-text-dim hover:text-pebble-text" @click="showFaceOpts = !showFaceOpts">
        <AppIcon :name="showFaceOpts ? 'chevron-down' : 'chevron-right'" :size="12" />Face options
      </button>
      <div v-if="showFaceOpts" class="space-y-1.5 pl-3">
        <AppSlider label="Soft edge" :min="0" :max="40" :reset-to="14" v-model="feather" unit="%" />
        <AppSlider label="Skin tone match" :min="0" :max="100" :reset-to="85" v-model="tone" unit="%" />
        <AppSlider label="Face area" :min="85" :max="150" :reset-to="108" v-model="faceSize" unit="%" />
        <AppSlider label="Forehead" :min="0" :max="80" :reset-to="40" v-model="forehead" unit="%" />
      </div>
    </section>

    <section v-if="below && !isFaceLayer" class="space-y-2">
      <div class="pa-section">With the photo below</div>
      <div class="flex gap-2">
        <button type="button" class="pa-btn flex-1" :disabled="!canAlign" :title="canAlign ? 'Same position and size as the photo below' : 'Only for photos placed on top'" @click="alignToBelow"><AppIcon name="align-center" :size="14" />Align</button>
        <button type="button" class="pa-btn flex-1" title="Swap this layer with the one below" @click="swapOrder"><AppIcon name="layers" :size="14" />Swap order</button>
      </div>
    </section>

    <section class="space-y-2">
      <div class="pa-section">Paint it in or out</div>
      <div class="flex gap-2">
        <button type="button" class="pa-btn flex-1" title="Hide this layer, then paint it back only where you want it (Restore brush)" @click="paintIn"><AppIcon name="brush" :size="14" />Paint in</button>
        <button type="button" class="pa-btn flex-1" title="Brush parts of this layer away (Erase brush) — restore anytime" @click="paintOut"><AppIcon name="eraser" :size="14" />Paint out</button>
      </div>
    </section>

    <section class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <span class="pa-section">AI edit</span>
        <SavedPrompts :text="aiPrompt" where="blend-ai-edit" @pick="(t) => (aiPrompt = t)" />
      </div>
      <textarea v-model="aiPrompt" data-blend-ai-prompt class="pa-input w-full min-h-[60px] resize-y text-xs" placeholder="e.g. make the sky a dramatic sunset" />
      <AppButton class="w-full" variant="secondary" icon="sparkles" :disabled="aiBusy || !aiPrompt.trim()"
                 title="Uses the Image API / MCP tool saved in AI Enhance; the result lands on top as a new layer" @click="aiEdit">{{ aiBusy ? 'Editing… (up to a minute)' : 'AI edit → new layer' }}</AppButton>
    </section>
    </template>
  </div>
</template>
