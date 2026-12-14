/* eslint-disable no-console */
/**
 * render-fidelity.mjs
 * =============================================================================
 * Pure (sharp-free) geometry/SVG builders that let the MCP server's render_page
 * / render_album previews match the desktop app: shape masks, decorative border
 * frames, procedural page patterns (canvas_draw renderers ported to SVG), SVG
 * overlay placement, and text (plates / strokes / shadows / curve).
 *
 * ⚠ This module sets FONTCONFIG_FILE as a SIDE EFFECT and MUST be imported
 * BEFORE `sharp` (librsvg reads the fontconfig env when sharp's native module
 * first initialises). The server imports it first; ES-module evaluation order
 * guarantees it runs before the later `import sharp`.
 *
 * Everything that exists in the app's TypeScript (border frames, mask ids) is
 * read from the app's source at runtime when possible, with a bundled JS port
 * as the fallback — so frames the app gains later show up here automatically.
 */
import fss from 'node:fs';
import path from 'node:path';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = process.env.PEBBLE_APP_ROOT || path.join(HERE, '..');
const ASSETS = process.env.PEBBLE_ASSETS_DIR || path.join(APP_ROOT, 'assets');

// ---- Fonts: point fontconfig at the bundled TTFs when present ---------------
export const FONT_CONF = path.join(ASSETS, 'fonts', 'fonts.conf');
export let FONTS_BUNDLED = false;
try {
  if (!process.env.FONTCONFIG_FILE && fss.existsSync(FONT_CONF)) {
    process.env.FONTCONFIG_FILE = FONT_CONF;
    FONTS_BUNDLED = true;
  } else if (process.env.FONTCONFIG_FILE) FONTS_BUNDLED = true;
} catch { /* fall back to system fonts silently */ }

const f = (n) => Math.round(n * 100) / 100;
export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ============================================================================
// Shape masks — port of src/engine/maskShapes.ts
// ============================================================================
function polygonPath(pts) { return `M${pts.map((p) => `${f(p.x)},${f(p.y)}`).join('L')}Z`; }
function starPoints(w, h, spikes = 5, innerRatio = 0.45) {
  const cx = w / 2; const cy = h / 2; const R = Math.min(w, h) / 2; const r = R * innerRatio; const pts = [];
  for (let i = 0; i < spikes * 2; i += 1) { const rad = i % 2 === 0 ? R : r; const a = (Math.PI / spikes) * i - Math.PI / 2; pts.push({ x: cx + rad * Math.cos(a), y: cy + rad * Math.sin(a) }); }
  return pts;
}
function hexPoints(w, h) {
  const cx = w / 2; const cy = h / 2; const pts = [];
  for (let i = 0; i < 6; i += 1) { const a = (Math.PI / 3) * i - Math.PI / 2; pts.push({ x: cx + (w / 2) * Math.cos(a) * 0.98, y: cy + (h / 2) * Math.sin(a) * 0.98 }); }
  return pts;
}
function scallopPath(w, h, bumps = 12) {
  const cx = w / 2; const cy = h / 2; const rx = (w / 2) * 0.92; const ry = (h / 2) * 0.92; let d = '';
  for (let i = 0; i < bumps; i += 1) {
    const a0 = (2 * Math.PI * i) / bumps - Math.PI / 2; const a1 = (2 * Math.PI * (i + 1)) / bumps - Math.PI / 2; const am = (a0 + a1) / 2;
    const x0 = cx + rx * Math.cos(a0); const y0 = cy + ry * Math.sin(a0);
    const x1 = cx + rx * Math.cos(a1); const y1 = cy + ry * Math.sin(a1);
    const xm = cx + rx * 1.13 * Math.cos(am); const ym = cy + ry * 1.13 * Math.sin(am);
    d += i === 0 ? `M${f(x0)},${f(y0)}` : '';
    d += `Q${f(xm)},${f(ym)} ${f(x1)},${f(y1)}`;
  }
  return `${d}Z`;
}
/** Slant of the skewable masks (fraction of the box width) — as maskShapes.ts clampMaskSkew. */
export function clampMaskSkew(v) {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0.2;
  return Math.max(0.05, Math.min(0.45, n));
}
export const SKEWABLE_MASKS = ['slant_left', 'slant_right', 'parallelogram_left', 'parallelogram_right', 'trapezoid', 'chevron'];
/** SVG path data for a mask id, fitted to a w×h box with origin (0,0). `skew` = PageImage.maskSkew. */
export function maskPathData(id, w, h, skew) {
  const k = clampMaskSkew(skew) * w;
  switch (id) {
    case 'slant_left': return polygonPath([{ x: k, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }]);
    case 'slant_right': return polygonPath([{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w - k, y: h }, { x: 0, y: h }]);
    case 'parallelogram_left': return polygonPath([{ x: 0, y: 0 }, { x: w - k, y: 0 }, { x: w, y: h }, { x: k, y: h }]);
    case 'parallelogram_right': return polygonPath([{ x: k, y: 0 }, { x: w, y: 0 }, { x: w - k, y: h }, { x: 0, y: h }]);
    case 'trapezoid': return polygonPath([{ x: k, y: 0 }, { x: w - k, y: 0 }, { x: w, y: h }, { x: 0, y: h }]);
    case 'diagonal_half_tl': return polygonPath([{ x: 0, y: 0 }, { x: w, y: 0 }, { x: 0, y: h }]);
    case 'diagonal_half_br': return polygonPath([{ x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }]);
    case 'chevron': return polygonPath([{ x: 0, y: 0 }, { x: w - k, y: 0 }, { x: w, y: h / 2 }, { x: w - k, y: h }, { x: 0, y: h }, { x: k, y: h / 2 }]);
    case 'circle': { const r = Math.min(w, h) / 2; const cx = w / 2; const cy = h / 2; return `M${f(cx - r)},${f(cy)}A${f(r)},${f(r)} 0 1 0 ${f(cx + r)},${f(cy)}A${f(r)},${f(r)} 0 1 0 ${f(cx - r)},${f(cy)}Z`; }
    case 'ellipse': return `M0,${f(h / 2)}A${f(w / 2)},${f(h / 2)} 0 1 0 ${f(w)},${f(h / 2)}A${f(w / 2)},${f(h / 2)} 0 1 0 0,${f(h / 2)}Z`;
    case 'squircle': { const r = Math.min(w, h) * 0.3; return `M${f(r)},0L${f(w - r)},0Q${f(w)},0 ${f(w)},${f(r)}L${f(w)},${f(h - r)}Q${f(w)},${f(h)} ${f(w - r)},${f(h)}L${f(r)},${f(h)}Q0,${f(h)} 0,${f(h - r)}L0,${f(r)}Q0,0 ${f(r)},0Z`; }
    case 'heart': return `M${f(w * 0.5)},${f(h * 0.3)}C${f(w * 0.5)},${f(h * 0.08)} ${f(w * 0.32)},${f(h * -0.02)} ${f(w * 0.16)},${f(h * 0.08)}C0,${f(h * 0.2)} 0,${f(h * 0.42)} ${f(w * 0.14)},${f(h * 0.58)}L${f(w * 0.5)},${f(h * 0.96)}L${f(w * 0.86)},${f(h * 0.58)}C${f(w)},${f(h * 0.42)} ${f(w)},${f(h * 0.2)} ${f(w * 0.84)},${f(h * 0.08)}C${f(w * 0.68)},${f(h * -0.02)} ${f(w * 0.5)},${f(h * 0.08)} ${f(w * 0.5)},${f(h * 0.3)}Z`;
    case 'star': return polygonPath(starPoints(w, h));
    case 'hexagon': return polygonPath(hexPoints(w, h));
    case 'diamond': return polygonPath([{ x: w / 2, y: 0 }, { x: w, y: h / 2 }, { x: w / 2, y: h }, { x: 0, y: h / 2 }]);
    case 'arch': return `M0,${f(h)}L0,${f(h * 0.38)}Q0,0 ${f(w / 2)},0Q${f(w)},0 ${f(w)},${f(h * 0.38)}L${f(w)},${f(h)}Z`;
    case 'blob': return `M${f(w * 0.5)},${f(h * 0.02)}C${f(w * 0.78)},${f(h * -0.02)} ${f(w * 0.99)},${f(h * 0.18)} ${f(w * 0.97)},${f(h * 0.46)}C${f(w * 0.95)},${f(h * 0.72)} ${f(w * 0.84)},${f(h * 0.97)} ${f(w * 0.54)},${f(h * 0.99)}C${f(w * 0.26)},${f(h * 1.0)} ${f(w * 0.04)},${f(h * 0.84)} ${f(w * 0.02)},${f(h * 0.58)}C${f(w * 0.0)},${f(h * 0.3)} ${f(w * 0.2)},${f(h * 0.06)} ${f(w * 0.5)},${f(h * 0.02)}Z`;
    case 'scallop': return scallopPath(w, h);
    default: return `M0,0L${f(w)},0L${f(w)},${f(h)}L0,${f(h)}Z`;
  }
}
/** Rounded-rect path (the app's border.radius clip). */
export function roundRectPath(w, h, r) {
  const k = Math.max(0, Math.min(r, w / 2, h / 2));
  if (!k) return `M0,0L${f(w)},0L${f(w)},${f(h)}L0,${f(h)}Z`;
  return `M${f(k)},0L${f(w - k)},0Q${f(w)},0 ${f(w)},${f(k)}L${f(w)},${f(h - k)}Q${f(w)},${f(h)} ${f(w - k)},${f(h)}L${f(k)},${f(h)}Q0,${f(h)} 0,${f(h - k)}L0,${f(k)}Q0,0 ${f(k)},0Z`;
}

