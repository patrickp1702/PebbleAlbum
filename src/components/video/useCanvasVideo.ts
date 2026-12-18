/**
 * useCanvasVideo — the editor canvas side of "the video plays IN THE PAGE" (add-on).
 * While videoState.canvasVideo holds a composited page for the page on the canvas, the page's
 * still object (pageRenderer.buildVideoPosterObject, pebbleType 'video-poster' — the whole
 * page: background + video) draws that canvas instead — texts stay on top — and the editor
 * repaints whenever the player drew a new frame. When it is cleared, a normal re-render brings
 * the still back. AlbumCanvas calls apply() after every rebuild (a rebuild makes a fresh still).
 */
import { watch } from 'vue';
import { FabricImage, type Canvas, type FabricObject } from 'fabric';
import type { AlbumMeta, AlbumPage } from '@shared/pebble.types';
import { canvasVideo } from './videoState';

type Tagged = FabricObject & { pebbleType?: string };

export function useCanvasVideo(
  getCanvas: () => Canvas | null, getPage: () => AlbumPage | undefined, getMeta: () => AlbumMeta | null | undefined,
  requestRender: () => void,
) {
  let shown: { el: HTMLCanvasElement; obj: FabricImage; draw: () => boolean } | null = null;
  let raf = 0;

  function loop() {
    raf = 0;
    const s = shown; const canvas = getCanvas();
    if (!s || !canvas) return;
    if (s.draw()) canvas.requestRenderAll();
    raf = requestAnimationFrame(loop);
  }
  function stopLoop() { if (raf) cancelAnimationFrame(raf); raf = 0; }

  /** Swap the still for the live page when one is set for this page (idempotent). */
  function apply() {
    const cv = canvasVideo.value; const canvas = getCanvas(); const page = getPage(); const meta = getMeta();
    if (!cv || !canvas || !page || !meta || page.id !== cv.pageId || !page.video) { shown = null; stopLoop(); return; }
    const el = cv.el;
    const objs = canvas.getObjects() as Tagged[];
    let obj = objs.find((o) => o.pebbleType === 'video-poster' || o.pebbleType === 'video-live') as (FabricImage & Tagged) | undefined;
    if (obj && obj.getElement() !== el) obj.setElement(el);
    if (!obj) {
      // No still on the page (missing file): put the video under the texts.
      obj = new FabricImage(el) as FabricImage & Tagged;
      obj.pebbleType = 'video-live';
      const firstText = objs.findIndex((o) => o.pebbleType === 'text');
      canvas.insertAt(firstText >= 0 ? firstText : objs.length, obj);
    }
    obj.set({
      left: 0, top: 0, width: el.width, height: el.height, cropX: 0, cropY: 0,
      scaleX: meta.albumWidth / el.width, scaleY: meta.albumHeight / el.height,
      objectCaching: false, selectable: false, evented: false, hoverCursor: 'default',
    });
    shown = { el, obj, draw: cv.draw };
    cv.draw();
    canvas.requestRenderAll();
    if (!raf) raf = requestAnimationFrame(loop);
  }

  const stop = watch(canvasVideo, (now) => {
    if (!now && shown) { shown = null; stopLoop(); requestRender(); return; } // the still back
    apply();
  });

  function dispose() { stop(); stopLoop(); shown = null; }
  return { apply, dispose };
}
