/**
 * borderFrames.ts
 * -----------------------------------------------------------------------------
 * Decorative SVG photo borders ("frames"). Unlike the simple stroked-rectangle
 * borders, these draw a repeating motif around the photo's perimeter — e.g. the
 * scalloped fan/shell band, spaced dots, Greek key, rope, vine, etc.
 *
 * Each border is an EDGE MOTIF that tiles along an edge. We generate the full
 * frame SVG at the photo frame's exact pixel size (so the motif tiles cleanly
 * and is NOT stretched), then place it as an image on the frame. The art is
 * themeable: `{color}` is the border colour (usually the theme accent).
 *
 * To add a new border: add an entry to BORDER_FRAMES and an `edge()` case below
 * (tiled edge motifs), or a `wholeFrame()` case (art drawn for the whole frame:
 * corner ornaments, consistent lighting, outset lines, shape-mask tracing).
 */

export interface BorderFrameDef {
  id: string;
  label: string;
  /** Suggested band thickness as a multiple of the border `width`. */
  thicknessFactor?: number;
  /** Drawn by `wholeFrame()` instead of tiling `edge()` along each side. */
  whole?: boolean;
  /** Traces shape masks (arch, circle…) itself; others fall back to a dotted mask outline. */
  followsMask?: boolean;
  /** Fine-art frame: listed first, under "Elegant", in the frame picker. */
  elegant?: boolean;
}

export const BORDER_FRAMES: BorderFrameDef[] = [
  { id: 'scallop_fan', label: 'Scallop Fan', thicknessFactor: 1.6 },
  { id: 'scallop', label: 'Scallops', thicknessFactor: 1.4 },
  { id: 'dots', label: 'Spaced Dots', thicknessFactor: 1.0 },
  { id: 'dashes', label: 'Dashes', thicknessFactor: 0.8 },
  { id: 'zigzag', label: 'Zigzag', thicknessFactor: 1.0 },
  { id: 'wave', label: 'Wave', thicknessFactor: 1.0 },
  { id: 'greek_key', label: 'Greek Key', thicknessFactor: 1.1 },
  { id: 'rope', label: 'Rope', thicknessFactor: 1.0 },
  { id: 'beads', label: 'Beads', thicknessFactor: 1.0 },
  { id: 'deco_lines', label: 'Deco Lines', thicknessFactor: 0.9 },
  { id: 'vine', label: 'Leaf Vine', thicknessFactor: 1.3 },
  { id: 'hearts', label: 'Hearts', thicknessFactor: 1.1 },
  { id: 'triangles', label: 'Triangles', thicknessFactor: 1.0 },
  { id: 'washi_tape', label: 'Washi Tape', thicknessFactor: 1.2 },
  { id: 'film_strip', label: 'Film Strip', thicknessFactor: 1.2 },
  { id: 'studs', label: 'Studs', thicknessFactor: 1.0 },
  { id: 'pinstripe', label: 'Pinstripe', thicknessFactor: 0.7 },
  // Refined / fine-art frames.
  { id: 'gold_foil', elegant: true, label: 'Gold Foil', thicknessFactor: 0.9, whole: true, followsMask: true },
  { id: 'offset_hairline', elegant: true, label: 'Floating Hairline', thicknessFactor: 1, whole: true, followsMask: true },
  { id: 'double_hairline', elegant: true, label: 'Double Hairline', thicknessFactor: 0.8, whole: true, followsMask: true },
  { id: 'laurel', elegant: true, label: 'Laurel', thicknessFactor: 1.2 },
  { id: 'pearl', elegant: true, label: 'Pearls', thicknessFactor: 0.9, whole: true, followsMask: true },
  { id: 'filigree', elegant: true, label: 'Filigree', thicknessFactor: 1.4, whole: true, followsMask: true },
];

const BY_ID = new Map(BORDER_FRAMES.map((b) => [b.id, b]));

