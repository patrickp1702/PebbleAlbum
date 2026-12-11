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

export type GuideKind = 'item' | 'center' | 'edge' | 'margin' | 'gap' | 'size';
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
/** A short text tag drawn next to a guide (album px anchor), e.g. "Same height". */
export interface GuideLabel { x: number; y: number; text: string }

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

// ============================================================================
// Resize snapping (object:scaling / Textbox width)
// ============================================================================

export interface ResizeInput {
  /** Current (axis-aligned) box of the item being resized, album px. */
  box: Box;
  /** Which x / y edge is being dragged: +1 right / bottom, -1 left / top, 0 none. */
  moveX: -1 | 0 | 1;
  moveY: -1 | 0 | 1;
  /** Corner handle with locked aspect: one factor for both axes. */
  uniform: boolean;
  /** Smallest allowed width / height, album px. */
  minSize: number;
}
/**
 * kx / ky: factors for the box's width / height (1 = unchanged); the caller
 * re-scales around the fixed anchor (opposite edge / corner).
 */
export interface ResizeResult { kx: number; ky: number; lines: GuideLine[]; labels: GuideLabel[] }

type Axis = 'x' | 'y';
const lo = (b: Box, a: Axis) => (a === 'x' ? b.left : b.top);
const sz = (b: Box, a: Axis) => (a === 'x' ? b.width : b.height);
const hi = (b: Box, a: Axis) => lo(b, a) + sz(b, a);
const other = (a: Axis): Axis => (a === 'x' ? 'y' : 'x');
const crossOverlap = (a: Box, b: Box, axis: Axis) => lo(a, other(axis)) < hi(b, other(axis)) && lo(b, other(axis)) < hi(a, other(axis));

/** Nearest item on `dir` side of `box` (overlapping it on the cross axis). */
function neighbour(box: Box, targets: Box[], axis: Axis, dir: 1 | -1): Box | null {
  let best: Box | null = null;
  for (const t of targets) {
    if (!crossOverlap(t, box, axis)) continue;
    if (dir > 0 && lo(t, axis) >= hi(box, axis) - 1e-6) { if (!best || lo(t, axis) < lo(best, axis)) best = t; }
    if (dir < 0 && hi(t, axis) <= lo(box, axis) + 1e-6) { if (!best || hi(t, axis) > hi(best, axis)) best = t; }
  }
  return best;
}

/** Gaps between neighbouring items on a row (x) / column (y). */
function pageGaps(targets: Box[], axis: Axis): { gap: number; a: Box; b: Box }[] {
  const out: { gap: number; a: Box; b: Box }[] = [];
  for (const a of targets) {
    const b = neighbour(a, targets.filter((t) => t !== a), axis, 1);
    if (b) out.push({ gap: lo(b, axis) - hi(a, axis), a, b });
  }
  return out;
}

/** A gap marker between two boxes along `axis` (drawn midway on their shared cross range). */
function gapLine(a: Box, b: Box, axis: Axis): GuideLine {
  const c = other(axis);
  const mid = (Math.max(lo(a, c), lo(b, c)) + Math.min(hi(a, c), hi(b, c))) / 2;
  return { axis: axis === 'x' ? 'h' : 'v', pos: mid, from: hi(a, axis), to: lo(b, axis), kind: 'gap' };
}

type Cand = { axis: Axis; size: number; dist: number };

/**
 * Snap a RESIZE: the dragged edge(s) line up with other items / the page, the
 * size matches a neighbour's ("Same width / height"), or the gap to the next
 * item matches a gap already on the page. Corner handles with a locked aspect
 * take the single best candidate on either axis and scale uniformly; only the
 * guides that really hold after that are returned (no lying guides).
 */
