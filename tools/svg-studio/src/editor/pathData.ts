/**
 * pathData.ts — path geometry for the editor (no DOM, no store).
 * -----------------------------------------------------------------------------
 * A robust `d` parser that normalises everything to absolute cubic geometry:
 * every sub-path is a list of anchor NODES, each with an incoming (`ix,iy`) and
 * outgoing (`ox,oy`) handle in absolute coordinates. A straight segment a→b has
 * a.out == a and b.in == b. Quadratics, smooth curves and elliptical arcs are
 * converted to cubics; H/V/L become lines. `serialize()` writes M/L/C/Z back.
 *
 * Also: shape → path conversion (rect, circle, ellipse, line, polyline,
 * polygon), cubic helpers (point at t, split, nearest point) used by the node
 * tool, scissors and booleans.
 */

export interface PNode { x: number; y: number; ix: number; iy: number; ox: number; oy: number; smooth?: boolean }
export interface SubPath { nodes: PNode[]; closed: boolean }
export type PathModel = SubPath[];
export interface Pt { x: number; y: number }

const EPS = 1e-6;

export function node(x: number, y: number): PNode { return { x, y, ix: x, iy: y, ox: x, oy: y }; }

// ── Parsing ──────────────────────────────────────────────────────────────────

const NUM_RE = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;

function tokenize(d: string): (string | number)[] {
  const out: (string | number)[] = [];
  let i = 0;
  let lastCmd = '';
  let argIndex = 0;
  while (i < d.length) {
    const ch = d[i];
    if (/\s|,/.test(ch)) { i++; continue; }
    if (/[MmZzLlHhVvCcSsQqTtAa]/.test(ch)) { out.push(ch); lastCmd = ch; argIndex = 0; i++; continue; }
    // arc flags may be written without separators ("a10 10 0 015 5")
    if ((lastCmd === 'a' || lastCmd === 'A') && (argIndex % 7 === 3 || argIndex % 7 === 4) && (ch === '0' || ch === '1')) {
      out.push(ch === '1' ? 1 : 0); argIndex++; i++; continue;
    }
    NUM_RE.lastIndex = i;
    const m = NUM_RE.exec(d);
    if (!m) { i++; continue; } // skip junk
    out.push(parseFloat(m[0]));
    argIndex++;
    i = NUM_RE.lastIndex;
  }
  return out;
}

const ARGC: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

