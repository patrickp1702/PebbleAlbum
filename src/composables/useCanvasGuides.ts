/**
 * useCanvasGuides.ts — the two drag-aid preferences, persisted per machine
 * (localStorage via useUiPref; never in the album file):
 *   gridOnDrag   — page centre lines + thirds + a faint grid while an item moves;
 *   smartGuides  — alignment guides + snapping to other items, the page centre,
 *                  edges and margin (hold ⌘ / Ctrl while dragging to place freely).
 * Album / collage: both default ON. The photo editor (route /pixart — Pixart, Image
 * Editor, Blend Studio) keeps its OWN pair, default OFF: there small, free moves
 * (a face onto a face) matter more than snapping to the page.
 */
import { useRoute } from 'vue-router';
import { useUiPref } from '@/composables/useUiPref';

export function useCanvasGuides() {
  const photoEditor = useRoute()?.path === '/pixart';
  return photoEditor
    ? { gridOnDrag: useUiPref('photoDragGrid', false), smartGuides: useUiPref('photoSmartGuides', false) }
    : { gridOnDrag: useUiPref('dragGrid', true), smartGuides: useUiPref('smartGuides', true) };
}