export function computeResizeSnap(inp: ResizeInput, targets: Box[], page: SnapPage, threshold: number, snap = true): ResizeResult {
  const { box } = inp;
  const move: Record<Axis, number> = { x: inp.moveX, y: inp.moveY };
  const axes = (['x', 'y'] as const).filter((a) => move[a] !== 0);
  const edgeOf = (b: Box, a: Axis) => (move[a] > 0 ? hi(b, a) : lo(b, a));
  const anchorOf = (a: Axis) => (move[a] > 0 ? lo(box, a) : hi(box, a));
  const sizeFor = (a: Axis, edge: number) => (move[a] > 0 ? edge - anchorOf(a) : anchorOf(a) - edge);
  const refs = { x: refsFor('x', targets, page), y: refsFor('y', targets, page) };

  // 1) Candidates per moving axis.
  const cands: Cand[] = [];
  for (const a of axes) {
    const s = sz(box, a); const edge = edgeOf(box, a);
    const push = (size: number, dist: number) => { if (size >= inp.minSize && Number.isFinite(size)) cands.push({ axis: a, size, dist }); };
    for (const r of refs[a]) push(sizeFor(a, r.pos), Math.abs(r.pos - edge));                       // edges line up
    for (const t of targets) push(sz(t, a), Math.abs(sz(t, a) - s));                               // sizes match
    const n = neighbour(box, targets, a, move[a] > 0 ? 1 : -1);
    if (n) {                                                                                        // gaps stay even
      const gaps = pageGaps(targets, a).map((g) => g.gap);
      const back = neighbour(box, targets, a, move[a] > 0 ? -1 : 1);
      if (back) gaps.push(move[a] > 0 ? lo(box, a) - hi(back, a) : lo(back, a) - hi(box, a));
      for (const g of gaps) {
        if (g < 0) continue;
        const e = move[a] > 0 ? lo(n, a) - g : hi(n, a) + g;
        push(sizeFor(a, e), Math.abs(e - edge));
      }
    }
  }

  // 2) Pick: uniform → the single best candidate drives both axes; else per axis.
  const k: Record<Axis, number> = { x: 1, y: 1 };
  const limit = snap ? threshold : -1;
  const best = (list: Cand[]) => list.filter((c) => c.dist <= limit).sort((p, q) => p.dist - q.dist);
  if (inp.uniform && axes.length === 2) {
    // With a locked aspect a snap on one axis also moves the other edge by
    // |f − 1| × its size — on a wide, flat item a 6 px snap on the short side
    // would jump the long side by ~40 px. Score each candidate by the larger of
    // the two edge moves, so a snap never jumps either edge past the threshold.
    const scored = cands
      .map((c) => { const f = c.size / sz(box, c.axis); return { c, f, d: Math.max(c.dist, Math.abs(f - 1) * sz(box, other(c.axis))) }; })
      .filter((s) => s.d <= limit)
      .sort((p, q) => p.d - q.d);
    for (const { c, f } of scored) {
      if (sz(box, other(c.axis)) * f < inp.minSize) continue;
      k.x = f; k.y = f; break;
    }
  } else {
    for (const a of axes) {
      const c = best(cands.filter((q) => q.axis === a))[0];
      if (c) k[a] = c.size / sz(box, a);
    }
  }

  // 3) Guides that hold for the resulting box (moving edges only).
  const nb: Box = { ...box, width: box.width * k.x, height: box.height * k.y };
  if (move.x < 0) nb.left = box.left + box.width - nb.width;
  if (move.y < 0) nb.top = box.top + box.height - nb.height;
  const eps = Math.max(0.01, threshold * 0.02);
  const lines: GuideLine[] = []; const labels: GuideLabel[] = [];
  if (!snap) return { kx: k.x, ky: k.y, lines, labels };
  for (const a of axes) {
    const edge = edgeOf(nb, a);
    const c = other(a);
    const merged = new Map<string, GuideLine>();
    for (const r of refs[a]) {
      if (Math.abs(r.pos - edge) > eps) continue;
      const onPage = r.kind !== 'item';
      const key = `${Math.round(r.pos * 10)}|${onPage ? 'p' : 'i'}`;
      const from = onPage ? r.lo : Math.min(r.lo, lo(nb, c)); const to = onPage ? r.hi : Math.max(r.hi, hi(nb, c));
      const cur = merged.get(key);
      if (cur) { cur.from = Math.min(cur.from, from); cur.to = Math.max(cur.to, to); }
      else merged.set(key, { axis: a === 'x' ? 'v' : 'h', pos: r.pos, from, to, kind: r.kind });
    }
    lines.push(...merged.values());
    // Same size: a dimension marker beside the resized item and the first match.
    const twin = targets.find((t) => Math.abs(sz(t, a) - sz(nb, a)) <= eps);
    if (twin) {
      const off = threshold * 1.5;
      for (const b of [nb, twin]) lines.push({ axis: a === 'x' ? 'h' : 'v', pos: hi(b, c) + off, from: lo(b, a), to: hi(b, a), kind: 'size' });
      labels.push(a === 'x'
        ? { x: nb.left + nb.width / 2, y: nb.top + nb.height + off, text: 'Same width' }
        : { x: nb.left + nb.width + off, y: nb.top + nb.height / 2, text: 'Same height' });
    }
    // Even gaps: the new gap to the next item equals one already on the page.
    const n = neighbour(nb, targets, a, move[a] > 0 ? 1 : -1);
    if (n) {
      const g = move[a] > 0 ? lo(n, a) - hi(nb, a) : lo(nb, a) - hi(n, a);
      const back = neighbour(nb, targets, a, move[a] > 0 ? -1 : 1);
      const pairs = pageGaps(targets, a).map((p) => ({ gap: p.gap, line: gapLine(p.a, p.b, a) }));
      if (back) pairs.push(move[a] > 0 ? { gap: lo(nb, a) - hi(back, a), line: gapLine(back, nb, a) } : { gap: lo(back, a) - hi(nb, a), line: gapLine(nb, back, a) });
      const match = g >= 0 ? pairs.find((p) => Math.abs(p.gap - g) <= eps) : undefined;
      if (match) lines.push(move[a] > 0 ? gapLine(nb, n, a) : gapLine(n, nb, a), match.line);
    }
  }
  return { kx: k.x, ky: k.y, lines, labels };
}
