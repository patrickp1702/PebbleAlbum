<script setup lang="ts">
/**
 * PageTurnScene.vue
 * -----------------------------------------------------------------------------
 * WebGL page-turn preview (Three.js). The default style is a realistic **page
 * curl**: the current page (printed on one side) curls away from the right edge
 * toward the left spine, revealing the next page lying flat beneath it.
 *
 * Implementation notes:
 *  - Two meshes per turn: `under` (the page being revealed, flat) and `over`
 *    (the page being turned). For curl, `over` uses a vertex shader that bends
 *    the page around a moving cylinder; its back face shows a paper colour.
 *  - Every turn fully rebuilds + disposes its meshes, so repeated turns are
 *    reliable (the previous implementation broke after the first turn).
 *  - Other styles (hard / slide / fade) animate a simple textured plane.
 *  Speed: slow 1.2s · normal 0.6s · fast 0.3s.
 *
 * VIDEO PAGES (add-on, src/types/video.types.ts): a video page at rest shows the
 * LIVE video — each frame is composited into a 2D canvas (videoCompositor.ts: the
 * page look, the parts' filters and transitions — as in the editor — then the
 * page's text layer from renderPageStatic) used as a CanvasTexture. It plays its
 * PARTS (videoPartsPlayer.ts: speeds, stabilized copies, transitions); its own
 * sound goes through the shared VideoMixer (videoMix.ts). Turning away uses the current
 * frame; turning to it uses the poster (static render) while the video loads in
 * the background, and playback starts when the turn ends — lined up with the
 * show clock when one is set (setShowClock: Preview autoplay, Save video), so it
 * starts at its slot's rest time. No Ken Burns on video pages.
 * Photo pages take exactly the code paths they always did.
 *
 * PAGE MOTION (add-on, src/types/motion.types.ts; components/motion/sceneMotion.ts): a resting
 * photo page with overlays / animated stickers is composited per frame (like a video page)
 * into its CanvasTexture; a page with a camera move shows it through its texture's UV matrix
 * (the frame stays put, nothing past the page edge); only pages set to 'auto' get the random
 * Ken Burns (the default is none — camera.ts pageCamera) — the "Ken Burns" switch (kenBurns
 * prop) turns both off. Turns show the leaving page's current
 * frame / view and the arriving page's first frame / view. Pages without motion: unchanged.
 * Preview MUTE (motionState.previewMuted): the preview video sound goes through one gain.
 */
import { ref, onMounted, onBeforeUnmount, watch } from 'vue';
import * as THREE from 'three';
import { useProjectStore } from '@/stores/projectStore';
import { renderPageStatic } from '@/engine/pageRenderer';
import { loadImageDataUrl } from '@/engine/imageLoader';
import { PartsPlayer } from '@/engine/videoPartsPlayer';
import { drawVideoFrame } from '@/engine/videoCompositor';
import { videoLook, type VideoLook } from '@/engine/videoPages';
import { showSlots, restAt } from '@/engine/showClock';
import type { VideoRoute } from '@/engine/slideshowMedia';
import { SceneMotion } from '@/components/motion/sceneMotion';
import { previewMuted } from '@/components/motion/motionState';

const props = withDefaults(defineProps<{ pageIndex: number; kenBurns?: boolean }>(), { kenBurns: true });
const emit = defineEmits<{
  (e: 'pageChanged', index: number): void;
  /** A video page's video started (true) / stopped or was left (false). */
  (e: 'videoPlaying', on: boolean, index: number): void;
  /** A video page's video reached its end. */
  (e: 'videoEnded', index: number): void;
}>();
const project = useProjectStore();
let kbStart = performance.now(); // Ken Burns animation clock, reset per page
/** Page motion (add-on): live overlays / animated stickers + camera moves. */
const motion = new SceneMotion(project);

const host = ref<HTMLDivElement | null>(null);
let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let raf = 0;
let busy = false;
let shownIndex = props.pageIndex;

let over: THREE.Mesh | null = null;
let under: THREE.Mesh | null = null;

