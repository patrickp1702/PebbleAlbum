/**
 * editorVideoPlayer.ts — a video page's player in the EDITOR (Video tab, Audio tab): the
 * video plays IN THE PAGE, not in a separate preview. A PartsPlayer (videoPartsPlayer.ts: its
 * parts gaplessly, speeds, transitions, its own sound through a VideoMixer) drawn by the 2D
 * compositor (videoCompositor.ts: background colour, Fit / Fill, rotation, mirror, filters,
 * transitions) into a page-sized canvas. showInCanvas(true) hands that canvas to the editor
 * canvas (videoState.canvasVideo → useCanvasVideo.ts swaps the still for it); dispose() gives
 * the still back.
 */
import type { AlbumMeta, AlbumPage } from '@shared/pebble.types';
import type { PageVideo } from '@shared/video.types';
import { PartsPlayer } from '@/engine/videoPartsPlayer';
import { drawVideoFrame, pageCanvas } from '@/engine/videoCompositor';
import { videoLook } from '@/engine/videoPages';
import { canvasVideo, playability, playKey } from './videoState';

export interface EditorVideoPlayer {
  readonly pageId: string;
  /** The parts player (transport: play / pause / seekOut / outTime / length…). */
  readonly cuts: PartsPlayer;
  /** The composited page (what the editor canvas shows while it plays). */
  readonly canvas: HTMLCanvasElement;
  /** Resolves true once loaded (on the first frame of its first part), false when it can't play. */
  readonly ready: Promise<boolean>;
  /** Why it can't play (after `ready` resolved false). */
  readonly error: string;
  /** Live edits of the page's video (cuts, settings, look, volume). */
  update(video: PageVideo): void;
  /** Repaint the page canvas when the frame changed; true when it did. */
  draw(): boolean;
  /** Show this video in the page on the editor canvas (instead of the still). */
  showInCanvas(on: boolean): void;
  dispose(): void;
}

export function createEditorVideoPlayer(
  folder: string, page: AlbumPage, meta: Pick<AlbumMeta, 'albumWidth' | 'albumHeight'>,
  opts: { context?: AudioContext; onEnded?: () => void } = {},
): EditorVideoPlayer {
  let video = page.video!;
  const player = new PartsPlayer(folder, video, { sound: opts.context ? { context: opts.context } : {}, onEnded: () => opts.onEnded?.() });
  const canvas = pageCanvas(meta.albumWidth, meta.albumHeight, 1280);
  const g = canvas.getContext('2d');
  let disposed = false;
  let lastKey = '';
  const key = playKey(folder, video.file);

  const ready = player.ready.then((ok) => {
    if (disposed) return false;
    playability[key] = ok ? 'ok' : 'error';
    if (ok) draw(true);
    return ok;
  });

  function draw(force = false): boolean {
    if (!g || disposed) return false;
    const k = `${player.frameKey()}|${player.outTime.toFixed(3)}`;
    if (!force && k === lastKey) return false;
    const f = player.frame();
    if (!f) return false;
    lastKey = k;
    drawVideoFrame(g, canvas.width, canvas.height, videoLook(video), f);
    return true;
  }

  function showInCanvas(on: boolean) {
    if (on && !disposed) { if (canvasVideo.value?.el !== canvas) canvasVideo.value = { pageId: page.id, el: canvas, draw: () => draw() }; }
    else if (canvasVideo.value?.el === canvas) canvasVideo.value = null;
  }

  return {
    pageId: page.id, cuts: player, canvas, ready,
    get error() { return player.error; },
    update(v: PageVideo) { video = v; player.update(v); lastKey = ''; },
    draw: () => draw(),
    showInCanvas,
    dispose() {
      if (disposed) return;
      disposed = true;
      showInCanvas(false);
      player.dispose();
    },
  };
}
