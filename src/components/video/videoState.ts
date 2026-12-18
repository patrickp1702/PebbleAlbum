/**
 * videoState.ts — session-only state shared by the video-page / audio components (never saved):
 *  • playability: whether a video file played in this renderer, so the Video panel can offer
 *    "Convert to MP4" when the codec can't play (an actual load error, or an import hint for
 *    codecs like ProRes);
 *  • canvasVideo: the composited video page that plays IN THE PAGE right now (a canvas the
 *    editor canvas shows instead of the page's still — useCanvasVideo.ts); set by the Video /
 *    Audio tab's player (editorVideoPlayer.ts);
 *  • pageThumbs: the page strip's thumbnails (by page id), reused by the Audio tab's page blocks.
 */
import { reactive, shallowRef } from 'vue';

export type Playability = 'unknown' | 'ok' | 'error';
/** Keyed by `sourceFolder|file`. */
export const playability = reactive<Record<string, Playability>>({});
export const playKey = (folder: string | undefined, file: string) => `${folder ?? ''}|${file}`;

/**
 * The live video page shown on the editor canvas for page `pageId` (null: the still): `el` is
 * the whole page (background + video, the page aspect); `draw()` repaints it, true = changed.
 */
export const canvasVideo = shallowRef<{ pageId: string; el: HTMLCanvasElement; draw: () => boolean } | null>(null);

/** Page strip thumbnails (data URLs by page id) — PageStrip.vue shares its map here. */
export const pageThumbs = shallowRef<Record<string, string> | null>(null);
