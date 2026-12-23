/**
 * overlays.ts — PAGE MOTION overlays, the PURE part (add-on; contract src/types/motion.types.ts).
 * No DOM: unit-tested in motion.test.mjs. Drawing lives in overlayDraw.ts.
 * -----------------------------------------------------------------------------
 * Every overlay is a set of particles made from its SEED (mulberry32), so the first
 * frame and every replay look exactly the same. A particle's state is a closed-form
 * function of time (no step-by-step simulation): `particleAt(kind, p, t)` is the same
 * for the same inputs whatever frames were drawn before — Preview, Save video, the
 * editor and print (t = 0) all agree.
 * Coordinates are FRACTIONS of the page (x of the width, y of the height); sizes are
 * fractions of the page's SHORT side. Particle counts are capped per kind.
 */
import type { OverlayKind, OverlaySpec } from '@shared/motion.types';

/** Seeded PRNG (mulberry32): same seed → same sequence. Returns a function in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface OverlayKindDef {
  label: string;
  /** Particles at density 1 (the cap). */
  max: number;
  /** Default colours (one picked per particle). */
  colors: string[];
  /** Sideways drift applies. */
  wind: boolean;
  /** Default density for a new overlay. */
  density: number;
  /** Wrap margin (fraction of the page) so particles leave / enter off-page. */
  margin: number;
  /** Composite operation for drawing. */
  blend?: 'lighter' | 'screen';
}

export const OVERLAY_KINDS: Record<OverlayKind, OverlayKindDef> = {
  snow: { label: 'Snow', max: 320, colors: ['#ffffff'], wind: true, density: 0.5, margin: 0.04 },
  rain: { label: 'Rain', max: 240, colors: ['#cfd8e6'], wind: true, density: 0.5, margin: 0.08 },
  sparkles: { label: 'Sparkles', max: 110, colors: ['#ffe9a8', '#ffffff', '#ffd36b'], wind: false, density: 0.5, margin: 0.02, blend: 'lighter' },
  confetti: { label: 'Confetti', max: 150, colors: ['#ff4d6d', '#ffd166', '#06d6a0', '#4cc9f0', '#b388ff', '#ff9f1c'], wind: true, density: 0.5, margin: 0.05 },
  hearts: { label: 'Hearts', max: 36, colors: ['#ff5c8a', '#ff8fab', '#e63962', '#ffb3c6'], wind: true, density: 0.5, margin: 0.06 },
  petals: { label: 'Petals', max: 56, colors: ['#ffc2d4', '#ffb3c6', '#ffd6e0', '#f8a5c2'], wind: true, density: 0.5, margin: 0.06 },
  leaves: { label: 'Leaves', max: 36, colors: ['#e0812f', '#c8553d', '#d9a441', '#9c4a1a', '#b5651d'], wind: true, density: 0.5, margin: 0.08 },
  bubbles: { label: 'Bubbles', max: 44, colors: ['#dff6ff'], wind: true, density: 0.5, margin: 0.06 },
  bokeh: { label: 'Bokeh lights', max: 26, colors: ['#ffd27f', '#ffb86b', '#fff1c1', '#ff9eb5'], wind: false, density: 0.5, margin: 0.12, blend: 'screen' },
  fireflies: { label: 'Fireflies', max: 48, colors: ['#eaff7a', '#ffe680', '#c9ff6b'], wind: false, density: 0.5, margin: 0.02, blend: 'lighter' },
  lightleak: { label: 'Light leak', max: 3, colors: ['#ff8a3d', '#ff4f5e', '#ffc46b'], wind: false, density: 1, margin: 0.3, blend: 'screen' },
  fog: { label: 'Fog', max: 9, colors: ['#ffffff'], wind: true, density: 0.7, margin: 0.6 },
};

export const OVERLAY_ORDER: OverlayKind[] = ['snow', 'rain', 'sparkles', 'confetti', 'hearts', 'petals', 'leaves', 'bubbles', 'bokeh', 'fireflies', 'lightleak', 'fog'];
/** Overlays per page (performance cap). */
export const MAX_OVERLAYS = 6;

/** A particle's fixed (seeded) parameters. All in 0..1 unless noted. */
export interface Particle {
  x0: number; y0: number;
  /** depth / size factor */
  z: number;
  /** phase, radians */
  ph: number;
  /** speed variation 0.7..1.3 */
  sp: number;
  /** extra random */
  q: number;
  /** colour index */
  c: number;
}

/** The state of one particle at time t. */
export interface ParticleState {
  x: number; y: number;
  /** Radius (fraction of the page's short side). */
  r: number;
  /** Rotation (radians). */
  rot: number;
  /** Squash for flipping confetti / petals (−1..1). */
  flip: number;
  alpha: number;
  color: string;
}

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** v wrapped into [lo, hi). */
export function wrap(v: number, lo: number, hi: number): number {
  const span = hi - lo;
  if (!(span > 0)) return lo;
  return ((((v - lo) % span) + span) % span) + lo;
}
const kindSalt = (k: OverlayKind) => [...k].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0, 2166136261);