const PLANE_H = 4;
const planeW = () => PLANE_H * ((project.meta?.albumWidth ?? 3) / (project.meta?.albumHeight ?? 2));
const speedMs = () => ({ slow: 1200, normal: 600, fast: 300 }[project.meta?.pageTurnSpeed ?? 'normal']);
const style = () => project.meta?.pageTurnStyle ?? 'curl';

const CURL_VERT = `
  uniform float uProgress; uniform float uWidth;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec3 p = position;
    float R = 0.42;
    float cx = mix(uWidth * 0.5, -uWidth * 0.5 - R * 3.14159, uProgress);
    float d = p.x - cx;
    if (d > 0.0) {
      float ang = d / R;
      p.x = cx + R * sin(ang);
      p.z = R * (1.0 - cos(ang));
    }
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }`;
// ⚠ A ShaderMaterial gets no automatic output colour conversion. The page texture is
// sRGB (decoded to linear when sampled) and uBack is a linear THREE.Color, so without
// <colorspace_fragment> the turning page was drawn in LINEAR values — visibly darker
// and duller than the same page at rest (MeshBasicMaterial converts back to sRGB).
const CURL_FRAG = `
  uniform sampler2D uTex; uniform vec3 uBack; uniform mat3 uUv;
  varying vec2 vUv;
  void main() {
    if (gl_FrontFacing) gl_FragColor = texture2D(uTex, (uUv * vec3(vUv, 1.0)).xy);
    else gl_FragColor = vec4(uBack, 1.0);
    #include <colorspace_fragment>
  }`;

async function makeTexture(index: number): Promise<THREE.Texture | null> {
  const page = project.pages[index];
  // A video page renders as A's static page (black + poster + texts) — the live
  // frame is swapped in by startLive() once the page is at rest.
  if (!page || !project.meta || !project.theme) return null;
  // Page motion (add-on): a page with overlays / animated stickers turns as its first frame.
  if (motion.has(index)) { const ft = await motion.firstFrame(index); if (ft) return ft; }
  // Use the shared ≤1600px thumbnail loader (same as the editor): EXIF-normalised,
  // cached, and small enough that Fabric's WebGL filter backend never truncates it.
  // Reading the full-resolution original here made filtered tall photos (e.g.
  // 3376×6000) exceed the GL texture size, so the preview showed only ~2/3 of the
  // image with a blank band below — and it was far slower.
  const dataUrl = await renderPageStatic(
    page, project.meta, project.theme,
    (f) => loadImageDataUrl(project.meta!.sourceFolder, f, 1600), 0.45,
  );
  return new Promise((resolve) => {
    new THREE.TextureLoader().load(dataUrl, (t) => { t.colorSpace = THREE.SRGBColorSpace; resolve(t); }, undefined, () => resolve(null));
  });
}

function geometry(subdiv: boolean): THREE.PlaneGeometry {
  return new THREE.PlaneGeometry(planeW(), PLANE_H, subdiv ? 80 : 1, 1);
}

function disposeMesh(m: THREE.Mesh | null) {
  if (!m || !scene) return;
  scene.remove(m);
  m.geometry.dispose();
  const mat = m.material as THREE.Material & { map?: THREE.Texture };
  mat.map?.dispose();
  mat.dispose();
}

/** Build a single flat page (the resting state). */
async function buildStatic(index: number) {
  if (!scene || !alive) return;
  stopLive();
  const tex = await makeTexture(index);
  // Unmounted meanwhile (Preview closed during a turn / the first render): do not bring a
  // video page to life — its sound would play on, out of sight, with nothing to stop it.
  if (!alive) { tex?.dispose(); return; }
  disposeMesh(over); disposeMesh(under); under = null;
  const mat = new THREE.MeshBasicMaterial({ map: tex ?? undefined, side: THREE.DoubleSide });
  over = new THREE.Mesh(geometry(false), mat);
  scene.add(over);
  kbStart = performance.now(); // restart Ken Burns drift for the new page
  liveStart = isVideoPage(index) ? startLive(index, over) : Promise.resolve(null);
  // Page motion (add-on): its camera's first view at once (no jump after the turn), then live.
  if (motion.camera(index)) motion.applyToTexture(mat.map, motion.view(index, 0, props.kenBurns));
  if (!isVideoPage(index) && motion.has(index)) void motion.start(index, over, () => alive);
}

