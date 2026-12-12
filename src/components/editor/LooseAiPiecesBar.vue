<script setup lang="ts">
/**
 * LooseAiPiecesBar.vue — album only: turn LOOSE AI pieces back into ONE photo.
 *
 * Older builds let the album itself do face restore / AI edit, which left separate
 * layers on the page: an AI-edit image and face patches (files under `.pebble_work/`),
 * with the original photo often hidden underneath. In the album a photo must be ONE
 * picture (its AI version or blended edit from ai-generated / ai-edited, switchable
 * with Original ⇄ AI), so when such a piece — or its photo — is selected this offers:
 *
 *  • Make it one picture — flatten the pieces (the AI image + the faces, with their
 *    masks and lighting) into ONE file in `ai-edited/` (photo__editNN.png, same as a
 *    Blend Studio save), remove the loose layers, show the original photo again in the
 *    spot the AI image had, now displaying that edit (pinned). One undo step.
 *  • Remove AI pieces — delete the loose layers and show the original again.
 *
 * Pieces belong to the photo whose file stem appears in their file name (that's how
 * the editor names them), on the same page.
 */
import { computed, ref } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAppStore } from '@/stores/appStore';
import { computeImagePlacement, renderPageStatic } from '@/engine/pageRenderer';
import { defaultEffects } from '@/engine/collageComposer';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import type { AlbumPage, PageImage } from '@shared/pebble.types';

const props = defineProps<{ image: PageImage }>();
const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();
const app = useAppStore();

const isLoose = (pi: PageImage) => pi.filename.startsWith('.pebble_work/');
const stem = (rel: string) => (rel.split('/').pop() ?? rel).replace(/\.[^.]+$/, '');
const page = computed<AlbumPage | null>(() => project.pages.find((p) => p.images.some((i) => i.id === props.image.id)) ?? null);

/** The photo the pieces belong to + the pieces (same page). */
const group = computed(() => {
  const pg = page.value; const pi = props.image;
  if (!pg) return null;
  let owner: PageImage | null = null;
  if (isLoose(pi)) {
    // Longest matching stem wins (p04_3_DSC08732 over p04_3_DSC0873…).
    owner = pg.images.filter((i) => !isLoose(i) && pi.filename.includes(stem(i.filename)))
      .sort((a, b) => stem(b.filename).length - stem(a.filename).length)[0] ?? null;
  } else owner = pi;
  if (!owner) return null;
  const s = stem(owner.filename);
  const pieces = pg.images.filter((i) => isLoose(i) && i.filename.includes(s));
  return pieces.length ? { owner, pieces } : null;
});
const faces = computed(() => group.value?.pieces.filter((i) => i.filename.includes('__face_')) ?? []);
const busy = ref(false);

const recOf = (rel: string) => project.images.find((r) => r.relativePath === rel);
/** Un-clipped page box of a layer (what you see when nothing crops it). */
function boxOf(pi: PageImage) {
  const r = recOf(pi.filename);
  const w = r?.width || pi.position.width; const h = r?.height || pi.position.height;
  const { scale, left, top } = computeImagePlacement(pi, w, h);
  return { x: left, y: top, width: w * Math.abs(scale), height: h * Math.abs(scale), nativeW: w };
}
function reader(filename: string): Promise<string> {
  const rec = recOf(filename);
  return window.pebble.readImageBase64(rec?.absolutePath || `${project.meta?.sourceFolder}/${filename}`);
}

/** Apply the final state in ONE undo step: pieces gone, owner visible (and maybe moved / showing a version). */
function commit(description: string, ownerNext: Partial<PageImage>) {
  const pg = page.value; const g = group.value;
  if (!pg || !g) return;
  const { owner, pieces } = g;
  const ids = new Set(pieces.map((p) => p.id));
  const snap = JSON.parse(JSON.stringify(owner)) as PageImage;
  const removed = pieces.slice();
  const sync = (sel: string | null) => { if (project.project) project.syncUsage(project.project); project.markDirty(); editor.selectObject(sel); editor.requestRender(); };
  history.run({
    type: 'version', description,
    execute: () => {
      pg.images = pg.images.filter((i) => !ids.has(i.id));
      Object.assign(owner, JSON.parse(JSON.stringify(ownerNext)));
      owner.visible = true;
      sync(owner.id);
    },
    undo: () => {
      for (const k of Object.keys(owner) as (keyof PageImage)[]) if (!(k in snap)) delete owner[k];
      Object.assign(owner, JSON.parse(JSON.stringify(snap)));
      pg.images = pg.images.concat(removed);
      sync(owner.id);
    },
  });
}

