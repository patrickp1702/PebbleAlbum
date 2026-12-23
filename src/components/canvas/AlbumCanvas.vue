<script setup lang="ts">
/**
 * AlbumCanvas.vue
 * -----------------------------------------------------------------------------
 * Interactive Fabric.js canvas for the active page.
 *
 * Performance model (important):
 *  - The page is rendered ONCE per page change / structural edit
 *    (`editor.canvasRevision`). Moving, scaling or rotating an object does NOT
 *    trigger a full rebuild — Fabric updates the object live and we just write
 *    the new geometry back into the model. This is what removed the multi-second
 *    lag on every drag.
 *  - Images are displayed from a cached medium (≤1600px) thumbnail, not the
 *    multi-megabyte original, so rendering is fast. Full-resolution images are
 *    only used by the exporter.
 *
 * Also supports drag-and-drop: drop an image from the Image Bin anywhere on the
 * page to add it as a free-floating, fully-movable photo for the user to place.
 *
 * Cross-page drag (see "Cross-page drag" below): drag a photo off the canvas
 * onto the page strip — the hovered page highlights and opens after DWELL_MS,
 * the drag continues as an HTML ghost, and the drop MOVES the photo there (empty
 * space) or SWAPS it with the photo under the pointer. Release on a strip
 * thumbnail = assign there as "Not placed"; on the Images tray = back to Unused.
 * Esc cancels. One undo step each.
 */
import { ref, shallowRef, onMounted, onBeforeUnmount, watch, computed } from 'vue';
import { ActiveSelection, Canvas, FabricImage, Point, Polygon, Rect, Textbox, util } from 'fabric';
import { v4 as uuid } from 'uuid';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore, type Command } from '@/stores/historyStore';
import {
  buildImageObject, buildBorderRect, buildBorderFrameImage, buildTextObject, buildBackgroundDataUrl, buildStickerObjectAsync,
  buildSvgOverlayObjects, buildSvgBackgroundObjects, buildThemeBackground, buildPageBackgroundDataUrl, computeImagePlacement,
  buildVignetteOverlay, applyEffects, applyFiltersSafe, displayRectOf, loadEraseMask, loadFilterMask, displayText,
  buildImageClip, buildVideoPosterObject, videoStillPath,
} from '@/engine/pageRenderer';
// Video pages (add-on): poster on black, texts editable, no photo drops.
import { isVideoPage, videoLook } from '@/engine/videoPages';
import { useVideoPageActions } from '@/components/video/useVideoPageActions';
import { useCanvasVideo } from '@/components/video/useCanvasVideo';
import AppIcon from '@/components/ui/AppIcon.vue';
// Page motion (add-on): overlays / animated stickers / camera drawn over the page (its own canvas).
import MotionLayer from '@/components/motion/MotionLayer.vue';
import { defaultEffects } from '@/engine/collageComposer';
import { buildShapeObject, shapesOf, shapeParams } from '@/engine/shapeDecorations';
import { normalizeFade } from '@/engine/photoFade';
import { isTextEntry } from '@/composables/keyboard';
import { loadImageDataUrl } from '@/engine/imageLoader';
import { displayFile } from '@/engine/aiVersions';
import { movePayloadFromDrop, carriedAppearance, applyCarriedAppearance, type CarriedAppearance } from '@/engine/dragMove';
import { runImagesTransaction, moveRefusal } from '@/engine/pageImageMoves';
import { usePageImageActions } from '@/composables/usePageImageActions';
import { useAppStore } from '@/stores/appStore';
import type { PageImage, Decoration } from '@shared/pebble.types';
import type { FabricObject } from 'fabric';
import { computeSnap, computeResizeSnap, type Box, type GuideLine, type GuideLabel } from '@/engine/snapGuides';
import { useCanvasGuides } from '@/composables/useCanvasGuides';

const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();
const app = useAppStore();
const pageActions = usePageImageActions();

/** Live Fabric objects per image id — lets us update edits IN PLACE (no rebuild
 *  ⇒ no flicker, no async races, selection preserved). */
type ObjRefs = { img: FabricImage; border: FabricObject | null; handle: FabricObject | null; frame: FabricObject | null; vignette: FabricObject | null; ghost?: FabricObject | null };
const objMap = new Map<string, ObjRefs>();

const wrap = ref<HTMLDivElement | null>(null);
const el = ref<HTMLCanvasElement | null>(null);
let canvas: Canvas | null = null;
const loadingCount = ref(0);

const page = computed(() => project.pages[editor.activePageIndex]);
const videoActions = useVideoPageActions();
/** Video page playing (Video / Audio tab): the live <video> is drawn in place of the poster. */
const liveVideo = useCanvasVideo(() => canvas, () => page.value, () => project.meta, () => editor.requestRender());
/** An empty video page: the canvas shows an "Add a video" call to action. */
const emptyVideoPage = computed(() => isVideoPage(page.value) && !page.value?.video);

/** Display loader: medium base64 thumbnail via the shared cache. */
async function loadDisplayImage(filename: string): Promise<string> {
  return loadImageDataUrl(project.meta?.sourceFolder ?? '', filename, 1600);
}

/** Fit factor so the album fills the viewport, then apply user zoom on top. */
function fitScale(): number {
  if (!wrap.value || !project.meta) return 1;
  const pad = 64;
  const sx = (wrap.value.clientWidth - pad) / project.meta.albumWidth;
  const sy = (wrap.value.clientHeight - pad) / project.meta.albumHeight;
  return Math.max(0.02, Math.min(sx, sy));
}

let renderToken = 0;
/** While true, programmatic selection changes during a rebuild are ignored so a
 *  re-render does NOT reset the store selection (which used to bounce the right
 *  panel back to the bin when editing). */
let suppressSel = false;
/**
 * Rebuild the canvas WITHOUT flicker: every object (backgrounds, photos,
 * borders, frames, stickers, text) is built OFF-canvas first, then swapped in
 * with a single synchronous clear + add + paint. The old content stays visible
 * for the whole async build, so a rebuild never flashes a blank page (the old
 * code cleared first and added objects as their images loaded).
 */
async function render() {
  if (!canvas || !page.value || !project.meta || !project.theme) return;
  const myToken = ++renderToken; // guard against overlapping async renders
  // Preserve selection across rebuild — or select the photo a cross-page drop just placed.
  const dropSelect = pendingSelectId;
  const keepId = dropSelect ?? editor.selectedObjectId;
  loadingCount.value += 1;
  const stale = () => myToken !== renderToken;
  const done = () => { loadingCount.value -= 1; };

  const objs: FabricObject[] = [];
  const newMap = new Map<string, ObjRefs>();
  const bgColor = isVideoPage(page.value) ? videoLook(page.value.video).background : page.value.backgroundColor || project.theme.colors.background;

  // Page background: per-page gradient/texture overrides the theme background.
  {
    const pageBg = buildPageBackgroundDataUrl(page.value, project.meta, project.theme)
      || (!page.value.backgroundColor ? buildThemeBackground(project.meta, project.theme) : null);
    if (pageBg) {
      const tImg = await FabricImage.fromURL(pageBg);
      if (stale()) return done();
      tImg.set({ left: 0, top: 0, scaleX: project.meta.albumWidth / (tImg.width || 1), scaleY: project.meta.albumHeight / (tImg.height || 1), selectable: false, evented: false });
      objs.push(tImg);
    }
  }

  // Procedural decoration background (themes' page decorations).
  const bg = buildBackgroundDataUrl(page.value, project.meta, project.theme);
  if (bg) {
    const bgImg = await FabricImage.fromURL(bg);
    if (stale()) return done();
    bgImg.set({
      left: 0, top: 0,
      scaleX: project.meta.albumWidth / (bgImg.width || 1),
      scaleY: project.meta.albumHeight / (bgImg.height || 1),
      selectable: false, evented: false,
    });
    objs.push(bgImg);
  }
  // ALL decoration art (washes + corners/frames/scallop borders) renders BEHIND
  // the photos so patterns never cover the images. Only stickers go in front.
  for (const wb of await buildSvgBackgroundObjects(page.value, project.meta, project.theme)) {
    if (stale()) return done();
    objs.push(wb);
  }
  for (const ov of await buildSvgOverlayObjects(page.value, project.meta, project.theme)) {
    if (stale()) return done();
    objs.push(ov);
  }
  // Lines & shapes flagged `behind`: on the page art, under the photos.
  for (const d of shapesOf(page.value.decorations, true)) objs.push(interactiveShape(d));

  // Video page: its still (first frame of the first part, page look) — never selectable or movable.
  if (isVideoPage(page.value) && page.value.video) {
    try {
      const pv = page.value;
      let still = '';
      try { still = await loadDisplayImage(await videoStillPath(pv, project.meta)); } catch { still = pv.video?.poster ? await loadDisplayImage(pv.video.poster) : ''; }
      if (stale()) return done();
      const po = await buildVideoPosterObject(pv, project.meta, still);
      if (stale()) return done();
      if (po) objs.push(po);
    } catch { /* poster missing: black page */ }
  }

  // Crop/adjust mode chrome (off-page dim, photo ghost, cell outline) is drawn
  // ABOVE everything else so the whole photo and all its handles are reachable.
  const cropTop: FabricObject[] = [];
  const ordered = [...page.value.images].sort((a, b) => a.zIndex - b.zIndex);
  for (const pi of ordered) {
    if (!pi.visible) continue;
    const inCrop = editor.cropImageId === pi.id;
    const framed = !!pi.slotRect && !pi.free;
    try {
      // eslint-disable-next-line no-await-in-loop
      const url = await loadDisplayImage(displayFile(pi)); // the chosen AI version, else the original
      if (stale()) return done();
      // Non-destructive erase mask: the RAW PNG (alpha = keep), never the JPEG
      // thumbnail pipeline. Missing/unreadable → null → plain photo (no placeholder).
      // eslint-disable-next-line no-await-in-loop
      const maskUrl = await loadEraseMask(project.meta.sourceFolder, pi.eraseMask);
      if (stale()) return done();
      // Filter-brush mask (same raw-PNG rules); null → filter everywhere.
      // eslint-disable-next-line no-await-in-loop
      const fxMaskUrl = await loadFilterMask(project.meta.sourceFolder, pi.filterMask);
      if (stale()) return done();
      // eslint-disable-next-line no-await-in-loop
      const obj = await buildImageObject(pi, url, maskUrl, fxMaskUrl);
      // Borders / decorative frames / vignette hug the photo's VISIBLE bounds.
      const chromeRect = displayRectOf(pi, obj.width || 1, obj.height || 1);
      let border: FabricObject | null = null;
      let handle: FabricObject | null = null;
      let frame: FabricObject | null = null;
      let vignette: FabricObject | null = null;
      let ghost: FabricObject | null = null;
      const pushVignette = () => { vignette = buildVignetteOverlay(pi, chromeRect); if (vignette) objs.push(vignette); };
      // Decorative SVG border frame (drawn above the photo, below the handle).
      const buildFrame = async () => {
        const fImg = await buildBorderFrameImage(pi, chromeRect);
        if (stale()) return false;
        if (fImg) { objs.push(fImg); frame = fImg; }
        return true;
      };
      if (framed && !inCrop) {
        // The photo is non-interactive; a transparent frame handle on top is what
        // the user selects / moves / resizes (the "cell").
        obj.set({ selectable: false, evented: false });
        objs.push(obj);
        pushVignette();
        border = buildBorderRect(pi, chromeRect);
        if (border) objs.push(border);
        // eslint-disable-next-line no-await-in-loop
        if (!(await buildFrame())) return done();
        const fr = pi.slotRect!;
        const editable = !page.value.locked && !pi.locked;
        handle = new Rect({
          left: fr.x, top: fr.y, width: fr.width, height: fr.height,
          fill: 'rgba(0,0,0,0.001)', stroke: 'transparent', strokeWidth: 0,
          selectable: !page.value.locked, hasControls: editable, objectCaching: false,
        });
        // A LOCKED photo (e.g. the full-bleed page background) is click-through:
        // clicks reach the page / photos above, it can't be dragged by accident,
        // and it is still selectable from the Layers list to edit or unlock it.
        // selectable:false keeps it out of marquee / group moves; a programmatic
        // selection (Layers list) still works.
        if (pi.locked) handle.set({ evented: false, selectable: false, lockMovementX: true, lockMovementY: true, lockScalingX: true, lockScalingY: true, lockRotation: true });
        (handle as unknown as { pebbleId: string; pebbleType: string }).pebbleId = pi.id;
        (handle as unknown as { pebbleType: string }).pebbleType = 'frame';
        if (pi.clipPolygon && pi.clipPolygon.length >= 3) makePolygonHitArea(handle, pi);
        objs.push(handle);
      } else {
        // Free photo, or framed photo in crop mode → photo is directly editable.
        obj.set({ selectable: !page.value.locked, hasControls: !page.value.locked && !pi.locked });
        if (pi.locked && !inCrop) obj.set({ evented: false, selectable: false });
        if (inCrop) obj.set({ borderColor: '#2B66F6', cornerColor: '#2B66F6' });
        objs.push(obj);
        if (!inCrop) {
          pushVignette();
          border = buildBorderRect(pi, chromeRect);
          if (border) objs.push(border);
          // eslint-disable-next-line no-await-in-loop
          if (!(await buildFrame())) return done();
        }
        // In crop/adjust mode (Canva-style): the real photo stays clipped to its
        // cell at its own z-level, and a faint GHOST of the whole photo is drawn
        // on top OUTSIDE the cell. The ghost is what the user drags (pan) and
        // corner-scales (zoom), so every edge/corner handle is visible even when
        // the photo hangs far outside the frame. The cell outline sits on top.
        if (inCrop && pi.slotRect) {
          obj.set({ selectable: false, evented: false });
          ghost = buildCropGhost(obj, pi);
          const r = pi.slotRect;
          // The cell outline follows a diagonal/angled cut exactly.
          const outline = pi.clipPolygon && pi.clipPolygon.length >= 3
            ? new Polygon(pi.clipPolygon.map((q) => ({ x: q.x, y: q.y })), {
              fill: 'transparent', stroke: '#2B66F6', strokeWidth: 2, strokeDashArray: [10, 7], strokeUniform: true,
              selectable: false, evented: false, objectCaching: false,
            })
            : new Rect({
              left: r.x, top: r.y, width: r.width, height: r.height,
              fill: 'transparent', stroke: '#2B66F6', strokeWidth: 2, strokeDashArray: [10, 7],
              rx: pi.border?.radius ?? 0, ry: pi.border?.radius ?? 0,
              selectable: false, evented: false,
            });
          cropTop.push(buildOffPageDim(), ghost, outline);
        }
      }
      newMap.set(pi.id, { img: obj, border, handle, frame, vignette, ghost });
    } catch {
      objs.push(...buildMissingPlaceholder(pi));
    }
  }

  // Lines & shapes (default layer): in front of the photos, under stickers/text.
  for (const d of shapesOf(page.value.decorations, false)) objs.push(interactiveShape(d));

  // Sticker / object decorations (emoji glyphs + SVG art) — in front of the
  // photos. SVG stickers load asynchronously, so guard against a stale render.
  for (const d of page.value.decorations) {
    if (d.visible && d.type === 'sticker') {
      // eslint-disable-next-line no-await-in-loop
      const s = await buildStickerObjectAsync(d, project.theme);
      if (stale()) return done();
      s.set({ selectable: !page.value.locked });
      objs.push(s);
    }
  }

  // Text blocks (incl. proverbs) — selectable + movable + rotatable.
  for (const tb of page.value.textBlocks) {
    if (!tb.visible) continue;
    const t = buildTextObject(tb);
    t.set({ selectable: !page.value.locked && !tb.locked, hasControls: !page.value.locked && !tb.locked });
    objs.push(t);
  }
  // Legacy single proverb (older projects) — only when it hasn't been migrated to
  // a text block. New proverbs are added as movable text blocks (see ProverbPanel).
  const hasProverbBlock = page.value.textBlocks.some((t) => t.type === 'proverb' && t.visible);
  if (page.value.proverb && !hasProverbBlock && project.theme) {
    const t = buildTextObject({
      id: `${page.value.id}-prov`, content: page.value.proverb, type: 'proverb',
      position: { x: project.meta.albumWidth * 0.1, y: project.meta.albumHeight * 0.86, width: project.meta.albumWidth * 0.8, height: 80, rotation: 0 },
      style: {
        fontFamily: project.theme.fonts.display, fontSize: Math.round(project.meta.albumHeight * 0.03),
        fontWeight: 'normal', fontStyle: 'italic', color: project.theme.colors.text, align: 'center',
        letterSpacing: 0, lineHeight: 1.3, textTransform: 'none', opacity: 0.9,
      },
      zIndex: 200, visible: true, locked: false,
    });
    t.set({ selectable: false });
    objs.push(t);
  }
  objs.push(...cropTop);

  if (stale()) return done();
  // --- Synchronous swap: old page stays on screen until this exact moment. ---
  hideGuides(); // never leave drag guides behind on a rebuild / page switch
  suppressSel = true;
  canvas.clear();
  canvas.backgroundColor = bgColor;
  for (const o of objs) canvas.add(o);
  objMap.clear();
  for (const [k, v] of newMap) objMap.set(k, v);
  applyZoom();
  // Re-apply the previous selection so editing (which rebuilds the canvas) keeps
  // the same object selected and the properties panel stays open.
  // A multi-selection (e.g. several stickers being recoloured) is restored whole.
  const keepMany = !dropSelect && editor.selectedIds.length > 1
    ? editor.selectedIds.map((id) => fabricById(id) as unknown as FabricObject | undefined).filter((o): o is FabricObject => !!o && o.selectable)
    : [];
  if (keepMany.length > 1) {
    canvas.setActiveObject(new ActiveSelection(keepMany, { canvas }));
  } else if (keepId) {
    const o = fabricById(keepId) as unknown as object | undefined;
    if (o) canvas.setActiveObject(o as never);
    if (dropSelect && pendingSelectId === dropSelect) {
      pendingSelectId = null;
      if (o) { editor.selectObject(dropSelect, 'image'); editor.propertiesOpen = true; }
    }
  }
  canvas.renderAll();
  suppressSel = false;
  liveVideo.apply(); // video page playing: the fresh poster object shows the live video again
  done();
}