/** Apply a subtle Ken Burns pan/zoom to the resting page (cinematic life). */
function applyKenBurns(now: number) {
  if (over && !busy && isVideoPage(shownIndex)) { over.scale.setScalar(1); over.position.set(0, 0, 0); return; } // never on video pages
  // Page motion (add-on): a camera move replaces the random Ken Burns on this page.
  if (over && !busy && motion.camera(shownIndex)) {
    over.scale.setScalar(1); over.position.set(0, 0, 0);
    motion.applyToTexture((over.material as THREE.MeshBasicMaterial).map, motion.view(shownIndex, (now - kbStart) / 1000, props.kenBurns));
    return;
  }
  // The random Ken Burns only on pages set to 'auto' (the default is none: a still page).
  if (!over || busy || !props.kenBurns || !motion.kenBurns(shownIndex)) { if (over && !busy) { over.scale.setScalar(1); over.position.set(0, 0, 0); } return; }
  const e = (now - kbStart) / 1000;
  const z = 1 + 0.05 * (0.5 - 0.5 * Math.cos(e * 0.22)); // 1.00 → 1.05, slow ease
  over.scale.set(z, z, 1);
  const dir = shownIndex % 2 === 0 ? 1 : -1;
  over.position.x = dir * 0.06 * (planeW() / 2) * (0.5 - 0.5 * Math.cos(e * 0.18));
  over.position.y = -dir * 0.05 * (PLANE_H / 2) * (0.5 - 0.5 * Math.cos(e * 0.15));
}

/** Ease for the newer styles (smooth in-out; classic styles stay linear). */
const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

/** Apply the current animation progress (0..1) to the meshes for a style/dir. */
function applyState(p: number, dir: 1 | -1) {
  if (!over) return;
  const W = planeW();
  const s = style();
  // For reverse turns the "over" mesh is the INCOMING page: run its motion backwards.
  const q = dir > 0 ? p : 1 - p;
  if (s === 'curl') {
    (over.material as THREE.ShaderMaterial).uniforms.uProgress.value = q;
  } else if (s === 'slide') {
    over.position.x = -W * q;
  } else if (s === 'fade') {
    const m = over.material as THREE.MeshBasicMaterial; m.transparent = true; m.opacity = 1 - q;
  } else if (s === 'push') {
    // Old page pushed off to the left while the new page slides in from the right.
    const e = easeInOut(q);
    over.position.x = -W * e;
    if (under) under.position.x = W * (1 - e);
  } else if (s === 'zoom') {
    // Old page zooms toward the camera and dissolves, revealing the new page.
    const e = easeInOut(q);
    const m = over.material as THREE.MeshBasicMaterial; m.transparent = true; m.opacity = 1 - e;
    const k = 1 + 0.35 * e;
    over.scale.set(k, k, 1);
    if (under) { const uk = 0.92 + 0.08 * e; under.scale.set(uk, uk, 1); }
  } else if (s === 'flip_up') {
    // Flip up around the bottom edge (calendar-style).
    over.rotation.x = Math.PI * q;
  } else { // hard flip around the left spine
    over.rotation.y = -Math.PI * q;
  }
}

