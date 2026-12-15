<script setup lang="ts">
/**
 * SelectionOverlay — screen-space SVG over the canvas: hover outline, selection
 * frame + 8 resize handles + rotate handle, focus group, marquee, snap guides,
 * grid, pen / freehand previews, node-editing anchors + handles, crop box,
 * zoom rectangle, scissors cut point. Only the handles take pointer events
 * (data-handle / data-node / data-ctrl / data-crop); the canvas routes them.
 */
import { computed } from 'vue';
import { useDocStore, isGraphic } from '@studio/stores/doc';
import { ed, toScreen, viewMatrix } from './state';
import { selectionFrame, frameCorners, HANDLES } from './tools/select';
import { rootModel } from './geometry';
import { serializePath, transformModel, type Pt } from './pathData';

const doc = useDocStore();

const view = computed(() => { void doc.zoom; void doc.panX; void doc.panY; return viewMatrix(); });

const vbScreen = computed(() => {
  void doc.rev;
  const v = doc.viewBox();
  const a = toScreen(v.x, v.y);
  return { x: a.x, y: a.y, w: v.width * doc.zoom, h: v.height * doc.zoom };
});

const showHandles = computed(() => doc.tool === 'select' && !ed.text);

const frame = computed(() => {
  void doc.rev; void view.value;
  if (doc.tool === 'node' || doc.tool === 'crop') return null;
  const f = selectionFrame();
  if (!f) return null;
  const corners = frameCorners(f);
  const handles = Object.entries(HANDLES).map(([k, [hx, hy]]) => {
    const p = new DOMPoint(f.box.x + hx * f.box.w, f.box.y + hy * f.box.h).matrixTransform(f.F);
    return { k, ...toScreen(p.x, p.y) };
  });
  const top = handles.find((h) => h.k === 'n')!;
  const cRoot = new DOMPoint(f.box.x + f.box.w / 2, f.box.y + f.box.h / 2).matrixTransform(f.F);
  const c = toScreen(cRoot.x, cRoot.y);
  let dx = top.x - c.x, dy = top.y - c.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) { dx = 0; dy = -1; } else { dx /= len; dy /= len; }
  const rot = { x: top.x + dx * 24, y: top.y + dy * 24 };
  return { poly: corners.map((p) => `${p.x},${p.y}`).join(' '), handles, rot, top };
});

/** Outlines of each selected element when several are selected. */
const selOutlines = computed(() => {
  void doc.rev; void view.value;
  if (doc.selection.length < 2) return [];
  return doc.selection.map((el) => doc.bboxOf(el)).filter((b): b is DOMRect => !!b).map((b) => {
    const a = toScreen(b.x, b.y);
    return { x: a.x, y: a.y, w: b.width * doc.zoom, h: b.height * doc.zoom };
  });
});

function outlineOf(el: Element): string | { x: number; y: number; w: number; h: number } | null {
  const m = rootModel(el, doc);
  if (m) return serializePath(transformModel(m, view.value));
  const b = doc.bboxOf(el);
  if (!b) return null;
  const a = toScreen(b.x, b.y);
  return { x: a.x, y: a.y, w: b.width * doc.zoom, h: b.height * doc.zoom };
}

const hover = computed(() => {
  void doc.rev; void view.value;
  const h = ed.hover;
  if (!h || ed.dragging || doc.selection.includes(h) || !doc.root.contains(h)) return null;
  return outlineOf(h);
});

const focusBox = computed(() => {
  void doc.rev; void view.value;
  const f = doc.focus;
  if (!f || !doc.root.contains(f)) return null;
  const b = doc.bboxOf(f);
  if (!b) return null;
  const a = toScreen(b.x, b.y);
  return { x: a.x - 4, y: a.y - 4, w: b.width * doc.zoom + 8, h: b.height * doc.zoom + 8 };
});

const guides = computed(() => ed.guides.map((g) => (g.x !== undefined ? { x1: toScreen(g.x, 0).x, y1: 0, x2: toScreen(g.x, 0).x, y2: ed.vh } : { x1: 0, y1: toScreen(0, g.y!).y, x2: ed.vw, y2: toScreen(0, g.y!).y })));

const userGuides = computed(() => ed.userGuides.map((g, i) => (g.x !== undefined
  ? { i, ax: 'x' as const, x1: toScreen(g.x, 0).x, y1: 0, x2: toScreen(g.x, 0).x, y2: ed.vh }
  : { i, ax: 'y' as const, x1: 0, y1: toScreen(0, g.y!).y, x2: ed.vw, y2: toScreen(0, g.y!).y })));