/** Frames grouped for the picker: fine-art frames first, then the classic patterned bands. */
export const BORDER_FRAME_GROUPS: { name: string; frames: BorderFrameDef[] }[] = [
  { name: 'Elegant', frames: BORDER_FRAMES.filter((b) => b.elegant) },
  { name: 'Classic', frames: BORDER_FRAMES.filter((b) => !b.elegant) },
];
export function getBorderFrame(id: string): BorderFrameDef | undefined { return BY_ID.get(id); }

/** Repeat a per-tile motif across an edge of length `len`, fitting whole tiles.
 *  Tile count is capped so very large frames can't produce a huge SVG string. */
function rep(len: number, tile: number, fn: (x: number, w: number) => string): string {
  const count = Math.min(80, Math.max(1, Math.round(len / Math.max(1, tile))));
  const w = len / count;
  let s = '';
  for (let i = 0; i < count; i += 1) s += fn(i * w, w);
  return s;
}

/**
 * Build one edge band, drawn along x ∈ [0, len], occupying y ∈ [0, t], with the
 * motif pointing DOWN (= inward once the band is rotated onto each side).
 */
function edge(id: string, len: number, t: number, c: string): string {
  const hl = 'rgba(255,255,255,0.85)'; // highlight for the fan rays
  switch (id) {
    case 'scallop_fan': {
      const bar = Math.max(2, t * 0.16);
      let s = `<rect x="0" y="0" width="${len}" height="${bar}" fill="${c}"/>`;
      s += rep(len, t * 0.95, (x, w) => {
        const cx = x + w / 2; const top = bar; const depth = t - bar - 1;
        let g = `<path d="M ${f(x)} ${f(top)} Q ${f(cx)} ${f(top + depth * 1.5)} ${f(x + w)} ${f(top)} Z" fill="${c}"/>`;
        const rays = 6;
        for (let k = 0; k <= rays; k += 1) {
          const ex = x + (k / rays) * w;
          g += `<line x1="${f(cx)}" y1="${f(top + 1)}" x2="${f(ex)}" y2="${f(top + depth * 0.9)}" stroke="${hl}" stroke-width="0.8" stroke-linecap="round"/>`;
        }
        g += `<circle cx="${f(cx)}" cy="${f(top + 1.5)}" r="1.3" fill="${hl}"/>`;
        return g;
      });
      return s;
    }
    case 'scallop': {
      const bar = Math.max(2, t * 0.14);
      let s = `<rect x="0" y="0" width="${len}" height="${bar}" fill="${c}"/>`;
      s += rep(len, t * 0.9, (x, w) => {
        const cx = x + w / 2; const depth = t - bar;
        return `<path d="M ${f(x)} ${f(bar)} Q ${f(cx)} ${f(bar + depth * 1.4)} ${f(x + w)} ${f(bar)} Z" fill="${c}"/>`;
      });
      return s;
    }
    case 'dots':
      return rep(len, t * 0.9, (x, w) => `<circle cx="${f(x + w / 2)}" cy="${f(t / 2)}" r="${f(t * 0.22)}" fill="${c}"/>`);
    case 'dashes':
      return rep(len, t * 1.1, (x, w) => `<rect x="${f(x + w * 0.18)}" y="${f(t * 0.38)}" width="${f(w * 0.64)}" height="${f(t * 0.24)}" rx="${f(t * 0.12)}" fill="${c}"/>`);
    case 'zigzag':
      return `<path d="${zig(len, t * 0.92, t)}" fill="none" stroke="${c}" stroke-width="${f(Math.max(1.5, t * 0.12))}" stroke-linejoin="round" stroke-linecap="round"/>`;
    case 'wave':
      return `<path d="${wave(len, t)}" fill="none" stroke="${c}" stroke-width="${f(Math.max(1.5, t * 0.14))}" stroke-linecap="round"/>`;
    case 'greek_key':
      return rep(len, t * 1.4, (x, w) => greekKey(x, w, t, c));
    case 'rope':
      return rep(len, t * 0.7, (x, w) => `<path d="M ${f(x)} ${f(t * 0.5)} Q ${f(x + w * 0.5)} ${f(t * 0.05)} ${f(x + w)} ${f(t * 0.5)} Q ${f(x + w * 0.5)} ${f(t * 0.95)} ${f(x)} ${f(t * 0.5)} Z" fill="${c}" opacity="0.92"/>`);
    case 'beads':
      return rep(len, t * 0.8, (x, w) => `<circle cx="${f(x + w / 2)}" cy="${f(t / 2)}" r="${f(t * 0.26)}" fill="${c}"/><circle cx="${f(x + w)}" cy="${f(t / 2)}" r="${f(t * 0.1)}" fill="${c}"/>`);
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
        return `<path d="M ${f(cx)} ${f(midY)} q ${f(-lr)} ${f(-t * 0.34)} ${f(-lr * 0.3)} ${f(-t * 0.42)} q ${f(lr * 0.7)} ${f(0)} ${f(lr * 0.3)} ${f(t * 0.42)} z" fill="${c}"/>` +
               `<path d="M ${f(cx)} ${f(midY)} q ${f(lr)} ${f(t * 0.34)} ${f(lr * 0.3)} ${f(t * 0.42)} q ${f(-lr * 0.7)} ${f(0)} ${f(-lr * 0.3)} ${f(-t * 0.42)} z" fill="${c}" opacity="0.85"/>`;
      });
      return s;
    }
    case 'hearts':
      return rep(len, t * 0.95, (x, w) => {
        const s = Math.min(w, t) * 0.6; const cx = x + w / 2; const cy = t * 0.5 - s * 0.1;
        return `<path d="M ${f(cx)} ${f(cy + s * 0.78)} C ${f(cx - s)} ${f(cy + s * 0.2)} ${f(cx - s * 0.5)} ${f(cy - s * 0.35)} ${f(cx)} ${f(cy + s * 0.08)} C ${f(cx + s * 0.5)} ${f(cy - s * 0.35)} ${f(cx + s)} ${f(cy + s * 0.2)} ${f(cx)} ${f(cy + s * 0.78)} Z" fill="${c}"/>`;
      });
    case 'triangles':
      return rep(len, t * 1.0, (x, w) => `<path d="M ${f(x)} ${f(t * 0.15)} L ${f(x + w)} ${f(t * 0.15)} L ${f(x + w / 2)} ${f(t * 0.9)} Z" fill="${c}"/>`);
    case 'washi_tape':
      return rep(len, t * 1.9, (x, w) => {
        const cx = x + w / 2; const tw = w * 0.82; const th = t * 0.62;
        return `<g transform="rotate(-5 ${f(cx)} ${f(t / 2)})"><rect x="${f(cx - tw / 2)}" y="${f((t - th) / 2)}" width="${f(tw)}" height="${f(th)}" fill="${c}" opacity="0.55"/><rect x="${f(cx - tw / 2)}" y="${f((t - th) / 2)}" width="${f(tw)}" height="${f(th * 0.28)}" fill="#ffffff" opacity="0.18"/></g>`;
      });
    case 'film_strip': {
      let s = `<rect x="0" y="0" width="${len}" height="${f(t)}" fill="#141414" opacity="0.92"/>`;
      const hole = t * 0.34; const hw = hole * 0.8;
      s += rep(len, hole * 1.9, (x, w) => `<rect x="${f(x + (w - hw) / 2)}" y="${f(t * 0.5 - hole / 2)}" width="${f(hw)}" height="${f(hole)}" rx="${f(hw * 0.25)}" fill="#fdfdfd"/>`);
      return s;
    }
    case 'studs':
      return rep(len, t * 0.95, (x, w) => {
        const cx = x + w / 2; const r = t * 0.24;
        return `<circle cx="${f(cx)}" cy="${f(t / 2)}" r="${f(r)}" fill="${c}"/><circle cx="${f(cx - r * 0.3)}" cy="${f(t / 2 - r * 0.3)}" r="${f(r * 0.35)}" fill="#ffffff" opacity="0.5"/>`;
      });
    case 'pinstripe': {
      const lw = Math.max(1, t * 0.09);
      return `<rect x="0" y="${f(t * 0.32)}" width="${len}" height="${f(lw)}" fill="${c}"/><rect x="0" y="${f(t * 0.62)}" width="${len}" height="${f(lw * 0.6)}" fill="${c}" opacity="0.7"/>`;
    }
    case 'laurel': {
      // Fine stem with small laurel leaves, all flowing the same way (clockwise
      // round the frame once the edges are rotated into place). The stem stops at
      // the corner points so adjacent edges meet in a clean L.
      const midY = t * 0.5; const lw = Math.max(1, t * 0.05);
      let s = `<path d="M ${f(midY)} ${f(midY)} L ${f(len - midY)} ${f(midY)}" stroke="${c}" stroke-width="${f(lw)}" stroke-linecap="round" fill="none"/>`;
      const span = Math.max(1, len - t);
      const count = Math.min(80, Math.max(1, Math.round(span / (t * 1.15))));
      const w = span / count; const L = t * 0.5; const W = t * 0.2;
      for (let i = 0; i < count; i += 1) {
        const x = midY + i * w;
        s += `<path d="${leafPath(x + w * 0.08, midY, -28, L, W)}" fill="${c}"/>`
          + `<path d="${leafPath(x + w * 0.56, midY, 28, L * 0.96, W * 0.96)}" fill="${c}" opacity="0.85"/>`;
      }
      return s;
    }
    default:
      return `<rect x="0" y="${f(t * 0.4)}" width="${len}" height="${f(t * 0.2)}" fill="${c}"/>`;
  }
}