/** Start a turn in a direction (+1 next, -1 prev). */
async function turn(dir: 1 | -1) {
  if (busy || !scene) return;
  const target = Math.min(project.pages.length - 1, Math.max(0, shownIndex + dir));
  if (target === shownIndex) return;
  busy = true;

  const overIndex = dir > 0 ? shownIndex : target; // page that turns
  const underIndex = dir > 0 ? target : shownIndex; // page revealed
  // Turning to a video page: start loading its video now, so it plays as the turn ends.
  if (isVideoPage(target)) prepareLive(target);
  // Leaving a live video page: freeze its current frame for the turn, silence it now.
  const snapIndex = live?.index ?? (motion.isLive(shownIndex) ? shownIndex : -1);
  const snap = snapIndex === shownIndex ? (live ? snapshotTexture() : motion.snapshot()) : null;
  // Page motion: the leaving page keeps its current camera view; the arriving one starts at its first.
  const leaveView = motion.view(shownIndex, (performance.now() - kbStart) / 1000, props.kenBurns);
  const viewOf = (i: number) => (i === shownIndex ? leaveView : motion.view(i, 0, props.kenBurns));
  stopLive();
  const tex = (i: number) => (snap && i === snapIndex ? Promise.resolve(snap) : makeTexture(i));
  const [overTex, underTex] = await Promise.all([tex(overIndex), tex(underIndex)]);

  disposeMesh(over); disposeMesh(under);
  // Under page sits flat, slightly behind.
  if (motion.camera(underIndex)) motion.applyToTexture(underTex, viewOf(underIndex));
  under = new THREE.Mesh(geometry(false), new THREE.MeshBasicMaterial({ map: underTex ?? undefined, side: THREE.DoubleSide }));
  under.position.z = -0.01;
  scene.add(under);

  // Over page uses the curl shader (default) or a basic material for other styles.
  const W = planeW();
  if (style() === 'curl') {
    over = new THREE.Mesh(geometry(true), new THREE.ShaderMaterial({
      uniforms: { uTex: { value: overTex }, uProgress: { value: 0 }, uWidth: { value: W }, uBack: { value: new THREE.Color('#efece4') },
        uUv: { value: motion.camera(overIndex) ? motion.matrix(viewOf(overIndex)) : new THREE.Matrix3() } },
      vertexShader: CURL_VERT, fragmentShader: CURL_FRAG, side: THREE.DoubleSide,
    }));
  } else {
    if (motion.camera(overIndex)) motion.applyToTexture(overTex, viewOf(overIndex));
    const mat = new THREE.MeshBasicMaterial({ map: overTex ?? undefined, side: THREE.DoubleSide });
    over = new THREE.Mesh(geometry(false), mat);
    if (style() === 'hard') { over.geometry.translate(W / 2, 0, 0); over.position.x = -W / 2; }
    if (style() === 'flip_up') { over.geometry.translate(0, PLANE_H / 2, 0); over.position.y = -PLANE_H / 2; }
    if (style() === 'push' && under) under.position.x = W; // incoming page waits off-screen
  }
  scene.add(over);

  const start = performance.now();
  const dur = speedMs();
  applyState(dir > 0 ? 0 : 0, dir); // initial
  const tick = (now: number) => {
    const p = Math.min(1, (now - start) / dur);
    applyState(p, dir);
    if (p < 1) { requestAnimationFrame(tick); } else { void finish(target); }
  };
  requestAnimationFrame(tick);
}

let onTurnDone: (() => void) | null = null;
async function finish(target: number) {
  shownIndex = target;
  await buildStatic(target);
  busy = false;
  emit('pageChanged', target);
  const cb = onTurnDone; onTurnDone = null;
  cb?.();
}

function render() {
  const now = performance.now();
  applyKenBurns(now);
  drawLive();
  if (!busy) motion.draw((now - kbStart) / 1000); // page motion (add-on): only on a live motion page
  if (renderer && scene && camera) renderer.render(scene, camera);
  raf = requestAnimationFrame(render);
}

function fitCamera() {
  if (!camera || !host.value) return;
  const aspect = host.value.clientWidth / Math.max(1, host.value.clientHeight);
  const t = Math.tan((camera.fov * Math.PI) / 180 / 2);
  const distV = (PLANE_H / 2) / t;
  const distH = (planeW() / 2) / (t * aspect);
  camera.position.set(0, 0, Math.max(distV, distH) * 1.18);
  camera.aspect = aspect;
  camera.updateProjectionMatrix();
}

