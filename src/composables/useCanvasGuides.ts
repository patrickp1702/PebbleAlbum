/**
 * useCanvasGuides.ts — the two drag-aid preferences, persisted per machine
 * (localStorage via useUiPref; never in the album file):
 *   gridOnDrag   — page centre lines + thirds + a faint grid while an item moves;
 *   smartGuides  — alignment guides + snapping to other items, the page centre,
 *                  edges and margin (hold ⌘ / Ctrl while dragging to place freely).
 * Both default ON. Shared by the canvas and the editor toolbar toggles.
 */
import { useUiPref } from '@/composables/useUiPref';

export function useCanvasGuides() {
  return {
    gridOnDrag: useUiPref('dragGrid', true),
    smartGuides: useUiPref('smartGuides', true),
  };
}