/** Parse SVG path data into the absolute cubic node model. */
export function parsePath(d: string | null | undefined): PathModel {
  const toks = tokenize(d || '');
  const model: PathModel = [];
  let sp: SubPath | null = null;
  let cx = 0, cy = 0;       // current point
  let sx = 0, sy = 0;       // sub-path start
  let lastC2: Pt | null = null; // last cubic control 2 (for S)
  let lastQ: Pt | null = null;  // last quadratic control (for T)
  let i = 0;
  let cmd = '';

  const ensureSub = () => {
    if (!sp) { sp = { nodes: [node(cx, cy)], closed: false }; model.push(sp); }
    return sp;
  };
  const lineTo = (x: number, y: number) => {
    const s = ensureSub();
    s.nodes.push(node(x, y));
    cx = x; cy = y;
  };
  const cubicTo = (x1: number, y1: number, x2: number, y2: number, x: number, y: number) => {
    const s = ensureSub();
    const last = s.nodes[s.nodes.length - 1];
    last.ox = x1; last.oy = y1;
    s.nodes.push({ x, y, ix: x2, iy: y2, ox: x, oy: y });
    cx = x; cy = y;
  };

  while (i < toks.length) {
    const t = toks[i];
    if (typeof t === 'string') { cmd = t; i++; if (cmd === 'Z' || cmd === 'z') { closeSub(); continue; } }
    else if (!cmd) { i++; continue; }
    const up = cmd.toUpperCase();
    const rel = cmd !== up;
    const n = ARGC[up];
    if (n === undefined) { i++; continue; }
    if (n === 0) { i++; continue; } // stray numbers after Z
    const args: number[] = [];
    for (let k = 0; k < n; k++) {
      const v = toks[i + k];
      if (typeof v !== 'number') { args.length = 0; break; }
      args.push(v);
    }
    if (args.length !== n) { // malformed: skip to next command
      while (i < toks.length && typeof toks[i] === 'number') i++;
      continue;
    }
    i += n;
    const ox = rel ? cx : 0, oy = rel ? cy : 0;
    switch (up) {
      case 'M': {
        const x = args[0] + ox, y = args[1] + oy;
        sp = { nodes: [node(x, y)], closed: false }; model.push(sp);
        cx = sx = x; cy = sy = y;
        cmd = rel ? 'l' : 'L'; // implicit lineto for further pairs
        lastC2 = lastQ = null;
        break;
      }
      case 'L': lineTo(args[0] + ox, args[1] + oy); lastC2 = lastQ = null; break;
      case 'H': lineTo(args[0] + (rel ? cx : 0), cy); lastC2 = lastQ = null; break;
      case 'V': lineTo(cx, args[0] + (rel ? cy : 0)); lastC2 = lastQ = null; break;
      case 'C': {
        const [x1, y1, x2, y2, x, y] = [args[0] + ox, args[1] + oy, args[2] + ox, args[3] + oy, args[4] + ox, args[5] + oy];
        cubicTo(x1, y1, x2, y2, x, y); lastC2 = { x: x2, y: y2 }; lastQ = null; break;
      }
      case 'S': {
        const x1 = lastC2 ? 2 * cx - lastC2.x : cx, y1 = lastC2 ? 2 * cy - lastC2.y : cy;
        const [x2, y2, x, y] = [args[0] + ox, args[1] + oy, args[2] + ox, args[3] + oy];
        cubicTo(x1, y1, x2, y2, x, y); lastC2 = { x: x2, y: y2 }; lastQ = null; break;
      }
      case 'Q': {
        const [qx, qy, x, y] = [args[0] + ox, args[1] + oy, args[2] + ox, args[3] + oy];
        quadTo(qx, qy, x, y); lastQ = { x: qx, y: qy }; lastC2 = null; break;
      }
      case 'T': {
        const q0: Pt | null = lastQ; const qx: number = q0 ? 2 * cx - q0.x : cx, qy: number = q0 ? 2 * cy - q0.y : cy;
        const x = args[0] + ox, y = args[1] + oy;
        quadTo(qx, qy, x, y); lastQ = { x: qx, y: qy }; lastC2 = null; break;
      }
      case 'A': {
        const x = args[5] + ox, y = args[6] + oy;
        arcTo(args[0], args[1], args[2], !!args[3], !!args[4], x, y);
        lastC2 = lastQ = null; break;
      }
    }
  }
  return model.filter((s) => s.nodes.length > 0);

  function quadTo(qx: number, qy: number, x: number, y: number) {
    cubicTo(cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy), x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), x, y);
  }
  function arcTo(rx: number, ry: number, rot: number, large: boolean, sweep: boolean, x: number, y: number) {
    for (const c of arcToCubics(cx, cy, rx, ry, rot, large, sweep, x, y)) cubicTo(c[0], c[1], c[2], c[3], c[4], c[5]);
  }
  function closeSub() {
    const s = sp as SubPath | null;
    if (s) {
      s.closed = true;
      const first = s.nodes[0];
      const last = s.nodes[s.nodes.length - 1];
      if (s.nodes.length > 1 && Math.abs(first.x - last.x) < EPS && Math.abs(first.y - last.y) < EPS) {
        first.ix = last.ix; first.iy = last.iy;
        s.nodes.pop();
      }
    }
    cx = sx; cy = sy;
    sp = null; lastC2 = lastQ = null;
    // A command after Z without M starts a new sub-path at the start point.
  }
}

/** Endpoint-parameterised elliptical arc → cubic segments [x1,y1,x2,y2,x,y][]. */
export function arcToCubics(x0: number, y0: number, rx: number, ry: number, angleDeg: number, large: boolean, sweep: boolean, x: number, y: number): number[][] {
  if (Math.abs(x0 - x) < EPS && Math.abs(y0 - y) < EPS) return [];
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (rx < EPS || ry < EPS) return [[x0, y0, x, y, x, y]];
  const phi = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x0 - x) / 2, dy = (y0 - y) / 2;
  const x1p = cos * dx + sin * dy;
  const y1p = -sin * dx + cos * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) { const s = Math.sqrt(lambda); rx *= s; ry *= s; }
  const rx2 = rx * rx, ry2 = ry * ry;
  let num = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
  if (num < 0) num = 0;
  let coef = Math.sqrt(num / (rx2 * y1p * y1p + ry2 * x1p * x1p));
  if (large === sweep) coef = -coef;
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;
  const ccx = cos * cxp - sin * cyp + (x0 + x) / 2;
  const ccy = sin * cxp + cos * cyp + (y0 + y) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const theta1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dtheta = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dtheta > 0) dtheta -= 2 * Math.PI;
  else if (sweep && dtheta < 0) dtheta += 2 * Math.PI;
  const segs = Math.max(1, Math.ceil(Math.abs(dtheta) / (Math.PI / 2) - 1e-9));
  const delta = dtheta / segs;
  const k = (4 / 3) * Math.tan(delta / 4);
  const out: number[][] = [];
  let t = theta1;
  const pt = (a: number) => {
    const ex = rx * Math.cos(a), ey = ry * Math.sin(a);
    return { x: cos * ex - sin * ey + ccx, y: sin * ex + cos * ey + ccy };
  };
  const dpt = (a: number) => {
    const ex = -rx * Math.sin(a), ey = ry * Math.cos(a);
    return { x: cos * ex - sin * ey, y: sin * ex + cos * ey };
  };
  for (let s = 0; s < segs; s++) {
    const a1 = t, a2 = t + delta;
    const p1 = pt(a1), p2 = pt(a2), d1 = dpt(a1), d2 = dpt(a2);
    const end = s === segs - 1 ? { x, y } : p2;
    out.push([p1.x + k * d1.x, p1.y + k * d1.y, p2.x - k * d2.x, p2.y - k * d2.y, end.x, end.y]);
    t = a2;
  }
  return out;
}

