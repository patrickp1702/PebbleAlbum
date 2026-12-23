/**
 * motion.types.ts — CONTRACT for PAGE MOTION (an add-on to a photo-album app;
 * inspired by Photoleap/Motionleap, everything procedural and our own).
 * -----------------------------------------------------------------------------
 * All fields are OPTIONAL: a page / sticker without them behaves exactly as before.
 *
 *  • page.motion.overlays — animated OVERLAYS drawn over the whole page (snow, rain,
 *    sparkles, confetti, hearts, petals, leaves, bubbles, bokeh, fireflies, light leak,
 *    fog). Procedural particles from a SEED (src/engine/motion/overlays.ts): the first
 *    frame and every replay look the same. Each overlay may have an ERASE MASK
 *    (`mask`): exactly the storage rules of PageImage.eraseMask — a project-relative
 *    PNG under `<sourceFolder>/.pebble_masks/`, a NEW file per save (undo/redo swaps
 *    the path), ALPHA = keep (opaque = overlay shows, transparent = erased), stretched
 *    over the whole page.
 *  • page.motion.camera — CAMERA MOTION of the resting page in Preview / Save video.
 *    Absent = the album default (meta.motionDefaults.camera, set with the Motion tab's
 *    "All pages"), and without one 'none' = still (camera.ts pageCamera). 'auto' = the
 *    random Ken Burns (PageTurnScene.applyKenBurns), an explicit choice. The view never
 *    shows past the page edge (src/engine/motion/camera.ts). The Preview "Ken Burns"
 *    checkbox is the master switch for all camera motion.
 *  • decoration.anim — a sticker's ANIMATION preset (pulse, bounce, …). Print and the
 *    editor (not playing) show the sticker at rest, as a normal sticker.
 *
 * Print (PDF / JPEG / PNG): meta.videoPagesInPrint is the ONE album-level choice
 * "Videos & animations": absent/'skip' = leave out (video pages skipped, overlays not
 * drawn, animated stickers at rest); 'frame' = print the first frame (video pages'
 * first frame, overlays at frame 0 with their masks). Camera motion never prints.
 *
 * Video pages: no overlays / camera (their live video is the motion).
 * Shared by: src/engine/motion/*, src/components/motion/*, PageTurnScene.vue,
 * AlbumCanvas.vue (editor layer), ExportView.vue / AlbumEditorView.vue (print), PageStrip.vue.
 */

export type OverlayKind =
  | 'snow' | 'rain' | 'sparkles' | 'confetti' | 'hearts' | 'petals' | 'leaves'
  | 'bubbles' | 'bokeh' | 'fireflies' | 'lightleak' | 'fog';

/** One animated overlay on a page. Numbers are multipliers (1 = the kind's default). */
export interface OverlaySpec {
  id: string;
  kind: OverlayKind;
  /** How many particles, 0.1..1 (capped per kind). */
  density: number;
  /** Speed multiplier, 0.2..3. */
  speed: number;
  /** Particle size multiplier, 0.3..3. */
  size: number;
  /** 0..1 */
  opacity: number;
  /** Tint (hex). Absent = the kind's own colours. */
  color?: string;
  /** Sideways drift, -1..1 (falling / rising kinds). */
  wind?: number;
  /** Particle layout seed (deterministic replays). */
  seed: number;
  /** Erase mask (see the header): project-relative PNG, alpha = keep. */
  mask?: string;
  /** Hidden in the editor and everywhere else (kept on the page). */
  hidden?: boolean;
}

export type CameraMove =
  | 'auto' | 'none' | 'zoom_in' | 'zoom_out'
  | 'pan_lr' | 'pan_rl' | 'pan_tb' | 'pan_bt' | 'diagonal' | 'tilt';

export interface CameraSpec {
  move: CameraMove;
  /** 0.25..2 (1 = gentle, the default). */
  strength?: number;
}

export interface PageMotion {
  overlays?: OverlaySpec[];
  camera?: CameraSpec;
}

export type StickerAnimPreset = 'pulse' | 'bounce' | 'float' | 'swing' | 'spin' | 'twinkle' | 'popin' | 'wiggle';

export interface StickerAnim {
  preset: StickerAnimPreset;
  /** 0.25..3 (1 = default). */
  speed?: number;
}

/** Album-wide motion defaults (meta.motionDefaults; optional). */
export interface MotionDefaults {
  /** The camera of pages without their own (page.motion.camera). Absent = none (still). */
  camera?: CameraSpec;
}

/** Fields added to AlbumMeta (optional). */
export interface MotionMetaFields {
  motionDefaults?: MotionDefaults;
}

/** Fields added to AlbumPage (optional, so every existing album stays valid). */
export interface MotionPageFields {
  motion?: PageMotion;
}

/** Fields added to Decoration (stickers; optional). */
export interface MotionDecorationFields {
  anim?: StickerAnim;
}
