/**
 * stickerAnim.ts — ANIMATED STICKERS, PURE (add-on; contract src/types/motion.types.ts).
 * No DOM: unit-tested in motion.test.mjs.
 * -----------------------------------------------------------------------------
 * `stickerAnimAt(anim, t)` = the sticker's offset from its REST pose at `t` seconds into
 * the page: scale, move (fractions of the sticker's own size), rotation (degrees, about
 * the pivot — a fraction of its box; swing hangs from the top) and opacity. Every preset
 * is at rest at t = 0 except Pop-in (it grows in from nothing). Print, page turns and the
 * editor (not playing) draw the rest pose — i.e. the sticker exactly as without `anim`.
 */
import type { StickerAnim, StickerAnimPreset } from '@shared/motion.types';

export interface AnimPose {
  scale: number;
  /** Move, fractions of the sticker's width / height. */
  dx: number; dy: number;
  /** Degrees, clockwise. */
  rot: number;
  alpha: number;
  /** Pivot for scale / rotation, fractions of the box (0.5, 0.5 = centre). */
  px: number; py: number;
}

export const REST_POSE: AnimPose = Object.freeze({ scale: 1, dx: 0, dy: 0, rot: 0, alpha: 1, px: 0.5, py: 0.5 }) as AnimPose;

export const STICKER_ANIMS: { id: StickerAnimPreset; label: string }[] = [
  { id: 'pulse', label: 'Pulse' }, { id: 'bounce', label: 'Bounce' }, { id: 'float', label: 'Float' },
  { id: 'swing', label: 'Swing' }, { id: 'spin', label: 'Spin' }, { id: 'twinkle', label: 'Twinkle' },
  { id: 'popin', label: 'Pop-in' }, { id: 'wiggle', label: 'Wiggle' },
];
const PRESETS = new Set(STICKER_ANIMS.map((a) => a.id));

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** A stored anim cleaned up (unknown preset → null = no animation). */
export function normalizeAnim(a: StickerAnim | null | undefined): StickerAnim | null {
  if (!a || !PRESETS.has(a.preset)) return null;
  const out: StickerAnim = { preset: a.preset };
  if (typeof a.speed === 'number' && Number.isFinite(a.speed) && a.speed !== 1) out.speed = clamp(a.speed, 0.25, 3);
  return out;
}

/** easeOutBack: overshoots a little, then settles at 1. */
function easeOutBack(x: number): number {
  const c1 = 1.70158; const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

/** The pose at `t` seconds (≥ 0). No / unknown anim → the rest pose. */
export function stickerAnimAt(anim: StickerAnim | null | undefined, t: number): AnimPose {
  const a = normalizeAnim(anim);
  if (!a) return { ...REST_POSE };
  const k = a.speed ?? 1;
  const T = Math.max(0, t) * k;
  const pose: AnimPose = { ...REST_POSE };
  switch (a.preset) {
    case 'pulse': pose.scale = 1 + 0.08 * Math.sin(TAU * 1.1 * T); break;
    case 'bounce': {
      const h = Math.abs(Math.sin(Math.PI * 1.2 * T));
      pose.dy = -0.18 * h;
      pose.scale = 1 - 0.04 * (1 - h) * (T > 0 ? 1 : 0); // a tiny squash on landing
      pose.py = 1;
      break;
    }
    case 'float': pose.dy = 0.06 * Math.sin(TAU * 0.35 * T); pose.dx = 0.03 * Math.sin(TAU * 0.23 * T); break;
    case 'swing': pose.rot = 12 * Math.sin(TAU * 0.7 * T); pose.px = 0.5; pose.py = 0; break;
    case 'spin': pose.rot = (90 * T) % 360; break;
    case 'twinkle': {
      const w = 0.5 + 0.5 * Math.cos(TAU * 0.9 * T);
      pose.alpha = 0.35 + 0.65 * w; pose.scale = 0.9 + 0.1 * w;
      break;
    }
    case 'popin': {
      const p = clamp(T / 0.6, 0, 1);
      pose.scale = p <= 0 ? 0 : Math.max(0, easeOutBack(p));
      pose.alpha = clamp(p * 3, 0, 1);
      break;
    }
    case 'wiggle': {
      // Short wiggles every 2 s (rest in between).
      const ph = T % 2;
      const env = ph < 0.6 ? Math.sin((Math.PI * ph) / 0.6) : 0;
      pose.rot = 9 * env * Math.sin(TAU * 4 * ph);
      break;
    }
    default: break;
  }
  return pose;
}