function buildMissingPlaceholder(pi: PageImage): FabricObject[] {
  const r = new Rect({ left: pi.position.x, top: pi.position.y, width: pi.position.width, height: pi.position.height, fill: '#2a2a3e', stroke: '#ff5577', strokeDashArray: [8, 6], selectable: false });
  const label = new Textbox(`Missing: ${pi.filename}`, { left: pi.position.x + 10, top: pi.position.y + 10, width: pi.position.width - 20, fontSize: 18, fill: '#ff8899' });
  return [r, label];
}

/**
 * A shape decoration (line / band / stripe frame / circle) as an editable
 * canvas object: select, move, resize, rotate. Thin lines get a hit margin
 * (Fabric `padding`, in canvas units ≈ 8 screen px) so a hairline is grabbable.
 */
function interactiveShape(d: Decoration): FabricObject {
  const o = buildShapeObject(d);
  const editable = !page.value?.locked && !d.locked;
  // ≈ 8 screen px at the default fit (canvas units; the live viewport may be a
  // crop-mode zoom-out at build time, so it is derived from the album size).
  const pad = Math.round((project.meta?.albumWidth ?? 3600) * 0.012);
  o.set({ selectable: editable, hasControls: editable, padding: shapeParams(d).kind === 'line' ? Math.max(0, pad - o.height / 2) : 0 });
  return o as unknown as FabricObject;
}

