/**
 * usePageImageActions — the album editor's ONE implementation of moving a page
 * photo somewhere else: to another page (assign / move / swap) or back to the
 * Images tray's "Unused". Shared by the canvas cross-page drag, the Not-placed
 * tiles, the page strip, the Images tray and the Shift+Delete shortcut, so every
 * entry point has the same refusals, toasts and single-step undo.
 * The model work lives in `engine/pageImageMoves.ts`.
 */
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAppStore } from '@/stores/appStore';
import { applyImageDropToPage, type MovePayload } from '@/engine/dragMove';
import {
  runImagesTransaction, moveRefusal, movePhotoToPage, swapPhotosAcrossPages, unassignPhoto,
  otherPagesUsing, shortName,
} from '@/engine/pageImageMoves';

export function usePageImageActions() {
  const project = useProjectStore();
  const editor = useEditorStore();
  const history = useHistoryStore();
  const app = useAppStore();

  const pageIndexById = (id: string) => project.pages.findIndex((p) => p.id === id);
  /** After any apply / undo / redo: drop a selection that left the open page, rebuild. */
  const refresh = () => {
    const sel = editor.selectedObjectId;
    if (sel && editor.selectedType === 'image' && !project.pages[editor.activePageIndex]?.images.some((i) => i.id === sel)) editor.selectObject(null);
    editor.requestRender();
  };

  /** Take a page photo off its page → the tray's "Unused" (one undo step). */
  function sendToUnused(pageId: string, imageId: string): boolean {
    const page = project.pages.find((p) => p.id === pageId);
    const img = page?.images.find((i) => i.id === imageId);
    if (!page || !img) return false;
    // Same rules as dragging it away: locked photos, page backgrounds, spread
    // halves and photos on a locked page stay put.
    const why = img.spanId ? 'This photo runs across the spread (two linked halves) — it can only be removed on its own spread.'
      : page.locked ? 'This page is locked — unlock it (right-click the page) to remove photos.'
        : moveRefusal(img, page, undefined);
    if (why) { app.toast(why, 'error', 3500); return false; }
    const ok = runImagesTransaction(project, history, {
      pageIds: [pageId], description: 'Send photo to Unused',
      mutate: () => !!unassignPhoto(page, imageId), onApplied: refresh,
    });
    if (ok) {
      const still = otherPagesUsing(project.pages, img.filename, pageId);
      app.toast(still.length
        ? `Removed ${shortName(img.filename)} from page ${pageIndexById(pageId) + 1} — it is still used on page ${still.join(', ')}.`
        : `${shortName(img.filename)} is back in Unused (Images tray) — drag it onto any page.`, 'success', 2800);
    }
    return ok;
  }

  /** Drop a dragged image on page `toIndex` in the strip: assign it there as "Not placed". */
  function assignToPage(move: MovePayload, toIndex: number): boolean {
    const target = project.pages[toIndex];
    if (!target) return false;
    if (move.fromImageId) {
      const found = project.findImage(move.fromImageId);
      if (found) {
        if (found.page.id === target.id) return false;
        const why = moveRefusal(found.image, found.page, target, `page ${toIndex + 1}`);
        if (why) { app.toast(why, 'error', 3500); return false; }
      }
    } else if (target.locked) {
      app.toast(`Page ${toIndex + 1} is locked — unlock it (right-click the page) to drop photos there.`, 'error', 3500);
      return false;
    }
    let msg: string | null = null;
    const pageIds = [target.id, ...(move.fromPageId ? [move.fromPageId] : [])];
    runImagesTransaction(project, history, {
      pageIds, description: 'Move photo to page',
      mutate: () => { msg = applyImageDropToPage(project, move, toIndex); return !!msg; },
      onApplied: refresh,
    });
    if (msg) app.toast(msg, 'success', 2000);
    return !!msg;
  }

  /**
   * MOVE a photo to page `toPageId`, centred at album point `at` (cross-page
   * drag dropped on empty space). Keeps its look and size; one undo step.
   */
  function moveToPage(fromPageId: string, imageId: string, toPageId: string, at: { x: number; y: number }): boolean {
    const from = project.pages.find((p) => p.id === fromPageId);
    const to = project.pages.find((p) => p.id === toPageId);
    const img = from?.images.find((i) => i.id === imageId);
    if (!from || !to || !img || !project.meta) return false;
    const why = moveRefusal(img, from, to, `page ${pageIndexById(toPageId) + 1}`);
    if (why) { app.toast(why, 'error', 3500); return false; }
    const meta = project.meta;
    const ok = runImagesTransaction(project, history, {
      pageIds: [fromPageId, toPageId], description: from === to ? 'Move photo' : 'Move photo to another page',
      mutate: () => !!movePhotoToPage(from, imageId, to, at, { width: meta.albumWidth, height: meta.albumHeight }),
      onApplied: refresh,
    });
    if (ok && from !== to) app.toast(`Moved ${shortName(img.filename)} from page ${pageIndexById(fromPageId) + 1} to page ${pageIndexById(toPageId) + 1}.`, 'success', 2000);
    return ok;
  }

  /** SWAP photo A (page A) with photo B (page B): they trade frames across pages. */
  function swapAcrossPages(pageAId: string, aId: string, pageBId: string, bId: string): boolean {
    const pa = project.pages.find((p) => p.id === pageAId);
    const pb = project.pages.find((p) => p.id === pageBId);
    const A = pa?.images.find((i) => i.id === aId); const B = pb?.images.find((i) => i.id === bId);
    if (!pa || !pb || !A || !B) return false;
    const why = moveRefusal(A, pa, pb, `page ${pageIndexById(pageBId) + 1}`) ?? moveRefusal(B, pb, pa, `page ${pageIndexById(pageAId) + 1}`);
    if (why) { app.toast(why, 'error', 3500); return false; }
    const ok = runImagesTransaction(project, history, {
      pageIds: [pageAId, pageBId], description: 'Swap photos across pages',
      mutate: () => swapPhotosAcrossPages(pa, aId, pb, bId, (f) => project.images.find((r) => r.relativePath === f)),
      onApplied: refresh,
    });
    if (ok) app.toast(`Swapped ${shortName(A.filename)} (now page ${pageIndexById(pageBId) + 1}) with ${shortName(B.filename)} (now page ${pageIndexById(pageAId) + 1}).`, 'success', 2400);
    return ok;
  }

  return { sendToUnused, assignToPage, moveToPage, swapAcrossPages };
}
