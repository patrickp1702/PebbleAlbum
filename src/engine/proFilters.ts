/**
 * proFilters.ts
 * -----------------------------------------------------------------------------
 * Four "pro" photo-adjust operations Fabric has no equivalent of, as custom
 * Fabric filters with a WebGL shader AND a Canvas2D fallback that compute the
 * SAME maths (the MCP preview mirrors it in mcp/pebble-mcp-server.mjs — keep the
 * constants in sync):
 *
 *  - Whites / Blacks (−1..1)  → `ProTone`: a per-channel tone curve.
 *      whites: c' = c·(1 + 0.30·w·c²)   moves the white point (+ toward clipping)
 *      blacks: c' = c + 0.25·b·(1−c)³   moves the black point (− deepens, + lifts)
 *  - Vibrance (−1..1)         → `ProVibrance`: saturation scaled about luma by
 *      1 + v·weight·(1 − 0.75·skin). weight = (1−S)^1.5 for v>0 (dull colours get
 *      the boost, saturated ones almost none) and 0.25+0.75·S for v<0 (the most
 *      saturated colours are pulled back first). skin = 1 for hue 10–50°, fading
 *      to 0 by ±18° further out, so faces never turn orange.
 *  - Clarity (−1..1)          → `ProClarity`: mid-tone local contrast. A wide
 *      (4 % of the long side) gaussian-ish luma blur B; Δ = (L−B)/(1+2.5|L−B|)
 *      (soft limit → no hard halos); every channel += 1.1·clarity·4L(1−L)·Δ, so
 *      only mid-tones are touched and chroma is preserved. Negative = soften.
 */
import { filters } from 'fabric';
type T2DPipelineState = { imageData: ImageData };
type TWebGLUniformLocationMap = Record<string, WebGLUniformLocation | null>;

const { BaseFilter } = filters as unknown as { BaseFilter: new (o?: object) => any };

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (a: number, b: number, x: number) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

// ---- Tone (whites / blacks) --------------------------------------------------
export const WHITES_K = 0.30;
export const BLACKS_K = 0.25;
export function toneCurve(c: number, whites: number, blacks: number): number {
  let v = c + BLACKS_K * blacks * Math.pow(1 - c, 3);
  v = v * (1 + WHITES_K * whites * v * v);
  return clamp01(v);
}

// ---- Vibrance ----------------------------------------------------------------
/** Returns the new [r,g,b] (0..1) for vibrance `v`. */
export function vibrancePixel(r: number, g: number, b: number, v: number, out: number[]): void {
  const mx = Math.max(r, g, b); const mn = Math.min(r, g, b); const d = mx - mn;
  if (d < 1e-5) { out[0] = r; out[1] = g; out[2] = b; return; }
  const s = d / mx;
  let h: number;
  if (mx === r) { h = (g - b) / d; if (h < 0) h += 6; } else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
  h *= 60;
  let dh = Math.abs(h - 30); if (dh > 180) dh = 360 - dh;
  const skin = 1 - smoothstep(20, 38, dh);
  const weight = v > 0 ? Math.pow(1 - s, 1.5) : 0.25 + 0.75 * s;
  const f = 1 + v * weight * (1 - 0.75 * skin);
  const L = 0.299 * r + 0.587 * g + 0.114 * b;
  out[0] = clamp01(L + (r - L) * f); out[1] = clamp01(L + (g - L) * f); out[2] = clamp01(L + (b - L) * f);
}

// ---- Clarity -----------------------------------------------------------------
const CLARITY_RADIUS = 0.04; // fraction of the long side
const CLARITY_RINGS = [0.33, 0.66, 1.0];
const CLARITY_PER_RING = 12;
/** Blur taps in units of the radius: [dx, dy, weight] (centre first). */
export const CLARITY_TAPS: Array<[number, number, number]> = (() => {
  const t: Array<[number, number, number]> = [[0, 0, 1]];
  CLARITY_RINGS.forEach((r, ri) => {
    const w = Math.exp(-(r * r) / (2 * 0.45 * 0.45));
    for (let i = 0; i < CLARITY_PER_RING; i += 1) {
      const a = ((i + (ri % 2) * 0.5) / CLARITY_PER_RING) * Math.PI * 2;
      t.push([Math.cos(a) * r, Math.sin(a) * r, w]);
    }
  });
  return t;
})();
export const clarityDelta = (L: number, B: number) => { const d = L - B; return (d / (1 + 2.5 * Math.abs(d))) * 4 * L * (1 - L); };

