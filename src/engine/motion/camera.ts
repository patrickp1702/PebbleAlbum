/**
 * camera.ts — PAGE MOTION camera moves, PURE (add-on; contract src/types/motion.types.ts).
 * No DOM: unit-tested in motion.test.mjs.
 * -----------------------------------------------------------------------------
 * A camera VIEW is a window onto the page: centre (cx, cy as fractions of the page),
 * zoom `s` (≥ 1: the window is the page size / s) and rotation `rot` (radians,
 * clockwise on screen). `clampView` keeps the whole (rotated) window inside the page
 * — scaling up when the rotation needs it — so a camera move can never show past the
 * page edge. Moves run over the page's time on screen (eased), gently by default.
 *
 * Used by PageTurnScene (as the page texture's UV matrix: the page frame stays put,
 * the picture moves inside it) and by the editor's "Play motion" (2D canvas transform).
 */
import type { CameraMove, CameraSpec } from '@shared/motion.types';

export interface CameraView { s: number; cx: number; cy: number; rot: number }
export const IDENTITY_VIEW: CameraView = Object.freeze({ s: 1, cx: 0.5, cy: 0.5, rot: 0 }) as CameraView;

export const CAMERA_MOVES: { id: CameraMove; label: string }[] = [
  { id: 'none', label: 'None (still)' },
  { id: 'auto', label: 'Auto (random Ken Burns)' },
  { id: 'zoom_in', label: 'Zoom in' },
  { id: 'zoom_out', label: 'Zoom out' },
  { id: 'pan_lr', label: 'Pan left → right' },
  { id: 'pan_rl', label: 'Pan right → left' },
  { id: 'pan_tb', label: 'Pan top → bottom' },
  { id: 'pan_bt', label: 'Pan bottom → top' },
  { id: 'diagonal', label: 'Diagonal' },
  { id: 'tilt', label: 'Tilt' },
];

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const ease = (p: number) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(p, 0, 1)); // ease in-out (sine)

/** Smallest zoom at which a window rotated by `rot` still fits a W×H page. */
export function minScale(rot: number, W: number, H: number): number {
  const c = Math.abs(Math.cos(rot)); const s = Math.abs(Math.sin(rot));
  return Math.max(1, (W * c + H * s) / W, (W * s + H * c) / H);
}

/** The view, corrected so the whole window lies inside the page (never past an edge). */
export function clampView(v: CameraView, W: number, H: number): CameraView {
  const rot = Number.isFinite(v.rot) ? v.rot : 0;
  const s = Math.max(Number.isFinite(v.s) ? v.s : 1, minScale(rot, W, H) * (1 + 1e-9));
  const c = Math.abs(Math.cos(rot)); const sn = Math.abs(Math.sin(rot));
  // Half extents (fractions of the page) of the rotated window's bounding box.
  const ex = (W * c + H * sn) / (2 * s) / W;
  const ey = (W * sn + H * c) / (2 * s) / H;
  const cx = clamp(Number.isFinite(v.cx) ? v.cx : 0.5, ex, 1 - ex);
  const cy = clamp(Number.isFinite(v.cy) ? v.cy : 0.5, ey, 1 - ey);
  return { s, cx, cy, rot };
}

/** No camera motion: what a page without its own camera and without an album default gets. */
export const DEFAULT_CAMERA: Readonly<CameraSpec> = Object.freeze({ move: 'none' as CameraMove });

/**
 * The camera a page uses: its OWN setting (page.motion.camera), else the ALBUM DEFAULT
 * (meta.motionDefaults.camera — the Motion tab's "All pages"), else none (still).
 * Video pages: none (their video is the motion).
 */
export function pageCamera(
  page: { type?: string; motion?: { camera?: CameraSpec } } | undefined | null,
  meta: { motionDefaults?: { camera?: CameraSpec } } | undefined | null,
): CameraSpec {
  if (!page || page.type === 'video') return { ...DEFAULT_CAMERA };
  const c = page.motion?.camera ?? meta?.motionDefaults?.camera;
  return c && c.move ? { ...c } : { ...DEFAULT_CAMERA };
}