function onResize() {
  if (!renderer || !host.value) return;
  renderer.setSize(host.value.clientWidth, host.value.clientHeight);
  fitCamera();
}

/** Animated turn that resolves when the new page is fully shown (for export). */
function turnAndWait(dir: 1 | -1): Promise<void> {
  if (busy) return Promise.resolve();
  const target = Math.min(project.pages.length - 1, Math.max(0, shownIndex + dir));
  if (target === shownIndex) return Promise.resolve();
  return new Promise((res) => { onTurnDone = res; void turn(dir); });
}

/** Jump straight to a page (no animation) and resolve when it's rendered. */
async function jumpTo(index: number): Promise<void> {
  shownIndex = Math.min(project.pages.length - 1, Math.max(0, index));
  await buildStatic(shownIndex);
  emit('pageChanged', shownIndex);
}

/** The WebGL canvas (for captureStream) — null before mount. */
function canvasEl(): HTMLCanvasElement | null { return renderer?.domElement ?? null; }

/** Fixed export size (e.g. 1920×1280) at pixel-ratio 1; call resetSize() after. */
function setExportSize(w: number, h: number) {
  if (!renderer || !camera) return;
  renderer.setPixelRatio(1);
  renderer.setSize(w, h, false);
  const t = Math.tan((camera.fov * Math.PI) / 180 / 2);
  const aspect = w / h;
  camera.position.set(0, 0, Math.max((PLANE_H / 2) / t, (planeW() / 2) / (t * aspect)) * 1.18);
  camera.aspect = aspect;
  camera.updateProjectionMatrix();
}
function resetSize() {
  if (!renderer) return;
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  onResize();
}

defineExpose({
  next: () => turn(1), prev: () => turn(-1), turnAndWait, jumpTo, canvasEl, setExportSize, resetSize,
  // video pages (slideshow recorder / preview)
  setVideoRoute, setShowClock, liveVideo: () => liveStart, playVideo, stopVideo, liveOutTime,
});

onMounted(async () => {
  if (!host.value) return;
  scene = new THREE.Scene();
  scene.background = new THREE.Color('#0a0a14');
  camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
  // preserveDrawingBuffer: true is REQUIRED for the video export — without it
  // WebGL clears the drawing buffer after each composite, so canvas.captureStream()
  // reads empty (black) frames even though the screen looks correct. The perf
  // cost is negligible for this small, gently-animated scene.
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  host.value.appendChild(renderer.domElement);
  onResize();
  shownIndex = props.pageIndex;
  await buildStatic(props.pageIndex);
  render();
  window.addEventListener('resize', onResize);
});

onBeforeUnmount(() => {
  alive = false;
  cancelAnimationFrame(raf);
  stopLive();
  dropPrepared();
  motion.dispose();
  if (previewAudio) { void previewAudio.close().catch(() => {}); previewAudio = null; previewOut = null; }
  window.removeEventListener('resize', onResize);
  disposeMesh(over); disposeMesh(under);
  renderer?.dispose();
});

// ── Video pages ──────────────────────────────────────────────────────────────
function isVideoPage(i: number): boolean { return project.pages[i]?.type === 'video'; }

/** Where a video page's sound goes (VideoRoute, slideshowMedia.ts). null = preview: own context, speakers, autoplay. */
let route: VideoRoute | null = null;
let previewAudio: AudioContext | null = null;
/** Preview's video sound → this gain → speakers (Preview mute; add-on). */
let previewOut: GainNode | null = null;
watch(previewMuted, (m) => { if (previewOut && previewAudio) previewOut.gain.setTargetAtTime(m ? 0 : 1, previewAudio.currentTime, 0.02); });
function setVideoRoute(r: VideoRoute | null) { route = r; }
/** The show clock (seconds) to line a video page's start up with (Preview autoplay / Save video). */
let showClock: (() => number) | null = null;
function setShowClock(c: (() => number) | null) { showClock = c; }