/** Ray-cast point-in-polygon (page px). */
function inPolygon(x: number, y: number, pts: { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const a = pts[i]; const b = pts[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / ((b.y - a.y) || 1e-9) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Diagonal / angled cells: the frame handle is still the cell's bounding rect
 * (so move/resize maths are unchanged), but it is hit-tested on the POLYGON —
 * neighbouring slanted strips share their bounding boxes, and a rect hit-test
 * picked the wrong strip near the cut. The handle paints the polygon at an
 * invisible (non-zero) alpha and uses per-pixel target finding. Points are kept
 * normalised to the frame, so moves and proportional resizes stay exact.
 */
function makePolygonHitArea(handle: FabricObject, pi: PageImage) {
  const fr = pi.slotRect!;
  const norm = pi.clipPolygon!.map((q) => ({ u: (q.x - fr.x) / (fr.width || 1), v: (q.y - fr.y) / (fr.height || 1) }));
  const self = handle as unknown as { width: number; height: number; perPixelTargetFind: boolean; pebbleNorm: typeof norm; _render: (ctx: CanvasRenderingContext2D) => void };
  self.pebbleNorm = norm;
  self.perPixelTargetFind = true;
  self._render = (ctx) => {
    const W = self.width; const H = self.height;
    ctx.beginPath();
    self.pebbleNorm.forEach((q, i) => { const x = (q.u - 0.5) * W; const y = (q.v - 0.5) * H; if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,0.004)'; // alpha ≥ 1/255 → counts as a hit, invisible on screen
    ctx.fill();
  };
}

/**
 * Faint, interactive copy of a framed photo for crop/adjust mode. It shares the
 * photo's (already filtered) pixels and geometry, is clipped to everything
 * OUTSIDE the cell (inside, the real photo shows at its own z-level) and only
 * offers corner handles (uniform zoom; no rotate / one-axis stretch).
 */
function buildCropGhost(img: FabricImage, pi: PageImage): FabricImage {
  const locked = !!page.value?.locked;
  const g = new FabricImage(img.getElement() as HTMLImageElement, {
    left: img.left, top: img.top, scaleX: img.scaleX, scaleY: img.scaleY, angle: img.angle,
    flipX: img.flipX, flipY: img.flipY, originX: 'left', originY: 'top',
    opacity: 0.42, selectable: !locked, hasControls: !locked, lockRotation: true,
    borderColor: '#2B66F6', cornerColor: '#2B66F6', cornerStrokeColor: '#ffffff', transparentCorners: false,
    objectCaching: false,
  });
  g.setControlsVisibility({ ml: false, mr: false, mt: false, mb: false, mtr: false });
  const r = pi.slotRect!;
  g.clipPath = pi.clipPolygon && pi.clipPolygon.length >= 3
    ? new Polygon(pi.clipPolygon.map((p) => ({ x: p.x, y: p.y })), { absolutePositioned: true, inverted: true })
    : new Rect({ left: r.x, top: r.y, width: r.width, height: r.height, absolutePositioned: true, inverted: true });
  const tag = g as unknown as { pebbleId: string; pebbleType: string; pebbleGhost: boolean };
  tag.pebbleId = pi.id; tag.pebbleType = 'image'; tag.pebbleGhost = true;
  return g;
}

/** Crop mode widens the canvas past the page (see applyZoom); this dims that
 *  off-page margin so the page edge stays obvious and stray content is muted. */
function buildOffPageDim(): Rect {
  const W = project.meta!.albumWidth; const H = project.meta!.albumHeight;
  let fill = 'rgba(16,16,24,0.82)';
  try {
    const bg = wrap.value ? getComputedStyle(wrap.value).backgroundColor : '';
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) fill = `rgba(${m[1]},${m[2]},${m[3]},0.82)`;
  } catch { /* keep default */ }
  const dim = new Rect({ left: -W * 4, top: -H * 4, width: W * 9, height: H * 9, fill, selectable: false, evented: false, objectCaching: false });
  dim.clipPath = new Rect({ left: 0, top: 0, width: W, height: H, absolutePositioned: true, inverted: true });
  return dim;
}

/**
 * Crop-mode view: the album-space box that must be on screen — the page plus
 * the WHOLE photo being adjusted (with a little room around it to drag a
 * corner outward). Null when not in crop mode / photo not on the canvas.
 */
function cropViewBox(): { x: number; y: number; w: number; h: number } | null {
  if (!editor.cropImageId || !project.meta) return null;
  const refs = objMap.get(editor.cropImageId);
  const found = project.findImage(editor.cropImageId);
  if (!refs?.ghost || !found) return null;
  const pi = found.image;
  const iw = (refs.img.width as number) || 1; const ih = (refs.img.height as number) || 1;
  const { scale, left, top } = computeImagePlacement(pi, iw, ih);
  const pw = iw * Math.abs(scale); const ph = ih * Math.abs(scale);
  const pad = Math.max(pw, ph) * 0.08;
  const x1 = Math.min(0, left - pad); const y1 = Math.min(0, top - pad);
  const x2 = Math.max(project.meta.albumWidth, left + pw + pad); const y2 = Math.max(project.meta.albumHeight, top + ph + pad);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function applyZoom() {
  if (!canvas || !project.meta) return;
  const z = fitScale() * editor.zoom;
  const box = wrap.value ? cropViewBox() : null;
  if (box && wrap.value) {
    // Crop mode: the canvas fills the free viewport (instead of being exactly
    // page-sized) and zooms out ONLY as far as needed, so the whole photo and
    // every handle beyond the page edge can be seen and grabbed.
    const cw = Math.max(1, Math.floor(wrap.value.clientWidth)); const ch = Math.max(1, Math.floor(wrap.value.clientHeight));
    const zc = Math.min(z, (cw - 24) / box.w, (ch - 24) / box.h);
    const W = project.meta.albumWidth; const H = project.meta.albumHeight;
    // Keep the page centred when that still shows the whole box; otherwise
    // centre the box.
    const centre = (span: number, lo: number, hi: number, view: number) => {
      const pageOff = (view - span * zc) / 2;
      return lo * zc + pageOff >= 12 && hi * zc + pageOff <= view - 12 ? pageOff : (view - (hi - lo) * zc) / 2 - lo * zc;
    };
    canvas.setDimensions({ width: cw, height: ch });
    canvas.setViewportTransform([zc, 0, 0, zc, centre(W, box.x, box.x + box.w, cw), centre(H, box.y, box.y + box.h, ch)]);
    return;
  }
  canvas.setDimensions({ width: project.meta.albumWidth * z, height: project.meta.albumHeight * z });
  canvas.setViewportTransform([z, 0, 0, z, 0, 0]);
}

/** After a crop-mode pan/zoom, re-fit the view if the photo (and so a handle)
 *  ended up outside the visible canvas. */
function ensureCropVisible(id: string) {
  const g = objMap.get(id)?.ghost;
  if (!canvas || !g) return;
  const vt = canvas.viewportTransform; const b = g.getBoundingRect();
  const x1 = b.left * vt[0] + vt[4]; const y1 = b.top * vt[3] + vt[5];
  const x2 = x1 + b.width * vt[0]; const y2 = y1 + b.height * vt[3];
  if (x1 < 4 || y1 < 4 || x2 > canvas.width - 4 || y2 > canvas.height - 4) { applyZoom(); g.setCoords(); canvas.requestRenderAll(); }
}

/** Find the live Fabric object for a model id (for surgical undo/redo).
 *  Prefers the INTERACTIVE object (frame handle / crop ghost) over the
 *  non-selectable photo beneath it, so re-selection after a rebuild lands on
 *  what the user actually manipulates. */
function fabricById(id: string): { left: number; top: number; scaleX: number; scaleY: number; angle: number; set: (o: object) => void } | undefined {
  const all = canvas?.getObjects() ?? [];
  const mine = all.filter((o) => (o as unknown as { pebbleId?: string }).pebbleId === id);
  return (mine.find((o) => o.selectable && o.evented)
    // A locked (click-through) cell: select its frame handle, not the photo.
    ?? mine.find((o) => (o as unknown as { pebbleType?: string }).pebbleType === 'frame')
    ?? mine[0]) as never;
}

/**
 * Swap an image's vignette overlay for a freshly built one (the radial gradient
 * is sized in pixels, so geometry/amount changes rebuild it rather than
 * stretching). Keeps it stacked directly above its photo. Synchronous + cheap.
 */
function refreshVignette(refs: ObjRefs, pi: PageImage, rect?: { x: number; y: number; width: number; height: number }) {
  if (!canvas) return;
  const chromeRect = rect ?? displayRectOf(pi, (refs.img.width as number) || 1, (refs.img.height as number) || 1);
  const fresh = buildVignetteOverlay(pi, chromeRect);
  if (refs.vignette) canvas.remove(refs.vignette as never);
  if (fresh) {
    const idx = canvas.getObjects().indexOf(refs.img as never);
    canvas.insertAt(idx + 1, fresh as never);
  }
  refs.vignette = fresh;
}

/**
 * Re-render ONE image's geometry from the model directly onto its live Fabric
 * objects — NO canvas rebuild, so there is no flicker and no async race. This is
 * the heart of smooth editing: the model is the source of truth, and this maps
 * it onto the photo, its clip, border and frame handle in place.
 */
function updateLive(id: string) {
  // Lines & shapes: re-box the live object from the model (its paint reads the
  // decoration's params on every frame, so colour/dash changes need no rebuild).
  const shape = page.value?.decorations.find((d) => d.id === id && d.type === 'shape');
  if (shape) {
    const fo = canvas?.getObjects().find((x) => (x as unknown as { pebbleId?: string }).pebbleId === id);
    if (!fo) { editor.requestRender(); return; }
    const p = shape.position;
    fo.set({ left: p.x, top: p.y, width: Math.max(1, p.width), height: Math.max(0.5, p.height), angle: p.rotation || 0, scaleX: 1, scaleY: 1, opacity: shape.opacity ?? 1 });
    fo.setCoords();
    canvas?.renderAll();
    return;
  }
  const refs = objMap.get(id);
  const found = project.findImage(id);
  if (!refs || !found) { editor.requestRender(); return; } // not on canvas → full rebuild
  const pi = found.image;
  const img = refs.img as unknown as { width: number; height: number; set: (o: object) => void; clipPath?: { set: (o: object) => void; dirty?: boolean }; setCoords: () => void; dirty?: boolean };
  const { scale, left, top } = computeImagePlacement(pi, img.width || 1, img.height || 1);
  // ⚠ Explicit flip flags + positive scale. Fabric v6 TOGGLES flipX/flipY on
  // every `set` of a negative scale, so the old `scaleX: -scale` form un-flipped
  // a flipped photo on every other in-place update (e.g. each opacity-slider tick).
  img.set({
    left, top, angle: pi.position.rotation, opacity: pi.opacity,
    scaleX: Math.abs(scale), scaleY: Math.abs(scale),
    flipX: !!pi.position.flipX, flipY: !!pi.position.flipY,
  });
  img.dirty = true; // invalidate Fabric's object cache so the change is painted
  if (refs.ghost) {
    // Crop-mode ghost mirrors the photo (e.g. snaps to the clamped pan/zoom).
    const g = refs.ghost as unknown as { set: (o: object) => void; setCoords: () => void };
    g.set({ left, top, angle: pi.position.rotation, scaleX: Math.abs(scale), scaleY: Math.abs(scale), flipX: !!pi.position.flipX, flipY: !!pi.position.flipY });
    g.setCoords();
  }
  // Borders / frames / vignette / masks all live on the photo's VISIBLE bounds.
  const chromeRect = displayRectOf(pi, img.width || 1, img.height || 1);
  // The clip (polygon cut / shape mask / frame / edge fade) is rebuilt from the
  // model by the SAME builder as the initial render — cheap, and a polygon or a
  // fade gradient can't be repositioned in place.
  (img as unknown as { clipPath?: unknown }).clipPath = buildImageClip(pi, img.width || 1, img.height || 1, scale);
  refreshVignette(refs, pi, chromeRect);
  if (refs.border) {
    if (pi.maskId || pi.clipPolygon) {
      // Mask-outline borders are Paths — rebuild at the new size instead of
      // stretching (keeps dots/dashes crisp). Synchronous + cheap.
      const fresh = buildBorderRect(pi, chromeRect);
      canvas?.remove(refs.border as never);
      if (fresh) {
        const idx = canvas!.getObjects().indexOf(refs.img as never);
        canvas!.insertAt(idx + 1 + (refs.vignette ? 1 : 0), fresh as never);
      }
      refs.border = fresh;
    } else {
      (refs.border as unknown as { set: (o: object) => void; setCoords: () => void; dirty?: boolean }).set({
        left: chromeRect.x, top: chromeRect.y, width: chromeRect.width, height: chromeRect.height,
        angle: pi.slotRect ? 0 : pi.position.rotation,
      });
      (refs.border as unknown as { setCoords: () => void }).setCoords();
      (refs.border as unknown as { dirty?: boolean }).dirty = true;
    }
  }
  if (refs.handle && pi.slotRect) {
    const r = pi.slotRect;
    (refs.handle as unknown as { set: (o: object) => void; setCoords: () => void }).set({ left: r.x, top: r.y, width: r.width, height: r.height, scaleX: 1, scaleY: 1 });
    (refs.handle as unknown as { setCoords: () => void }).setCoords();
    const hn = refs.handle as unknown as { pebbleNorm?: { u: number; v: number }[] };
    if (hn.pebbleNorm && pi.clipPolygon) hn.pebbleNorm = pi.clipPolygon.map((q) => ({ u: (q.x - r.x) / (r.width || 1), v: (q.y - r.y) / (r.height || 1) }));
  }
  if (refs.frame) {
    // Decorative frame: reposition + scale to the photo box during live drag
    // (the motif may stretch transiently; commitTransform regenerates it crisp).
    fitFrameTo(refs.frame, chromeRect.x, chromeRect.y, chromeRect.width, chromeRect.height, pi.slotRect ? 0 : pi.position.rotation);
  }
  img.setCoords();
  if (refs.ghost) ensureCropVisible(id);
  // Render immediately (synchronous). requestRenderAll defers to the next rAF,
  // which (combined with object caching) is why slider changes only appeared
  // after a subsequent click — renderAll() paints them right away.
  canvas?.renderAll();
}

/**
 * Crop clamp (per axis):
 *  - If the photo COVERS the frame in that axis, keep the frame inside the photo
 *    (no gaps) — but allow the full pan range, so you CAN bring the photo's top,
 *    bottom, left or right edge to the matching frame edge. (This is the bug fix:
 *    the old centre-clamp stopped a tall/zoomed photo from panning far enough to
 *    reveal its top/bottom.)
 *  - If the photo is SMALLER than the frame (zoomed out), allow free positioning
 *    but keep it overlapping (centre stays within the frame), gaps are fine.
 */
function clampCrop(pos: { x: number; y: number; width: number; height: number }, frame: { x: number; y: number; width: number; height: number }) {
  if (pos.width >= frame.width) {
    pos.x = Math.min(frame.x, Math.max(frame.x + frame.width - pos.width, pos.x));
  } else {
    const cx = pos.x + pos.width / 2;
    const ncx = Math.min(frame.x + frame.width, Math.max(frame.x, cx));
    pos.x += ncx - cx;
  }
  if (pos.height >= frame.height) {
    pos.y = Math.min(frame.y, Math.max(frame.y + frame.height - pos.height, pos.y));
  } else {
    const cy = pos.y + pos.height / 2;
    const ncy = Math.min(frame.y + frame.height, Math.max(frame.y, cy));
    pos.y += ncy - cy;
  }
}

type Geom = { x: number; y: number; width: number; height: number; rotation: number };
function snapshotDeco(id: string): Geom | null {
  const d = page.value?.decorations.find((x) => x.id === id);
  return d ? { ...d.position } : null;
}

function recAspect(filename: string): { w: number; h: number } {
  const r = project.images.find((x) => x.relativePath === filename);
  return { w: r?.width ?? 1000, h: r?.height ?? 1000 };
}

/**
 * Persist a transform. Behaviour:
 *  - FRAME handle moved   → move the whole cell (photo + frame + diagonal clip)
 *  - FRAME handle resized → resize the cell; photo re-covers the new frame
 *  - PHOTO in crop mode, drag   → PAN the photo inside the fixed frame
 *  - PHOTO in crop mode, resize → ZOOM the photo inside the fixed frame
 *  - FREE photo / sticker → move/scale freely
 * Cover-clamped so a framed photo always fills its frame. Undo/redo supported.
 */
/** Options for committing one object of a multi-selection as part of a batch. */
type CommitOpts = {
  /** Collect the command here (already executed) instead of pushing it to the
   *  undo stack — the caller records the whole batch as ONE undo step. */
  sink?: Command[];
  /** Never treat a frame move as drag-to-swap (group moves). */
  noSwap?: boolean;
};

function commitTransform(target: { pebbleId?: string; pebbleType?: string; width?: number; height?: number }, opts: CommitOpts = {}) {
  if (!target.pebbleId) return;
  const id = target.pebbleId;
  const type = target.pebbleType;
  const o = target as unknown as { left: number; top: number; scaleX: number; scaleY: number; angle: number; width: number; height: number };
  const record = (cmd: Command) => {
    if (opts.sink) { cmd.execute(); opts.sink.push(cmd); } else history.run(cmd);
  };

  // Lines & shapes: the box (incl. size + rotation) is the geometry; scale is
  // folded back into width/height (a line's height = its thickness) so dashes
  // and stroke widths stay true instead of stretching.
  if (type === 'decoration' && page.value && (target as { pebbleShape?: boolean }).pebbleShape) {
    const deco = page.value.decorations.find((d) => d.id === id);
    if (!deco) return;
    const before = { ...deco.position };
    const after: Geom = { x: o.left, y: o.top, width: Math.max(1, (o.width || before.width) * Math.abs(o.scaleX || 1)), height: Math.max(0.5, (o.height || before.height) * Math.abs(o.scaleY || 1)), rotation: o.angle };
    const set = (g: Geom) => {
      const cur = project.pages.flatMap((pg) => pg.decorations).find((d) => d.id === id) ?? deco;
      Object.assign(cur.position, g);
      if ((cur.params as { kind?: string }).kind === 'line') (cur.params as { strokeWidth?: number }).strokeWidth = g.height;
      const fo = canvas?.getObjects().find((x) => (x as unknown as { pebbleId?: string }).pebbleId === id);
      if (fo) { fo.set({ left: g.x, top: g.y, width: g.width, height: g.height, angle: g.rotation, scaleX: 1, scaleY: 1 }); fo.setCoords(); canvas?.requestRenderAll(); }
      project.markDirty();
    };
    record({ type: 'transform', description: 'Move shape', execute: () => set(after), undo: () => set(before) });
    return;
  }

  // Stickers / decorations.
  if (type === 'decoration' && page.value) {
    const deco = page.value.decorations.find((d) => d.id === id);
    if (!deco) return;
    const before = snapshotDeco(id)!;
    const after: Geom = { x: o.left, y: o.top, width: (o.width || before.width) * o.scaleX, height: (o.height || before.height) * o.scaleY, rotation: o.angle };
    const set = (g: Geom) => { Object.assign(deco.position, g); const fo = fabricById(id); if (fo) { fo.set({ left: g.x, top: g.y, angle: g.rotation }); canvas?.requestRenderAll(); } project.markDirty(); };
    record({ type: 'transform', description: 'Move sticker', execute: () => set(after), undo: () => set(before) });
    return;
  }

  // Text blocks (incl. proverbs): move / scale (→ font size) / rotate, and the
  // CONTENT typed inline on the canvas (double-click → edit; Fabric fires
  // object:modified on exit when the text changed). Without writing the content
  // back, the rebuild below re-drew the old text and the edit was lost.
  if (type === 'text' && page.value) {
    const tb = page.value.textBlocks.find((t) => t.id === id);
    if (!tb) return;
    const sx = o.scaleX || 1; const sy = o.scaleY || 1;
    const liveText = (target as { text?: unknown }).text;
    // The canvas shows the text-transformed string (e.g. UPPERCASE); only a real
    // edit replaces the stored content.
    const edited = typeof liveText === 'string' && !tb.style.curve
      && liveText !== displayText(tb.content, tb.style.textTransform);
    const before = { x: tb.position.x, y: tb.position.y, rotation: tb.position.rotation, width: tb.position.width, fontSize: tb.style.fontSize, content: tb.content };
    const after = {
      x: o.left, y: o.top, rotation: o.angle,
      width: Math.max(20, (o.width || tb.position.width) * sx),
      fontSize: Math.max(6, Math.round(tb.style.fontSize * sy)),
      content: edited ? (liveText as string) : tb.content,
    };
    const apply = (s: typeof before) => {
      tb.position.x = s.x; tb.position.y = s.y; tb.position.rotation = s.rotation;
      tb.position.width = s.width; tb.style.fontSize = s.fontSize; tb.content = s.content;
      project.markDirty(); editor.requestRender();
    };
    record({ type: 'transform', description: edited ? 'Edit text' : 'Move text', execute: () => apply(after), undo: () => apply(before) });
    return;
  }

  const found = project.findImage(id);
  if (!found) return;
  const pi = found.image;
  const pos = pi.position;
  const frame = pi.slotRect;
  const poly = pi.clipPolygon;

  const before = { pos: { ...pos }, frame: frame ? { ...frame } : null, poly: poly ? poly.map((p) => ({ ...p })) : null, manual: pi.manual };

  if (type === 'frame' && frame) {
    // The handle's own size is the baseline (NOT the photo box) — otherwise a
    // pure move is misread as a resize because the photo is larger than the cell.
    const nw = (o.width || frame.width) * o.scaleX;
    const nh = (o.height || frame.height) * o.scaleY;
    const isResize = Math.abs(nw - frame.width) > 0.5 || Math.abs(nh - frame.height) > 0.5;
    if (isResize) {
      if (poly) { const sx = nw / frame.width; const sy = nh / frame.height; poly.forEach((p) => { p.x = o.left + (p.x - frame.x) * sx; p.y = o.top + (p.y - frame.y) * sy; }); }
      frame.x = o.left; frame.y = o.top; frame.width = nw; frame.height = nh;
      pi.manual = false; // re-fit the photo to the resized cell (auto)
    } else {
      // Dropped on ANOTHER cell → swap the two photos' frames (drag-to-swap).
      const cx = o.left + frame.width / 2; const cy = o.top + frame.height / 2;
      const outsideOwn = cx < frame.x || cx > frame.x + frame.width || cy < frame.y || cy > frame.y + frame.height;
      const target = outsideOwn && !opts.noSwap ? cellAtPoint(cx, cy, pi.id) : null;
      setSwapHighlight(null);
      if (target) { swapCells(pi.id, target.id); return; }
      // Move the whole cell — auto-fit follows the frame; manual box moves too.
      const dx = o.left - frame.x; const dy = o.top - frame.y;
      frame.x += dx; frame.y += dy; pos.x += dx; pos.y += dy;
      if (poly) poly.forEach((p) => { p.x += dx; p.y += dy; });
    }
  } else if (frame) {
    // Photo in crop mode: switch to MANUAL and write the display box from the
    // live object (uniform-scaled ⇒ proportional ⇒ no stretch). Allows zoom-out.
    pi.manual = true;
    pos.width = (o.width || pos.width) * o.scaleX;
    pos.height = (o.height || pos.height) * o.scaleY;
    pos.x = o.left; pos.y = o.top;
    clampCrop(pos, frame);
  } else {
    // Free photo: move + scale freely.
    pos.x = o.left; pos.y = o.top;
    pos.width = (o.width || pos.width) * o.scaleX; pos.height = (o.height || pos.height) * o.scaleY;
    pos.rotation = o.angle;
  }
  project.markDirty();
  updateLive(id); // in place — no flicker
  if (pi.spanId) project.mirrorSpan(id);

  const after = { pos: { ...pos }, frame: frame ? { ...frame } : null, poly: poly ? poly.map((p) => ({ ...p })) : null, manual: pi.manual };
  const restore = (s: typeof before) => {
    // Re-resolve the image: drag-to-swap (and its undo) REPLACES position /
    // slotRect / clipPolygon objects, so the ones captured above can be
    // detached by the time this undo/redo runs (it then silently did nothing).
    const cur = project.findImage(id)?.image ?? pi;
    Object.assign(cur.position, s.pos);
    if (s.frame) { if (cur.slotRect) Object.assign(cur.slotRect, s.frame); else cur.slotRect = { ...s.frame }; }
    if (s.poly && cur.clipPolygon) s.poly.forEach((p, i) => { const q = cur.clipPolygon![i]; if (q) { q.x = p.x; q.y = p.y; } });
    cur.manual = s.manual;
    project.markDirty(); updateLive(id);
    if (cur.spanId) project.mirrorSpan(id);
    // Decorative frames + mask outlines must regenerate at the new size (no stretch).
    if (cur.border?.style === 'pattern' || cur.maskId) editor.requestRender();
  };
  record({
    type: 'transform',
    description: type === 'frame' ? 'Adjust cell' : frame ? 'Adjust photo' : 'Move photo',
    execute: () => restore(after),
    undo: () => restore(before),
  });
}

// ---- Multi-selection (shift-click / marquee) ---------------------------------
type Movable = { pebbleId?: string; pebbleType?: string; pebbleGhost?: boolean; width: number; height: number };

function isActiveSelection(t: unknown): t is ActiveSelection {
  return t instanceof ActiveSelection;
}

/**
 * A member's ABSOLUTE page geometry while it sits inside an ActiveSelection
 * (whose children hold coordinates relative to the selection). Same numbers
 * Fabric gives the object when the selection is dissolved.
 */
function absoluteGeom(obj: FabricObject): Movable & { left: number; top: number; scaleX: number; scaleY: number; angle: number } {
  const m = obj.calcTransformMatrix();
  const d = util.qrDecompose(m);
  const dim = obj._getNonTransformedDimensions();
  const tl = new Point(-dim.x / 2, -dim.y / 2).transform(m);
  const tag = obj as unknown as Movable;
  return {
    pebbleId: tag.pebbleId, pebbleType: tag.pebbleType, pebbleGhost: tag.pebbleGhost,
    width: obj.width, height: obj.height,
    left: tl.x, top: tl.y, scaleX: d.scaleX, scaleY: d.scaleY, angle: d.angle,
  };
}

/** Live follow for every member of a multi-selection being dragged/scaled. */
function syncSelectionLive(sel: ActiveSelection) {
  for (const ch of sel.getObjects()) syncGestureLive(absoluteGeom(ch) as never);
}

/**
 * Persist a multi-selection move/resize/rotate. Fabric fires object:modified
 * on the ActiveSelection itself (no pebbleId), so the members were never
 * written to the model and snapped back on the next render — the "multi-select
 * resize doesn't apply" bug. Dissolve the selection (children get their
 * absolute geometry back), commit every member as ONE undo step, then restore
 * the multi-selection so the user can keep adjusting.
 */
function commitSelection(sel: ActiveSelection) {
  if (!canvas) return;
  const members = sel.getObjects().filter((m) => canvas!.getObjects().includes(m));
  if (!members.length) return; // canvas rebuilt in between — nothing live to commit
  suppressSel = true;
  if (canvas.getActiveObject() === sel) canvas.discardActiveObject();
  else sel.removeAll(); // already replaced: still hand members back their absolute geometry
  suppressSel = false;
  const cmds: Command[] = [];
  for (const m of members) commitTransform(m as never, { sink: cmds, noSwap: true });
  if (cmds.length) {
    history.run({
      type: 'transform',
      description: `Transform ${cmds.length} items`,
      execute: () => cmds.forEach((c) => c.execute()),
      undo: () => [...cmds].reverse().forEach((c) => c.undo()),
    });
  }
  const live = members.filter((m) => canvas!.getObjects().includes(m) && m.selectable);
  if (live.length > 1) {
    suppressSel = true;
    canvas.setActiveObject(new ActiveSelection(live, { canvas }));
    suppressSel = false;
  }
  canvas.requestRenderAll();
}

// ---- Drag-to-swap between cells ---------------------------------------------
/** The other cell currently hovered while dragging a frame handle (swap target). */
let swapTargetId: string | null = null;
let swapHighlight: Rect | null = null;

/** Find another SLOTTED image whose cell contains the point (for drag-to-swap). */
function cellAtPoint(x: number, y: number, excludeId: string): PageImage | null {
  if (!page.value) return null;
  for (const im of page.value.images) {
    if (im.id === excludeId || !im.visible || !im.slotRect || im.free || im.locked) continue;
    if (im.clipPolygon && im.clipPolygon.length >= 3) { if (inPolygon(x, y, im.clipPolygon)) return im; continue; }
    const f = im.slotRect;
    if (x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height) return im;
  }
  return null;
}

function setSwapHighlight(target: PageImage | null) {
  if (!canvas) return;
  if (!target) {
    if (swapHighlight) { canvas.remove(swapHighlight as never); swapHighlight = null; }
    swapTargetId = null;
    return;
  }
  if (swapTargetId === target.id && swapHighlight) return;
  if (swapHighlight) canvas.remove(swapHighlight as never);
  // A framed cell, or (cross-page drag) a FREE photo's own rotated box.
  const framed = !!target.slotRect && !target.free;
  const f = framed ? target.slotRect! : target.position;
  const hl = { fill: 'rgba(43,102,246,0.12)', stroke: '#2B66F6', strokeWidth: 6, strokeDashArray: [18, 12], selectable: false, evented: false, objectCaching: false };
  swapHighlight = (framed && target.clipPolygon && target.clipPolygon.length >= 3
    ? new Polygon(target.clipPolygon.map((q) => ({ x: q.x, y: q.y })), hl)
    : new Rect({ left: f.x, top: f.y, width: f.width, height: f.height, angle: framed ? 0 : (target.position.rotation || 0), ...hl })) as Rect;
  canvas.add(swapHighlight);
  swapTargetId = target.id;
}

/** Swap two slotted photos' cells (frames trade places; both photos re-fit). */
function swapCells(aId: string, bId: string) {
  const A = project.findImage(aId)?.image; const B = project.findImage(bId)?.image;
  if (!A || !B) return;
  type Snap = { slotId: string; slotRect?: typeof A.slotRect; poly?: typeof A.clipPolygon; manual?: boolean; pos: typeof A.position };
  const snap = (i: typeof A): Snap => ({ slotId: i.slotId, slotRect: i.slotRect ? { ...i.slotRect } : undefined, poly: i.clipPolygon?.map((p) => ({ ...p })), manual: i.manual, pos: { ...i.position } });
  const sa = snap(A); const sb = snap(B);
  const apply = (img: typeof A, s: Snap, refit: boolean) => {
    img.slotId = s.slotId; img.slotRect = s.slotRect ? { ...s.slotRect } : undefined;
    img.clipPolygon = s.poly?.map((p) => ({ ...p }));
    if (refit) {
      img.manual = false; // auto re-fit (cover) into the new cell
      if (img.slotRect) img.position = { ...img.position, x: img.slotRect.x, y: img.slotRect.y, width: img.slotRect.width, height: img.slotRect.height };
    } else {
      img.manual = s.manual; img.position = { ...s.pos };
    }
    project.markDirty();
  };
  history.run({
    type: 'transform', description: 'Swap photos',
    execute: () => { apply(A, sb, true); apply(B, sa, true); editor.requestRender(); },
    undo: () => { apply(A, sa, false); apply(B, sb, false); editor.requestRender(); },
  });
}

/**
 * Follow-the-gesture sync: while a FRAME handle is being dragged/resized, keep
 * the photo, its clip, border and decorative frame glued to the handle; while a
 * FREE photo moves/rotates, keep its border + frame glued to the photo. Without
 * this, dependent objects stayed put during the gesture and JUMPED into place on
 * mouse-up — the "flicker" when moving an image. View-only: the model is written
 * once, by commitTransform on mouse-up.
 */
function syncGestureLive(target: { pebbleId?: string; pebbleType?: string }) {
  const id = target.pebbleId;
  if (!id) return;
  const refs = objMap.get(id);
  const found = project.findImage(id);
  if (!refs || !found) return;
  const pi = found.image;
  const o = target as unknown as { left: number; top: number; scaleX: number; scaleY: number; angle: number; width: number; height: number };

  if ((target as { pebbleGhost?: boolean }).pebbleGhost) {
    // Crop mode: the clipped photo follows the ghost the user is dragging/zooming.
    const img = refs.img as unknown as { set: (v: object) => void; setCoords: () => void; dirty?: boolean };
    img.set({ left: o.left, top: o.top, scaleX: o.scaleX, scaleY: o.scaleY });
    img.setCoords(); img.dirty = true;
    return;
  }

  if (target.pebbleType === 'frame' && pi.slotRect) {
    // Live frame rect from the handle's in-gesture geometry.
    const fr = {
      x: o.left, y: o.top,
      width: Math.max(1, (o.width || pi.slotRect.width) * o.scaleX),
      height: Math.max(1, (o.height || pi.slotRect.height) * o.scaleY),
    };
    const img = refs.img as unknown as { width: number; height: number; set: (v: object) => void; setCoords: () => void; dirty?: boolean; clipPath?: { set: (v: object) => void; dirty?: boolean } };
    const isMove = Math.abs(fr.width - pi.slotRect.width) < 0.5 && Math.abs(fr.height - pi.slotRect.height) < 0.5;
    if (isMove) {
      // Pure move: shift the photo by the frame delta (manual pans preserved).
      const dx = fr.x - pi.slotRect.x; const dy = fr.y - pi.slotRect.y;
      img.set({ left: pi.position.x + dx, top: pi.position.y + dy });
      // Drag-to-swap: highlight another cell when the dragged cell's centre is
      // over it (and has clearly left its own cell).
      const cx = fr.x + fr.width / 2; const cy = fr.y + fr.height / 2;
      const own = pi.slotRect;
      const outsideOwn = cx < own.x || cx > own.x + own.width || cy < own.y || cy > own.y + own.height;
      setSwapHighlight(outsideOwn ? cellAtPoint(cx, cy, pi.id) : null);
    } else {
      // Resize: re-fit the photo to the live frame (same math as the final fit).
      const probe = { ...pi, slotRect: fr, manual: false } as PageImage;
      const { scale, left, top } = computeImagePlacement(probe, img.width || 1, img.height || 1);
      // Explicit flips (see updateLive — a negative scale would toggle them).
      img.set({
        left, top,
        scaleX: Math.abs(scale), scaleY: Math.abs(scale),
        flipX: !!pi.position.flipX, flipY: !!pi.position.flipY,
      });
    }
    img.dirty = true;
    // Polygon cuts, shape masks and fades are rebuilt on a live PROBE of the
    // cell (same builder as the final render) — a plain rect clip just moves.
    const shaped = !!(pi.clipPolygon || pi.maskId || normalizeFade(pi.effects?.fade));
    const probe = shaped ? liveProbe(pi, fr, isMove) : null;
    if (probe) (img as unknown as { clipPath?: unknown }).clipPath = buildImageClip(probe, img.width || 1, img.height || 1);
    else if (img.clipPath) {
      img.clipPath.set({ left: fr.x, top: fr.y, width: fr.width, height: fr.height });
      img.clipPath.dirty = true;
    }
    img.setCoords();
    if (refs.border && probe && pi.clipPolygon) {
      // Polygon border: re-trace the live cut (a Polygon can't be re-boxed).
      const fresh = buildBorderRect(probe);
      const idx = canvas!.getObjects().indexOf(refs.border as never);
      canvas!.remove(refs.border as never);
      if (fresh) canvas!.insertAt(Math.max(0, idx), fresh as never);
      refs.border = fresh;
    } else if (refs.border) {
      (refs.border as unknown as { set: (v: object) => void; setCoords: () => void; dirty?: boolean }).set({ left: fr.x, top: fr.y, width: fr.width, height: fr.height, scaleX: 1, scaleY: 1 });
      (refs.border as unknown as { setCoords: () => void }).setCoords();
      (refs.border as unknown as { dirty?: boolean }).dirty = true;
    }
    if (refs.frame) {
      fitFrameTo(refs.frame, fr.x, fr.y, fr.width, fr.height, 0);
    }
    if (refs.vignette) {
      const v = refs.vignette as unknown as { width: number; height: number; set: (o: object) => void; setCoords: () => void; dirty?: boolean };
      v.set({ left: fr.x, top: fr.y, scaleX: fr.width / (v.width || 1), scaleY: fr.height / (v.height || 1) });
      v.setCoords(); v.dirty = true;
    }
    return;
  }

  if (target.pebbleType !== 'frame' && !pi.slotRect) {
    // Free photo being dragged/scaled/rotated: border + frame follow it live.
    const w = Math.abs((o.width || 1) * o.scaleX);
    const h = Math.abs((o.height || 1) * o.scaleY);
    if (refs.border) {
      const b = refs.border as unknown as { width: number; height: number; set: (v: object) => void; setCoords: () => void; dirty?: boolean };
      b.set({ left: o.left, top: o.top, angle: o.angle, scaleX: w / (b.width || 1), scaleY: h / (b.height || 1) });
      b.setCoords(); b.dirty = true;
    }
    if (refs.frame) {
      fitFrameTo(refs.frame, o.left, o.top, w, h, o.angle);
    }
    if (refs.vignette) {
      const v = refs.vignette as unknown as { width: number; height: number; set: (o: object) => void; setCoords: () => void; dirty?: boolean };
      v.set({ left: o.left, top: o.top, angle: o.angle, scaleX: w / (v.width || 1), scaleY: h / (v.height || 1) });
      v.setCoords(); v.dirty = true;
    }
  }
}

/** The cell as it is MID-GESTURE (frame `fr`): moved or resized polygon + box. */
function liveProbe(pi: PageImage, fr: { x: number; y: number; width: number; height: number }, isMove: boolean): PageImage {
  const f0 = pi.slotRect!;
  const sx = fr.width / (f0.width || 1); const sy = fr.height / (f0.height || 1);
  const poly = pi.clipPolygon?.map((q) => ({ x: fr.x + (q.x - f0.x) * sx, y: fr.y + (q.y - f0.y) * sy }));
  if (isMove) {
    const dx = fr.x - f0.x; const dy = fr.y - f0.y;
    return { ...pi, slotRect: fr, clipPolygon: poly, position: { ...pi.position, x: pi.position.x + dx, y: pi.position.y + dy } };
  }
  return { ...pi, slotRect: fr, clipPolygon: poly, manual: false };
}

/**
 * Live-fit a decorative frame image to a photo box during drag / slider refresh.
 * Outset frames (e.g. offset_hairline, `pebbleOutset` px beyond the photo on every
 * side) keep their gap: the image sits at (-o,-o) in the photo's rotated frame and
 * spans the box + 2o. commitTransform later regenerates the frame crisp.
 */
function fitFrameTo(frame: unknown, x: number, y: number, w: number, h: number, angleDeg: number) {
  const fo = frame as { width: number; height: number; pebbleOutset?: number; set: (v: object) => void; setCoords: () => void; dirty?: boolean };
  const o = fo.pebbleOutset ?? 0; const a = (angleDeg * Math.PI) / 180;
  fo.set({
    left: x - o * Math.cos(a) + o * Math.sin(a), top: y - o * Math.sin(a) - o * Math.cos(a), angle: angleDeg,
    scaleX: (w + 2 * o) / (fo.width || 1), scaleY: (h + 2 * o) / (fo.height || 1),
  });
  fo.setCoords(); fo.dirty = true;
}

// ---- Drag aids: grid + smart guides / snapping ---------------------------------
// Drawn on an SVG overlay above the canvas (never Fabric objects → never saved,
// exported or thumbnailed). Snap targets are collected once per gesture.
const { gridOnDrag, smartGuides } = useCanvasGuides();
/** Screen px within which an edge / centre snaps (independent of zoom). */
const SNAP_PX = 6;
type GuideState = { grid: boolean; lines: GuideLine[]; labels?: GuideLabel[]; vpt: number[]; w: number; h: number };
const guides = shallowRef<GuideState | null>(null);
let snapTargets: Box[] | null = null;

function hideGuides() {
  snapTargets = null;
  if (guides.value) guides.value = null;
}

/**
 * Boxes (album px, axis-aligned — rotation included) of every item the moving
 * one can align to: framed photos by their CELL (frame handle, not the photo
 * inside), free photos, stickers, shapes and text. Locked items are targets too.
 */
function collectSnapTargets(moving: Set<string>): Box[] {
  const pick = new Map<string, FabricObject>();
  for (const o of canvas?.getObjects() ?? []) {
    const tag = o as unknown as { pebbleId?: string; pebbleType?: string; pebbleGhost?: boolean };
    if (!tag.pebbleId || moving.has(tag.pebbleId) || tag.pebbleGhost || !o.visible) continue;
    const ty = tag.pebbleType;
    if (ty !== 'frame' && ty !== 'image' && ty !== 'decoration' && ty !== 'text') continue;
    if (ty === 'image' && objMap.get(tag.pebbleId)?.handle) continue; // framed: its cell is the item
    pick.set(tag.pebbleId, o);
  }
  return [...pick.values()].map((o) => { const b = o.getBoundingRect(); return { left: b.left, top: b.top, width: b.width, height: b.height }; });
}

/**
 * During a move: show the grid, snap to aligned edges / centres / equal gaps and
 * report the guide lines. Off in crop mode and off the canvas (cross-page drag
 * over the page strip / tray / chrome); ⌘ / Ctrl held = place freely (no snap).
 */
function dragAids(target: FabricObject, ev: MouseEvent | undefined) {
  if (!canvas || !project.meta) return;
  const t = target as unknown as { pebbleGhost?: boolean };
  if (editor.cropImageId || t.pebbleGhost || (!gridOnDrag.value && !smartGuides.value)) { hideGuides(); return; }
  const xd = editor.crossDrag;
  if (xd && (xd.switched || xd.hoverPage !== null || xd.overTray)) { hideGuides(); return; }
  const r = wrap.value?.getBoundingClientRect();
  if (ev && r && (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom)) { hideGuides(); return; }
  const vpt = canvas.viewportTransform;
  let lines: GuideLine[] = [];
  if (smartGuides.value) {
    target.setCoords();
    const b = target.getBoundingRect();
    const free = !!ev && (ev.metaKey || ev.ctrlKey);
    const res = computeSnap({ left: b.left, top: b.top, width: b.width, height: b.height }, gestureTargets(target),
      { width: project.meta.albumWidth, height: project.meta.albumHeight, margin: project.meta.safeMargin || 0 },
      SNAP_PX / (vpt[0] || 1), !free);
    if (res.dx || res.dy) { target.set({ left: target.left + res.dx, top: target.top + res.dy }); target.setCoords(); }
    lines = res.lines;
  }
  guides.value = { grid: gridOnDrag.value, lines, vpt: [...vpt], w: canvas.getWidth(), h: canvas.getHeight() };
}

/** Snap targets for this gesture (collected once; the moving item(s) excluded). */
function gestureTargets(target: FabricObject): Box[] {
  if (!snapTargets) {
    const members = isActiveSelection(target) ? target.getObjects() : [target];
    snapTargets = collectSnapTargets(new Set(members.map((m) => (m as unknown as { pebbleId?: string }).pebbleId).filter((x): x is string => !!x)));
  }
  return snapTargets;
}

type ResizeTransform = { corner?: string; originX?: string | number; originY?: string | number };
/**
 * During a RESIZE (corner / side handle; `mode` 'width' = a Textbox side handle,
 * which changes width instead of scale): the dragged edge(s) snap to other
 * items / the page, to a neighbour's size ("Same width / height") or to an even
 * gap. A locked-aspect corner applies ONE factor to both axes (best candidate on
 * either axis), always about the fixed anchor (opposite corner / edge), never
 * below the minimum size and never flipped. Fabric recomputes the raw size from
 * the pointer on every move, so snapping is stateless (no drift / jitter).
 * Off for rotated items (their box is not the edge being dragged), centred
 * (Alt) scaling, crop mode; ⌘ / Ctrl held = resize freely.
 */
function resizeAids(target: FabricObject, ev: MouseEvent | undefined, tr: ResizeTransform | undefined, mode: 'scale' | 'width') {
  if (!canvas || !project.meta) return;
  const t = target as unknown as { pebbleGhost?: boolean };
  if (editor.cropImageId || t.pebbleGhost || (!gridOnDrag.value && !smartGuides.value)) { hideGuides(); return; }
  const vpt = canvas.viewportTransform; const z = vpt[0] || 1;
  let lines: GuideLine[] = []; let labels: GuideLabel[] = [];
  const angle = (((target.angle || 0) % 360) + 360) % 360;
  const corner = tr?.corner ?? '';
  const ox = tr?.originX; const oy = tr?.originY;
  const axisX = /[lr]/.test(corner); const axisY = mode === 'scale' && /[tb]/.test(corner);
  const dir = (o: unknown, lo: string, hi: string): -1 | 0 | 1 => (o === lo ? 1 : o === hi ? -1 : 0);
  const moveX = axisX ? dir(ox, 'left', 'right') : 0; const moveY = axisY ? dir(oy, 'top', 'bottom') : 0;
  const straight = angle < 0.01 || angle > 359.99;
  const centred = (axisX && !moveX) || (axisY && !moveY);
  if (smartGuides.value && straight && !centred && (moveX || moveY)) {
    const uniform = mode === 'scale' && axisX && axisY && canvas.uniformScaling !== !!(ev as MouseEvent | undefined)?.shiftKey;
    target.setCoords();
    const b = target.getBoundingRect();
    const box: Box = { left: b.left, top: b.top, width: b.width, height: b.height };
    const free = !!ev && (ev.metaKey || ev.ctrlKey);
    const res = computeResizeSnap({ box, moveX, moveY, uniform, minSize: 8 / z }, gestureTargets(target),
      { width: project.meta.albumWidth, height: project.meta.albumHeight, margin: project.meta.safeMargin || 0 },
      SNAP_PX / z, !free);
    if (res.kx !== 1 || res.ky !== 1) applyResize(target, box, res.kx, res.ky, String(ox), String(oy), mode);
    lines = res.lines; labels = res.labels;
  }
  guides.value = { grid: gridOnDrag.value, lines, labels, vpt: [...vpt], w: canvas.getWidth(), h: canvas.getHeight() };
}

/**
 * Re-size `target` so its box becomes (box.width·kx × box.height·ky), keeping the
 * anchor (transform origin) fixed. The box grows linearly with the scale but may
 * carry a constant (non-scaling stroke / padding), so one measured correction
 * makes the snapped edge exact.
 */
function applyResize(target: FabricObject, box: Box, kx: number, ky: number, ox: string, oy: string, mode: 'scale' | 'width') {
  const o = target as unknown as { scaleX: number; scaleY: number; width: number; initDimensions?: () => void };
  const anchor = target.getPointByOrigin(ox as never, oy as never);
  const sx0 = o.scaleX; const sy0 = o.scaleY; const w0 = o.width;
  const set = (fx: number, fy: number) => {
    if (mode === 'width') { target.set({ width: Math.max(1, w0 * fx) }); o.initDimensions?.(); }
    else target.set({ scaleX: sx0 * fx, scaleY: sy0 * fy });
    target.setPositionByOrigin(anchor, ox as never, oy as never);
    target.setCoords();
  };
  set(kx, ky);
  const nb = target.getBoundingRect();
  const fix = (k: number, s0: number, s1: number) => {
    if (Math.abs(k - 1) < 1e-6) return k;
    const a = (s1 - s0) / (k - 1); const c = s0 - a; // box(k) = a·k + c
    return a > 1e-9 ? (s0 * k - c) / a : k;
  };
  const fx = fix(kx, box.width, nb.width); const fy = mode === 'width' ? 1 : fix(ky, box.height, nb.height);
  if (Math.abs(fx - kx) > 1e-7 || Math.abs(fy - ky) > 1e-7) set(fx, fy);
}

/** Overlay geometry in screen px (crisp 1px lines on half pixels). */
const guideView = computed(() => {
  const g = guides.value; const m = project.meta;
  if (!g || !m) return null;
  const z = g.vpt[0]; const ox = g.vpt[4]; const oy = g.vpt[5];
  const X = (x: number) => Math.round(x * z + ox) + 0.5; const Y = (y: number) => Math.round(y * z + oy) + 0.5;
  type L = { x1: number; y1: number; x2: number; y2: number; cls: string };
  const out: L[] = [];
  const W = m.albumWidth; const H = m.albumHeight;
  if (g.grid) {
    // 12-column reference grid; thirds (4, 8) and the centre (6) stand out.
    for (let i = 1; i < 12; i += 1) {
      const cls = i === 6 ? 'g-center' : i % 4 === 0 ? 'g-third' : 'g-fine';
      out.push({ x1: X((W * i) / 12), y1: Y(0), x2: X((W * i) / 12), y2: Y(H), cls });
      out.push({ x1: X(0), y1: Y((H * i) / 12), x2: X(W), y2: Y((H * i) / 12), cls });
    }
  }
  const k = 5; // equal-gap / same-size end ticks (screen px)
  for (const l of g.lines) {
    const marker = l.kind === 'gap' || l.kind === 'size';
    const cls = marker ? 'g-gap' : 'g-smart';
    if (l.axis === 'v') out.push({ x1: X(l.pos), y1: Y(l.from), x2: X(l.pos), y2: Y(l.to), cls });
    else out.push({ x1: X(l.from), y1: Y(l.pos), x2: X(l.to), y2: Y(l.pos), cls });
    if (!marker) continue;
    if (l.axis === 'h') out.push({ x1: X(l.from), y1: Y(l.pos) - k, x2: X(l.from), y2: Y(l.pos) + k, cls }, { x1: X(l.to), y1: Y(l.pos) - k, x2: X(l.to), y2: Y(l.pos) + k, cls });
    else out.push({ x1: X(l.pos) - k, y1: Y(l.from), x2: X(l.pos) + k, y2: Y(l.from), cls }, { x1: X(l.pos) - k, y1: Y(l.to), x2: X(l.pos) + k, y2: Y(l.to), cls });
  }
  // "Same width / height" tags (screen px, kept inside the canvas).
  const labels = (g.labels ?? []).map((t) => ({
    x: Math.min(g.w - 40, Math.max(40, Math.round(t.x * z + ox))), y: Math.min(g.h - 10, Math.max(12, Math.round(t.y * z + oy) + 12)), text: t.text,
  }));
  return { w: g.w, h: g.h, lines: out, labels };
});

function bindEvents() {
  if (!canvas) return;
  const selGuard = () => suppressSel || performance.now() < ignoreSelUntil;
  canvas.on('selection:created', (e) => { if (!selGuard()) syncSelection(e.selected?.[0]); });
  canvas.on('selection:updated', (e) => { if (!selGuard()) syncSelection(e.selected?.[0]); });
  const live = (t: unknown) => { if (isActiveSelection(t)) syncSelectionLive(t); else if (t) syncGestureLive(t as never); };
  canvas.on('object:moving', (e) => {
    // A single photo (frame handle / free photo — not a crop ghost, not a
    // multi-selection) starts the cross-page drag tracking on its first move.
    if (!editor.crossDrag && e.target && !isActiveSelection(e.target)) beginCrossDrag(e.target as never);
    else if (e.target && isActiveSelection(e.target) && !multiDragArmed) armMultiDrag();
    // Grid + smart guides; snapping moves the target BEFORE its dependents follow.
    if (e.target) dragAids(e.target, e.e as MouseEvent);
    live(e.target);
  });
  // "Why won't it move?" — a drag that starts on a locked photo, the page
  // background or a locked page picks nothing up; say why once, on release
  // (only when the drag selected nothing, so a marquee that worked stays quiet).
  canvas.on('mouse:down', (e) => {
    pickTry = null;
    const t = e.target as unknown as { selectable?: boolean } | undefined;
    if (t && t.selectable) return; // something movable was grabbed
    const ev = e.e as MouseEvent;
    const sp = canvas!.getScenePoint(e.e);
    pickTry = { cx: ev.clientX, cy: ev.clientY, x: sp.x, y: sp.y };
  });
  canvas.on('object:scaling', (e) => {
    // Snap the dragged edge(s) BEFORE the dependents follow the new size.
    if (e.target) resizeAids(e.target, e.e as MouseEvent, (e as unknown as { transform?: ResizeTransform }).transform, 'scale');
    live(e.target);
  });
  // Textbox side handles change WIDTH (not scale): same edge snapping.
  canvas.on('object:resizing', (e) => {
    if (e.target) resizeAids(e.target, e.e as MouseEvent, (e as unknown as { transform?: ResizeTransform }).transform, 'width');
  });
  canvas.on('object:rotating', (e) => { hideGuides(); live(e.target); });
  canvas.on('mouse:up', (e) => {
    setSwapHighlight(null); // never leave a stale swap highlight
    hideGuides();
    const tr = pickTry; pickTry = null;
    const ev = e.e as MouseEvent;
    if (!tr || Math.hypot(ev.clientX - tr.cx, ev.clientY - tr.cy) < 12 || canvas?.getActiveObject()) return;
    const why = lockedPickupReason(tr.x, tr.y);
    if (why && (why.kind !== 'background' || performance.now() - lastBgHintAt > 8000)) {
      if (why.kind === 'background') lastBgHintAt = performance.now();
      app.toast(why.text, 'info', 2400);
    }
  });
  canvas.on('selection:cleared', () => {
    hideGuides();
    if (suppressSel) return;
    editor.selectObject(null);
    // Leaving an object also exits crop mode.
    if (editor.cropImageId) { editor.cropImageId = null; editor.requestRender(); }
  });
  canvas.on('object:modified', (e) => {
    // ⚠ Deferred: dissolving the selection INSIDE its own object:modified
    // re-enters Fabric's _finalizeCurrentTransform (→ object:modified again →
    // stack overflow). Let Fabric finish the mouse-up first.
    if (isActiveSelection(e.target)) { const sel = e.target; setTimeout(() => commitSelection(sel), 0); }
    else if (e.target) commitTransform(e.target as never);
  });
  // Double-click a framed photo to adjust it inside its cell (pan/zoom); again to exit.
  canvas.on('mouse:dblclick', (e) => {
    const t = e.target as unknown as { pebbleId?: string; pebbleType?: string } | undefined;
    if (t?.pebbleType === 'frame' && t.pebbleId) { editor.cropImageId = t.pebbleId; editor.requestRender(); }
    else if (editor.cropImageId) { editor.cropImageId = null; editor.requestRender(); }
  });
}

function syncSelection(obj: unknown) {
  const o = obj as { pebbleId?: string; pebbleType?: string } | undefined;
  if (o?.pebbleId) {
    // A frame handle represents its image. Selecting ON the canvas opens props.
    const type = o.pebbleType === 'text' ? 'text' : o.pebbleType === 'decoration' ? 'decoration' : 'image';
    editor.selectObject(o.pebbleId, type);
    editor.propertiesOpen = true;
    // Every member of a multi-selection (for panels that act on many items).
    const ids = (canvas?.getActiveObjects() ?? []).map((m) => (m as unknown as { pebbleId?: string }).pebbleId).filter((x): x is string => !!x);
    editor.selectedIds = [...new Set([o.pebbleId, ...ids])];
  } else editor.selectObject(null);
}

/** Convert a drop point (client px) to album coordinates. */
function toAlbumCoords(clientX: number, clientY: number): { x: number; y: number } {
  if (!el.value) return { x: 0, y: 0 };
  const rect = el.value.getBoundingClientRect();
  // Live viewport (crop mode may zoom out and offset the page; identity offset otherwise).
  const vt = canvas?.viewportTransform;
  const z = vt ? vt[0] : fitScale() * editor.zoom;
  const ox = vt ? vt[4] : 0; const oy = vt ? vt[5] : 0;
  return { x: (clientX - rect.left - ox) / z, y: (clientY - rect.top - oy) / z };
}

/** Add a free-floating image (from a bin drag) at the drop point. `look` is the
 *  carried appearance when this is a MOVE of an existing page image. */
function addFreeImage(filename: string, clientX: number, clientY: number, look?: CarriedAppearance | null) {
  if (!page.value || !project.meta) return;
  const rec = project.images.find((r) => r.relativePath === filename);
  const at = toAlbumCoords(clientX, clientY);
  const w = project.meta.albumWidth * 0.3;
  const ar = rec && rec.height ? rec.width / rec.height : 1.5;
  const h = w / ar;
  page.value.images.push(applyCarriedAppearance<PageImage>({
    id: uuid(), filename, slotId: 'free', free: true,
    position: { x: at.x - w / 2, y: at.y - h / 2, width: w, height: h, rotation: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false },
    crop: { x: 0, y: 0, width: 1, height: 1 },
    parsedLabels: rec?.parsedLabels ?? {}, overrides: {}, effects: defaultEffects(),
    border: null, shadow: { offsetX: 0, offsetY: 6, blur: 18, spread: 0, color: '#000000', opacity: 0.3 },
    opacity: 1, zIndex: 500 + page.value.images.length, visible: true,
  }, look));
  if (project.project) project.syncUsage(project.project);
  project.markDirty();
  editor.requestRender();
}

function onDrop(e: DragEvent) {
  e.preventDefault();
  const move = movePayloadFromDrop(e);
  const pg = page.value;
  if (!move || !pg) return;
  if (isVideoPage(pg)) { app.toast('This is a video page — it holds a video and text, no photos.', 'error', 3000); return; }
  if (pg.locked) { app.toast('This page is locked — unlock it (right-click the page) to drop photos here.', 'error', 3500); return; }
  const src = move.fromImageId ? project.findImage(move.fromImageId) : null;
  if (src) {
    const why = moveRefusal(src.image, src.page, pg, 'this page');
    if (why) { app.toast(why, 'error', 3500); return; }
  }
  // ONE undo step covering this page and the photo's source page (if any).
  runImagesTransaction(project, history, {
    pageIds: [pg.id, ...(src ? [src.page.id] : [])],
    description: src ? 'Place photo' : 'Add photo',
    onApplied: () => editor.requestRender(),
    mutate: () => {
      // A MOVE of an existing page image (same page or another — e.g. a "Not
      // placed" tile): keep its look (erase mask, effects, border, shadow, shape
      // mask, opacity, flips) and detach the original so the move doesn't leave
      // a duplicate. Plain bin drops start fresh.
      let look: CarriedAppearance | null = null;
      if (src) {
        look = carriedAppearance(src.image);
        src.page.images = src.page.images.filter((i) => i.id !== move.fromImageId);
        if (editor.selectedObjectId === move.fromImageId) editor.selectObject(null);
      }
      addFreeImage(move.filename, e.clientX, e.clientY, look);
      return true;
    },
  });
}

// ---- Cross-page drag ---------------------------------------------------------
// Fabric keeps tracking an object drag after the pointer leaves the canvas, so
// window-level pointer listeners watch where it goes: over a page-strip
// thumbnail (`[data-page-index]`) the page highlights and, after DWELL_MS,
// opens — at which point the Fabric gesture is abandoned (the canvas is rebuilt
// for the new page) and an HTML ghost carries the drag on. All drag state lives
// in `editor.crossDrag` (+ the locals below), never on Fabric objects.
const DWELL_MS = 450;
/** Ghost of the dragged photo following the cursor (client px). */
const ghost = ref<{ x: number; y: number; w: number; h: number; label: string; tone: 'ok' | 'warn' | 'muted' } | null>(null);
const ghostSrc = ref('');
const ghostLabelStyle = computed(() => {
  const g = ghost.value;
  if (!g) return {};
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1600;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  // Below the ghost; above it when that would leave the window (e.g. over the tray bar).
  const below = g.y + g.h / 2 + 6;
  const top = `${below + 26 > vh ? Math.max(4, g.y - g.h / 2 - 28) : below}px`;
  if (g.x < 260) return { top, left: `${Math.max(4, g.x - 24)}px` };
  if (g.x > vw - 260) return { top, right: `${Math.max(4, vw - g.x - 24)}px` };
  return { top, left: `${g.x}px`, transform: 'translateX(-50%)' };
});
/** Album-unit size of the dragged photo's frame (drives the true-size ghost). */
let dragSize = { w: 1, h: 1 };
/** Why the dragged photo can't leave its page (spread half…), or null. */
let dragRefusal: string | null = null;
let dwellTimer: ReturnType<typeof setTimeout> | null = null;
let dwellIndex: number | null = null;
/** Select this photo when the next render lands (after a cross-page drop). */
let pendingSelectId: string | null = null;
/** Ignore Fabric selection events until this time (the mouse-up after a drop). */
let ignoreSelUntil = 0;

// ---- Pick-up feedback + multi-selection guard ----------------------------------
/** A press that grabbed nothing movable (client px + album point). */
let pickTry: { cx: number; cy: number; x: number; y: number } | null = null;
let lastBgHintAt = 0;
/** Why nothing was picked up at album point (x, y), or null. */
function lockedPickupReason(x: number, y: number): { kind: 'page' | 'locked' | 'background'; text: string } | null {
  const pg = page.value;
  if (!pg) return null;
  const top = photoAtPoint(x, y, '', true);
  if (pg.locked && top) return { kind: 'page', text: 'This page is locked — right-click it in the page strip and choose Unlock page to move its photos.' };
  if (!top) return null;
  if (top.background) return { kind: 'background', text: 'That’s the page background — it is locked in place. Select it in Layers and unlock it to move it.' };
  if (top.locked) return { kind: 'locked', text: 'This photo is locked — select it in Layers and unlock it to move it.' };
  return null;
}

/** A multi-selection drag: photos move between pages one at a time, so a
 *  release over the page strip / tray / chrome reverts the drag. */
let multiDragArmed = false;
function armMultiDrag() {
  multiDragArmed = true;
  const up = (e: PointerEvent) => {
    window.removeEventListener('pointerup', up, true);
    multiDragArmed = false;
    const hit = hitTest(e.clientX, e.clientY);
    if (hit.overCanvas) return; // Fabric commits the group move as usual
    abortFabricDrag();
    ignoreSelUntil = performance.now() + 300;
    app.toast(hit.stripIdx !== null || hit.overTray ? 'Move one photo at a time between pages.' : 'Move cancelled — drop the selection on the page.', 'info', 2600);
    editor.requestRender(); // put the selection's photos back where they were
  };
  window.addEventListener('pointerup', up, true);
}

function beginCrossDrag(target: { pebbleId?: string; pebbleType?: string; pebbleGhost?: boolean }) {
  if (!target.pebbleId || target.pebbleGhost || (target.pebbleType !== 'frame' && target.pebbleType !== 'image')) return;
  const found = project.findImage(target.pebbleId);
  if (!found || found.image.locked || found.image.background || found.page.locked) return;
  const im = found.image;
  const box = im.slotRect && !im.free ? im.slotRect : im.position;
  dragSize = { w: Math.max(1, box.width), h: Math.max(1, box.height) };
  dragRefusal = moveRefusal(im, found.page, undefined);
  editor.crossDrag = { imageId: im.id, fromPageId: found.page.id, filename: im.filename, hoverPage: null, overTray: false, switched: false };
  ghostSrc.value = '';
  void loadDisplayImage(displayFile(im)).then((u) => { if (editor.crossDrag?.imageId === im.id) ghostSrc.value = u; }).catch(() => {});
  window.addEventListener('pointermove', onXdMove, true);
  window.addEventListener('pointerup', onXdUp, true);
  window.addEventListener('keydown', onXdKey, true);
  window.addEventListener('blur', cancelCrossDrag);
}

function endCrossDrag() {
  window.removeEventListener('pointermove', onXdMove, true);
  window.removeEventListener('pointerup', onXdUp, true);
  window.removeEventListener('keydown', onXdKey, true);
  window.removeEventListener('blur', cancelCrossDrag);
  stopDwell();
  ghost.value = null;
  ghostSrc.value = '';
  if (editor.crossDrag?.switched) setSwapHighlight(null);
  editor.crossDrag = null;
}

function stopDwell() { if (dwellTimer) clearTimeout(dwellTimer); dwellTimer = null; dwellIndex = null; }

/** Abandon Fabric's in-flight object drag WITHOUT committing it (no object:modified). */
function abortFabricDrag() {
  const c = canvas as unknown as { _currentTransform: { target?: { isMoving?: boolean } } | null } | null;
  if (c?._currentTransform) {
    if (c._currentTransform.target) c._currentTransform.target.isMoving = false;
    c._currentTransform = null;
  }
  setSwapHighlight(null);
  hideGuides();
}

type XdHit = { stripIdx: number | null; overTray: boolean; overCanvas: boolean };
function hitTest(x: number, y: number): XdHit {
  const elAt = document.elementFromPoint(x, y) as HTMLElement | null; // the ghost is pointer-events:none
  const strip = elAt?.closest('[data-page-index]') as HTMLElement | null;
  const stripIdx = strip ? Number(strip.dataset.pageIndex) : null;
  const overTray = !!elAt?.closest('[data-tray-drop]');
  const r = wrap.value?.getBoundingClientRect();
  const overCanvas = !!r && stripIdx === null && !overTray && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  return { stripIdx: Number.isFinite(stripIdx as number) ? stripIdx : null, overTray, overCanvas };
}

/** Topmost droppable photo under an album point on the open page (not the
 *  dragged one). `includeLocked` also counts locked photos / page backgrounds. */
function photoAtPoint(x: number, y: number, excludeId: string, includeLocked = false): PageImage | null {
  if (!page.value) return null;
  const hits = page.value.images.filter((im) => {
    if (im.id === excludeId || !im.visible || (!includeLocked && (im.locked || im.background))) return false;
    if (im.slotRect && !im.free) {
      if (im.clipPolygon && im.clipPolygon.length >= 3) return inPolygon(x, y, im.clipPolygon);
      const f = im.slotRect;
      return x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height;
    }
    // Free photo: test in its own (rotated) frame.
    const p = im.position; const a = (-(p.rotation || 0) * Math.PI) / 180;
    const dx = x - p.x; const dy = y - p.y;
    const u = dx * Math.cos(a) - dy * Math.sin(a); const v = dx * Math.sin(a) + dy * Math.cos(a);
    return u >= 0 && u <= p.width && v >= 0 && v <= p.height;
  });
  return hits.sort((a, b) => b.zIndex - a.zIndex)[0] ?? null;
}

/** Scroll the page strip while the pointer rests near its top / bottom edge. */
function autoScrollStrip(x: number, y: number) {
  const sc = document.querySelector('[data-page-strip-scroll]') as HTMLElement | null;
  const r = sc?.getBoundingClientRect();
  if (!sc || !r || x < r.left || x > r.right) return;
  const edge = 36;
  if (y < r.top + edge && y > r.top - 8) sc.scrollTop -= 18;
  else if (y > r.bottom - edge && y < r.bottom + 8) sc.scrollTop += 18;
}

function onXdMove(e: PointerEvent) {
  const xd = editor.crossDrag;
  if (!xd) return;
  const hit = hitTest(e.clientX, e.clientY);
  if (xd.hoverPage !== hit.stripIdx) xd.hoverPage = hit.stripIdx;
  if (xd.overTray !== hit.overTray) xd.overTray = hit.overTray;
  autoScrollStrip(e.clientX, e.clientY);

  // Dwell: a page other than the open one, hovered for DWELL_MS → open it
  // (never for a photo that can't leave its page — its label says why).
  if (hit.stripIdx !== null && hit.stripIdx !== editor.activePageIndex && !dragRefusal) {
    if (dwellIndex !== hit.stripIdx) {
      stopDwell();
      dwellIndex = hit.stripIdx;
      const idx = hit.stripIdx;
      dwellTimer = setTimeout(() => { dwellTimer = null; if (editor.crossDrag && dwellIndex === idx) openPageDuringDrag(idx); }, DWELL_MS);
    }
  } else stopDwell();

  // Drop target on the (switched-to) open page.
  let target: PageImage | null = null;
  if (xd.switched) {
    if (hit.overCanvas) { const pt = toAlbumCoords(e.clientX, e.clientY); target = photoAtPoint(pt.x, pt.y, xd.imageId); }
    setSwapHighlight(target);
    if (target) canvas?.requestRenderAll();
  }

  // The ghost: hidden while Fabric still draws the photo on its own canvas.
  if (hit.overCanvas && !xd.switched) { ghost.value = null; return; }
  const fromIdx = project.pages.findIndex((p) => p.id === xd.fromPageId);
  let label = ''; let tone: 'ok' | 'warn' | 'muted' = 'ok';
  if (dragRefusal && (hit.stripIdx !== null || hit.overTray) && hit.stripIdx !== fromIdx) {
    label = 'Spread photo — it stays on its spread'; // (locked / background never start a cross-drag)
    tone = 'warn';
  } else if (hit.stripIdx !== null) {
    const pg = project.pages[hit.stripIdx];
    if (pg?.locked) { label = `Page ${hit.stripIdx + 1} is locked`; tone = 'warn'; }
    else if (hit.stripIdx === fromIdx) { label = 'Its own page — drop to cancel'; tone = 'muted'; }
    else if (hit.stripIdx === editor.activePageIndex) label = `Drop: add to page ${hit.stripIdx + 1} as Not placed`;
    else label = `Hold to open page ${hit.stripIdx + 1} · drop: add as Not placed`;
  } else if (hit.overTray) label = 'Drop: take it off the page → Unused';
  else if (hit.overCanvas) {
    if (page.value?.locked) { label = 'This page is locked'; tone = 'warn'; }
    else label = target ? (target.spanId ? 'Spread photo — can’t swap' : 'Drop: swap with this photo') : 'Drop: move here';
    if (target?.spanId) tone = 'warn';
  } else { label = 'Drop on a page, a photo, a page thumbnail or the tray · Esc cancels'; tone = 'muted'; }
  // True on-screen size over the new page's canvas; a small thumbnail elsewhere.
  const z = canvas?.viewportTransform?.[0] ?? 1;
  let w = dragSize.w * z; let h = dragSize.h * z;
  if (!(xd.switched && hit.overCanvas)) { const k = Math.min(1, 120 / Math.max(w, h)); w *= k; h *= k; }
  ghost.value = { x: e.clientX, y: e.clientY, w, h, label, tone };
}

function openPageDuringDrag(idx: number) {
  const xd = editor.crossDrag;
  if (!xd || idx === editor.activePageIndex || !project.pages[idx]) return;
  if (isVideoPage(project.pages[idx])) return; // a video page takes no photos
  const found = project.findImage(xd.imageId);
  // Photos that can't leave their page don't open others (say why, once).
  const why = found ? moveRefusal(found.image, found.page, undefined) : null;
  if (why) { if (!xd.switched) app.toast(why, 'error', 3500); stopDwell(); return; }
  if (!xd.switched) { abortFabricDrag(); xd.switched = true; }
  setSwapHighlight(null);
  editor.setPage(idx); // the canvas rebuilds for that page; the ghost carries on
}

function onXdUp(e: PointerEvent) {
  const xd = editor.crossDrag;
  if (!xd) return;
  const hit = hitTest(e.clientX, e.clientY);
  const fromIdx = project.pages.findIndex((p) => p.id === xd.fromPageId);
  const move = { filename: xd.filename, fromPageId: xd.fromPageId, fromImageId: xd.imageId };
  const handOff = () => { abortFabricDrag(); ignoreSelUntil = performance.now() + 300; };
  /** Did the drop change anything? A refused / cancelled drop after a dwell
   *  page switch returns the view to the photo's own page (as Esc does). */
  let ok = false;
  if (hit.stripIdx !== null) {
    // Released ON a page thumbnail → assign there as "Not placed" (own page: cancel).
    handOff();
    if (hit.stripIdx !== fromIdx) ok = pageActions.assignToPage(move, hit.stripIdx);
    editor.requestRender();
  } else if (hit.overTray) {
    handOff();
    ok = pageActions.sendToUnused(xd.fromPageId, xd.imageId);
    editor.requestRender();
  } else if (xd.switched) {
    handOff();
    const pg = page.value;
    if (hit.overCanvas && pg) {
      const pt = toAlbumCoords(e.clientX, e.clientY);
      const target = photoAtPoint(pt.x, pt.y, xd.imageId);
      const dragged = project.findImage(xd.imageId)?.image;
      if (target?.spanId) app.toast('That photo runs across the spread — it can’t be swapped with another page.', 'error', 3500);
      else if (pg.id === xd.fromPageId) {
        // Back on its own page: a normal move (or the usual drag-to-swap).
        if (target && dragged?.slotRect && !dragged.free && target.slotRect && !target.free) { swapCells(xd.imageId, target.id); ok = true; }
        else ok = pageActions.moveToPage(xd.fromPageId, xd.imageId, pg.id, pt);
      } else if (target) ok = pageActions.swapAcrossPages(xd.fromPageId, xd.imageId, pg.id, target.id);
      else ok = pageActions.moveToPage(xd.fromPageId, xd.imageId, pg.id, pt);
      if (ok) pendingSelectId = xd.imageId;
      editor.requestRender();
    } else {
      app.toast('Move cancelled — drop on a page, a photo, a page thumbnail or the Images tray.', 'info', 2500);
      editor.requestRender();
    }
  } else if (!hit.overCanvas) {
    // Never left its page but released over the chrome (panels, toolbar, the
    // collapsed tray's edge…): don't let Fabric commit the photo off the page.
    handOff();
    app.toast('Move cancelled — drop on the page, a page thumbnail or the Images tray.', 'info', 2500);
    editor.requestRender();
  } else ok = true; // over its own canvas: Fabric's own mouse-up commits the move as usual
  if (!ok && xd.switched && fromIdx >= 0 && fromIdx !== editor.activePageIndex) editor.setPage(fromIdx);
  endCrossDrag();
}

function onXdKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  e.preventDefault(); e.stopImmediatePropagation();
  cancelCrossDrag();
}

/** Esc / window blur: drop nothing, put the photo back, return to its page. */
function cancelCrossDrag() {
  const xd = editor.crossDrag;
  if (!xd) return;
  abortFabricDrag();
  ignoreSelUntil = performance.now() + 300;
  const fromIdx = project.pages.findIndex((p) => p.id === xd.fromPageId);
  if (xd.switched && fromIdx >= 0 && fromIdx !== editor.activePageIndex) editor.setPage(fromIdx);
  else editor.requestRender(); // snap the photo back where it was
  endCrossDrag();
}

/**
 * Undoable delete for decorations (lines & shapes, stickers). Runs in the
 * CAPTURE phase so it pre-empts the editor's window-level Delete handler (which
 * splices decorations without an undo step); photos and text keep the
 * existing behaviour. Same typing guard as the editor shortcuts.
 */
function onDecoDeleteKey(e: KeyboardEvent) {
  if (e.key !== 'Delete' && e.key !== 'Backspace') return;
  if (isTextEntry(e.target) || editor.cutoutRequest || editor.selectedType !== 'decoration') return;
  const id = editor.selectedObjectId; const pg = page.value;
  if (!id || !pg) return;
  const idx = pg.decorations.findIndex((d) => d.id === id);
  if (idx < 0 || pg.locked) return;
  // Only when the canvas is what the user sees (not under the slideshow / a modal).
  const r = wrap.value?.getBoundingClientRect();
  const hit = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
  if (!hit || !wrap.value?.contains(hit)) return;
  e.preventDefault(); e.stopImmediatePropagation();
  const removed = pg.decorations[idx];
  history.run({
    type: 'decoration', description: removed.type === 'shape' ? 'Delete shape' : 'Delete sticker',
    execute: () => { const i = pg.decorations.findIndex((d) => d.id === id); if (i >= 0) pg.decorations.splice(i, 1); editor.selectObject(null); project.markDirty(); editor.requestRender(); },
    undo: () => { if (!pg.decorations.some((d) => d.id === id)) pg.decorations.splice(Math.min(idx, pg.decorations.length), 0, removed); project.markDirty(); editor.requestRender(); },
  });
}

onMounted(() => {
  if (!el.value) return;
  canvas = new Canvas(el.value, {
    preserveObjectStacking: true,
    uniformScaling: true, // corner-drag keeps aspect ratio (no stretching)
    selectionColor: 'rgba(43,102,246,0.15)',
    selectionBorderColor: '#2B66F6',
    // Per-pixel hits (stripe frames, diagonal cells) get a few px of slack.
    targetFindTolerance: 4,
  });
  window.addEventListener('keydown', onDecoDeleteKey, true);
  bindEvents();
  void render();
  window.addEventListener('resize', applyZoom);
  // Refit when the canvas AREA changes without a window resize (bottom tray
  // collapsed/expanded, right panel dragged wider/narrower). rAF-coalesced.
  if (wrap.value && typeof ResizeObserver !== 'undefined') {
    let raf = 0;
    resizeObs = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { applyZoom(); canvas?.requestRenderAll(); }); });
    resizeObs.observe(wrap.value);
  }
});