// ── Serialising ──────────────────────────────────────────────────────────────

export function fmt(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return String(Object.is(r, -0) ? 0 : r);
}

function isLine(a: PNode, b: PNode): boolean {
  return Math.abs(a.ox - a.x) < EPS && Math.abs(a.oy - a.y) < EPS && Math.abs(b.ix - b.x) < EPS && Math.abs(b.iy - b.y) < EPS;
}

export function serializePath(model: PathModel): string {
  const parts: string[] = [];
  for (const sp of model) {
    if (!sp.nodes.length) continue;
    const n = sp.nodes;
    parts.push(`M${fmt(n[0].x)} ${fmt(n[0].y)}`);
    const segCount = sp.closed ? n.length : n.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = n[i], b = n[(i + 1) % n.length];
      const closing = sp.closed && i === n.length - 1;
      if (isLine(a, b)) { if (!closing) parts.push(`L${fmt(b.x)} ${fmt(b.y)}`); }
      else parts.push(`C${fmt(a.ox)} ${fmt(a.oy)} ${fmt(b.ix)} ${fmt(b.iy)} ${fmt(b.x)} ${fmt(b.y)}`);
    }
    if (sp.closed) parts.push('Z');
  }
  return parts.join('');
}

export function cloneModel(m: PathModel): PathModel {
  return m.map((s) => ({ closed: s.closed, nodes: s.nodes.map((n) => ({ ...n })) }));
}

export function transformModel(m: PathModel, mx: { a: number; b: number; c: number; d: number; e: number; f: number }): PathModel {
  const tp = (x: number, y: number) => ({ x: mx.a * x + mx.c * y + mx.e, y: mx.b * x + mx.d * y + mx.f });
  return m.map((s) => ({
    closed: s.closed,
    nodes: s.nodes.map((n) => {
      const p = tp(n.x, n.y), i = tp(n.ix, n.iy), o = tp(n.ox, n.oy);
      return { x: p.x, y: p.y, ix: i.x, iy: i.y, ox: o.x, oy: o.y, smooth: n.smooth };
    }),
  }));
}

/** Mark nodes whose handles are collinear & opposite as smooth. */
export function detectSmooth(m: PathModel): PathModel {
  for (const s of m) {
    s.nodes.forEach((n, i) => {
      const hasIn = (s.closed || i > 0) && (Math.abs(n.ix - n.x) > EPS || Math.abs(n.iy - n.y) > EPS);
      const hasOut = (s.closed || i < s.nodes.length - 1) && (Math.abs(n.ox - n.x) > EPS || Math.abs(n.oy - n.y) > EPS);
      if (!hasIn || !hasOut) { n.smooth = false; return; }
      const a1 = Math.atan2(n.y - n.iy, n.x - n.ix), a2 = Math.atan2(n.oy - n.y, n.ox - n.x);
      let d = Math.abs(a1 - a2); if (d > Math.PI) d = 2 * Math.PI - d;
      n.smooth = d < 0.05;
    });
  }
  return m;
}

// ── Shapes → path model ──────────────────────────────────────────────────────

const KAPPA = 0.5522847498;
/** The bits of an Element the shape readers use (keeps this file DOM-free for the main process). */
export interface ElLike { localName: string; getAttribute(name: string): string | null; hasAttribute(name: string): boolean }

function num(el: ElLike, name: string, def = 0): number {
  const v = el.getAttribute(name);
  if (v === null || v === '') return def;
  const f = parseFloat(v);
  return Number.isFinite(f) ? f : def;
}

