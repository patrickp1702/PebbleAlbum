/**
 * state.ts — the editor's transient (non-document) runtime state, shared by the
 * canvas, overlay, tools, toolbars and shortcuts; plus the view transform
 * (screen ↔ user units).
 *
 * Coordinates:
 *   user   = the ROOT's user units (viewBox space)
 *   screen = CSS px inside the canvas viewport (0,0 = its top-left)
 *   screen = user * doc.zoom + (doc.panX, doc.panY)
 * Elements stored here are always markRaw'd; a tool that holds one re-reads it
 * after undo (the DOM is rebuilt).
 */
import { markRaw, reactive } from 'vue';
import { useDocStore } from '@studio/stores/doc';
import type { PathModel, Pt } from './pathData';

export interface Guide { x?: number; y?: number }
export interface Rect { x: number; y: number; w: number; h: number }

export interface PenPoint { x: number; y: number; ix: number; iy: number; ox: number; oy: number }

export interface NodeEditState {
  /** The edited element (a path, or a shape not yet converted). */
  el: Element | null;
  /** Its geometry in the element's own user space. */
  model: PathModel | null;
  /** Selected nodes as "subpath:index". */
  sel: string[];
  /** The region (root user units) the current node selection was dragged out with, for "Separate". */
  region: Pt[] | null;
}

export interface TextEditState {
  /** Screen position (baseline-left) and font size in screen px. */
  x: number; y: number; fontPx: number;
  value: string;
  color: string;
  /** Existing element being edited (text or textPath), or null for a new text. */
  target: Element | null;
  /** New text: where to place it (root user units). */
  ux: number; uy: number;
  /** Text-on-path: the path id. */
  pathId?: string;
}

const LS = 'svgstudio.nudge';
function loadNudge(): { small: number; big: number } {
  try { const v = JSON.parse(localStorage.getItem(LS) || ''); if (v.small > 0 && v.big > 0) return { small: +v.small, big: +v.big }; } catch { /* default */ }
  return { small: 1, big: 10 };
}

export const ed = reactive({
  /** Arrow-key nudge distances (user units): plain / with Shift. Persisted. */
  nudge: loadNudge(),
  /** User guides dragged out of the rulers (user units); editor-session only, not saved in the SVG. */
  userGuides: [] as Guide[],
  viewport: null as HTMLElement | null,
  /** Shadow root the document is mounted in (hit-testing must query it, not `document`). */
  shadow: null as ShadowRoot | null,
  vw: 0,
  vh: 0,
  /** Cursor in user units (status bar), null when outside. */
  cursor: null as Pt | null,
  hover: null as Element | null,
  /** Space held → temporary hand tool. */
  spaceDown: false,
  panning: false,
  /** Polygon-family options. */
  polygonSides: 6,
  starPoints: 5,
  starRatio: 0.45,
  lastPolyTool: 'star' as 'triangle' | 'polygon' | 'star',
  /** Snap lines to draw (user units). */
  guides: [] as Guide[],
  /** Marquee (screen rect). */
  marquee: null as Rect | null,
  /** Zoom-tool rectangle (screen). */
  zoomRect: null as Rect | null,
  /** Pen tool preview (root user units). */
  pen: null as { points: PenPoint[]; cursor: Pt | null; dragging: boolean } | null,
  /** Freehand stroke being drawn (root user units). */
  freehand: null as Pt[] | null,
  /** Crop tool's live rectangle (user units), null = current viewBox. */
  crop: null as Rect | null,
  node: { el: null, model: null, sel: [], region: null } as NodeEditState,
  /** Node tool: lasso instead of rectangle selection; the lasso being drawn (screen px). */
  nodeLasso: false,
  lasso: null as Pt[] | null,
  text: null as TextEditState | null,
  /** A drag gesture is in progress (hides hover). */
  dragging: false,
  /** Bumped when non-reactive overlay data (node model) changes. */
  tick: 0,
  /** Animation playhead (seconds) and play state; the canvas keeps SMIL paused at animTime. */
  animTime: 0,
  animPlaying: false,
  /** Scissors hover point (user units). */
  cutPoint: null as Pt | null,
});

export function raw<T extends object | null>(v: T): T { return v ? markRaw(v) : v; }

// ── View transform ───────────────────────────────────────────────────────────

export function viewMatrix(): DOMMatrix {
  const d = useDocStore();
  return new DOMMatrix([d.zoom, 0, 0, d.zoom, d.panX, d.panY]);
}
export function toScreen(x: number, y: number): Pt {
  const d = useDocStore();
  return { x: x * d.zoom + d.panX, y: y * d.zoom + d.panY };
}
export function toUser(sx: number, sy: number): Pt {
  const d = useDocStore();
  return { x: (sx - d.panX) / d.zoom, y: (sy - d.panY) / d.zoom };
}
/** Client (window) coords → screen (viewport-local) coords. */
export function clientToScreen(cx: number, cy: number): Pt {
  const r = ed.viewport?.getBoundingClientRect();
  return r ? { x: cx - r.left, y: cy - r.top } : { x: cx, y: cy };
}
export function clientToUser(cx: number, cy: number): Pt {
  const s = clientToScreen(cx, cy);
  return toUser(s.x, s.y);
}

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 64;

/** Zoom by `factor` keeping the screen point (sx, sy) fixed (default: viewport centre). */
export function zoomAt(factor: number, sx = ed.vw / 2, sy = ed.vh / 2): void {
  const d = useDocStore();
  const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, d.zoom * factor));
  const u = toUser(sx, sy);
  d.zoom = z;
  d.panX = sx - u.x * z;
  d.panY = sy - u.y * z;
}
export function setZoom(z: number): void { zoomAt(z / useDocStore().zoom); }

/** Fit a user-space rectangle into the viewport (default: the viewBox). */
export function fitView(rect?: Rect, pad = 40): void {
  const d = useDocStore();
  if (!ed.vw || !ed.vh) return;
  const vb = d.viewBox();
  const r = rect ?? { x: vb.x, y: vb.y, w: vb.width, h: vb.height };
  if (r.w <= 0 || r.h <= 0) return;
  const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min((ed.vw - 2 * pad) / r.w, (ed.vh - 2 * pad) / r.h)));
  d.zoom = z;
  d.panX = (ed.vw - r.w * z) / 2 - r.x * z;
  d.panY = (ed.vh - r.h * z) / 2 - r.y * z;
}

export function saveNudge(): void { try { localStorage.setItem(LS, JSON.stringify(ed.nudge)); } catch { /* ignore */ } }

/** Clear transient tool state (tool switch, undo, load). */
export function resetTransient(): void {
  ed.marquee = null; ed.lasso = null; ed.zoomRect = null; ed.pen = null; ed.freehand = null; ed.crop = null;
  ed.guides = []; ed.cutPoint = null; ed.dragging = false; ed.hover = null;
  ed.node.el = null; ed.node.model = null; ed.node.sel = []; ed.node.region = null;
  ed.tick++;
}