let resizeObs: ResizeObserver | null = null;
// ---- Region pick (editor.pickRegion): drag a box over the page ---------------------
const rpStart = ref<{ x: number; y: number; cx: number; cy: number } | null>(null);
const rpBox = ref<{ left: number; top: number; width: number; height: number } | null>(null);
function rpLocal(e: PointerEvent) { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function rpDown(e: PointerEvent) {
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  const p = rpLocal(e);
  rpStart.value = { ...p, cx: e.clientX, cy: e.clientY };
  rpBox.value = { left: p.x, top: p.y, width: 0, height: 0 };
}
function rpMove(e: PointerEvent) {
  const s = rpStart.value; if (!s) return;
  const p = rpLocal(e);
  rpBox.value = { left: Math.min(p.x, s.x), top: Math.min(p.y, s.y), width: Math.abs(p.x - s.x), height: Math.abs(p.y - s.y) };
}
function rpUp(e: PointerEvent) {
  const s = rpStart.value; const b = rpBox.value; const req = editor.regionPick;
  rpStart.value = null; rpBox.value = null;
  if (!s || !req || !b || b.width < 6 || b.height < 6) return; // a click, not a box — keep picking
  const a = toAlbumCoords(s.cx, s.cy); const c = toAlbumCoords(e.clientX, e.clientY);
  req.resolve({ x: Math.min(a.x, c.x), y: Math.min(a.y, c.y), width: Math.abs(c.x - a.x), height: Math.abs(c.y - a.y) });
}
function rpKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !editor.regionPick) return;
  e.preventDefault(); e.stopImmediatePropagation();
  editor.regionPick.resolve(null);
}
watch(() => editor.regionPick, (v) => {
  rpStart.value = null; rpBox.value = null;
  if (v) window.addEventListener('keydown', rpKey, true); else window.removeEventListener('keydown', rpKey, true);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', rpKey, true);
  editor.regionPick?.resolve(null);
  hideGuides();
  if (editor.crossDrag) endCrossDrag();
  window.removeEventListener('resize', applyZoom);
  window.removeEventListener('keydown', onDecoDeleteKey, true);
  resizeObs?.disconnect(); resizeObs = null;
  liveVideo.dispose();
  canvas?.dispose();
});