interface Live {
  index: number;
  canvas: HTMLCanvasElement;
  g: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture | null;
  player: PartsPlayer;
  look: VideoLook;
  text: HTMLImageElement | null;
  lastKey: string;
  playing: boolean;
}
let live: Live | null = null;
let liveToken = 0;
/** False once unmounted: nothing may start a video (or its AudioContext) after that. */
let alive = true;
let liveStart: Promise<HTMLVideoElement | null> = Promise.resolve(null);

/** Size of the composited frame: the page aspect, ≤ 1920 wide. */
function liveSize(): { w: number; h: number } {
  const aw = project.meta?.albumWidth ?? 3600; const ah = project.meta?.albumHeight ?? 2400;
  const w = Math.min(1920, Math.max(960, Math.round(aw * 0.5)));
  return { w, h: Math.max(2, Math.round((w * ah) / aw)) };
}

/** The page's texts only, on a transparent background — same engine as the editor. */
async function textLayer(index: number, w: number): Promise<HTMLImageElement | null> {
  const page = project.pages[index];
  if (!page || !project.meta || !project.theme) return null;
  if (!page.textBlocks.some((t) => t.visible) && !page.proverb) return null;
  const textOnly = {
    ...page, type: 'single' as const, images: [], decorations: [],
    backgroundColor: 'rgba(0,0,0,0)', backgroundGradient: undefined, backgroundPattern: undefined,
    video: undefined, audioClips: undefined,
  };
  try {
    const url = await renderPageStatic(textOnly, project.meta, project.theme, () => Promise.reject(new Error('no images')), w / project.meta.albumWidth);
    const img = new Image();
    await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('text layer')); img.src = url; });
    return img;
  } catch { return null; }
}

/** The page look + the frame(s) (videoCompositor: same drawing as the editor), the texts on top. */
function composite(l: Live, force = false) {
  const f = l.player.frame();
  const key = `${l.player.frameKey()}|${l.player.outTime.toFixed(3)}`;
  if (!f || (!force && key === l.lastKey)) return;
  l.lastKey = key;
  drawVideoFrame(l.g, l.canvas.width, l.canvas.height, l.look, f);
  if (l.text) l.g.drawImage(l.text, 0, 0, l.canvas.width, l.canvas.height);
  if (l.texture) l.texture.needsUpdate = true;
}

/** Per animation frame: repaint the live texture when the video moved. */
function drawLive() {
  const l = live;
  if (!l || !l.texture) return;
  composite(l);
}

