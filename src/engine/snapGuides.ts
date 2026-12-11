/**
 * snapGuides.ts — smart alignment guides + snapping for canvas drags (pure maths,
 * no Fabric / DOM). Canva / Figma / Keynote style:
 *   - the moving box's left / centre / right (and top / middle / bottom) snap to
 *     the same lines of every other item, the page centre, the page edges and the
 *     page margin, when within `threshold` (album px — the caller converts a
 *     SCREEN-pixel threshold, so snapping feels the same at every zoom);
 *   - "equal spacing": centring the box between its nearest neighbours on a row /
 *     column also snaps, with gap markers;
 *   - every line the box ends up aligned with is returned, spanning the box and
 *     the item it aligns with (page lines span the page), for drawing.
 * Everything is in album (page) px; boxes are axis-aligned bounding boxes, so
 * rotated items and multi-selections work the same way.
 */

export interface Box { left: number; top: number; width: number; height: number }

export type GuideKind = 'item' | 'center' | 'edge' | 'margin' | 'gap';
export interface GuideLine {
  /** 'v' = vertical line at x = pos; 'h' = horizontal line at y = pos. */
  axis: 'v' | 'h';
  pos: number;
  /** Extent along the line (y range for 'v', x range for 'h'). */
  from: number;
  to: number;
  kind: GuideKind;
}
export interface SnapResult { dx: number; dy: number; lines: GuideLine[] }

export interface SnapPage { width: number; height: number; margin?: number }

type Ref = { pos: number; kind: GuideKind; lo: number; hi: number };

/** Candidate lines along one axis from the targets + page. */
function refsFor(axis: 'x' | 'y', targets: Box[], page: SnapPage): Ref[] {
  const out: Ref[] = [];
  const L = axis === 'x' ? page.width : page.height;
  const span = axis === 'x' ? page.height : page.width;
  out.push({ pos: 0, kind: 'edge', lo: 0, hi: span }, { pos: L / 2, kind: 'center', lo: 0, hi: span }, { pos: L, kind: 'edge', lo: 0, hi: span });
  const m = page.margin ?? 0;
  if (m > 0 && m < L / 4) out.push({ pos: m, kind: 'margin', lo: 0, hi: span }, { pos: L - m, kind: 'margin', lo: 0, hi: span });
  for (const t of targets) {
    const a = axis === 'x' ? t.left : t.top; const s = axis === 'x' ? t.width : t.height;
    const lo = axis === 'x' ? t.top : t.left; const hi = lo + (axis === 'x' ? t.height : t.width);
    out.push({ pos: a, kind: 'item', lo, hi }, { pos: a + s / 2, kind: 'item', lo, hi }, { pos: a + s, kind: 'item', lo, hi });
  }
  return out;
}

/** Equal-gap snap between the nearest neighbours on the same row / column. */
function gapSnap(axis: 'x' | 'y', box: Box, targets: Box[]): { delta: number; a: Box; b: Box } | null {
  const pos = (r: Box) => (axis === 'x' ? r.left : r.top);
  const size = (r: Box) => (axis === 'x' ? r.width : r.height);
  const crossLo = (r: Box) => (axis === 'x' ? r.top : r.left);
  const crossSz = (r: Box) => (axis === 'x' ? r.height : r.width);
  const overlaps = (r: Box) => crossLo(r) < crossLo(box) + crossSz(box) && crossLo(box) < crossLo(r) + crossSz(r);
  let before: Box | null = null; let after: Box | null = null;
  for (const t of targets) {
    if (!overlaps(t)) continue;
    if (pos(t) + size(t) <= pos(box) + 1e-6) { if (!before || pos(t) + size(t) > pos(before) + size(before)) before = t; }
    else if (pos(t) >= pos(box) + size(box) - 1e-6) { if (!after || pos(t) < pos(after)) after = t; }
  }
  if (!before || !after) return null;
  const room = pos(after) - (pos(before) + size(before)) - size(box);
  if (room < 0) return null;
  const want = pos(before) + size(before) + room / 2;
  return { delta: want - pos(box), a: before, b: after };
}