/** Mask ids parsed from the app's MASKS list (fallback: the known ten). */
export function loadMaskIds() {
  const FALLBACK = ['circle', 'ellipse', 'squircle', 'heart', 'star', 'hexagon', 'diamond', 'arch', 'blob', 'scallop', ...SKEWABLE_MASKS.slice(0, 5), 'diagonal_half_tl', 'diagonal_half_br', 'chevron'];
  try {
    const src = fss.readFileSync(path.join(APP_ROOT, 'src', 'engine', 'maskShapes.ts'), 'utf-8');
    const block = src.slice(src.indexOf('export const MASKS'));
    const end = block.indexOf('];');
    const ids = [...block.slice(0, end).matchAll(/\{\s*id:\s*'([a-z_0-9]+)'/g)].map((m) => m[1]);
    // Only ids we can actually draw (maskPathData has a case for each).
    return ids.length ? ids : FALLBACK;
  } catch { return FALLBACK; }
}

// ============================================================================
// Decorative border frames — runtime-load src/engine/borderFrames.ts, else a port
// ============================================================================
const rep = (len, tile, fn) => {
  const count = Math.min(80, Math.max(1, Math.round(len / Math.max(1, tile))));
  const w = len / count; let s = '';
  for (let i = 0; i < count; i += 1) s += fn(i * w, w);
  return s;
};
function zig(len, amp, t) {
  const step = Math.max(6, t * 0.9); const count = Math.max(2, Math.round(len / step)); const w = len / count;
  let d = `M 0 ${f(t * 0.5 + amp * 0.5)}`;
  for (let i = 0; i < count; i += 1) d += ` L ${f((i + 0.5) * w)} ${f(t * 0.5 - amp * 0.5)} L ${f((i + 1) * w)} ${f(t * 0.5 + amp * 0.5)}`;
  return d;
}
function wave(len, t) {
  const step = Math.max(10, t * 1.4); const count = Math.max(2, Math.round(len / step)); const w = len / count;
  let d = `M 0 ${f(t * 0.5)}`;
  for (let i = 0; i < count; i += 1) { const x0 = i * w; const dir = i % 2 === 0 ? -1 : 1; d += ` Q ${f(x0 + w * 0.5)} ${f(t * 0.5 + dir * t * 0.34)} ${f(x0 + w)} ${f(t * 0.5)}`; }
  return d;
}
function greekKey(x, w, t, c) {
  const sw = Math.max(1.2, t * 0.1); const a = t * 0.22;
  const d = `M ${f(x + a)} ${f(t - a)} L ${f(x + a)} ${f(a)} L ${f(x + w - a)} ${f(a)} L ${f(x + w - a)} ${f(t - a * 2)} L ${f(x + w - a * 2.4)} ${f(t - a * 2)} L ${f(x + w - a * 2.4)} ${f(a * 2)} L ${f(x + a * 2.4)} ${f(a * 2)}`;
  return `<path d="${d}" fill="none" stroke="${c}" stroke-width="${f(sw)}"/>`;
}
/** JS port of borderFrames.ts `edge()` (fallback when the TS source can't be loaded). */
function edge(id, len, t, c) {
  const hl = 'rgba(255,255,255,0.85)';
  switch (id) {
    case 'scallop_fan': {
      const bar = Math.max(2, t * 0.16);
      let s = `<rect x="0" y="0" width="${len}" height="${bar}" fill="${c}"/>`;
      s += rep(len, t * 0.95, (x, w) => {
        const cx = x + w / 2; const top = bar; const depth = t - bar - 1;
        let g = `<path d="M ${f(x)} ${f(top)} Q ${f(cx)} ${f(top + depth * 1.5)} ${f(x + w)} ${f(top)} Z" fill="${c}"/>`;
        const rays = 6;
        for (let k = 0; k <= rays; k += 1) { const ex = x + (k / rays) * w; g += `<line x1="${f(cx)}" y1="${f(top + 1)}" x2="${f(ex)}" y2="${f(top + depth * 0.9)}" stroke="${hl}" stroke-width="0.8" stroke-linecap="round"/>`; }
        g += `<circle cx="${f(cx)}" cy="${f(top + 1.5)}" r="1.3" fill="${hl}"/>`;
        return g;
      });
      return s;
    }
    case 'scallop': {
      const bar = Math.max(2, t * 0.14);
      let s = `<rect x="0" y="0" width="${len}" height="${bar}" fill="${c}"/>`;
      s += rep(len, t * 0.9, (x, w) => { const cx = x + w / 2; const depth = t - bar; return `<path d="M ${f(x)} ${f(bar)} Q ${f(cx)} ${f(bar + depth * 1.4)} ${f(x + w)} ${f(bar)} Z" fill="${c}"/>`; });
      return s;
    }
    case 'dots': return rep(len, t * 0.9, (x, w) => `<circle cx="${f(x + w / 2)}" cy="${f(t / 2)}" r="${f(t * 0.22)}" fill="${c}"/>`);
    case 'dashes': return rep(len, t * 1.1, (x, w) => `<rect x="${f(x + w * 0.18)}" y="${f(t * 0.38)}" width="${f(w * 0.64)}" height="${f(t * 0.24)}" rx="${f(t * 0.12)}" fill="${c}"/>`);
    case 'zigzag': return `<path d="${zig(len, t * 0.92, t)}" fill="none" stroke="${c}" stroke-width="${f(Math.max(1.5, t * 0.12))}" stroke-linejoin="round" stroke-linecap="round"/>`;
    case 'wave': return `<path d="${wave(len, t)}" fill="none" stroke="${c}" stroke-width="${f(Math.max(1.5, t * 0.14))}" stroke-linecap="round"/>`;
    case 'greek_key': return rep(len, t * 1.4, (x, w) => greekKey(x, w, t, c));
    case 'rope': return rep(len, t * 0.7, (x, w) => `<path d="M ${f(x)} ${f(t * 0.5)} Q ${f(x + w * 0.5)} ${f(t * 0.05)} ${f(x + w)} ${f(t * 0.5)} Q ${f(x + w * 0.5)} ${f(t * 0.95)} ${f(x)} ${f(t * 0.5)} Z" fill="${c}" opacity="0.92"/>`);
    case 'beads': return rep(len, t * 0.8, (x, w) => `<circle cx="${f(x + w / 2)}" cy="${f(t / 2)}" r="${f(t * 0.26)}" fill="${c}"/><circle cx="${f(x + w)}" cy="${f(t / 2)}" r="${f(t * 0.1)}" fill="${c}"/>`);
    case 'deco_lines': {
      const y1 = t * 0.3; const y2 = t * 0.7; const lw = Math.max(1, t * 0.08);
      let s = `<rect x="0" y="${f(y1)}" width="${len}" height="${f(lw)}" fill="${c}"/><rect x="0" y="${f(y2)}" width="${len}" height="${f(lw)}" fill="${c}"/>`;
      s += rep(len, t * 1.2, (x) => `<rect x="${f(x)}" y="${f(y1)}" width="${f(lw)}" height="${f(y2 - y1 + lw)}" fill="${c}"/>`);
      return s;
    }
    case 'vine': {
      const midY = t * 0.5;
      let s = `<path d="M 0 ${f(midY)} L ${f(len)} ${f(midY)}" stroke="${c}" stroke-width="${f(Math.max(1, t * 0.08))}" fill="none"/>`;
      s += rep(len, t * 1.1, (x, w) => {
        const cx = x + w / 2; const lr = w * 0.34;
        return `<path d="M ${f(cx)} ${f(midY)} q ${f(-lr)} ${f(-t * 0.34)} ${f(-lr * 0.3)} ${f(-t * 0.42)} q ${f(lr * 0.7)} ${f(0)} ${f(lr * 0.3)} ${f(t * 0.42)} z" fill="${c}"/>`
          + `<path d="M ${f(cx)} ${f(midY)} q ${f(lr)} ${f(t * 0.34)} ${f(lr * 0.3)} ${f(t * 0.42)} q ${f(-lr * 0.7)} ${f(0)} ${f(-lr * 0.3)} ${f(-t * 0.42)} z" fill="${c}" opacity="0.85"/>`;
      });
      return s;
    }
    case 'hearts': return rep(len, t * 0.95, (x, w) => {
      const s = Math.min(w, t) * 0.6; const cx = x + w / 2; const cy = t * 0.5 - s * 0.1;
      return `<path d="M ${f(cx)} ${f(cy + s * 0.78)} C ${f(cx - s)} ${f(cy + s * 0.2)} ${f(cx - s * 0.5)} ${f(cy - s * 0.35)} ${f(cx)} ${f(cy + s * 0.08)} C ${f(cx + s * 0.5)} ${f(cy - s * 0.35)} ${f(cx + s)} ${f(cy + s * 0.2)} ${f(cx)} ${f(cy + s * 0.78)} Z" fill="${c}"/>`;
    });
    case 'triangles': return rep(len, t * 1.0, (x, w) => `<path d="M ${f(x)} ${f(t * 0.15)} L ${f(x + w)} ${f(t * 0.15)} L ${f(x + w / 2)} ${f(t * 0.9)} Z" fill="${c}"/>`);
    case 'washi_tape': return rep(len, t * 1.9, (x, w) => {
      const cx = x + w / 2; const tw = w * 0.82; const th = t * 0.62;
      return `<g transform="rotate(-5 ${f(cx)} ${f(t / 2)})"><rect x="${f(cx - tw / 2)}" y="${f((t - th) / 2)}" width="${f(tw)}" height="${f(th)}" fill="${c}" opacity="0.55"/><rect x="${f(cx - tw / 2)}" y="${f((t - th) / 2)}" width="${f(tw)}" height="${f(th * 0.28)}" fill="#ffffff" opacity="0.18"/></g>`;
    });
    case 'film_strip': {
      let s = `<rect x="0" y="0" width="${len}" height="${f(t)}" fill="#141414" opacity="0.92"/>`;
      const hole = t * 0.34; const hw = hole * 0.8;
      s += rep(len, hole * 1.9, (x, w) => `<rect x="${f(x + (w - hw) / 2)}" y="${f(t * 0.5 - hole / 2)}" width="${f(hw)}" height="${f(hole)}" rx="${f(hw * 0.25)}" fill="#fdfdfd"/>`);
      return s;
    }
    case 'studs': return rep(len, t * 0.95, (x, w) => {
      const cx = x + w / 2; const r = t * 0.24;
      return `<circle cx="${f(cx)}" cy="${f(t / 2)}" r="${f(r)}" fill="${c}"/><circle cx="${f(cx - r * 0.3)}" cy="${f(t / 2 - r * 0.3)}" r="${f(r * 0.35)}" fill="#ffffff" opacity="0.5"/>`;
    });
    case 'pinstripe': { const lw = Math.max(1, t * 0.09); return `<rect x="0" y="${f(t * 0.32)}" width="${len}" height="${f(lw)}" fill="${c}"/><rect x="0" y="${f(t * 0.62)}" width="${len}" height="${f(lw * 0.6)}" fill="${c}" opacity="0.7"/>`; }
    default: return `<rect x="0" y="${f(t * 0.4)}" width="${len}" height="${f(t * 0.2)}" fill="${c}"/>`;
  }
}
function portedFrameSvg(id, w, h, color, thickness) {
  const t = Math.max(6, thickness);
  const top = edge(id, w, t, color); const bottom = edge(id, w, t, color);
  const left = edge(id, h, t, color); const right = edge(id, h, t, color);
  return `<svg width="${f(w)}" height="${f(h)}" viewBox="0 0 ${f(w)} ${f(h)}" xmlns="http://www.w3.org/2000/svg">`
    + `<g>${top}</g><g transform="translate(${f(w)} ${f(h)}) rotate(180)">${bottom}</g>`
    + `<g transform="translate(0 ${f(h)}) rotate(-90)">${left}</g><g transform="translate(${f(w)} 0) rotate(90)">${right}</g></svg>`;
}
const PORTED_FRAMES = [
  ['scallop_fan', 1.6], ['scallop', 1.4], ['dots', 1.0], ['dashes', 0.8], ['zigzag', 1.0], ['wave', 1.0], ['greek_key', 1.1], ['rope', 1.0], ['beads', 1.0],
  ['deco_lines', 0.9], ['vine', 1.3], ['hearts', 1.1], ['triangles', 1.0], ['washi_tape', 1.2], ['film_strip', 1.2], ['studs', 1.0], ['pinstripe', 0.7],
].map(([id, thicknessFactor]) => ({ id, thicknessFactor }));

/** Parse `{ id: '…', …, thicknessFactor: n }` entries out of the TS source's BORDER_FRAMES array. */
function parseFrameDefs(src) {
  const start = src.indexOf('export const BORDER_FRAMES');
  if (start < 0) return null;
  const end = src.indexOf('];', start);
  const block = src.slice(start, end);
  const defs = [];
  for (const m of block.matchAll(/\{[^{}]*?\bid:\s*'([a-z_0-9]+)'[^{}]*\}/g)) {
    const tf = m[0].match(/thicknessFactor:\s*([\d.]+)/);
    defs.push({ id: m[1], thicknessFactor: tf ? Number(tf[1]) : 1 });
  }
  return defs.length ? defs : null;
}

/**
 * Resolve the border-frame provider: transpiles src/engine/borderFrames.ts at
 * runtime (typescript → else node's stripTypeScriptTypes) so every frame the app
 * defines renders exactly as in the app; falls back to the ids parsed from the
 * file + the bundled JS port. Returns { defs, svg(id,w,h,color,t), source }.
 */
export async function loadBorderFrames() {
  const file = path.join(APP_ROOT, 'src', 'engine', 'borderFrames.ts');
  let src = null;
  try { src = fss.readFileSync(file, 'utf-8'); } catch { /* packaged build: no TS source */ }
  if (src) {
    let js = null;
    try {
      const ts = nodeModule.createRequire(path.join(APP_ROOT, 'package.json'))('typescript');
      js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText;
    } catch { /* typescript not installed */ }
    if (!js) { try { js = nodeModule.stripTypeScriptTypes(src); } catch { /* old node */ } }
    if (js) {
      try {
        const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
        if (typeof mod.borderFrameSvg === 'function' && Array.isArray(mod.BORDER_FRAMES) && mod.BORDER_FRAMES.length) {
          const probe = mod.borderFrameSvg(mod.BORDER_FRAMES[0].id, 100, 100, '#000000', 10);
          if (typeof probe === 'string' && probe.includes('<svg')) {
            const art = typeof mod.borderFrameArt === 'function' ? mod.borderFrameArt : (id, w, h, c, t) => ({ svg: mod.borderFrameSvg(id, w, h, c, t), outset: 0 });
            return { defs: mod.BORDER_FRAMES.map((d) => ({ id: d.id, thicknessFactor: d.thicknessFactor ?? 1 })), svg: mod.borderFrameSvg, art, source: 'app-ts' };
          }
        }
      } catch { /* fall through to the port */ }
    }
    const parsed = parseFrameDefs(src);
    if (parsed) return { defs: parsed, svg: portedFrameSvg, art: (id, w, h, c, t) => ({ svg: portedFrameSvg(id, w, h, c, t), outset: 0 }), source: 'ids-from-ts+port' };
  }
  return { defs: PORTED_FRAMES, svg: portedFrameSvg, art: (id, w, h, c, t) => ({ svg: portedFrameSvg(id, w, h, c, t), outset: 0 }), source: 'port' };
}

// ============================================================================
// Colours / RNG
// ============================================================================
export function mulberry32(seed) {
  let s = seed;
  return function rng() {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hashId(id) {
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) | 0;
  return Math.abs(h) % 100000;
}
/** Resolve "theme.accent" tokens against a theme; pass literal colours through. */
export function resolveColor(token, theme) {
  if (typeof token !== 'string' || !token.startsWith('theme.')) return token;
  const key = token.slice(6);
  return theme?.colors?.[key] ?? theme?.colors?.accent ?? '#888888';
}

// ============================================================================
// canvas_draw patterns → SVG (port of src/engine/decoEngine.ts renderers)
// ============================================================================
/** The canvas the app draws patterns on: album px scaled to ≤1400 wide. */
export function patternCanvasSize(meta) {
  const s = Math.min(1, 1400 / meta.albumWidth);
  return { w: Math.round(meta.albumWidth * s), h: Math.round(meta.albumHeight * s) };
}
const SIZE_KEYS = ['spacing', 'radius', 'minSize', 'maxSize', 'cellSize', 'stripeWidth', 'arm', 'minRadius', 'maxRadius', 'holeRadius', 'holeSpacing'];
/**
 * Catalog params + a decoration's `params` overrides (contract: opacity 0..1,
 * color hex, scale multiplier on sizes/spacing). Returns a new object.
 */
export function mergePatternParams(base, over) {
  const p = { ...(base || {}) };
  const o = over || {};
  if (typeof o.opacity === 'number') { if ('intensity' in p) p.intensity = o.opacity; else p.opacity = o.opacity; }
  if (typeof o.color === 'string' && o.color) { p.color = o.color; if (Array.isArray(p.colors)) p.colors = p.colors.map(() => o.color); }
  if (typeof o.scale === 'number' && o.scale > 0) for (const k of SIZE_KEYS) if (typeof p[k] === 'number') p[k] *= o.scale;
  return p;
}
const num = (p, k, d) => (typeof p[k] === 'number' ? p[k] : d);
const heartD = (x, y, s) => `M${f(x)},${f(y + s * 0.3)}C${f(x)},${f(y)} ${f(x - s / 2)},${f(y)} ${f(x - s / 2)},${f(y + s * 0.3)}C${f(x - s / 2)},${f(y + s * 0.6)} ${f(x)},${f(y + s * 0.8)} ${f(x)},${f(y + s)}C${f(x)},${f(y + s * 0.8)} ${f(x + s / 2)},${f(y + s * 0.6)} ${f(x + s / 2)},${f(y + s * 0.3)}C${f(x + s / 2)},${f(y)} ${f(x)},${f(y)} ${f(x)},${f(y + s * 0.3)}Z`;
const starD = (cx, cy, r) => {
  let d = '';
  for (let i = 0; i < 10; i += 1) { const rad = i % 2 === 0 ? r : r / 2.4; const a = (Math.PI / 5) * i - Math.PI / 2; d += `${i === 0 ? 'M' : 'L'}${f(cx + Math.cos(a) * rad)},${f(cy + Math.sin(a) * rad)}`; }
  return `${d}Z`;
};
const MAX_ITEMS = 6000;

/**
 * One canvas_draw renderer → SVG markup in the pattern canvas's own coordinates
 * (w×h). Returns a string, or `{ grain: intensity }` for the per-pixel film
 * grain (rasterised by the caller at preview resolution), or '' if unknown.
 */
export function canvasPatternBody(renderer, p, env) {
  const { w, h, theme } = env;
  const col = (k, d) => resolveColor(p[k] ?? d, theme);
  switch (renderer) {
    case 'bokehRenderer': {
      const rng = mulberry32(env.seed ?? 7); const colors = p.colors || ['theme.accent']; let s = '';
      const count = Math.min(num(p, 'count', 40), MAX_ITEMS);
      for (let i = 0; i < count; i += 1) {
        const r = num(p, 'minRadius', 8) + rng() * (num(p, 'maxRadius', 80) - num(p, 'minRadius', 8));
        const fill = resolveColor(colors[i % colors.length], theme); const x = rng() * w; const y = rng() * h;
        s += `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="${fill}"/>`;
      }
      return `<g opacity="${num(p, 'opacity', 0.2)}">${s}</g>`;
    }
    case 'diagonalStripeRenderer': {
      const lw = num(p, 'stripeWidth', 4); const gap = lw * 6; let d = '';
      for (let x = -h; x < w; x += gap) d += `M${f(x)},0L${f(x + h)},${h}`;
      return `<path d="${d}" stroke="${col('color', 'theme.accent')}" stroke-width="${lw}" fill="none" opacity="${num(p, 'opacity', 0.08)}"/>`;
    }
    case 'diagonalSplitRenderer': return `<path d="M0,${h}L${f(w * 0.45)},0L0,0Z" fill="${col('color', 'theme.accent')}" opacity="0.12"/>`;
    case 'dotPatternRenderer': {
      const sp = Math.max(4, num(p, 'spacing', 25)); const r = num(p, 'radius', 2); let s = ''; let n = 0;
      for (let y = sp; y < h && n < MAX_ITEMS; y += sp) for (let x = sp; x < w && n < MAX_ITEMS; x += sp) { s += `<circle cx="${x}" cy="${y}" r="${f(r)}"/>`; n += 1; }
      return `<g fill="${col('color', 'theme.accent')}" opacity="${num(p, 'opacity', 0.12)}">${s}</g>`;
    }
    case 'geometricGridRenderer': {
      const cell = Math.max(6, num(p, 'cellSize', 60)); let d = '';
      for (let x = 0; x <= w; x += cell) d += `M${x},0L${x},${h}`;
      for (let y = 0; y <= h; y += cell) d += `M0,${y}L${w},${y}`;
      return `<path d="${d}" stroke="${col('color', 'theme.border')}" stroke-width="1" fill="none" opacity="${num(p, 'opacity', 0.1)}"/>`;
    }
    case 'shapesScatterRenderer': {
      const rng = mulberry32(env.seed ?? 13); const shape = p.shape ?? 'heart'; let s = '';
      const count = Math.min(num(p, 'count', 20), MAX_ITEMS);
      for (let i = 0; i < count; i += 1) {
        const sz = num(p, 'minSize', 10) + rng() * (num(p, 'maxSize', 35) - num(p, 'minSize', 10)); const x = rng() * w; const y = rng() * h;
        s += `<path d="${shape === 'star' ? starD(x, y, sz) : heartD(x, y, sz)}"/>`;
      }
      return `<g fill="${col('color', 'theme.accent')}" opacity="${num(p, 'opacity', 0.15)}">${s}</g>`;
    }
    case 'confettiRenderer': {
      const rng = mulberry32(env.seed ?? 21); const colors = p.colors || ['theme.accent']; let s = '';
      const count = Math.min(num(p, 'count', 60), MAX_ITEMS);
      for (let i = 0; i < count; i += 1) {
        const x = rng() * w; const y = rng() * h; const a = rng() * 180;
        s += `<rect x="-4" y="-2" width="8" height="4" fill="${resolveColor(colors[i % colors.length], theme)}" transform="translate(${f(x)} ${f(y)}) rotate(${f(a)})"/>`;
      }
      return `<g opacity="${num(p, 'opacity', 0.55)}">${s}</g>`;
    }
    case 'filmStripRenderer': {
      const band = h * 0.12; const hole = num(p, 'holeRadius', 12); const spacing = num(p, 'holeSpacing', 30) + hole * 2;
      let s = `<rect x="0" y="0" width="${w}" height="${f(band)}" fill="${p.color ?? '#111'}"/><rect x="0" y="${f(h - band)}" width="${w}" height="${f(band)}" fill="${p.color ?? '#111'}"/>`;
      let n = 0;
      for (let x = spacing / 2; x < w && n < MAX_ITEMS; x += spacing) { s += `<rect x="${f(x - hole / 2)}" y="${f(band / 2 - hole / 2)}" width="${hole}" height="${hole}" fill="#fff"/><rect x="${f(x - hole / 2)}" y="${f(h - band / 2 - hole / 2)}" width="${hole}" height="${hole}" fill="#fff"/>`; n += 1; }
      return `<g opacity="${num(p, 'opacity', 0.85)}">${s}</g>`;
    }
    case 'filmGrainRenderer': return { grain: num(p, 'intensity', 0.12) };
    case 'vignetteRenderer': {
      const r0 = Math.min(w, h) * 0.3; const r1 = Math.max(w, h) * 0.75;
      return `<defs><radialGradient id="vg" gradientUnits="userSpaceOnUse" cx="${w / 2}" cy="${h / 2}" r="${f(r1)}"><stop offset="${f(r0 / r1)}" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="${num(p, 'strength', 0.4)}"/></radialGradient></defs><rect width="${w}" height="${h}" fill="url(#vg)"/>`;
    }
    case 'lightLeakRenderer':
      return `<defs><linearGradient id="ll" gradientUnits="userSpaceOnUse" x1="${w}" y1="0" x2="${f(w * 0.5)}" y2="${h}"><stop offset="0" stop-color="${p.color ?? '#ff9500'}"/><stop offset="1" stop-color="#000" stop-opacity="0"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#ll)" opacity="${num(p, 'opacity', 0.15)}"/>`;
    case 'trianglesScatterRenderer': {
      const rng = mulberry32(env.seed ?? 31); let s = '';
      const count = Math.min(num(p, 'count', 26), MAX_ITEMS);
      for (let i = 0; i < count; i += 1) {
        const sz = num(p, 'minSize', 10) + rng() * (num(p, 'maxSize', 34) - num(p, 'minSize', 10)); const x = rng() * w; const y = rng() * h; const a = rng() * 360;
        s += `<path d="M0,${f(-sz / 2)}L${f(sz / 2)},${f(sz / 2)}L${f(-sz / 2)},${f(sz / 2)}Z" transform="translate(${f(x)} ${f(y)}) rotate(${f(a)})"/>`;
      }
      return `<g fill="${col('color', 'theme.accent')}" opacity="${num(p, 'opacity', 0.12)}">${s}</g>`;
    }
    case 'crosshatchRenderer': {
      const gap = Math.max(3, num(p, 'spacing', 22)); let d = '';
      for (let x = -h; x < w; x += gap) d += `M${f(x)},0L${f(x + h)},${h}`;
      for (let x = 0; x < w + h; x += gap) d += `M${f(x)},0L${f(x - h)},${h}`;
      return `<path d="${d}" stroke="${col('color', 'theme.accent')}" stroke-width="1" fill="none" opacity="${num(p, 'opacity', 0.07)}"/>`;
    }
    case 'sunburstRenderer': {
      const rays = Math.max(8, Math.round(num(p, 'rays', 48))); const len = Math.hypot(w, h); let d = '';
      for (let i = 0; i < rays; i += 1) { const a = (Math.PI * 2 * i) / rays; d += `M${w / 2},${h / 2}L${f(w / 2 + Math.cos(a) * len)},${f(h / 2 + Math.sin(a) * len)}`; }
      return `<path d="${d}" stroke="${col('color', 'theme.accent')}" stroke-width="1.5" fill="none" opacity="${num(p, 'opacity', 0.06)}"/>`;
    }
    case 'plusGridRenderer': {
      const sp = Math.max(6, num(p, 'spacing', 46)); const arm = num(p, 'arm', 5); let d = ''; let n = 0;
      for (let y = sp; y < h && n < MAX_ITEMS; y += sp) for (let x = sp; x < w && n < MAX_ITEMS; x += sp) { d += `M${f(x - arm)},${y}L${f(x + arm)},${y}M${x},${f(y - arm)}L${x},${f(y + arm)}`; n += 1; }
      return `<path d="${d}" stroke="${col('color', 'theme.accent')}" stroke-width="1.5" stroke-linecap="round" fill="none" opacity="${num(p, 'opacity', 0.1)}"/>`;
    }
    case 'balloonsScatterRenderer': {
      const rng = mulberry32(env.seed ?? 41); const colors = p.colors || ['theme.accent']; const op = num(p, 'opacity', 0.16); let s = '';
      const count = Math.min(num(p, 'count', 16), MAX_ITEMS);
      for (let i = 0; i < count; i += 1) {
        const sz = num(p, 'minSize', 16) + rng() * (num(p, 'maxSize', 42) - num(p, 'minSize', 16)); const x = rng() * w; const y = rng() * h;
        const c = resolveColor(colors[i % colors.length], theme);
        s += `<g fill="${c}" stroke="none" opacity="${op}"><ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(sz * 0.6)}" ry="${f(sz * 0.8)}"/><path d="M${f(x)},${f(y + sz * 0.8)}L${f(x - sz * 0.1)},${f(y + sz * 0.96)}L${f(x + sz * 0.1)},${f(y + sz * 0.96)}Z"/></g>`;
        s += `<path d="M${f(x)},${f(y + sz * 0.96)}Q${f(x + sz * 0.2)},${f(y + sz * 1.4)} ${f(x)},${f(y + sz * 1.8)}" stroke="${c}" stroke-width="1" fill="none" opacity="${f(op * 0.6)}"/>`;
      }
      return s;
    }
    default: return '';
  }
}

/** Wrap pattern bodies (strings) into one SVG sized to the preview, canvas coords as viewBox. */
export function patternDocument(bodies, cw, ch, W, H) {
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${cw} ${ch}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">${bodies.join('')}</svg>`;
}

// ============================================================================
// svg_overlay placement (port of buildSvgBackgroundObjects / buildSvgOverlayObjects)
// ============================================================================
export function isWashOverlay(id, mode) { return mode === 'center_background' || (!String(id).startsWith('user_') && String(id).includes('wash')); }

/**
 * Where an svg_overlay pattern's art goes, in album px. Each entry:
 *   { left, top, w, h, angle, ox, oy, opacity } — (left,top) is the Fabric origin
 * point, (ox,oy) the origin's offset inside the w×h box, angle clockwise degrees
 * about the origin. `over` = the decoration's params (opacity/scale/positions).
 */
export function overlayPlacements(def, over, W, H) {
  const o = over || {};
  const out = [];
  const hasOp = typeof o.opacity === 'number';
  const mode = def.mode;
  const baseOp = hasOp ? Math.max(0, Math.min(1, o.opacity)) : null;
  const k = typeof o.scale === 'number' && o.scale > 0 ? Math.min(5, o.scale) : 1;
  const add = (left, top, w, h, opacity, angle = 0, ox = 0, oy = 0) => out.push({ left, top, w, h, angle, ox, oy, opacity });
  if (isWashOverlay(def.id, mode)) {
    // Legacy accent washes are capped faint; fit art carries its own strength.
    add(0, 0, W, H, baseOp ?? (def.fit ? (def.opacity ?? 0.1) : Math.min(0.12, def.opacity ?? 0.1)));
    return { wash: true, items: out };
  }
  const opacity = baseOp ?? (def.opacity ?? 0.85);
  let positions = def.positions && def.positions.length ? def.positions : null;
  if (positions && Array.isArray(o.positions) && o.positions.length) positions = [...new Set(o.positions)];
  if (def.id === 'scallop_border') {
    const band = H * 0.05 * k;
    add(0, 0, W, band, opacity);
    add(0, H, W, band, opacity, 180, W, 0);
  } else if (positions) {
    const s = (def.scaleFactor ?? 0.18) * k; const cw = W * s; const ch = cw;
    const bh = H * (def.bandFactor ?? 0.06) * k;
    for (const pos of positions) {
      if (pos === 'top-left') add(0, 0, cw, ch, opacity, 0);
      else if (pos === 'top-right') add(W, 0, cw, ch, opacity, 90);
      else if (pos === 'bottom-right') add(W, H, cw, ch, opacity, 180);
      else if (pos === 'bottom-left') add(0, H, cw, ch, opacity, 270);
      else if (pos === 'top') add(0, 0, W, bh, opacity);
      else if (pos === 'bottom') {
        if (def.flipBottom) add(0, H, W, bh, opacity, 180, W, 0);
        else add(0, H, W, bh, opacity, 0, 0, bh);
      }
    }
  } else if (mode === 'full_frame') {
    add(0, 0, W, H, baseOp ?? (def.fit ? opacity : Math.min(0.7, opacity)));
  }
  return { wash: false, items: out };
}

/**
 * Placements for an `image_overlay` (PNG) pattern; same item shape as overlayPlacements.
 * Port of pageRenderer.placeImageOverlay — aspect is never distorted except top/bottom bands:
 *   wash / full_frame: contain-fit inside W×H, centred; corners: width = W*scaleFactor*scale,
 *   height from the PNG aspect, anchored at the corner, rotated 0/90/180/270; bands: W × H*bandFactor*scale.
 * Opacity: params.opacity ?? catalog opacity ?? 1.   (iw/ih = PNG pixel size)
 */
export function imageOverlayPlacements(def, over, W, H, iw, ih) {
  const o = over || {}; const out = [];
  const wash = isWashOverlay(def.id, def.mode);
  const opacity = typeof o.opacity === 'number' ? Math.max(0, Math.min(1, o.opacity)) : (def.opacity ?? 1);
  const k = typeof o.scale === 'number' && o.scale > 0 ? Math.min(5, o.scale) : 1;
  const add = (left, top, w, h, angle = 0, ox = 0, oy = 0) => out.push({ left, top, w, h, angle, ox, oy, opacity });
  let positions = !wash && def.positions && def.positions.length ? def.positions : null;
  if (positions && Array.isArray(o.positions) && o.positions.length) positions = [...new Set(o.positions)];
  if (positions) {
    const cw = W * (def.scaleFactor ?? 0.18) * k; const ch = cw * (ih / iw);
    const bh = H * (def.bandFactor ?? 0.06) * k;
    for (const pos of positions) {
      if (pos === 'top-left') add(0, 0, cw, ch, 0);
      else if (pos === 'top-right') add(W, 0, cw, ch, 90);
      else if (pos === 'bottom-right') add(W, H, cw, ch, 180);
      else if (pos === 'bottom-left') add(0, H, cw, ch, 270);
      else if (pos === 'top') add(0, 0, W, bh);
      else if (pos === 'bottom') { if (def.flipBottom) add(W, H, W, bh, 180); else add(0, H, W, bh, 0, 0, bh); }
    }
  } else if (wash || def.mode === 'full_frame') {
    const s = Math.min(W / iw, H / ih) * k; const w = iw * s; const h = ih * s;
    add((W - w) / 2, (H - h) / 2, w, h);
  }
  return { wash, items: out };
}

function hexRgb(c) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c).trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split('').map((x) => x + x).join('') : m[1];
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function mixHex(color, toward, k) {
  const a = hexRgb(color); const b = hexRgb(toward);
  if (!a || !b) return color;
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, '0')).join('')}`;
}
// ============================================================================
// Decoration art colour — port of src/config/artColor.ts (same maths). `art` is
// the parsed src/config/artColors.json ({ gold, goldFamily, tintableStickers }).
// ============================================================================
function toHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255; const g = ((n >> 8) & 255) / 255; const b = (n & 255) / 255;
  const max = Math.max(r, g, b); const min = Math.min(r, g, b); const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min; const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h / 6) * 360, s, l];
}
function fromHsl([h, s, l]) {
  const hue = (((h % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s; const p = 2 * l - q;
  const ch = (t0) => { let t = t0; if (t < 0) t += 1; if (t > 1) t -= 1; if (t < 1 / 6) return p + (q - p) * 6 * t; if (t < 1 / 2) return q; if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6; return p; };
  const rgb = s === 0 ? [l, l, l] : [ch(hue + 1 / 3), ch(hue), ch(hue - 1 / 3)];
  return `#${rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
}
/** #rgb / #rrggbb → lower-case #rrggbb, else null. */
export function normHex(c) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c ?? '').trim());
  if (!m) return null;
  const h = m[1].toLowerCase();
  return `#${h.length === 3 ? h.split('').map((x) => x + x).join('') : h}`;
}
/** Recolour an SVG's gold foil (only `art.goldFamily` colours) to `target`; native gold + foil = unchanged. */
export function recolorGoldSvg(svg, target, finish, art) {
  const t = normHex(target); const ref = normHex(art?.gold || '#B8934F');
  if (!t || (finish !== 'flat' && t === ref)) return svg;
  const fam = new Set((art?.goldFamily || []).map((c) => c.toLowerCase()));
  const R = toHsl(ref); const T = toHsl(t); const clamp01 = (v) => Math.max(0, Math.min(1, v));
  return svg.replace(/#[0-9a-f]{6}\b/gi, (m) => {
    const k = m.toLowerCase();
    if (!fam.has(k)) return m;
    if (finish === 'flat') return t;
    const G = toHsl(k); const dl = G[2] - R[2];
    const l = dl >= 0 ? T[2] + dl * ((1 - T[2]) / (1 - R[2])) : T[2] + dl * (T[2] / R[2]);
    return fromHsl([T[0] + (G[0] - R[0]), R[1] > 0 ? clamp01(T[1] * (G[1] / R[1])) : T[1], clamp01(l)]);
  });
}
/** Theme art colour (`colors.decor`) or null. */
export function themeArtColor(theme) { return normHex(theme?.colors?.decor); }