// Re-render only on page change or an explicit structural request.
watch(() => editor.activePageIndex, () => { void render(); });
watch(() => editor.canvasRevision, () => { void render(); });
watch(() => editor.zoom, applyZoom);

// Programmatic selection requests (e.g. clicking a thumbnail in the bin).
watch(() => editor.selectionRequest, (req) => {
  if (!req || !canvas) return;
  const o = fabricById(req.id) as unknown as object | undefined;
  if (o) {
    canvas.setActiveObject(o as never);
    canvas.requestRenderAll();
    const t = (o as { pebbleType?: string }).pebbleType;
    editor.selectObject(req.id, t === 'text' ? 'text' : t === 'decoration' ? 'decoration' : 'image');
    editor.propertiesOpen = req.openProps; // layers list highlights without opening props
  }
});

// In-place geometry updates from other panels (e.g. the zoom slider) — no rebuild.
watch(() => editor.liveUpdateRequest, (req) => { if (req) updateLive(req.id); });

/**
 * In-place EFFECTS updates (adjust sliders / preset / vignette): re-apply the
 * filter pipeline on the live Fabric image — no rebuild ⇒ no flicker, and the
 * slider feels live like PicsArt. Falls back to a full render when the image
 * isn't on the canvas (or its mask changed, which alters clipping).
 */