/** The spot the AI image had on the page — where the single photo goes (it is what the user arranged). */
function spotFor(owner: PageImage, basePiece: PageImage | null): Partial<PageImage> {
  if (!basePiece) return {};
  const b = boxOf(basePiece);
  const box = { x: b.x, y: b.y, width: b.width, height: b.height };
  return { slotRect: owner.free ? owner.slotRect : { ...box }, position: { ...owner.position, ...box, rotation: 0 }, crop: { x: 0, y: 0, width: 1, height: 1 } };
}

/** Flatten the AI image + faces into ONE ai-edited file and show it as the photo. */
async function makeOnePicture() {
  const g = group.value; const meta = project.meta; const theme = project.theme;
  if (!g || !meta || !theme || busy.value) return;
  busy.value = true;
  try {
    const { owner, pieces } = g;
    // Base = the AI-edit image if there is one, else the original photo itself.
    const basePiece = pieces.find((p) => !p.filename.includes('__face_')) ?? null;
    const base = basePiece ?? owner;
    const bb = boxOf(base);
    const W = Math.max(1, Math.round(bb.width)); const H = Math.max(1, Math.round(bb.height));
    const at = (pi: PageImage, x: number, y: number, w: number, h: number, z: number): PageImage => ({
      ...JSON.parse(JSON.stringify(pi)), free: true, slotId: 'free', slotRect: undefined, fit: 'cover', clipPolygon: undefined, maskId: undefined,
      position: { x, y, width: w, height: h, rotation: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false },
      border: null, shadow: null, zIndex: z, visible: true, version: undefined, versionPinned: undefined,
    });
    const imgs: PageImage[] = [{ ...at(base, 0, 0, W, H, 0), crop: { x: 0, y: 0, width: 1, height: 1 }, effects: defaultEffects(), eraseMask: undefined, filterMask: undefined, blendMode: undefined, opacity: 1 }];
    faces.value.forEach((f, k) => {
      const fb = boxOf(f);
      imgs.push(at(f, fb.x - bb.x, fb.y - bb.y, fb.width, fb.height, k + 1));
    });
    const tmpPage = { ...JSON.parse(JSON.stringify(page.value)), images: imgs, decorations: [], textBlocks: [], proverb: null, backgroundColor: '#ffffff' } as AlbumPage;
    const tmpMeta = { ...meta, albumWidth: W, albumHeight: H, bleedMargin: 0, pageBackgroundColor: '#ffffff' };
    // Native resolution of the AI image (capped at 4000 px on the long side).
    const scale = Math.max(1, Math.min((bb.nativeW || W) / W, 4000 / Math.max(W, H)));
    const dataUrl = await renderPageStatic(tmpPage, tmpMeta, theme, reader, scale);
    const saved = await window.pebble.enhanceSaveEdited(meta.sourceFolder, owner.filename, dataUrl, { from: basePiece?.filename ?? owner.filename, format: 'png', album: meta.name });
    await project.refreshAiVersions();
    commit('Make the AI pieces one picture', { version: saved.relativePath, versionPinned: true, ...spotFor(owner, basePiece) });
    app.toast(`Saved ${saved.file} — the photo is one picture again. Switch Original ⇄ AI at the top of this panel.`, 'success', 6000);
  } catch (e) { app.toast(`Couldn't make one picture: ${(e as Error).message || e}`, 'error', 7000); }
  finally { busy.value = false; }
}

function removePieces() {
  const g = group.value; if (!g) return;
  const basePiece = g.pieces.find((p) => !p.filename.includes('__face_')) ?? null;
  // The original, cropped into the spot the AI image had (where the user placed it).
  commit('Remove the AI pieces', spotFor(g.owner, basePiece));
  app.toast('AI pieces removed — the original photo shows again.', 'info', 4000);
}
</script>

<template>
  <div v-if="group" class="mx-3 my-2 rounded-md border border-pebble-warning/60 bg-pebble-warning/10 p-2.5 space-y-2">
    <div class="flex items-center gap-1.5 text-xs font-medium text-pebble-text">
      <AppIcon name="layers" :size="13" />Loose AI pieces on this photo
    </div>
    <p class="pa-hint">
      {{ group.pieces.length }} separate layer{{ group.pieces.length === 1 ? '' : 's' }} ({{ faces.length }} face{{ faces.length === 1 ? '' : 's' }}{{ group.pieces.length > faces.length ? ' + the AI image' : '' }})
      from an older in-album blend. In the album a photo should be ONE picture.
    </p>
    <AppButton class="w-full" size="sm" icon="check" :disabled="busy" title="Flatten the AI image and the faces into one file in ai-edited/ and show it as this photo (Original ⇄ AI switch). Undoable."
               @click="makeOnePicture">{{ busy ? 'Making one picture…' : 'Make it one picture' }}</AppButton>
    <button type="button" class="pa-btn w-full !h-7 text-xs" :disabled="busy" title="Delete the loose layers and show the original photo again (undoable)" @click="removePieces">
      <AppIcon name="trash" :size="13" />Remove AI pieces, use the original
    </button>
  </div>
</template>