/** Port of overlays.ts overlaySvg: colour tokens ({{C}} {{C2}} {{CD}} {{CL}}) + fit-box tokens ({{W}} {{H}} with one op).
 *  `finish: 'flat'` → CD/CL = C; `gold` (+ `art`) recolours a raw (`recolor: "gold"`) overlay's gold foil. */
export function overlaySvg(raw, color, { raw: keepColours = false, box, finish, gold, art } = {}) {
  let out = raw;
  const flat = finish === 'flat';
  if (!keepColours) {
    out = out.replace(/\{\{CD\}\}/g, flat ? color : mixHex(color, '#000000', 0.28)).replace(/\{\{CL\}\}/g, flat ? color : mixHex(color, '#ffffff', 0.5)).replace(/\{\{C2\}\}/g, color).replace(/\{\{C\}\}/g, color);
  } else if (gold) out = recolorGoldSvg(out, gold, finish, art);
  if (box && box.w > 0 && box.h > 0) {
    const m = Math.min(box.w, box.h); const Wd = (1000 * box.w) / m; const Hd = (1000 * box.h) / m;
    out = out.replace(/\{\{([WH])(?:([-+*/])(\d+(?:\.\d+)?))?\}\}/g, (_x, kk, op, n) => {
      let v = kk === 'W' ? Wd : Hd; const q = Number(n);
      if (op === '+') v += q; else if (op === '-') v -= q; else if (op === '*') v *= q; else if (op === '/' && q) v /= q;
      return String(Math.round(v * 100) / 100);
    });
  }
  return out.trim();
}