watch(() => editor.effectsUpdateRequest, (req) => {
  if (!req || !canvas) return;
  const refs = objMap.get(req.id);
  const found = project.findImage(req.id);
  if (!refs || !found) { editor.requestRender(); return; }
  applyEffects(refs.img, found.image);
  // Edge fade lives in the clip: rebuild it (cheap) so the fade slider is live.
  (refs.img as unknown as { clipPath?: unknown }).clipPath = buildImageClip(found.image, (refs.img.width as number) || 1, (refs.img.height as number) || 1);
  (refs.img as unknown as { dirty?: boolean }).dirty = true;
  refreshVignette(refs, found.image);
  if (found.image.spanId) project.mirrorSpan(found.image.id);
  canvas.renderAll();
});

// Hold-to-compare: strip every image's filters while held, restore on release.
watch(() => editor.compareOriginal, (on) => {
  if (!canvas) return;
  for (const [id, refs] of objMap) {
    const found = project.findImage(id);
    if (!found) continue;
    if (on) {
      (refs.img as unknown as { filters: unknown[] }).filters = [];
      applyFiltersSafe(refs.img);
      if (refs.vignette) (refs.vignette as unknown as { visible: boolean }).visible = false;
    } else {
      applyEffects(refs.img, found.image);
      if (refs.vignette) (refs.vignette as unknown as { visible: boolean }).visible = true;
    }
    (refs.img as unknown as { dirty?: boolean }).dirty = true;
  }
  canvas.renderAll();
});
</script>