/** Round to 2dp to keep the generated SVG small. */
function f(n: number): number { return Math.round(n * 100) / 100; }

function zig(len: number, amp: number, t: number): string {
  const step = Math.max(6, t * 0.9);
  const count = Math.max(2, Math.round(len / step));
  const w = len / count;
  let d = `M 0 ${f(t * 0.5 + amp * 0.5)}`;
  for (let i = 0; i < count; i += 1) {
    d += ` L ${f((i + 0.5) * w)} ${f(t * 0.5 - amp * 0.5)} L ${f((i + 1) * w)} ${f(t * 0.5 + amp * 0.5)}`;
  }
  return d;
}

function wave(len: number, t: number): string {
  const step = Math.max(10, t * 1.4);
  const count = Math.max(2, Math.round(len / step));
  const w = len / count;
  let d = `M 0 ${f(t * 0.5)}`;
  for (let i = 0; i < count; i += 1) {
    const x0 = i * w; const dir = i % 2 === 0 ? -1 : 1;
    d += ` Q ${f(x0 + w * 0.5)} ${f(t * 0.5 + dir * t * 0.34)} ${f(x0 + w)} ${f(t * 0.5)}`;
  }
  return d;
}

function greekKey(x: number, w: number, t: number, c: string): string {
  const sw = Math.max(1.2, t * 0.1);
  const a = t * 0.22;
  // A simple squared meander unit.
  const d = `M ${f(x + a)} ${f(t - a)} L ${f(x + a)} ${f(a)} L ${f(x + w - a)} ${f(a)} L ${f(x + w - a)} ${f(t - a * 2)} L ${f(x + w - a * 2.4)} ${f(t - a * 2)} L ${f(x + w - a * 2.4)} ${f(a * 2)} L ${f(x + a * 2.4)} ${f(a * 2)}`;
  return `<path d="${d}" fill="none" stroke="${c}" stroke-width="${f(sw)}"/>`;
}