// ============================================================================
// Text → SVG
//   With the app's bundled TTFs (assets/fonts/ttf/<slug>-<weight>-<style>.ttf) + fontkit (a
//   pdfkit dependency) text is laid out with REAL glyph metrics/kerning and emitted as outlined
//   paths — identical on every OS (sharp's macOS pango ignores FONTCONFIG_FILE, so system-font
//   <text> could never show the bundled faces there). Without them it falls back to estimated
//   metrics + SVG <text> in a system font.
// ============================================================================
let fontkit = null;
try { fontkit = nodeModule.createRequire(path.join(APP_ROOT, 'package.json'))('fontkit'); } catch {
  try { fontkit = nodeModule.createRequire(import.meta.url)('fontkit'); } catch { /* estimated metrics only */ }
}
const FONT_DIR = path.join(ASSETS, 'fonts', 'ttf');
let faceIndex = null;
function buildFaceIndex() {
  if (faceIndex) return faceIndex;
  faceIndex = new Map();
  try {
    for (const fn of fss.readdirSync(FONT_DIR)) {
      const m = fn.match(/^(.+)-(\d{3})-(normal|italic)\.ttf$/i);
      if (!m) continue;
      const arr = faceIndex.get(m[1]) ?? [];
      arr.push({ weight: Number(m[2]), italic: m[3].toLowerCase() === 'italic', file: path.join(FONT_DIR, fn) });
      faceIndex.set(m[1], arr);
    }
  } catch { /* no bundled fonts */ }
  return faceIndex;
}
const slugOf = (fam) => String(fam).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const fontCache = new Map();
const glyphCache = new Map();
/** Pick a bundled face: nearest weight, preferring a true italic; null when the family isn't bundled / fontkit missing. */
function pickFace(family, weight, italic) {
  if (!fontkit) return null;
  const idx = buildFaceIndex(); const slug = slugOf(String(family).split(',')[0]);
  let arr = idx.get(slug);
  if (!arr) { const k = [...idx.keys()].find((x) => x.startsWith(slug) || slug.startsWith(x)); arr = k ? idx.get(k) : null; }
  if (!arr || !arr.length) return null;
  let best = null; let bestScore = Infinity;
  for (const f2 of arr) { const sc = Math.abs(f2.weight - weight) + (f2.italic === italic ? 0 : 1000); if (sc < bestScore) { bestScore = sc; best = f2; } }
  if (!best) return null;
  let font = fontCache.get(best.file);
  if (font === undefined) { try { font = fontkit.openSync(best.file); } catch { font = null; } fontCache.set(best.file, font); }
  return font ? { font, file: best.file, fakeItalic: italic && !best.italic } : null;
}
/** Lay out one line: glyph path strings (font units, y-up), x offsets in px and the line width in px (ls = extra px per glyph). */
function layoutLine(face, str, fs, ls) {
  const s = fs / face.font.unitsPerEm; const lay = face.font.layout(str); const items = []; let x = 0;
  for (let i = 0; i < lay.glyphs.length; i += 1) {
    const g = lay.glyphs[i]; const pos = lay.positions[i];
    const key = `${face.file}:${g.id}`; let d = glyphCache.get(key);
    if (d === undefined) { try { d = g.path.toSVG(); } catch { d = ''; } glyphCache.set(key, d); }
    if (d) items.push({ d, x: x + (pos.xOffset || 0) * s, y: (pos.yOffset || 0) * s });
    x += (pos.xAdvance || 0) * s + ls;
  }
  return { items, width: x, s };
}

