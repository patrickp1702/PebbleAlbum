/**
 * motionState.ts — session-only UI state of PAGE MOTION (add-on; src/types/motion.types.ts).
 * Never saved:
 *  • playing — the editor's "Play motion" toggle (overlays / animated stickers / camera live
 *    on the page); off = the page shows the overlays' first frame, stickers at rest;
 *  • selectedOverlay — the overlay being edited in the Motion tab;
 *  • brush — the erase / restore brush of the selected overlay (on = the motion layer takes
 *    the pointer); size in SCREEN px, hardness / opacity in % (as the photo eraser);
 *  • revision — bumped when motion data changed (edits, undo / redo) so the layer redraws;
 *  • previewMuted — Preview's mute (silences everything audible in Preview; Save video is
 *    unaffected), remembered for the session.
 */
import { reactive, ref } from 'vue';

export const motionUi = reactive({
  playing: false,
  selectedOverlay: null as string | null,
  brush: { on: false, mode: 'erase' as 'erase' | 'restore', size: 60, hardness: 40, opacity: 100 },
});
export const motionRevision = ref(0);
export const previewMuted = ref(false);
