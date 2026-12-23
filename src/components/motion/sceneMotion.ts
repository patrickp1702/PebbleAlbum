/**
 * sceneMotion.ts — PAGE MOTION in the Preview / Save video scene (add-on; used by
 * PageTurnScene.vue; contract src/types/motion.types.ts).
 * -----------------------------------------------------------------------------
 * Follows the video-page pattern of PageTurnScene (startLive / composite): a resting photo
 * page WITH motion (overlays / animated stickers) is composited per frame into a 2D canvas
 * (MotionCompositor) used as the mesh's CanvasTexture. A turn shows the leaving page's
 * current frame and the arriving page's first frame (static). Pages without motion: nothing
 * here runs — PageTurnScene takes exactly the paths it always did.
 *
 * Camera moves are applied as the page TEXTURE's UV matrix (camera.ts viewUvMatrix): the page
 * frame stays where it is and the picture moves inside it, so nothing past the page edge
 * can ever show. A page's camera = its own, else the album default, else none (camera.ts
 * pageCamera); only 'auto' gets PageTurnScene's random Ken Burns.
 */
import * as THREE from 'three';
import type { AlbumPage } from '@shared/pebble.types';
import type { CameraSpec } from '@shared/motion.types';
import type { useProjectStore } from '@/stores/projectStore';
import { loadImageDataUrl } from '@/engine/imageLoader';
import { pageDuration } from '@/engine/showClock';
import { MotionCompositor, pageHasMotion, motionKey } from '@/engine/motion/motionCompositor';
import { cameraView, pageCamera, isCameraMove, viewUvMatrix, IDENTITY_VIEW, type CameraView } from '@/engine/motion/camera';

type ProjectStore = ReturnType<typeof useProjectStore>;

/** Frames are composited at ≤ 30 fps (Save video records 30 fps). */
const FRAME_MS = 1000 / 31;

export class SceneMotion {
  private cache = new Map<string, { key: string; p: Promise<MotionCompositor | null> }>();
  private live: { index: number; comp: MotionCompositor; canvas: HTMLCanvasElement; g: CanvasRenderingContext2D; texture: THREE.CanvasTexture; last: number } | null = null;
  private token = 0;

  constructor(private readonly project: ProjectStore) {}

  private page(i: number): AlbumPage | undefined { return this.project.pages[i]; }
  /** Composite width: the album's width, ≤ 1920 (Save video records 1920 px). */
  private width(): number { return Math.min(1920, Math.max(960, Math.round(this.project.meta?.albumWidth ?? 1920))); }

  /** True when page `i` has motion to composite (photo pages with overlays / animated stickers). */
  has(i: number): boolean { return pageHasMotion(this.page(i)); }

  /** The page's compositor (built once per page content; a few kept). */
  compositor(i: number): Promise<MotionCompositor | null> {
    const page = this.page(i); const meta = this.project.meta; const theme = this.project.theme;
    if (!page || !meta || !theme || !pageHasMotion(page)) return Promise.resolve(null);
    const key = `${meta.theme}|${meta.albumWidth}x${meta.albumHeight}|${motionKey(page)}`;
    const hit = this.cache.get(page.id);
    if (hit && hit.key === key) { this.cache.delete(page.id); this.cache.set(page.id, hit); return hit.p; }
    const p = MotionCompositor.build(page, meta, theme, this.width(), (f) => loadImageDataUrl(meta.sourceFolder, f, 1600));
    this.cache.set(page.id, { key, p });
    while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value as string);
    return p;
  }

  /** Page `i`'s FIRST frame as a texture (the page arriving in a turn), or null (no motion). */
  async firstFrame(i: number): Promise<THREE.Texture | null> {
    const comp = await this.compositor(i);
    if (!comp) return null;
    const c = document.createElement('canvas');
    c.width = comp.w; c.height = comp.h;
    const g = c.getContext('2d');
    if (!g) return null;
    comp.draw(g, 0);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }

  /** Bring page `i` to life on `mesh` (the resting page): its texture becomes the live composite. */
  async start(i: number, mesh: THREE.Mesh, alive: () => boolean): Promise<void> {
    const token = ++this.token;
    if (!this.has(i)) return;
    const comp = await this.compositor(i);
    if (!comp || token !== this.token || !alive()) return;
    const canvas = document.createElement('canvas');
    canvas.width = comp.w; canvas.height = comp.h;
    const g = canvas.getContext('2d');
    if (!g) return;
    comp.draw(g, 0);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const mat = mesh.material as THREE.MeshBasicMaterial;
    const old = mat.map;
    if (old) { texture.matrixAutoUpdate = old.matrixAutoUpdate; texture.matrix.copy(old.matrix); }
    mat.map = texture;
    mat.needsUpdate = true;
    old?.dispose();
    this.live = { index: i, comp, canvas, g, texture, last: 0 };
  }

  /** Per animation frame: `t` = seconds the page has been at rest. */
  draw(t: number): void {
    const l = this.live;
    if (!l) return;
    const now = performance.now();
    if (now - l.last < FRAME_MS) return;
    l.last = now;
    l.comp.draw(l.g, Math.max(0, t));
    l.texture.needsUpdate = true;
  }

  isLive(i: number): boolean { return this.live?.index === i; }

  /** Stop animating (the texture stays on its mesh, showing the last frame). */
  stop(): void { this.token += 1; this.live = null; }

  /** A frozen copy of the live frame (the turn away from it). */
  snapshot(): THREE.Texture | null {
    const l = this.live;
    if (!l) return null;
    const c = document.createElement('canvas');
    c.width = l.canvas.width; c.height = l.canvas.height;
    c.getContext('2d')?.drawImage(l.canvas, 0, 0);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }

  dispose(): void { this.stop(); this.cache.clear(); }

  // ── Camera ───────────────────────────────────────────────────────────────────
  /** Page `i`'s camera move (zoom / pan / tilt…), else undefined (none, auto, video page). */
  camera(i: number): CameraSpec | undefined {
    const cam = pageCamera(this.page(i), this.project.meta);
    return isCameraMove(cam) ? cam : undefined;
  }
  /** Page `i` uses the random Ken Burns ('auto' — an explicit choice; the default is none). */
  kenBurns(i: number): boolean {
    return pageCamera(this.page(i), this.project.meta).move === 'auto';
  }
  /** Page `i`'s camera view `t` seconds into its rest (identity without a move / with Ken Burns off). */
  view(i: number, t: number, enabled: boolean): CameraView {
    const cam = this.camera(i);
    const meta = this.project.meta;
    if (!cam || !enabled || !meta) return { ...IDENTITY_VIEW };
    return cameraView(cam, t, Math.max(0.5, pageDuration(this.page(i), meta)), meta.albumWidth, meta.albumHeight);
  }
  /** The UV matrix for a view (THREE.Matrix3). */
  matrix(v: CameraView, out = new THREE.Matrix3()): THREE.Matrix3 {
    const meta = this.project.meta;
    const m = viewUvMatrix(v, meta?.albumWidth ?? 3, meta?.albumHeight ?? 2);
    return out.set(...m);
  }
  /** Show `v` on a texture used by a MeshBasicMaterial. */
  applyToTexture(tex: THREE.Texture | null | undefined, v: CameraView): void {
    if (!tex) return;
    tex.matrixAutoUpdate = false;
    this.matrix(v, tex.matrix);
  }
}