/** Almond leaf path from base (x,y) at angle a (deg), length L, width W. */
function leafPath(x: number, y: number, a: number, L: number, W: number): string {
  const r = (a * Math.PI) / 180; const c = Math.cos(r); const sn = Math.sin(r);
  const T = (u: number, v: number) => `${f(x + u * c - v * sn)} ${f(y + u * sn + v * c)}`;
  const h = W / 2;
  return `M ${T(0, 0)} C ${T(L * 0.25, -h * 1.3)} ${T(L * 0.68, -h * 1.1)} ${T(L, 0)} C ${T(L * 0.68, h * 1.1)} ${T(L * 0.25, h * 1.3)} ${T(0, 0)} Z`;
}

/** Mix two #rrggbb / #rgb colours (non-hex input is returned unchanged). */
function mix(color: string, toward: string, k: number): string {
  const rgb = (cc: string): number[] | null => {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(cc.trim());
    if (!m) return null;
    const hx = m[1].length === 3 ? m[1].split('').map((ch) => ch + ch).join('') : m[1];
    const n = parseInt(hx, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const a = rgb(color); const b = rgb(toward);
  if (!a || !b) return color;
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, '0')).join('')}`;
}

/** Foil gradient (dark → light → base → light → dark) derived from one colour. */
function foilGradient(id: string, w: number, h: number, c: string): string {
  const d = mix(c, '#000000', 0.3); const l = mix(c, '#ffffff', 0.55);
  return `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${f(w)}" y2="${f(h)}">`
    + `<stop offset="0" stop-color="${d}"/><stop offset="0.3" stop-color="${l}"/><stop offset="0.5" stop-color="${c}"/>`
    + `<stop offset="0.72" stop-color="${l}"/><stop offset="1" stop-color="${d}"/></linearGradient>`;
}