const NARROW = new Set([...'iljtfI.,:;!|\'` ']);
const WIDE = new Set([...'mwMW@%']);
/** Estimated glyph advance as a fraction of the font size (used only when the real font isn't available). */
export function charAdvance(ch, category) {
  const k = category === 'script' ? 0.82 : category === 'display' ? 0.92 : category === 'serif' ? 0.97 : 1;
  if (NARROW.has(ch)) return 0.28 * k;
  if (WIDE.has(ch)) return 0.82 * k;
  if (/[A-Z]/.test(ch)) return 0.66 * k;
  return 0.5 * k;
}
export function applyTransform(content, tf) {
  const s = String(content ?? '');
  if (tf === 'uppercase') return s.toUpperCase();
  if (tf === 'lowercase') return s.toLowerCase();
  if (tf === 'capitalize') return s.replace(/\b([a-z])/g, (m) => m.toUpperCase());
  return s;
}
const weightOf = (s) => (s?.fontWeight === 'bold' ? 700 : (Number(s?.fontWeight) || 400));
/** A width measurer (px, includes letter spacing) for a style at font size `fs` — real metrics when bundled. */
function measurerFor(style, fs, ls, category) {
  const face = pickFace(style?.fontFamily || 'serif', weightOf(style), style?.fontStyle === 'italic');
  if (face) return { face, width: (str) => layoutLine(face, str, fs, ls).width };
  return { face: null, width: (str) => [...str].reduce((a, ch) => a + charAdvance(ch, category) * fs + ls, 0) };
}
/** Greedy word-wrap using `width(str)` (px). */
function wrapWith(content, boxW, width) {
  const lines = [];
  for (const para of String(content ?? '').split(/\n/)) {
    const words = para.split(/(\s+)/).filter((x) => x !== '');
    let cur = '';
    for (const wd of words) {
      const trial = cur + wd;
      if (cur && width(trial.trimEnd()) > boxW) { lines.push(cur.trimEnd()); cur = /^\s+$/.test(wd) ? '' : wd; } else cur = trial;
    }
    lines.push(cur.trimEnd());
  }
  return lines;
}
/** Greedy word-wrap into lines for a box `width` (album px). Kept for callers that only have estimates. */
export function wrapText(content, fontSize, width, ls, category) {
  return wrapWith(content, width, (str) => [...str].reduce((a, ch) => a + charAdvance(ch, category) * fontSize + ls, 0));
}
const FABRIC_MULT = 1.13;
/** Line count + a sensible block height (fontSize × lines × lineHeight) for add_text/update_text. */
export function textBoxHeight(content, style, width, category) {
  const fs = style.fontSize || 24; const lh = style.lineHeight || 1.3;
  const ls = ((style.letterSpacing || 0) * 10 / 1000) * fs;
  const m = measurerFor(style, fs, ls, category);
  const lines = wrapWith(applyTransform(content, style.textTransform), width || 600, m.width).length;
  return { lines, height: Math.max(Math.round(fs), Math.round(fs * lh * lines)) };
}
let uid = 0;
/**
 * One text block → SVG markup in preview px (`scale` = preview px per album px).
 * Mirrors Fabric Textbox: width-wrapped, align, lineHeight, charSpacing
 * (letterSpacing×10/1000 em), italic/weight, plate (backgroundColor over the
 * whole box), stroke outline painted under the fill, drop shadow, rotation about
 * the top-left, opacity, and the Bend curve (per-glyph arc).
 */