export function ellipseModel(cx: number, cy: number, rx: number, ry: number): PathModel {
  const kx = rx * KAPPA, ky = ry * KAPPA;
  const nodes: PNode[] = [
    { x: cx + rx, y: cy, ix: cx + rx, iy: cy - ky, ox: cx + rx, oy: cy + ky, smooth: true },
    { x: cx, y: cy + ry, ix: cx + kx, iy: cy + ry, ox: cx - kx, oy: cy + ry, smooth: true },
    { x: cx - rx, y: cy, ix: cx - rx, iy: cy + ky, ox: cx - rx, oy: cy - ky, smooth: true },
    { x: cx, y: cy - ry, ix: cx - kx, iy: cy - ry, ox: cx + kx, oy: cy - ry, smooth: true },
  ];
  return [{ nodes, closed: true }];
}

export function rectModel(x: number, y: number, w: number, h: number, rx = 0, ry = 0): PathModel {
  rx = Math.min(Math.abs(rx), w / 2); ry = Math.min(Math.abs(ry), h / 2);
  if (rx < EPS || ry < EPS) {
    return [{ closed: true, nodes: [node(x, y), node(x + w, y), node(x + w, y + h), node(x, y + h)] }];
  }
  const kx = rx * KAPPA, ky = ry * KAPPA;
  const n = (px: number, py: number, ix: number, iy: number, ox: number, oy: number): PNode => ({ x: px, y: py, ix, iy, ox, oy });
  return [{
    closed: true,
    nodes: [
      n(x + rx, y, x + rx - kx, y, x + rx, y),
      n(x + w - rx, y, x + w - rx, y, x + w - rx + kx, y),
      n(x + w, y + ry, x + w, y + ry - ky, x + w, y + ry),
      n(x + w, y + h - ry, x + w, y + h - ry, x + w, y + h - ry + ky),
      n(x + w - rx, y + h, x + w - rx + kx, y + h, x + w - rx, y + h),
      n(x + rx, y + h, x + rx, y + h, x + rx - kx, y + h),
      n(x, y + h - ry, x, y + h - ry + ky, x, y + h - ry),
      n(x, y + ry, x, y + ry, x, y + ry - ky),
    ],
  }];
}

export function pointsAttr(s: string | null): Pt[] {
  const nums = (s || '').trim().split(/[\s,]+/).map(parseFloat).filter((v) => Number.isFinite(v));
  const out: Pt[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push({ x: nums[i], y: nums[i + 1] });
  return out;
}

/** Path model of a basic shape or path in its OWN user space (no transform), or null. */
export function shapeModel(el: ElLike): PathModel | null {
  switch (el.localName) {
    case 'path': return detectSmooth(parsePath(el.getAttribute('d')));
    case 'rect': {
      const w = num(el, 'width'), h = num(el, 'height');
      if (w <= 0 || h <= 0) return null;
      let rx = el.hasAttribute('rx') ? num(el, 'rx') : NaN, ry = el.hasAttribute('ry') ? num(el, 'ry') : NaN;
      if (Number.isNaN(rx)) rx = Number.isNaN(ry) ? 0 : ry;
      if (Number.isNaN(ry)) ry = rx;
      return rectModel(num(el, 'x'), num(el, 'y'), w, h, rx, ry);
    }
    case 'circle': { const r = num(el, 'r'); return r > 0 ? ellipseModel(num(el, 'cx'), num(el, 'cy'), r, r) : null; }
    case 'ellipse': {
      const rx = num(el, 'rx'), ry = num(el, 'ry');
      return rx > 0 && ry > 0 ? ellipseModel(num(el, 'cx'), num(el, 'cy'), rx, ry) : null;
    }
    case 'line': return [{ closed: false, nodes: [node(num(el, 'x1'), num(el, 'y1')), node(num(el, 'x2'), num(el, 'y2'))] }];
    case 'polyline':
    case 'polygon': {
      const pts = pointsAttr(el.getAttribute('points'));
      if (pts.length < 2) return null;
      return [{ closed: el.localName === 'polygon', nodes: pts.map((p) => node(p.x, p.y)) }];
    }
    default: return null;
  }
}

export const SHAPE_TAGS = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
export const GEOMETRY_ATTRS = ['x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r', 'x1', 'y1', 'x2', 'y2', 'points', 'd', 'pathLength'];

// ── Cubic helpers ────────────────────────────────────────────────────────────

export type Cubic = [Pt, Pt, Pt, Pt];

export function segment(sp: SubPath, i: number): Cubic {
  const a = sp.nodes[i], b = sp.nodes[(i + 1) % sp.nodes.length];
  return [{ x: a.x, y: a.y }, { x: a.ox, y: a.oy }, { x: b.ix, y: b.iy }, { x: b.x, y: b.y }];
}
export function segmentCount(sp: SubPath): number { return sp.closed ? sp.nodes.length : sp.nodes.length - 1; }

export function cubicAt(c: Cubic, t: number): Pt {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, cc = 3 * u * t * t, d = t * t * t;
  return { x: a * c[0].x + b * c[1].x + cc * c[2].x + d * c[3].x, y: a * c[0].y + b * c[1].y + cc * c[2].y + d * c[3].y };
}

/** de Casteljau split → [left, right]. */
export function splitCubic(c: Cubic, t: number): [Cubic, Cubic] {
  const l = (p: Pt, q: Pt) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  const p01 = l(c[0], c[1]), p12 = l(c[1], c[2]), p23 = l(c[2], c[3]);
  const p012 = l(p01, p12), p123 = l(p12, p23);
  const m = l(p012, p123);
  return [[c[0], p01, p012, m], [m, p123, p23, c[3]]];
}

/** Nearest point on a cubic to p: { t, d (distance), pt }. */
export function nearestOnCubic(c: Cubic, p: Pt): { t: number; d: number; pt: Pt } {
  let best = { t: 0, d: Infinity, pt: c[0] };
  const N = 40;
  for (let i = 0; i <= N; i++) {
    const t = i / N; const q = cubicAt(c, t); const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < best.d) best = { t, d, pt: q };
  }
  let step = 1 / N;
  for (let k = 0; k < 12; k++) {
    step /= 2;
    for (const t of [best.t - step, best.t + step]) {
      if (t < 0 || t > 1) continue;
      const q = cubicAt(c, t); const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d < best.d) best = { t, d, pt: q };
    }
  }
  return best;
}