/** Options for whole-frame art. */
export interface FrameOpts {
  /** Gap between the photo edge and an OUTSET line (offset_hairline). Defaults to the thickness. */
  gap?: number;
  /** Shape-mask outline generator (path data fitted to a w×h box at 0,0). When set, the art traces it. */
  maskPath?: (w: number, h: number) => string;
}

/** Rendered frame art. `outset` = how far the SVG extends beyond the photo on every side (px). */
export interface BorderFrameArt { svg: string; outset: number }

/** Stroked outline at inset `i` from a w×h box (rect, or the scaled mask shape). */
function outline(w: number, h: number, i: number, stroke: string, lw: number, mask?: FrameOpts['maskPath'], extra = ''): string {
  if (mask) {
    const d = mask(Math.max(1, w - 2 * i), Math.max(1, h - 2 * i));
    return `<path d="${d}" transform="translate(${f(i)} ${f(i)})" fill="none" stroke="${stroke}" stroke-width="${f(lw)}" stroke-linejoin="round"${extra}/>`;
  }
  return `<rect x="${f(i)}" y="${f(i)}" width="${f(Math.max(1, w - 2 * i))}" height="${f(Math.max(1, h - 2 * i))}" fill="none" stroke="${stroke}" stroke-width="${f(lw)}"${extra}/>`;
}

/** Corner filigree in a 100-unit TL box; frame line runs at y = x = `L0`. */
function filigreeCorner(L0: number, sw: number, paint: string): string {
  const arm = `M 100 ${f(L0)} C 64 ${f(L0)} 44 ${f(L0)} 36 ${f(L0 + 9)} C 29 ${f(L0 + 17)} 34 ${f(L0 + 27)} 43 ${f(L0 + 25)} C 50 ${f(L0 + 23)} 49 ${f(L0 + 14)} 42 ${f(L0 + 15)}`;
  const swash = `M 72 ${f(L0)} C 64 ${f(L0 - 9)} 52 ${f(L0 - 11)} 44 ${f(L0 - 6)}`;
  const mirror = (d: string) => `<g transform="matrix(0 1 1 0 0 0)">${d}</g>`;
  const lines = `<path d="${arm}" fill="none" stroke="${paint}" stroke-width="${f(sw)}" stroke-linecap="round"/>`
    + `<path d="${swash}" fill="none" stroke="${paint}" stroke-width="${f(sw * 0.6)}" stroke-linecap="round" opacity="0.8"/>`;
  return lines + mirror(lines)
    + `<path d="M ${f(L0)} ${f(L0 - 6)} L ${f(L0 + 6)} ${f(L0)} L ${f(L0)} ${f(L0 + 6)} L ${f(L0 - 6)} ${f(L0)} Z" fill="${paint}"/>`
    + `<path d="${leafPath(L0 + 7, L0 + 7, 45, 17, 7)}" fill="${paint}"/>`
    + `<circle cx="62" cy="${f(L0 + 6)}" r="${f(sw * 0.9)}" fill="${paint}"/><circle cx="${f(L0 + 6)}" cy="62" r="${f(sw * 0.9)}" fill="${paint}"/>`;
}

/**
 * Whole-frame art for `whole` frames, at the photo's exact size (w × h).
 * Returns null for a mask the frame can't trace (caller falls back).
 */