export function textBlockSvg(tb, scale, category) {
  const s = tb.style || {};
  const fsA = s.fontSize || 24; const fs = Math.max(4, fsA * scale);
  const content = applyTransform(tb.content, s.textTransform);
  const x = tb.position.x * scale; const y = tb.position.y * scale; const w = (tb.position.width || 200) * scale;
  const rot = tb.position.rotation || 0;
  const weight = weightOf(s); const italic = s.fontStyle === 'italic';
  const fill = esc(s.color || '#000000'); const op = s.opacity ?? 1;
  const strokeW = s.textStroke && s.textStroke.width > 0 ? s.textStroke.width * scale : 0;
  const strokeCol = esc(s.textStroke?.color || '#000');
  const id = `ts${uid += 1}`;
  const sh = s.textShadow ? { color: esc(s.textShadow.color || '#000000'), opacity: Math.max(0, Math.min(1, s.textShadow.opacity ?? 1)) } : null;
  const defs = sh ? `<defs><filter id="${id}" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="${f(Math.max(0.01, (s.textShadow.blur || 0) * scale / 2))}"/></filter></defs>` : '';
  const shadowWrap = (inner) => (sh ? `<g filter="url(#${id})" opacity="${f(sh.opacity)}" transform="translate(${f(s.textShadow.offsetX * scale)} ${f(s.textShadow.offsetY * scale)})">${inner}</g>` : '');
  const family = `'${String(s.fontFamily || 'serif').replace(/['"\\]/g, '')}', serif`;
  const textAttrs = `font-family="${esc(family)}" font-size="${f(fs)}" font-style="${italic ? 'italic' : 'normal'}" font-weight="${weight}"`;
  const face = pickFace(s.fontFamily || 'serif', weight, italic);
  const BASE = FABRIC_MULT * (1 - 0.222); // baseline within a Fabric line box, in font sizes

  // ---- curved (Bend) text: one glyph per placement along an arc ----
  if (s.curve) {
    const chars = [...content]; const spacing = (s.letterSpacing || 0) * scale;
    const widths = chars.map((ch) => (face ? layoutLine(face, ch, fs, 0).width : charAdvance(ch, category) * fs * (weight >= 700 ? 1.06 : 1)) + spacing);
    const total = Math.max(1, widths.reduce((a, b) => a + b, 0));
    const theta = ((Math.max(-100, Math.min(100, s.curve)) / 100) * Math.PI * 2) || 0.0001;
    const R = total / Math.abs(theta); const up = s.curve > 0;
    const pts = []; let acc = 0;
    for (let i = 0; i < chars.length; i += 1) {
      if (chars[i] === ' ') { acc += widths[i]; continue; }
      const t = (acc + widths[i] / 2) / total - 0.5; const phi = t * Math.abs(theta); acc += widths[i];
      pts.push({ ch: chars[i], px: R * Math.sin(phi), py: up ? R * (1 - Math.cos(phi)) : -R * (1 - Math.cos(phi)), a: (up ? phi : -phi) * (180 / Math.PI), cw: widths[i] - spacing });
    }
    if (!pts.length) return '';
    const minX = Math.min(...pts.map((q) => q.px - q.cw / 2)); const minY = Math.min(...pts.map((q) => q.py - fs * FABRIC_MULT / 2));
    const run = (fillCol, withStroke) => pts.map((q) => {
      const tr = `translate(${f(x + q.px - minX)} ${f(y + q.py - minY)}) rotate(${f(q.a)})`;
      if (face) {
        const ln = layoutLine(face, q.ch, fs, 0);
        const sk = face.fakeItalic ? ' skewX(-12)' : '';
        const sw = strokeW && withStroke ? ` stroke="${strokeCol}" stroke-width="${f(strokeW / ln.s)}" stroke-linejoin="round" paint-order="stroke"` : '';
        return `<g transform="${tr} translate(${f(-ln.width / 2)} ${f(fs * FABRIC_MULT * (0.5 - 0.222))})${sk}">${ln.items.map((it) => `<path transform="translate(${f(it.x)} ${f(-it.y)}) scale(${ln.s.toFixed(5)} ${(-ln.s).toFixed(5)})" d="${it.d}" fill="${fillCol}"${sw}/>`).join('')}</g>`;
      }
      const sw = strokeW && withStroke ? ` stroke="${strokeCol}" stroke-width="${f(strokeW)}" stroke-linejoin="round" paint-order="stroke"` : '';
      return `<text transform="${tr}" text-anchor="middle" dominant-baseline="central" ${textAttrs} fill="${fillCol}"${sw}>${esc(q.ch)}</text>`;
    }).join('');
    const inner = (sh ? shadowWrap(run(sh.color, false)) : '') + run(fill, true);
    return `<g opacity="${op}" transform="rotate(${rot} ${f(x)} ${f(y)})">${defs}${inner}</g>`;
  }

  // ---- straight, wrapped text ----
  const lsPx = ((s.letterSpacing || 0) * 10 / 1000) * fs;
  const meas = measurerFor(s, fs, lsPx, category);
  const lines = wrapWith(content, w, meas.width);
  const lh = s.lineHeight || 1.3; const step = fs * lh * FABRIC_MULT;
  const boxH = step * (lines.length - 1) + fs * FABRIC_MULT;
  const align = s.align === 'center' ? 'center' : s.align === 'right' ? 'right' : 'left';
  const runLine = (ln, i, fillCol, withStroke) => {
    const base = y + i * step + fs * BASE;
    if (face) {
      const lay = layoutLine(face, ln, fs, lsPx);
      const lw = lay.width - lsPx;
      const x0 = align === 'center' ? x + (w - lw) / 2 : align === 'right' ? x + w - lw : x;
      const sk = face.fakeItalic ? ' skewX(-12)' : '';
      const sw = strokeW && withStroke ? ` stroke="${strokeCol}" stroke-width="${f(strokeW / lay.s)}" stroke-linejoin="round" paint-order="stroke"` : '';
      const sc = lay.s.toFixed(5);
      return `<g transform="translate(${f(x0)} ${f(base)})${sk}">${lay.items.map((it) => `<path transform="translate(${f(it.x)} ${f(-it.y)}) scale(${sc} -${sc})" d="${it.d}" fill="${fillCol}"${sw}/>`).join('')}</g>`;
    }
    const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
    const ax = align === 'center' ? x + w / 2 : align === 'right' ? x + w : x;
    const sw = strokeW && withStroke ? ` stroke="${strokeCol}" stroke-width="${f(strokeW)}" stroke-linejoin="round" paint-order="stroke"` : '';
    return `<text x="${f(ax)}" y="${f(base)}" text-anchor="${anchor}" ${textAttrs}${lsPx ? ` letter-spacing="${f(lsPx)}"` : ''} fill="${fillCol}"${sw} xml:space="preserve">${esc(ln)}</text>`;
  };
  const run = (fillCol, withStroke) => lines.map((ln, i) => runLine(ln, i, fillCol, withStroke)).join('');
  let inner = '';
  if (s.background) inner += `<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(boxH)}" fill="${esc(s.background)}"/>`;
  if (sh) inner += shadowWrap(run(sh.color, false));
  inner += run(fill, true);
  return `<g opacity="${op}" transform="rotate(${rot} ${f(x)} ${f(y)})">${defs}${inner}</g>`;
}