/** Clean, in-range copy of a spec (bad / missing numbers → defaults). */
export function normalizeOverlay(s: OverlaySpec): OverlaySpec {
  const def = OVERLAY_KINDS[s.kind] ?? OVERLAY_KINDS.snow;
  const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? clamp(v, lo, hi) : d);
  const out: OverlaySpec = {
    id: String(s.id), kind: OVERLAY_KINDS[s.kind] ? s.kind : 'snow',
    density: num(s.density, def.density, 0.05, 1), speed: num(s.speed, 1, 0.2, 3), size: num(s.size, 1, 0.3, 3),
    opacity: num(s.opacity, 1, 0, 1), seed: Math.floor(num(s.seed, 1, 0, 2 ** 31)),
  };
  if (typeof s.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(s.color)) out.color = s.color;
  if (def.wind && typeof s.wind === 'number' && Number.isFinite(s.wind) && s.wind !== 0) out.wind = clamp(s.wind, -1, 1);
  if (typeof s.mask === 'string' && s.mask) out.mask = s.mask;
  if (s.hidden) out.hidden = true;
  return out;
}

/** How many particles an overlay draws (≥ 1, ≤ the kind's cap). */
export function particleCount(s: Pick<OverlaySpec, 'kind' | 'density'>): number {
  const def = OVERLAY_KINDS[s.kind] ?? OVERLAY_KINDS.snow;
  return Math.max(1, Math.min(def.max, Math.round(def.max * clamp(s.density ?? def.density, 0, 1))));
}

/**
 * The seeded particles of an overlay. Always generates the kind's FULL cap and returns
 * the first `particleCount` — so changing the density adds / removes particles without
 * reshuffling the others.
 */
export function overlayParticles(s: Pick<OverlaySpec, 'kind' | 'density' | 'seed'>): Particle[] {
  const def = OVERLAY_KINDS[s.kind] ?? OVERLAY_KINDS.snow;
  const rnd = mulberry32(((s.seed >>> 0) ^ kindSalt(s.kind)) >>> 0);
  const all: Particle[] = [];
  for (let i = 0; i < def.max; i += 1) {
    all.push({ x0: rnd(), y0: rnd(), z: rnd(), ph: rnd() * TAU, sp: 0.7 + rnd() * 0.6, q: rnd(), c: Math.floor(rnd() * def.colors.length) });
  }
  return all.slice(0, particleCount(s));
}

type Params = Pick<OverlaySpec, 'kind' | 'speed' | 'size' | 'wind' | 'color'>;

/**
 * Particle `p` of an overlay at time `t` (seconds). `aspect` = page width / height
 * (keeps sideways speeds visually equal to vertical ones).
 */