function wholeFrame(id: string, w: number, h: number, c: string, t: number, opts: FrameOpts): BorderFrameArt | null {
  const open = (W: number, H: number, defs = '') => `<svg width="${f(W)}" height="${f(H)}" viewBox="0 0 ${f(W)} ${f(H)}" xmlns="http://www.w3.org/2000/svg">${defs ? `<defs>${defs}</defs>` : ''}`;
  const mask = opts.maskPath;
  switch (id) {
    case 'gold_foil': {
      const lo = Math.max(1.5, t * 0.14); const li = Math.max(1, t * 0.07);
      const a = lo / 2 + t * 0.06; const b = t * 0.72;
      let s = open(w, h, foilGradient('fg', w, h, c));
      s += outline(w, h, a, 'url(#fg)', lo, mask) + outline(w, h, b, 'url(#fg)', li, mask);
      if (!mask) {
        const m = (a + b) / 2; const q = t * 0.34;
        for (const [x, y] of [[m, m], [w - m, m], [w - m, h - m], [m, h - m]]) {
          s += `<rect x="${f(x - q / 2)}" y="${f(y - q / 2)}" width="${f(q)}" height="${f(q)}" fill="url(#fg)"/>`;
        }
      }
      return { svg: `${s}</svg>`, outset: 0 };
    }
    case 'offset_hairline': {
      // "Floating gallery frame": one thin line OUTSIDE the photo, `gap` away.
      const lw = Math.min(5, Math.max(1.5, t * 0.08));
      const gap = Math.max(0, opts.gap ?? t);
      const o = gap + lw; const W = w + 2 * o; const H = h + 2 * o;
      const s = open(W, H) + outline(W, H, lw / 2, c, lw, mask);
      return { svg: `${s}</svg>`, outset: o };
    }
    case 'double_hairline': {
      const lw = Math.max(1.2, t * 0.08);
      const s = open(w, h) + outline(w, h, lw / 2 + t * 0.05, c, lw, mask) + outline(w, h, t * 0.6, c, lw, mask);
      return { svg: `${s}</svg>`, outset: 0 };
    }
    case 'pearl': {
      const r = t * 0.36;
      const defs = `<radialGradient id="pr" cx="0.38" cy="0.32" r="0.72"><stop offset="0" stop-color="#FFFFFF"/><stop offset="0.4" stop-color="#FAF6EE"/>`
        + `<stop offset="0.78" stop-color="${mix('#E6DCCB', c, 0.15)}"/><stop offset="1" stop-color="${mix('#C6B89F', c, 0.25)}"/></radialGradient>`;
      let s = open(w, h, defs);
      if (mask) {
        // Pearls along any shape: round-capped zero-length dashes, then an offset highlight pass.
        const sp = 2 * r * 1.1; const dash = `stroke-dasharray="0 ${f(sp)}" stroke-linecap="round"`;
        s += outline(w, h, r, mix('#D9CDB8', c, 0.2), 2 * r, mask, ` ${dash}`);
        s += outline(w, h, r, '#FBF8F2', 2 * r * 0.82, mask, ` ${dash}`);
        s += `<g transform="translate(${f(-r * 0.22)} ${f(-r * 0.26)})" opacity="0.9">${outline(w, h, r, '#FFFFFF', r * 0.6, mask, ` ${dash}`)}</g>`;
        return { svg: `${s}</svg>`, outset: 0 };
      }
      const i = r + Math.max(0.5, t * 0.05);
      const pts: [number, number][] = [];
      const run = (x0: number, y0: number, x1: number, y1: number) => {
        const L = Math.hypot(x1 - x0, y1 - y0);
        const n = Math.max(1, Math.round(L / (2 * r * 1.1)));
        for (let k = 0; k < n; k += 1) pts.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
      };
      run(i, i, w - i, i); run(w - i, i, w - i, h - i); run(w - i, h - i, i, h - i); run(i, h - i, i, i);
      const step = Math.max(1, Math.ceil(pts.length / 900)); // keep the SVG bounded on huge frames
      for (let k = 0; k < pts.length; k += step) {
        const [x, y] = pts[k];
        s += `<circle cx="${f(x)}" cy="${f(y + r * 0.12)}" r="${f(r)}" fill="#6E5C40" opacity="0.12"/>`
          + `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="url(#pr)"/>`
          + `<ellipse cx="${f(x - r * 0.3)}" cy="${f(y - r * 0.34)}" rx="${f(r * 0.26)}" ry="${f(r * 0.17)}" fill="#FFFFFF" opacity="0.9"/>`;
      }
      return { svg: `${s}</svg>`, outset: 0 };
    }
    case 'filigree': {
      const lw = Math.max(1.2, t * 0.07); const L = t * 0.35;
      let s = open(w, h, foilGradient('fg', w, h, c));
      if (mask) return { svg: `${s}${outline(w, h, L, 'url(#fg)', lw, mask)}</svg>`, outset: 0 };
      const S = Math.min(t * 2.4, Math.min(w, h) / 2.2); const k = S / 100;
      // Plain straight edges between the corner ornaments.
      s += `<path d="M ${f(S)} ${f(L)} H ${f(w - S)} M ${f(w - L)} ${f(S)} V ${f(h - S)} M ${f(w - S)} ${f(h - L)} H ${f(S)} M ${f(L)} ${f(h - S)} V ${f(S)}" fill="none" stroke="url(#fg)" stroke-width="${f(lw)}" stroke-linecap="round"/>`;
      const corner = filigreeCorner(L / k, lw / k, 'url(#fg)');
      s += `<g transform="scale(${f(k)})">${corner}</g>`;
      s += `<g transform="translate(${f(w)} 0) rotate(90) scale(${f(k)})">${corner}</g>`;
      s += `<g transform="translate(${f(w)} ${f(h)}) rotate(180) scale(${f(k)})">${corner}</g>`;
      s += `<g transform="translate(0 ${f(h)}) rotate(270) scale(${f(k)})">${corner}</g>`;
      return { svg: `${s}</svg>`, outset: 0 };
    }
    default:
      return null;
  }
}