<template>
  <div ref="wrap" class="relative flex-1 flex items-center justify-center overflow-auto bg-pebble-bg"
       @dragover.prevent @drop="onDrop">
    <div :class="['relative', editor.cropImageId ? '' : 'shadow-2xl shadow-black/50']">
      <canvas ref="el" />
      <MotionLayer :get-canvas="() => canvas" /><!-- page motion (add-on): slots its canvas into Fabric's wrapper -->
      <!-- Drag aids (grid + smart guides): screen-space overlay, never part of the page. -->
      <svg v-show="guideView" class="pa-drag-guides absolute left-0 top-0 pointer-events-none z-10" data-drag-guides
           :width="guideView?.w ?? 0" :height="guideView?.h ?? 0" aria-hidden="true">
        <line v-for="(l, i) in guideView?.lines ?? []" :key="i" :x1="l.x1" :y1="l.y1" :x2="l.x2" :y2="l.y2" :class="l.cls" />
        <g v-for="(t, i) in guideView?.labels ?? []" :key="'t' + i" class="g-label">
          <rect :x="t.x - 34" :y="t.y - 9" width="68" height="18" rx="4" />
          <text :x="t.x" :y="t.y + 4" text-anchor="middle">{{ t.text }}</text>
        </g>
      </svg>
      <!-- Region pick (Blend → restore a face in an area): drag a box. -->
      <div v-if="editor.regionPick" class="absolute inset-0 z-20 cursor-crosshair bg-black/10" data-region-pick
           @pointerdown.prevent="rpDown" @pointermove="rpMove" @pointerup="rpUp">
        <div v-if="rpBox" class="absolute border-2 border-dashed border-pebble-accent bg-pebble-accent/15 pointer-events-none"
             :style="{ left: rpBox.left + 'px', top: rpBox.top + 'px', width: rpBox.width + 'px', height: rpBox.height + 'px' }" />
      </div>
    </div>
    <div v-if="editor.regionPick" class="absolute top-4 left-1/2 -translate-x-1/2 z-30 pa-chip flex items-center gap-2">
      {{ editor.regionPick.hint }} · <button type="button" class="underline" @click="editor.regionPick?.resolve(null)">Cancel (Esc)</button>
    </div>
    <div v-if="loadingCount > 0" class="absolute top-4 left-1/2 -translate-x-1/2 pa-chip">Rendering…</div>
    <!-- Video page without a video: centred call to action (over the black page). -->
    <div v-if="emptyVideoPage && !editor.regionPick" class="absolute inset-0 z-10 flex items-center justify-center pointer-events-none" data-video-cta>
      <button type="button" class="pointer-events-auto flex flex-col items-center gap-2 px-6 py-5 rounded-xl border border-dashed border-white/30 text-white/85 hover:text-white hover:border-white/60 hover:bg-white/5 transition-colors"
              :disabled="!!videoActions.busy.value || page?.locked" @click="videoActions.chooseVideo(editor.activePageIndex)">
        <AppIcon name="film" :size="30" />
        <span class="text-sm font-medium">{{ videoActions.busy.value === 'pick' ? 'Adding video…' : 'Add a video' }}</span>
        <span class="text-2xs text-white/55">MP4, MOV, M4V or WebM — from any folder</span>
      </button>
    </div>
    <div v-if="!page" class="text-pebble-text-dim">No page selected</div>
    <!-- Cross-page drag ghost (follows the cursor; never intercepts the pointer). -->
    <Teleport to="body">
      <template v-if="ghost">
        <div class="fixed z-[400] pointer-events-none rounded-sm overflow-hidden ring-2 shadow-2xl shadow-black/60 bg-pebble-surface-2" data-cross-drag-ghost
             :class="ghost.tone === 'warn' ? 'ring-pebble-danger' : 'ring-pebble-accent'"
             :style="{ left: ghost.x + 'px', top: ghost.y + 'px', width: ghost.w + 'px', height: ghost.h + 'px', transform: 'translate(-50%, -50%)', opacity: 0.85 }">
          <img v-if="ghostSrc" :src="ghostSrc" class="w-full h-full object-cover" alt="" />
        </div>
        <!-- Label under the ghost, kept inside the window (left-aligned near the
             page strip, right-aligned near the right edge). -->
        <div v-if="ghost.label" class="fixed z-[400] pointer-events-none whitespace-nowrap px-2 py-0.5 rounded-md text-2xs font-medium shadow-pop"
             :class="ghost.tone === 'warn' ? 'bg-pebble-danger text-white' : ghost.tone === 'muted' ? 'bg-pebble-pressed text-pebble-text-dim' : 'bg-pebble-accent text-white'"
             :style="ghostLabelStyle">{{ ghost.label }}</div>
      </template>
    </Teleport>
  </div>
</template>

<style scoped>
/* Drag aids. Light grid for orientation; smart guides in a vivid magenta that
   reads on light and dark photos alike (with a soft white halo). */
.pa-drag-guides line { shape-rendering: crispEdges; }
.pa-drag-guides .g-fine { stroke: rgba(43, 102, 246, 0.18); stroke-width: 1; }
.pa-drag-guides .g-third { stroke: rgba(43, 102, 246, 0.42); stroke-width: 1; }
.pa-drag-guides .g-center { stroke: rgba(43, 102, 246, 0.85); stroke-width: 1; stroke-dasharray: 6 4; }
.pa-drag-guides .g-smart { stroke: #ff2d87; stroke-width: 1; filter: drop-shadow(0 0 1px rgba(255, 255, 255, 0.9)); }
.pa-drag-guides .g-gap { stroke: #ff2d87; stroke-width: 1; }
.pa-drag-guides .g-label rect { fill: #ff2d87; }
.pa-drag-guides .g-label text { fill: #fff; font: 600 10px system-ui, sans-serif; }
</style>