/** A real move (zoom / pan / tilt…): not 'none' (still) and not 'auto' (the random Ken Burns). */
export function isCameraMove(spec: CameraSpec | undefined | null): spec is CameraSpec {
  return !!spec && spec.move !== 'auto' && spec.move !== 'none';
}

/**
 * The view at `t` seconds into a page that rests `dur` seconds (W×H = page px, for the
 * aspect). 'none' / 'auto' → the whole page (auto is PageTurnScene's Ken Burns).
 */
export function cameraView(spec: CameraSpec | undefined, t: number, dur: number, W: number, H: number): CameraView {
  if (!spec || spec.move === 'none' || spec.move === 'auto') return { ...IDENTITY_VIEW };
  const k = clamp(typeof spec.strength === 'number' && Number.isFinite(spec.strength) ? spec.strength : 1, 0.25, 2);
  const e = ease(dur > 0 ? t / dur : 0);
  const span = (s: number) => 0.5 - 0.5 / s; // how far the centre may move from 0.5 at zoom s
  let v: CameraView;
  switch (spec.move) {
    case 'zoom_in': v = { s: 1 + 0.12 * k * e, cx: 0.5, cy: 0.5, rot: 0 }; break;
    case 'zoom_out': v = { s: 1 + 0.12 * k * (1 - e), cx: 0.5, cy: 0.5, rot: 0 }; break;
    case 'pan_lr': case 'pan_rl': {
      const s = 1 + 0.08 * k; const d = (2 * e - 1) * span(s);
      v = { s, cx: 0.5 + (spec.move === 'pan_lr' ? d : -d), cy: 0.5, rot: 0 }; break;
    }
    case 'pan_tb': case 'pan_bt': {
      const s = 1 + 0.08 * k; const d = (2 * e - 1) * span(s);
      v = { s, cx: 0.5, cy: 0.5 + (spec.move === 'pan_tb' ? d : -d), rot: 0 }; break;
    }
    case 'diagonal': {
      const s = 1 + 0.1 * k; const d = (2 * e - 1) * span(s);
      v = { s, cx: 0.5 + d, cy: 0.5 + d, rot: 0 }; break;
    }
    case 'tilt': {
      const th = (1.5 * k * Math.PI) / 180;
      v = { s: minScale(th, W, H) * (1 + 0.03 * k), cx: 0.5, cy: 0.5, rot: (2 * e - 1) * th }; break;
    }
    default: v = { ...IDENTITY_VIEW };
  }
  return clampView(v, W, H);
}

/** The window's four corners in page px (for tests / debugging). */
export function viewCorners(v: CameraView, W: number, H: number): [number, number][] {
  const c = Math.cos(v.rot); const s = Math.sin(v.rot);
  const hw = W / (2 * v.s); const hh = H / (2 * v.s);
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([fx, fy]) => [v.cx * W + c * fx - s * fy, v.cy * H + s * fx + c * fy] as [number, number]);
}

/**
 * The texture UV transform (row-major 3×3, THREE.Matrix3.set order) that shows `v` on a
 * plane with standard UVs (v up; the texture uploaded with flipY). Maps the plane's
 * [0,1]² into [0,1]² (never samples outside the page).
 */
export function viewUvMatrix(v: CameraView, W: number, H: number): [number, number, number, number, number, number, number, number, number] {
  const c = Math.cos(v.rot); const sn = Math.sin(v.rot); const s = v.s;
  const a = c / s; const b = (sn * H) / (s * W);
  const d = -(sn * W) / (s * H); const e = c / s;
  const cc = v.cx - c / (2 * s) - (sn * H) / (2 * s * W);
  const f = 1 - v.cy + (sn * W) / (2 * s * H) - c / (2 * s);
  return [a + 0, b + 0, cc + 0, d + 0, e + 0, f + 0, 0, 0, 1]; // (+ 0: no −0)
}