const grid = computed(() => {
  const s = doc.snapping;
  if (!s.enabled || !s.grid) return null;
  const step = s.gridSize * doc.zoom;
  if (step < 5) return null;
  const o = toScreen(0, 0);
  return { step, ox: ((o.x % step) + step) % step, oy: ((o.y % step) + step) % step };
});

// ── pen / freehand previews ──
const pen = computed(() => {
  const p = ed.pen;
  if (!p || !p.points.length) return null;
  void view.value;
  const v = view.value;
  const pts = p.points.map((q) => ({ ...q }));
  const d = serializePath(transformModel([{ closed: false, nodes: pts }], v));
  let rubber = '';
  if (p.cursor && !p.dragging) {
    const last = pts[pts.length - 1];
    const a = toScreen(last.x, last.y), o = toScreen(last.ox, last.oy), c = toScreen(p.cursor.x, p.cursor.y);
    rubber = `M${a.x} ${a.y}C${o.x} ${o.y} ${c.x} ${c.y} ${c.x} ${c.y}`;
  }
  const anchors = pts.map((q) => toScreen(q.x, q.y));
  const last = pts[pts.length - 1];
  const handles: { a: Pt; b: Pt }[] = [];
  if (last.ox !== last.x || last.oy !== last.y) {
    const a = toScreen(last.x, last.y);
    handles.push({ a, b: toScreen(last.ox, last.oy) }, { a, b: toScreen(last.ix, last.iy) });
  }
  return { d, rubber, anchors, handles };
});

const freehand = computed(() => ed.freehand ? ed.freehand.map((p) => { const s = toScreen(p.x, p.y); return `${s.x},${s.y}`; }).join(' ') : '');

// ── node editing ──
const nodes = computed(() => {
  void ed.tick; void doc.rev; void view.value;
  if (doc.tool !== 'node') return null;
  const el = ed.node.el, model = ed.node.model;
  if (!el || !model || !doc.root.contains(el)) return null;
  const M = view.value.multiply(doc.toRootMatrix(el));
  const tp = (x: number, y: number) => { const p = new DOMPoint(x, y).matrixTransform(M); return { x: p.x, y: p.y }; };
  const sel = new Set(ed.node.sel);
  const showCtrl = new Set<string>();
  model.forEach((sp, s) => sp.nodes.forEach((_, i) => {
    if (!sel.has(`${s}:${i}`)) return;
    const n = sp.nodes.length;
    showCtrl.add(`${s}:${i}`);
    if (i > 0 || sp.closed) showCtrl.add(`${s}:${(i - 1 + n) % n}`);
    if (i < n - 1 || sp.closed) showCtrl.add(`${s}:${(i + 1) % n}`);
  }));
  const anchors: { key: string; x: number; y: number; sel: boolean; smooth: boolean }[] = [];
  const ctrls: { key: string; side: 'in' | 'out'; a: Pt; b: Pt }[] = [];
  model.forEach((sp, s) => sp.nodes.forEach((nd, i) => {
    const key = `${s}:${i}`;
    const a = tp(nd.x, nd.y);
    anchors.push({ key, ...a, sel: sel.has(key), smooth: !!nd.smooth });
    if (!showCtrl.has(key)) return;
    const hasPrev = i > 0 || sp.closed, hasNext = i < sp.nodes.length - 1 || sp.closed;
    if (hasPrev && (Math.abs(nd.ix - nd.x) > 1e-6 || Math.abs(nd.iy - nd.y) > 1e-6)) ctrls.push({ key, side: 'in', a, b: tp(nd.ix, nd.iy) });
    if (hasNext && (Math.abs(nd.ox - nd.x) > 1e-6 || Math.abs(nd.oy - nd.y) > 1e-6)) ctrls.push({ key, side: 'out', a, b: tp(nd.ox, nd.oy) });
  }));
  return { d: serializePath(transformModel(model, M)), anchors, ctrls };
});