// ============================================================================
// Photo edge fade — port of src/engine/photoFade.ts (smoothstep 5-stop ramps)
// ============================================================================
export const FADE_SIDES = ['left', 'right', 'top', 'bottom', 'radial', 'all'];
export function normalizeFade(v) {
  if (!v || typeof v !== 'object') return null;
  const side = FADE_SIDES.includes(v.side) ? v.side : null;
  const size = typeof v.size === 'number' && Number.isFinite(v.size) ? Math.max(0, Math.min(1, v.size)) : 0;
  return side && size > 0 ? { side, size } : null;
}
const RAMP = [0, 0.25, 0.5, 0.75, 1].map((t) => [t, t * t * (3 - 2 * t)]);
/**
 * SVG `<mask>` defs for a fade over `box` (any px space): white = keep. The
 * product of edge fades (side 'all') is built as two nested masks. Returns
 * { id, defs } — wrap content in `<g mask="url(#id)">`.
 */
export function fadeMaskDefs(fade, box, idBase = `fm${uid += 1}`) {
  const { x, y, w, h } = box; const s = fade.size;
  const stops = (a, b, rev = false) => RAMP.map(([t, al]) => `<stop offset="${f(a + (b - a) * t)}" stop-color="#fff" stop-opacity="${f(rev ? 1 - al : al)}"/>`).join('');
  const BIG = 1e5;
  const big = (fill) => `<rect x="${-BIG}" y="${-BIG}" width="${2 * BIG}" height="${2 * BIG}" fill="${fill}"/>`;
  const lin = (id, x1, y1, x2, y2, body) => `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}">${body}</linearGradient>`;
  let defs = '';
  if (fade.side === 'all') {
    const k = Math.min(0.5, s);
    const body = stops(0, k) + stops(1 - k, 1, true);
    defs += lin(`${idBase}h`, x, 0, x + w, 0, body) + lin(`${idBase}v`, 0, y, 0, y + h, body);
    defs += `<mask id="${idBase}v_m" maskUnits="userSpaceOnUse" x="${-BIG}" y="${-BIG}" width="${2 * BIG}" height="${2 * BIG}">${big(`url(#${idBase}v)`)}</mask>`;
    defs += `<mask id="${idBase}" maskUnits="userSpaceOnUse" x="${-BIG}" y="${-BIG}" width="${2 * BIG}" height="${2 * BIG}"><g mask="url(#${idBase}v_m)">${big(`url(#${idBase}h)`)}</g></mask>`;
    return { id: idBase, defs };
  }
  if (fade.side === 'radial') {
    const inner = Math.max(0, 1 - s);
    const cx = x + w / 2; const cy = y + h / 2; const r = Math.max(1, w / 2); const ky = h / Math.max(1, w);
    defs += `<radialGradient id="${idBase}g" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="${f(r)}" gradientTransform="translate(${f(cx)} ${f(cy)}) scale(1 ${ky.toFixed(5)})"><stop offset="0" stop-color="#fff" stop-opacity="1"/>${RAMP.map(([t, al]) => `<stop offset="${f(inner + (1 - inner) * t)}" stop-color="#fff" stop-opacity="${f(1 - al)}"/>`).join('')}</radialGradient>`;
  } else if (fade.side === 'left') defs += lin(`${idBase}g`, x, 0, x + w * s, 0, stops(0, 1));
  else if (fade.side === 'right') defs += lin(`${idBase}g`, x + w, 0, x + w - w * s, 0, stops(0, 1));
  else if (fade.side === 'top') defs += lin(`${idBase}g`, 0, y, 0, y + h * s, stops(0, 1));
  else defs += lin(`${idBase}g`, 0, y + h, 0, y + h - h * s, stops(0, 1));
  defs += `<mask id="${idBase}" maskUnits="userSpaceOnUse" x="${-BIG}" y="${-BIG}" width="${2 * BIG}" height="${2 * BIG}">${big(`url(#${idBase}g)`)}</mask>`;
  return { id: idBase, defs };
}

// ============================================================================
// Lines & shapes (type 'shape' decorations) — port of src/engine/shapeDecorations.ts
// ============================================================================
const SHAPE_KINDS = ['line', 'band', 'rect_outline', 'circle'];
export function shapeDash(dash, sw) {
  if (Array.isArray(dash)) { const v = dash.map(Number).filter((n) => Number.isFinite(n) && n >= 0); return { dash: v.length >= 2 && v.some((n) => n > 0) ? v : null, round: false }; }
  if (dash === 'dashed') return { dash: [sw * 3, sw * 2], round: false };
  if (dash === 'dotted') return { dash: [0.01, sw * 2], round: true };
  return { dash: null, round: false };
}
/**
 * One shape decoration → SVG in preview px (`scale` = preview px per album px).
 * Drawn in the box's local frame (top-left origin, rotation clockwise about it).
 */
export function shapeSvg(d, scale) {
  const p = d.params || {}; const pos = d.position || {};
  const kind = SHAPE_KINDS.includes(p.kind) ? p.kind : 'band';
  const color = esc(typeof p.color === 'string' && p.color ? p.color : '#ffffff');
  const swA = typeof p.strokeWidth === 'number' && p.strokeWidth > 0 ? p.strokeWidth : 6;
  const W = Math.max(1, pos.width || 1) * scale;
  const H = (kind === 'line' ? Math.max(0.5, swA || pos.height || 4) : Math.max(1, pos.height || 1)) * scale;
  const op = d.opacity ?? 1;
  const tr = `translate(${f((pos.x || 0) * scale)} ${f((pos.y || 0) * scale)}) rotate(${f(pos.rotation || 0)})`;
  const dashAttr = (sw) => { const r = shapeDash(p.dash, sw / scale); return (r.dash ? ` stroke-dasharray="${r.dash.map((v) => f(v * scale)).join(' ')}"` : '') + (r.round ? ' stroke-linecap="round"' : ''); };
  let body = '';
  if (kind === 'line') body = `<path d="M0,${f(H / 2)}L${f(W)},${f(H / 2)}" stroke="${color}" stroke-width="${f(H)}" fill="none"${dashAttr(H)}/>`;
  else if (kind === 'rect_outline') { const sw = Math.min(swA * scale, W / 2, H / 2); body = `<rect x="${f(sw / 2)}" y="${f(sw / 2)}" width="${f(Math.max(0, W - sw))}" height="${f(Math.max(0, H - sw))}" fill="none" stroke="${color}" stroke-width="${f(sw)}" stroke-linejoin="miter"${dashAttr(sw)}/>`; }
  else if (kind === 'circle') {
    if (p.fill === false) { const sw = Math.min(swA * scale, W / 2, H / 2); body = `<ellipse cx="${f(W / 2)}" cy="${f(H / 2)}" rx="${f(Math.max(0.5, W / 2 - sw / 2))}" ry="${f(Math.max(0.5, H / 2 - sw / 2))}" fill="none" stroke="${color}" stroke-width="${f(sw)}"${dashAttr(sw)}/>`; }
    else body = `<ellipse cx="${f(W / 2)}" cy="${f(H / 2)}" rx="${f(W / 2)}" ry="${f(H / 2)}" fill="${color}"/>`;
  } else {
    let fill = color; let defs = '';
    if (p.gradient && p.gradient.from && p.gradient.to) {
      const a = ((p.gradient.angle ?? 0) * Math.PI) / 180; const c = Math.cos(a); const sn = Math.sin(a);
      const half = (Math.abs(W * c) + Math.abs(H * sn)) / 2; const id = `sg${uid += 1}`;
      defs = `<defs><linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${f(W / 2 - c * half)}" y1="${f(H / 2 - sn * half)}" x2="${f(W / 2 + c * half)}" y2="${f(H / 2 + sn * half)}"><stop offset="0" stop-color="${esc(p.gradient.from)}"/><stop offset="1" stop-color="${esc(p.gradient.to)}"/></linearGradient></defs>`;
      fill = `url(#${id})`;
    }
    body = `${defs}<rect x="0" y="0" width="${f(W)}" height="${f(H)}" fill="${fill}"/>`;
  }
  return `<g opacity="${f(op)}" transform="${tr}">${body}</g>`;
}

// ============================================================================
// Photo chrome: line borders (solid / dashed / dotted / double / gradient)
// ============================================================================
/**
 * SVG for a line border + (optional) vignette on a photo's visible rect.
 * `rect` is in PREVIEW px, `rotation` degrees about the rect's top-left (free
 * photos only), `clipD` an optional mask path (preview px, absolute) the border
 * traces. Returns '' when there is nothing to draw.
 */
export function photoChromeSvg({ border, rect, rotation, scale, mask, vignette, frameImage, fadeMask }) {
  let defs = ''; let body = '';
  const x = rect.x; const y = rect.y; const w = rect.w; const h = rect.h;
  const hasLine = border && border.style && border.style !== 'none' && border.style !== 'pattern' && border.width > 0;
  // `mask` = a shape-mask OR polygon (diagonal cell) clip spec; borders trace it.
  const shapeD = mask ? `<path d="${mask.d}" transform="translate(${f(mask.tx)} ${f(mask.ty)})"` : null;
  if (vignette > 0) {
    const cx = w / 2; const cy = h / 2; const r = Math.sqrt(cx * cx + cy * cy);
    defs += `<radialGradient id="vgn" gradientUnits="userSpaceOnUse" cx="${f(x + cx)}" cy="${f(y + cy)}" r="${f(r)}"><stop offset="0.45" stop-color="rgba(0,0,0,0)" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="${f(0.85 * Math.min(1, vignette))}"/></radialGradient>`;
    let vg;
    if (mask) { defs += `<clipPath id="vgc"><path d="${mask.d}" transform="translate(${f(mask.tx)} ${f(mask.ty)})"/></clipPath>`; vg = `<g clip-path="url(#vgc)"><rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" fill="url(#vgn)"/></g>`; }
    else vg = `<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" rx="${f((border?.radius || 0) * scale)}" fill="url(#vgn)"/>`;
    // A fading photo's vignette fades with it (as the app).
    if (fadeMask) { defs += fadeMask.defs; vg = `<g mask="url(#${fadeMask.id})">${vg}</g>`; }
    body += vg;
  }
  if (hasLine) {
    const bw = border.width * scale;
    let strokeRef = esc(border.color || '#ffffff');
    if (border.gradient) {
      const a = ((border.gradient.angle ?? 0) * Math.PI) / 180; const dx = Math.cos(a) / 2; const dy = Math.sin(a) / 2;
      defs += `<linearGradient id="bgr" x1="${f(0.5 - dx)}" y1="${f(0.5 - dy)}" x2="${f(0.5 + dx)}" y2="${f(0.5 + dy)}"><stop offset="0" stop-color="${esc(border.gradient.from)}"/><stop offset="1" stop-color="${esc(border.gradient.to)}"/></linearGradient>`;
      strokeRef = 'url(#bgr)';
    }
    const dash = border.style === 'dashed' ? ` stroke-dasharray="${f(bw * 2.2)} ${f(bw * 1.6)}"`
      : border.style === 'dotted' ? ` stroke-dasharray="0.1 ${f(bw * 1.8)}" stroke-linecap="round"` : '';
    const shape = (sw, stroke, inset = 0) => {
      if (shapeD) return `${shapeD} fill="none" stroke="${stroke}" stroke-width="${f(sw)}"${dash}/>`;
      const r = Math.max(0, (border.radius || 0) * scale - inset);
      return `<rect x="${f(x + inset)}" y="${f(y + inset)}" width="${f(Math.max(0.5, w - inset * 2))}" height="${f(Math.max(0.5, h - inset * 2))}" rx="${f(r)}" fill="none" stroke="${stroke}" stroke-width="${f(sw)}"${dash}/>`;
    };
    if (border.style === 'double' && !shapeD) {
      // App: two parallel lines, each width/3 — outer on the border edge, inner inset by 2×width.
      const lw = Math.max(1, bw / 3); const inset = 2 * bw;
      body += shape(lw, strokeRef, 0);
      if (w > inset * 2 + lw && h > inset * 2 + lw) body += shape(lw, strokeRef, inset);
    } else body += shape(bw, strokeRef);
  }
  if (frameImage) body += frameImage;
  if (!body) return '';
  const g = rotation ? ` transform="rotate(${f(rotation)} ${f(x)} ${f(y)})"` : '';
  return `${defs ? `<defs>${defs}</defs>` : ''}<g${g}>${body}</g>`;
}