/** A frozen copy of the live frame (for the turn away from it). */
function snapshotTexture(): THREE.Texture | null {
  const l = live;
  if (!l || !l.texture) return null;
  const c = document.createElement('canvas');
  c.width = l.canvas.width; c.height = l.canvas.height;
  c.getContext('2d')?.drawImage(l.canvas, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** A video page's parts player, loaded and parked on its first frame, + its text layer. */
interface Loaded { player: PartsPlayer; text: HTMLImageElement | null }
async function loadVideoEl(index: number): Promise<Loaded | null> {
  const page = project.pages[index];
  const meta = project.meta;
  if (!page?.video || !meta || !alive) return null; // no video yet: the static page + texts stays up
  let player: PartsPlayer | null = null;
  try {
    if (!route && !previewAudio) {
      previewAudio = new AudioContext();
      previewOut = previewAudio.createGain();
      previewOut.gain.value = previewMuted.value ? 0 : 1;
      previewOut.connect(previewAudio.destination);
    }
    player = new PartsPlayer(meta.sourceFolder, page.video, {
      sound: route ? { context: route.context, output: route.output, audible: route.audible } : { context: previewAudio!, output: previewOut!, audible: false },
    });
    const [ok, text] = await Promise.all([player.ready, textLayer(index, liveSize().w)]);
    if (!ok) throw new Error(player.error || 'video load error');
    return { player, text };
  } catch (e) {
    console.warn('[PageTurnScene] video page', e);
    player?.dispose();
    return null;
  }
}
/** Loading ahead during the turn into a video page (consumed by startLive). */
let prepared: { index: number; pageId: string; p: Promise<Loaded | null> } | null = null;
function prepareLive(index: number) {
  if (!alive) return;
  const id = project.pages[index]?.id ?? '';
  if (prepared && prepared.index === index && prepared.pageId === id) return;
  dropPrepared();
  prepared = { index, pageId: id, p: loadVideoEl(index) };
}
function dropPrepared() {
  const p = prepared;
  prepared = null;
  if (p) void p.p.then((l) => { l?.player.dispose(); });
}

/**
 * Bring a video page to life on `mesh` (the resting page showing its still):
 * load the player (or take the one loaded during the turn), swap the texture to the live
 * composite, play. Resolves with its element, or null (no video / failed / superseded).
 */
async function startLive(index: number, mesh: THREE.Mesh): Promise<HTMLVideoElement | null> {
  if (!alive) return null;
  const token = ++liveToken;
  const page = project.pages[index];
  if (!page?.video || !project.meta) return null;
  const pv = page.video;
  let pending: Promise<Loaded | null>;
  if (prepared && prepared.index === index && prepared.pageId === page.id) { pending = prepared.p; prepared = null; }
  else { dropPrepared(); pending = loadVideoEl(index); }
  const loaded = await pending;
  if (!loaded) return null;
  const { player, text } = loaded;
  if (token !== liveToken || !alive) { player.dispose(); return null; }
  const { w, h } = liveSize();
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d');
  if (!g) { player.dispose(); return null; }
  const l: Live = { index, canvas, g, texture: null, player, look: videoLook(pv), text, lastKey: '', playing: false };
  player.onEnd(() => {
    if (live !== l) return;
    if (l.playing) { l.playing = false; emit('videoPlaying', false, index); }
    emit('videoEnded', index);
  });
  composite(l, true);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  l.texture = tex;
  const mat = mesh.material as THREE.MeshBasicMaterial;
  mat.map?.dispose();
  mat.map = tex;
  mat.needsUpdate = true;
  live = l;
  if (route?.autoPlay !== false) await playVideo();
  return player.el;
}

/**
 * Play the live video's parts (the recorder calls this once it is recording). With a show clock,
 * a late start (slow load) skips ahead so the video stays where the clock says it is.
 */
async function playVideo(): Promise<void> {
  const l = live;
  if (!l) return;
  let from: number | undefined;
  const clock = showClock?.();
  if (clock !== undefined && clock !== null && project.meta) {
    const slot = showSlots(project.pages, project.meta)[l.index];
    const late = slot ? clock - restAt(slot) : 0;
    if (late > 0.25) {
      if (late >= l.player.length - 0.05) return; // its slot is (nearly) over: nothing to play
      from = late;
    }
  }
  const ok = await l.player.play(from);
  if (ok && live === l && !l.playing) { l.playing = true; emit('videoPlaying', true, l.index); }
}

/** Where the live video is, in seconds of its parts (null: no live video). */
function liveOutTime(): number | null { return live ? live.player.outTime : null; }

/** Stop the live video and its sound NOW (turns, Esc, leaving preview). */
function stopLive() {
  motion.stop(); // page motion (add-on): the resting page stops animating too
  liveToken += 1;
  const l = live;
  live = null;
  liveStart = Promise.resolve(null);
  if (!l) return;
  l.player.dispose();
  if (l.playing) emit('videoPlaying', false, l.index);
  // The texture stays on its mesh until that mesh is disposed (it shows the last frame).
}
/** External stop (recorder cleanup): also any video loading ahead. */
function stopVideo() { stopLive(); dropPrepared(); }

// External page changes (e.g. jumping pages) rebuild the resting page.
watch(() => props.pageIndex, (i) => { if (!busy && i !== shownIndex) { shownIndex = i; void buildStatic(i); } });
</script>

<template>
  <div ref="host" class="w-full h-full" />
</template>