// ── crop ──
const crop = computed(() => {
  void doc.rev;
  if (doc.tool !== 'crop') return null;
  const v = doc.viewBox();
  const r = ed.crop ?? { x: v.x, y: v.y, w: v.width, h: v.height };
  const a = toScreen(r.x, r.y);
  const s = { x: a.x, y: a.y, w: r.w * doc.zoom, h: r.h * doc.zoom };
  const handles = Object.entries(HANDLES).map(([k, [hx, hy]]) => ({ k, x: s.x + hx * s.w, y: s.y + hy * s.h }));
  const shade = `M0 0H${ed.vw}V${ed.vh}H0z M${s.x} ${s.y}v${s.h}h${s.w}v${-s.h}z`;
  return { ...s, handles, shade };
});

const cut = computed(() => (ed.cutPoint && doc.tool === 'scissors' ? toScreen(ed.cutPoint.x, ed.cutPoint.y) : null));
/** Lasso being drawn (screen px) and the region the node selection came from (user units → screen). */
const lasso = computed(() => (ed.lasso ? ed.lasso.map((p) => `${p.x},${p.y}`).join(' ') : ''));
const nodeRegion = computed(() => {
  void view.value; void ed.tick;
  if (doc.tool !== 'node' || !ed.node.region || !ed.node.sel.length) return '';
  return ed.node.region.map((p) => { const q = toScreen(p.x, p.y); return `${q.x},${q.y}`; }).join(' ');
});

const CURSORS: Record<string, string> = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' };
const isGraphicSel = computed(() => { void doc.rev; return doc.selection.some((e) => isGraphic(e) || e.localName === 'g'); });
</script>