/**
 * Build the full decorative border-frame SVG sized to the frame (w × h), with a
 * transparent centre. The four edges reuse the same motif, rotated onto each
 * side, so the motif always points inward.
 */
export function borderFrameSvg(id: string, w: number, h: number, color: string, thickness: number): string {
  const t = Math.max(6, thickness);
  const top = edge(id, w, t, color);
  const bottom = edge(id, w, t, color);
  const left = edge(id, h, t, color);
  const right = edge(id, h, t, color);
  return `<svg width="${f(w)}" height="${f(h)}" viewBox="0 0 ${f(w)} ${f(h)}" xmlns="http://www.w3.org/2000/svg">`
    + `<g>${top}</g>`
    + `<g transform="translate(${f(w)} ${f(h)}) rotate(180)">${bottom}</g>`
    + `<g transform="translate(0 ${f(h)}) rotate(-90)">${left}</g>`
    + `<g transform="translate(${f(w)} 0) rotate(90)">${right}</g>`
    + `</svg>`;
}

/**
 * Frame art for any frame id at the photo's size. With `opts.maskPath`, returns
 * null unless the frame can trace masks (`followsMask`) — the caller then draws
 * its dotted mask-outline fallback.
 */
export function borderFrameArt(id: string, w: number, h: number, color: string, thickness: number, opts: FrameOpts = {}): BorderFrameArt | null {
  const def = BY_ID.get(id);
  if (!def) return null;
  if (opts.maskPath && !def.followsMask) return null;
  const t = Math.max(6, thickness);
  if (def.whole) return wholeFrame(id, w, h, color, t, opts);
  return { svg: borderFrameSvg(id, w, h, color, t), outset: 0 };
}

/** Data URL for a border frame at a given size + colour (no outset / mask support — see borderFrameArt). */
export function borderFrameDataUrl(id: string, w: number, h: number, color: string, thickness: number): string | null {
  const art = borderFrameArt(id, w, h, color, thickness);
  return art ? `data:image/svg+xml;utf8,${encodeURIComponent(art.svg)}` : null;
}