/** Apply clarity in place on straight RGBA bytes (CPU path, also used for previews). */
export function applyClarityRGBA(data: Uint8ClampedArray, w: number, h: number, clarity: number): void {
  const long = Math.max(w, h);
  const sc = Math.min(1, 800 / long);
  const sw = Math.max(1, Math.round(w * sc)); const sh = Math.max(1, Math.round(h * sc));
  const small = new Float32Array(sw * sh); const cnt = new Float32Array(sw * sh);
  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / h));
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4; const sx = Math.min(sw - 1, Math.floor((x * sw) / w));
      small[sy * sw + sx] += (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255; cnt[sy * sw + sx] += 1;
    }
  }
  for (let k = 0; k < small.length; k += 1) small[k] = cnt[k] ? small[k] / cnt[k] : 0;
  const R = CLARITY_RADIUS * Math.max(sw, sh);
  const sample = (fx: number, fy: number) => { // bilinear, clamped
    const x = Math.min(sw - 1, Math.max(0, fx)); const y = Math.min(sh - 1, Math.max(0, fy));
    const x0 = Math.floor(x); const y0 = Math.floor(y); const x1 = Math.min(sw - 1, x0 + 1); const y1 = Math.min(sh - 1, y0 + 1);
    const tx = x - x0; const ty = y - y0;
    return (small[y0 * sw + x0] * (1 - tx) + small[y0 * sw + x1] * tx) * (1 - ty) + (small[y1 * sw + x0] * (1 - tx) + small[y1 * sw + x1] * tx) * ty;
  };
  // Pre-blur the (small) luma once; full-res pixels then just look it up.
  const blurred = new Float32Array(sw * sh);
  let wsum = 0; for (const t of CLARITY_TAPS) wsum += t[2];
  for (let y = 0; y < sh; y += 1) {
    for (let x = 0; x < sw; x += 1) {
      let a = 0; for (const t of CLARITY_TAPS) a += sample(x + t[0] * R, y + t[1] * R) * t[2];
      blurred[y * sw + x] = a / wsum;
    }
  }
  const amt = 1.1 * clarity;
  for (let y = 0; y < h; y += 1) {
    const fy = ((y + 0.5) * sh) / h - 0.5;
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4; const fx = ((x + 0.5) * sw) / w - 0.5;
      const L = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
      const x0 = Math.min(sw - 1, Math.max(0, Math.floor(fx))); const y0 = Math.min(sh - 1, Math.max(0, Math.floor(fy)));
      const x1 = Math.min(sw - 1, x0 + 1); const y1 = Math.min(sh - 1, y0 + 1);
      const tx = Math.min(1, Math.max(0, fx - x0)); const ty = Math.min(1, Math.max(0, fy - y0));
      const B = (blurred[y0 * sw + x0] * (1 - tx) + blurred[y0 * sw + x1] * tx) * (1 - ty) + (blurred[y1 * sw + x0] * (1 - tx) + blurred[y1 * sw + x1] * tx) * ty;
      const dl = amt * clarityDelta(L, B) * 255;
      data[i] += dl; data[i + 1] += dl; data[i + 2] += dl;
    }
  }
}

// ---- Fabric filters ----------------------------------------------------------
const HEAD = 'precision highp float; varying vec2 vTexCoord; uniform sampler2D uTexture;';

export class ProTone extends BaseFilter {
  static type = 'ProTone';
  static defaults = { whites: 0, blacks: 0 };
  static uniformLocations = ['uWhites', 'uBlacks'];
  declare whites: number; declare blacks: number;
  getFragmentSource() {
    return `${HEAD} uniform float uWhites; uniform float uBlacks;
      void main() {
        vec4 c = texture2D(uTexture, vTexCoord);
        vec3 v = c.rgb + ${BLACKS_K.toFixed(3)} * uBlacks * pow(1.0 - c.rgb, vec3(3.0));
        v = v * (1.0 + ${WHITES_K.toFixed(3)} * uWhites * v * v);
        gl_FragColor = vec4(clamp(v, 0.0, 1.0), c.a);
      }`;
  }
  sendUniformData(gl: WebGLRenderingContext, u: TWebGLUniformLocationMap) { gl.uniform1f(u.uWhites, this.whites); gl.uniform1f(u.uBlacks, this.blacks); }
  isNeutralState() { return !this.whites && !this.blacks; }
  applyTo2d({ imageData: { data } }: T2DPipelineState) {
    const lut = new Uint8ClampedArray(256);
    for (let k = 0; k < 256; k += 1) lut[k] = Math.round(toneCurve(k / 255, this.whites, this.blacks) * 255);
    for (let i = 0; i < data.length; i += 4) { data[i] = lut[data[i]]; data[i + 1] = lut[data[i + 1]]; data[i + 2] = lut[data[i + 2]]; }
  }
}

