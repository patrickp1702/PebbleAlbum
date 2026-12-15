/**
 * shapeSplit.ts — split one compound path into separate SHAPES (no DOM).
 * -----------------------------------------------------------------------------
 * A traced path is usually one `d` with many sub-paths: outlines plus the holes
 * cut into them (fill-rule evenodd). A "shape" is one outer contour together
 * with the holes directly inside it, so each shape can become its own <path>
 * and still fill exactly as before.
 *
 * Nesting is found by containment: the depth of a contour is the number of
 * other contours around it. Even depth = an outline, odd depth = a hole that
 * belongs to the smallest outline around it. Used by the vectoriser (one
 * <path> per shape) and by the editor (Break apart / Separate shapes).
 */
import { parsePath, serializePath, segment, segmentCount, cubicAt, type PathModel, type Pt } from '../src/editor/pathData';

interface Ring { poly: Pt[]; area: number; minX: number; minY: number; maxX: number; maxY: number }

function ringOf(model: PathModel, s: number): Ring {
  const sp = model[s];
  const poly: Pt[] = [];
  const n = segmentCount(sp);
  for (let i = 0; i < n; i++) {
    const c = segment(sp, i);
    // the anchor + 5 points offset from round fractions, so sample points rarely land exactly on another outline
    poly.push(cubicAt(c, 0));
    for (let k = 1; k < 6; k++) poly.push(cubicAt(c, (k + 0.137) / 6.3));
  }
  if (!n && sp.nodes[0]) poly.push({ x: sp.nodes[0].x, y: sp.nodes[0].y });
  let area = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    area += a.x * b.y - b.x * a.y;
    minX = Math.min(minX, a.x); minY = Math.min(minY, a.y); maxX = Math.max(maxX, a.x); maxY = Math.max(maxY, a.y);
  }
  return { poly, area: Math.abs(area) / 2, minX, minY, maxX, maxY };
}

function inside(p: Pt, r: Ring): boolean {
  if (p.x < r.minX || p.x > r.maxX || p.y < r.minY || p.y > r.maxY) return false;
  let c = false;
  const poly = r.poly;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

/** Does ring a lie inside ring b? Majority vote of a few of a's points (robust to touching edges). */
function ringInside(a: Ring, b: Ring): boolean {
  if (a === b || b.area <= a.area) return false;
  if (a.minX < b.minX - 1e-6 || a.maxX > b.maxX + 1e-6 || a.minY < b.minY - 1e-6 || a.maxY > b.maxY + 1e-6) return false;
  const step = Math.max(1, Math.floor(a.poly.length / 5));
  let yes = 0, total = 0;
  for (let i = 0; i < a.poly.length; i += step) { total++; if (inside(a.poly[i], b)) yes++; }
  return yes * 2 > total;
}

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  // strict: shapes that only touch (traced pixels meeting at a corner) stay separate
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
}

/** Do the outlines of two rings cross (overlapping shapes, not nested)? */
function ringsCross(a: Ring, b: Ring): boolean {
  if (a.maxX < b.minX || b.maxX < a.minX || a.maxY < b.minY || b.maxY < a.minY) return false;
  const A = a.poly, B = b.poly;
  for (let i = 0; i < A.length; i++) {
    const p = A[i], q = A[(i + 1) % A.length];
    if (Math.max(p.x, q.x) < b.minX || Math.min(p.x, q.x) > b.maxX || Math.max(p.y, q.y) < b.minY || Math.min(p.y, q.y) > b.maxY) continue;
    for (let j = 0; j < B.length; j++) if (segmentsCross(p, q, B[j], B[(j + 1) % B.length])) return true;
  }
  return false;
}

/**
 * Group the sub-paths of a model into shapes. Returns lists of sub-path indexes,
 * each list = one outline followed by its holes, in document order of the outlines.
 * `filled`: the path is painted, so open sub-paths count as closed (SVG closes them
 * for the fill); unfilled open sub-paths (strokes) are shapes of their own.
 * Outlines that cross each other stay in one shape, so splitting never changes
 * how overlapping areas are painted.
 */
export function shapeGroups(model: PathModel, filled = true): number[][] {
  const n = model.length;
  if (n <= 1) return n ? [[0]] : [];
  const rings = model.map((_, s) => ringOf(model, s));
  const area = (s: number) => (model[s].closed || (filled && model[s].nodes.length > 2));
  const parents: number[][] = rings.map(() => []);
  for (let i = 0; i < n; i++) {
    if (!area(i)) continue;
    for (let j = 0; j < n; j++) if (j !== i && area(j) && ringInside(rings[i], rings[j])) parents[i].push(j);
  }
  const depth = parents.map((p) => p.length);
  const owner = new Array<number>(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (!area(i) || depth[i] % 2 === 0) continue;
    // the smallest enclosing outline one level up
    let best = -1;
    for (const j of parents[i]) if (depth[j] === depth[i] - 1 && (best < 0 || rings[j].area < rings[best].area)) best = j;
    owner[i] = best;
  }
  // union-find over outlines: crossing outlines belong together
  const root = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])));
  const outlines = [...Array(n).keys()].filter((i) => owner[i] < 0 && area(i));
  for (let a = 0; a < outlines.length; a++) {
    for (let b = a + 1; b < outlines.length; b++) {
      const i = outlines[a], j = outlines[b];
      if (find(i) !== find(j) && ringsCross(rings[i], rings[j])) root[find(j)] = find(i);
    }
  }
  const groups: number[][] = [];
  const index = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    if (owner[i] >= 0) continue;
    const r = find(i);
    const g = index.get(r);
    if (g) { g.push(i); continue; }
    const ng = [i];
    groups.push(ng);
    index.set(r, ng);
  }
  for (let i = 0; i < n; i++) if (owner[i] >= 0) (index.get(find(owner[i])) ?? groups[groups.push([i]) - 1]).push(i);
  return groups;
}

/** Split path data into one `d` per shape (outline + its holes). */
export function splitShapes(d: string): string[] {
  const model = parsePath(d);
  if (model.length <= 1) return model.length ? [serializePath(model)] : [];
  return shapeGroups(model).map((g) => serializePath(g.map((s) => model[s])));
}

/**
 * The shape (outline + holes, as sub-path indexes) whose filled area contains p,
 * innermost first; null when p is outside every shape. Same coordinate space as the model.
 */
export function shapeAt(model: PathModel, p: Pt): number[] | null {
  let best: number[] | null = null;
  let bestArea = Infinity;
  for (const g of shapeGroups(model)) {
    const rings = g.filter((s) => model[s].nodes.length > 2).map((s) => ringOf(model, s));
    // inside the shape = inside an odd number of its contours (outline, not a hole)
    const hits = rings.filter((r) => inside(p, r));
    if (hits.length % 2 === 0) continue;
    const a = Math.min(...hits.map((r) => r.area));
    if (a < bestArea) { best = g; bestArea = a; }
  }
  return best;
}

/** The shape that sub-path s belongs to (its outline + that outline's holes). */
export function shapeOf(model: PathModel, s: number): number[] {
  return shapeGroups(model).find((g) => g.includes(s)) ?? [s];
}

/** Even-odd point-in-polygon test (exported for lasso selection). */
export function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}