<template>
  <svg class="absolute inset-0 overflow-visible" :width="ed.vw" :height="ed.vh" style="pointer-events: none">
    <defs>
      <pattern v-if="grid" id="studio-grid" :width="grid.step" :height="grid.step" patternUnits="userSpaceOnUse" :x="grid.ox" :y="grid.oy">
        <path :d="`M${grid.step} 0V${grid.step}H0`" fill="none" stroke="rgba(80,120,200,0.18)" stroke-width="1" />
      </pattern>
    </defs>
    <rect v-if="grid" :x="vbScreen.x" :y="vbScreen.y" :width="vbScreen.w" :height="vbScreen.h" fill="url(#studio-grid)" />

    <!-- focus group -->
    <rect v-if="focusBox" :x="focusBox.x" :y="focusBox.y" :width="focusBox.w" :height="focusBox.h" fill="none" stroke="#8a63d2" stroke-width="1" stroke-dasharray="5 3" />

    <!-- hover -->
    <template v-if="hover">
      <path v-if="typeof hover === 'string'" :d="hover" fill="none" stroke="#3b82f6" stroke-width="1.5" />
      <rect v-else :x="hover.x" :y="hover.y" :width="hover.w" :height="hover.h" fill="none" stroke="#3b82f6" stroke-width="1" />
    </template>

    <!-- multi-selection element boxes -->
    <rect v-for="(b, i) in selOutlines" :key="'so' + i" :x="b.x" :y="b.y" :width="b.w" :height="b.h" fill="none" stroke="#3b82f6" stroke-width="1" stroke-dasharray="2 2" />

    <!-- selection frame -->
    <template v-if="frame && isGraphicSel">
      <polygon :points="frame.poly" fill="none" stroke="#3b82f6" stroke-width="1" />
      <template v-if="showHandles">
        <line :x1="frame.top.x" :y1="frame.top.y" :x2="frame.rot.x" :y2="frame.rot.y" stroke="#3b82f6" stroke-width="1" />
        <circle :cx="frame.rot.x" :cy="frame.rot.y" r="5" fill="#fff" stroke="#3b82f6" stroke-width="1.25" data-handle="rot" style="pointer-events: all; cursor: grab" />
        <rect v-for="h in frame.handles" :key="h.k" :x="h.x - 4" :y="h.y - 4" width="8" height="8" fill="#fff" stroke="#3b82f6" stroke-width="1.25"
              :data-handle="h.k" :style="{ pointerEvents: 'all', cursor: CURSORS[h.k] }" />
      </template>
    </template>

    <!-- node editing -->
    <template v-if="nodes">
      <path :d="nodes.d" fill="none" stroke="#3b82f6" stroke-width="1" />
      <g v-for="c in nodes.ctrls" :key="c.key + c.side">
        <line :x1="c.a.x" :y1="c.a.y" :x2="c.b.x" :y2="c.b.y" stroke="#8a63d2" stroke-width="1" />
        <circle :cx="c.b.x" :cy="c.b.y" r="4" fill="#fff" stroke="#8a63d2" stroke-width="1.25" :data-ctrl="`${c.key}:${c.side}`" style="pointer-events: all; cursor: move" />
      </g>
      <rect v-for="n in nodes.anchors" :key="n.key" :x="n.x - 4" :y="n.y - 4" width="8" height="8" :rx="n.smooth ? 4 : 0"
            :fill="n.sel ? '#3b82f6' : '#fff'" stroke="#3b82f6" stroke-width="1.25" :data-node="n.key" style="pointer-events: all; cursor: move" />
    </template>

    <!-- pen -->
    <template v-if="pen">
      <path :d="pen.d" fill="none" stroke="#3b82f6" stroke-width="1.5" />
      <path v-if="pen.rubber" :d="pen.rubber" fill="none" stroke="#3b82f6" stroke-width="1" stroke-dasharray="4 3" />
      <g v-for="(h, i) in pen.handles" :key="'ph' + i">
        <line :x1="h.a.x" :y1="h.a.y" :x2="h.b.x" :y2="h.b.y" stroke="#8a63d2" stroke-width="1" />
        <circle :cx="h.b.x" :cy="h.b.y" r="3" fill="#fff" stroke="#8a63d2" />
      </g>
      <rect v-for="(a, i) in pen.anchors" :key="'pa' + i" :x="a.x - 3.5" :y="a.y - 3.5" width="7" height="7" :fill="i === 0 ? '#3b82f6' : '#fff'" stroke="#3b82f6" />
    </template>
    <polyline v-if="freehand" :points="freehand" fill="none" :stroke="doc.defaultStyle.stroke" :stroke-width="Math.max(1, doc.defaultStyle.strokeWidth * doc.zoom)" stroke-linecap="round" stroke-linejoin="round" />

    <!-- crop -->
    <template v-if="crop">
      <path :d="crop.shade" fill="rgba(0,0,0,0.35)" fill-rule="evenodd" />
      <rect :x="crop.x" :y="crop.y" :width="crop.w" :height="crop.h" fill="none" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="6 3" />
      <rect v-for="h in crop.handles" :key="'c' + h.k" :x="h.x - 4.5" :y="h.y - 4.5" width="9" height="9" fill="#fff" stroke="#f59e0b" stroke-width="1.5"
            :data-crop="h.k" :style="{ pointerEvents: 'all', cursor: CURSORS[h.k] }" />
    </template>

    <!-- guides, marquee, zoom rect, cut point -->
    <g v-for="g in userGuides" :key="'ug' + g.i">
      <line :x1="g.x1" :y1="g.y1" :x2="g.x2" :y2="g.y2" stroke="#06b6d4" stroke-width="1" />
      <line :x1="g.x1" :y1="g.y1" :x2="g.x2" :y2="g.y2" stroke="transparent" stroke-width="8" :data-guide="g.i" :data-guide-axis="g.ax"
            :style="{ pointerEvents: 'stroke', cursor: g.ax === 'x' ? 'col-resize' : 'row-resize' }" />
    </g>
    <line v-for="(g, i) in guides" :key="'g' + i" :x1="g.x1" :y1="g.y1" :x2="g.x2" :y2="g.y2" stroke="#ec4899" stroke-width="1" />
    <polygon v-if="lasso" :points="lasso" fill="rgba(59,130,246,0.08)" stroke="#3b82f6" stroke-width="1" stroke-dasharray="4 2" />
    <polygon v-if="nodeRegion" :points="nodeRegion" fill="none" stroke="#f59e0b" stroke-width="1" stroke-dasharray="3 3" opacity="0.9" />
    <rect v-if="ed.marquee" :x="ed.marquee.x" :y="ed.marquee.y" :width="ed.marquee.w" :height="ed.marquee.h" fill="rgba(59,130,246,0.08)" stroke="#3b82f6" stroke-width="1" stroke-dasharray="4 2" />
    <rect v-if="ed.zoomRect" :x="ed.zoomRect.x" :y="ed.zoomRect.y" :width="ed.zoomRect.w" :height="ed.zoomRect.h" fill="none" stroke="#3b82f6" stroke-width="1" stroke-dasharray="4 2" />
    <g v-if="cut">
      <circle :cx="cut.x" :cy="cut.y" r="5" fill="#fff" stroke="#ef4444" stroke-width="1.5" />
      <path :d="`M${cut.x - 3} ${cut.y - 3}l6 6M${cut.x + 3} ${cut.y - 3}l-6 6`" stroke="#ef4444" stroke-width="1.25" />
    </g>
  </svg>
</template>