/**
 * Snap a moving box. `snap: false` (modifier held / snapping off) never moves it
 * but still reports lines it is already exactly aligned with.
 */
export function computeSnap(box: Box, targets: Box[], page: SnapPage, threshold: number, snap = true): SnapResult {
  const limit = snap ? threshold : 0.01;
  const refs = { x: refsFor('x', targets, page), y: refsFor('y', targets, page) };
  const edgesOf = (axis: 'x' | 'y', b: Box) => {
    const a = axis === 'x' ? b.left : b.top; const s = axis === 'x' ? b.width : b.height;
    return [a, a + s / 2, a + s];
  };

  // 1) Closest candidate per axis within the limit: edges / centres, else an equal gap.
  const delta = { x: 0, y: 0 };
  for (const axis of ['x', 'y'] as const) {
    let bestAbs = Infinity;
    for (const r of refs[axis]) for (const m of edgesOf(axis, box)) {
      const d = r.pos - m;
      if (Math.abs(d) <= limit && Math.abs(d) < bestAbs) { bestAbs = Math.abs(d); delta[axis] = d; }
    }
    const gap = gapSnap(axis, box, targets);
    if (gap && Math.abs(gap.delta) <= limit && Math.abs(gap.delta) < bestAbs) delta[axis] = gap.delta;
    if (!snap) delta[axis] = 0;
  }

  // 2) Every line the (snapped) box is aligned with, merged per position.
  const nb: Box = { ...box, left: box.left + delta.x, top: box.top + delta.y };
  const eps = Math.max(0.01, threshold * 0.02);
  const lines: GuideLine[] = [];
  for (const axis of ['x', 'y'] as const) {
    const moved = edgesOf(axis, nb);
    const boxLo = axis === 'x' ? nb.top : nb.left;
    const boxHi = boxLo + (axis === 'x' ? nb.height : nb.width);
    const merged = new Map<string, GuideLine>();
    for (const r of refs[axis]) {
      if (!moved.some((m) => Math.abs(m - r.pos) <= eps)) continue;
      const onPage = r.kind !== 'item';
      const key = `${Math.round(r.pos * 10)}|${onPage ? 'p' : 'i'}`;
      const from = onPage ? r.lo : Math.min(r.lo, boxLo); const to = onPage ? r.hi : Math.max(r.hi, boxHi);
      const cur = merged.get(key);
      if (cur) { cur.from = Math.min(cur.from, from); cur.to = Math.max(cur.to, to); }
      else merged.set(key, { axis: axis === 'x' ? 'v' : 'h', pos: r.pos, from, to, kind: r.kind });
    }
    lines.push(...merged.values());
    // Equal-gap markers when the box sits exactly midway between its neighbours.
    const g = gapSnap(axis, nb, targets);
    if (g && Math.abs(g.delta) <= eps) {
      const midCross = (r: Box) => (axis === 'x'
        ? (Math.max(r.top, nb.top) + Math.min(r.top + r.height, nb.top + nb.height)) / 2
        : (Math.max(r.left, nb.left) + Math.min(r.left + r.width, nb.left + nb.width)) / 2);
      if (axis === 'x') {
        lines.push({ axis: 'h', pos: midCross(g.a), from: g.a.left + g.a.width, to: nb.left, kind: 'gap' });
        lines.push({ axis: 'h', pos: midCross(g.b), from: nb.left + nb.width, to: g.b.left, kind: 'gap' });
      } else {
        lines.push({ axis: 'v', pos: midCross(g.a), from: g.a.top + g.a.height, to: nb.top, kind: 'gap' });
        lines.push({ axis: 'v', pos: midCross(g.b), from: nb.top + nb.height, to: g.b.top, kind: 'gap' });
      }
    }
  }
  return { dx: delta.x, dy: delta.y, lines };
}