/** Nearest segment on the whole model: { s (sub-path), i (segment), t, d, pt } or null. */
export function nearestOnModel(m: PathModel, p: Pt): { s: number; i: number; t: number; d: number; pt: Pt } | null {
  let best: { s: number; i: number; t: number; d: number; pt: Pt } | null = null;
  m.forEach((sp, s) => {
    for (let i = 0; i < segmentCount(sp); i++) {
      const r = nearestOnCubic(segment(sp, i), p);
      if (!best || r.d < best.d) best = { s, i, ...r };
    }
  });
  return best;
}

/** Insert a node into segment i of sub-path sp at t (in place). Returns the new node index. */
export function insertNode(sp: SubPath, i: number, t: number): number {
  const a = sp.nodes[i], bi = (i + 1) % sp.nodes.length, b = sp.nodes[bi];
  const line = isLine(a, b);
  const [L, R] = splitCubic(segment(sp, i), t);
  const nn: PNode = { x: L[3].x, y: L[3].y, ix: L[2].x, iy: L[2].y, ox: R[1].x, oy: R[1].y, smooth: !line };
  if (line) { nn.ix = nn.ox = nn.x; nn.iy = nn.oy = nn.y; }
  else { a.ox = L[1].x; a.oy = L[1].y; b.ix = R[2].x; b.iy = R[2].y; }
  sp.nodes.splice(i + 1, 0, nn);
  return i + 1;
}

/**
 * Cut the model at (s, i, t). A closed sub-path opens at that point; an open one
 * splits in two. Returns [before, after] models (after may be empty for a closed cut).
 */
export function cutModel(m: PathModel, s: number, i: number, t: number): [PathModel, PathModel] {
  const model = cloneModel(m);
  const sp = model[s];
  const k = insertNode(sp, i, Math.min(Math.max(t, 1e-4), 1 - 1e-4));
  const cut = sp.nodes[k];
  if (sp.closed) {
    // rotate so the cut node is first, duplicate it at the end, open.
    const rot = [...sp.nodes.slice(k), ...sp.nodes.slice(0, k)];
    const start = { ...cut, ix: cut.x, iy: cut.y, smooth: false };
    const end = { ...cut, ox: cut.x, oy: cut.y, smooth: false };
    const opened: SubPath = { closed: false, nodes: [start, ...rot.slice(1), end] };
    model[s] = opened;
    return [model, []];
  }
  const first: SubPath = { closed: false, nodes: [...sp.nodes.slice(0, k), { ...cut, ox: cut.x, oy: cut.y, smooth: false }] };
  const second: SubPath = { closed: false, nodes: [{ ...cut, ix: cut.x, iy: cut.y, smooth: false }, ...sp.nodes.slice(k + 1)] };
  return [[...model.slice(0, s), first], [second, ...model.slice(s + 1)]];
}