export function particleAt(s: Params, p: Particle, t: number, aspect = 1.5): ParticleState {
  const def = OVERLAY_KINDS[s.kind] ?? OVERLAY_KINDS.snow;
  const speed = clamp(s.speed ?? 1, 0.05, 5);
  const size = clamp(s.size ?? 1, 0.1, 5);
  const wind = def.wind ? clamp(s.wind ?? 0, -1, 1) : 0;
  const color = s.color ?? def.colors[p.c % def.colors.length];
  const m = def.margin;
  const T = t * speed; // time in "speed units"
  const ax = 1 / Math.max(0.2, aspect); // sideways fraction per vertical fraction
  const fall = (vy: number, sway: number, swayHz: number, vxExtra = 0) => ({
    x: wrap(p.x0 + (wind * 0.12 * (0.5 + p.z) + vxExtra) * ax * T + sway * ax * Math.sin(T * swayHz * p.sp + p.ph), -m, 1 + m),
    y: wrap(p.y0 + vy * T, -m, 1 + m),
  });
  switch (s.kind) {
    case 'rain': {
      const vy = (0.9 + 0.5 * p.z) * p.sp;
      const { x, y } = fall(vy, 0, 0, wind * 0.25);
      // rot = the streak's lean from vertical (its direction of travel).
      return { x, y, r: (0.025 + 0.03 * p.z) * size, rot: Math.atan2(wind * 0.37, 1.1 + 0.5 * p.z), flip: 1, alpha: 0.25 + 0.3 * p.z, color };
    }
    case 'sparkles': {
      const tw = Math.sin(T * 2.2 * p.sp + p.ph);
      return { x: p.x0, y: p.y0, r: (0.004 + 0.009 * p.z) * size * (0.6 + 0.4 * Math.max(0, tw)), rot: T * 0.4 * (p.q - 0.5), flip: 1, alpha: Math.pow(Math.max(0, tw), 2), color };
    }
    case 'confetti': {
      const { x, y } = fall((0.07 + 0.07 * p.z) * p.sp, 0.025, 1.8);
      return { x, y, r: (0.005 + 0.004 * p.z) * size, rot: p.ph + T * (1 + 2 * p.q) * (p.q > 0.5 ? 1 : -1), flip: Math.cos(T * (3 + 4 * p.q) + p.ph), alpha: 0.95, color };
    }
    case 'hearts': {
      const { x, y } = fall(-(0.035 + 0.04 * p.z) * p.sp, 0.02, 1.1);
      return { x, y, r: (0.008 + 0.012 * p.z) * size, rot: 0.25 * Math.sin(T * 1.3 + p.ph), flip: 1, alpha: 0.55 + 0.4 * p.z, color };
    }
    case 'petals': case 'leaves': {
      const big = s.kind === 'leaves' ? 1.5 : 1;
      const { x, y } = fall((0.035 + 0.04 * p.z) * p.sp, 0.035, 0.9);
      return { x, y, r: (0.006 + 0.007 * p.z) * size * big, rot: p.ph + T * (0.6 + 1.2 * p.q) * (p.q > 0.5 ? 1 : -1), flip: Math.cos(T * (1 + 1.5 * p.q) + p.ph), alpha: 0.9, color };
    }
    case 'bubbles': {
      const { x, y } = fall(-(0.03 + 0.05 * p.z) * p.sp, 0.015, 1.4);
      return { x, y, r: (0.006 + 0.016 * p.z) * size, rot: 0, flip: 1, alpha: 0.55, color };
    }
    case 'bokeh': {
      const x = wrap(p.x0 + 0.012 * ax * Math.sin(T * 0.21 * p.sp + p.ph) + 0.004 * ax * T * (p.q - 0.5), -m, 1 + m);
      const y = wrap(p.y0 + 0.012 * Math.cos(T * 0.17 * p.sp + p.ph) - 0.006 * T * p.q, -m, 1 + m);
      return { x, y, r: (0.025 + 0.05 * p.z) * size, rot: 0, flip: 1, alpha: 0.22 + 0.22 * (0.5 + 0.5 * Math.sin(T * 0.6 * p.sp + p.ph)), color };
    }
    case 'fireflies': {
      const x = p.x0 + 0.045 * ax * Math.sin(T * 0.45 * p.sp + p.ph) + 0.02 * ax * Math.sin(T * 1.1 * p.sp + 2 * p.ph);
      const y = p.y0 + 0.04 * Math.cos(T * 0.38 * p.sp + p.ph) + 0.02 * Math.sin(T * 0.9 * p.sp + 3 * p.ph);
      const blink = Math.max(0, Math.sin(T * 1.2 * p.sp + p.ph));
      return { x, y, r: (0.005 + 0.006 * p.z) * size, rot: 0, flip: 1, alpha: 0.15 + 0.85 * blink * blink, color };
    }
    case 'lightleak': {
      // Big warm glows sliding slowly along the page edges.
      const edge = p.c % 2 === 0 ? 0 : 1;
      const x = edge === 0 ? 0.1 + 0.8 * (0.5 + 0.5 * Math.sin(T * 0.12 * p.sp + p.ph)) : (p.x0 < 0.5 ? -0.05 : 1.05);
      const y = edge === 0 ? (p.y0 < 0.5 ? -0.05 : 1.05) : 0.1 + 0.8 * (0.5 + 0.5 * Math.sin(T * 0.1 * p.sp + p.ph));
      return { x, y, r: (0.35 + 0.3 * p.z) * size, rot: 0, flip: 1, alpha: 0.3 + 0.2 * (0.5 + 0.5 * Math.sin(T * 0.35 + p.ph)), color };
    }
    case 'fog': {
      const x = wrap(p.x0 + (0.012 + 0.015 * p.z + wind * 0.04) * ax * T, -m, 1 + m);
      const y = 0.15 + 0.8 * p.y0 + 0.02 * Math.sin(T * 0.2 + p.ph);
      return { x, y, r: (0.22 + 0.2 * p.z) * size, rot: 0, flip: 1, alpha: 0.1 + 0.12 * p.z, color };
    }
    case 'snow': default: {
      const { x, y } = fall((0.035 + 0.075 * p.z) * p.sp, 0.012, 0.8);
      return { x, y, r: (0.0018 + 0.0055 * p.z) * size, rot: 0, flip: 1, alpha: 0.5 + 0.5 * p.z, color };
    }
  }
}

/** A fresh overlay of `kind` (defaults + a random seed). */
export function newOverlay(kind: OverlayKind, id: string, seed = Math.floor(Math.random() * 2 ** 31)): OverlaySpec {
  return normalizeOverlay({ id, kind, density: OVERLAY_KINDS[kind].density, speed: 1, size: 1, opacity: 1, seed });
}