export class ProVibrance extends BaseFilter {
  static type = 'ProVibrance';
  static defaults = { vibrance: 0 };
  static uniformLocations = ['uVibrance'];
  declare vibrance: number;
  getFragmentSource() {
    return `${HEAD} uniform float uVibrance;
      void main() {
        vec4 c = texture2D(uTexture, vTexCoord);
        float mx = max(c.r, max(c.g, c.b)); float mn = min(c.r, min(c.g, c.b)); float d = mx - mn;
        if (d < 0.00001) { gl_FragColor = c; return; }
        float s = d / mx; float h;
        if (mx == c.r) { h = (c.g - c.b) / d; if (h < 0.0) h += 6.0; }
        else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
        else h = (c.r - c.g) / d + 4.0;
        h *= 60.0;
        float dh = abs(h - 30.0); if (dh > 180.0) dh = 360.0 - dh;
        float skin = 1.0 - smoothstep(20.0, 38.0, dh);
        float weight = uVibrance > 0.0 ? pow(1.0 - s, 1.5) : 0.25 + 0.75 * s;
        float f = 1.0 + uVibrance * weight * (1.0 - 0.75 * skin);
        float L = dot(c.rgb, vec3(0.299, 0.587, 0.114));
        gl_FragColor = vec4(clamp(vec3(L) + (c.rgb - vec3(L)) * f, 0.0, 1.0), c.a);
      }`;
  }
  sendUniformData(gl: WebGLRenderingContext, u: TWebGLUniformLocationMap) { gl.uniform1f(u.uVibrance, this.vibrance); }
  isNeutralState() { return !this.vibrance; }
  applyTo2d({ imageData: { data } }: T2DPipelineState) {
    const o = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) {
      vibrancePixel(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255, this.vibrance, o);
      data[i] = Math.round(o[0] * 255); data[i + 1] = Math.round(o[1] * 255); data[i + 2] = Math.round(o[2] * 255);
    }
  }
}

export class ProClarity extends BaseFilter {
  static type = 'ProClarity';
  static defaults = { clarity: 0 };
  static uniformLocations = ['uClarity'];
  declare clarity: number;
  getFragmentSource() {
    const taps = CLARITY_TAPS.map(([dx, dy, w]) => `b += ${w.toFixed(5)} * dot(texture2D(uTexture, vTexCoord + vec2(${dx.toFixed(5)}, ${dy.toFixed(5)}) * rad).rgb, lw);`).join('\n        ');
    const wsum = CLARITY_TAPS.reduce((a, t) => a + t[2], 0);
    return `${HEAD} uniform float uClarity; uniform float uStepW; uniform float uStepH;
      void main() {
        vec4 c = texture2D(uTexture, vTexCoord);
        vec3 lw = vec3(0.299, 0.587, 0.114);
        vec2 rad = vec2(${CLARITY_RADIUS.toFixed(4)} * max(1.0, uStepW / uStepH), ${CLARITY_RADIUS.toFixed(4)} * max(1.0, uStepH / uStepW));
        float b = 0.0;
        ${taps}
        b /= ${wsum.toFixed(5)};
        float L = dot(c.rgb, lw);
        float d = L - b;
        float dl = d / (1.0 + 2.5 * abs(d)) * 4.0 * L * (1.0 - L);
        gl_FragColor = vec4(clamp(c.rgb + vec3(1.1 * uClarity * dl), 0.0, 1.0), c.a);
      }`;
  }
  sendUniformData(gl: WebGLRenderingContext, u: TWebGLUniformLocationMap) { gl.uniform1f(u.uClarity, this.clarity); }
  isNeutralState() { return !this.clarity; }
  applyTo2d({ imageData: { data, width, height } }: T2DPipelineState) { applyClarityRGBA(data, width, height, this.clarity); }
}
