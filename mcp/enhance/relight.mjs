/**
 * relight.mjs — "Match lighting" for a restored face layer (Image Editor → Blend).
 * -----------------------------------------------------------------------------
 * A face layer is the ORIGINAL face warped onto the AI image. The AI scene usually has
 * different light (warmer, darker, light from one side). The reference for that light
 * is the AI's own rendering of the SAME person right under the layer — not the walls
 * or the decor around it (matching skin to a gold throne or stained glass would tint
 * the face wrongly). So, in CIE Lab, over the visible face (the layer's mask):
 *
 *  1. Global match (Reinhard): mean / spread of L, a, b → the AI face's
 *     (brightness, contrast, warmth / tint, saturation).
 *  2. Light direction: the LOW-FREQUENCY difference (heavy, mask-normalised blur ≈
 *     0.15 × face width) between the AI face and the matched face is added back —
 *     a brighter side, a warm cast from a window, a shadow under the chin — while the
 *     original's detail (eyes, smile, skin texture) stays, as it lives in the high
 *     frequencies.
 *  3. Mixed by `strength` (0..1) with the un-lit patch.
 *
 * Always computed from the UN-LIT patch, so running it again with another strength
 * replaces rather than stacks. Pure sharp + JS, no models (fast enough in-process).
 */
import sharp from 'sharp';

// ---- sRGB ↔ CIE Lab (D65) ---------------------------------------------------
const LIN = new Float32Array(256);
for (let i = 0; i < 256; i += 1) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
const fLab = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
const fInv = (t) => { const t3 = t * t * t; return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787; };
const toSrgb = (c) => { const v = c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055; return Math.max(0, Math.min(255, Math.round(v * 255))); };

function toLab(rgba, n) {
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) {
    const R = LIN[rgba[i * 4]]; const G = LIN[rgba[i * 4 + 1]]; const B = LIN[rgba[i * 4 + 2]];
    const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
    const Y = 0.2126729 * R + 0.7151522 * G + 0.0721750 * B;
    const Z = (0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883;
    const fx = fLab(X); const fy = fLab(Y); const fz = fLab(Z);
    out[i * 3] = 116 * fy - 16; out[i * 3 + 1] = 500 * (fx - fy); out[i * 3 + 2] = 200 * (fy - fz);
  }
  return out;
}
function labToRgb(L, A, Bv, out, o) {
  const fy = (L + 16) / 116; const fx = fy + A / 500; const fz = fy - Bv / 200;
  const X = fInv(fx) * 0.95047; const Y = fInv(fy); const Z = fInv(fz) * 1.08883;
  const R = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
  const G = -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z;
  const B = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  out[o] = toSrgb(Math.max(0, Math.min(1, R))); out[o + 1] = toSrgb(Math.max(0, Math.min(1, G))); out[o + 2] = toSrgb(Math.max(0, Math.min(1, B)));
}

/** In-place separable box blur, 3 passes ≈ Gaussian. Edge-clamped. */
function boxBlur(m, w, h, r) {
  if (r < 1) return m;
  const tmp = new Float32Array(Math.max(w, h)); const win = 2 * r + 1;
  for (let p = 0; p < 3; p += 1) {
    for (let y = 0; y < h; y += 1) {
      const o = y * w; let acc = 0;
      for (let k = -r; k <= r; k += 1) acc += m[o + Math.min(w - 1, Math.max(0, k))];
      for (let x = 0; x < w; x += 1) { tmp[x] = acc / win; acc += m[o + Math.min(w - 1, x + r + 1)] - m[o + Math.max(0, x - r)]; }
      for (let x = 0; x < w; x += 1) m[o + x] = tmp[x];
    }
    for (let x = 0; x < w; x += 1) {
      let acc = 0;
      for (let k = -r; k <= r; k += 1) acc += m[Math.min(h - 1, Math.max(0, k)) * w + x];
      for (let y = 0; y < h; y += 1) { tmp[y] = acc / win; acc += m[Math.min(h - 1, y + r + 1) * w + x] - m[Math.max(0, y - r) * w + x]; }
      for (let y = 0; y < h; y += 1) m[y * w + x] = tmp[y];
    }
  }
  return m;
}

/** Blur of channel c weighted by w (normalised convolution) — stays inside the face. */
function weightedBlur(lab, c, wts, w, h, r) {
  const n = w * h; const num = new Float32Array(n); const den = new Float32Array(n);
  for (let i = 0; i < n; i += 1) { num[i] = lab[i * 3 + c] * wts[i]; den[i] = wts[i]; }
  boxBlur(num, w, h, r); boxBlur(den, w, h, r);
  for (let i = 0; i < n; i += 1) num[i] = den[i] > 1e-3 ? num[i] / den[i] : NaN;
  return num;
}

/**
 * @param {object} o
 * @param {string} o.patchPath   the UN-LIT face patch (PNG)
 * @param {string|null} o.maskPath  the layer's mask (alpha = visible); null = whole patch
 * @param {string} o.targetPath  the AI image below
 * @param {{x:number,y:number,width:number,height:number}} o.region  the patch's box in the AI image, as FRACTIONS of its size
 * @param {number} [o.strength=1]
 * @returns {Promise<{buffer:Buffer, shift:{L:number,a:number,b:number}}>}
 */
export async function relightPatch({ patchPath, maskPath, targetPath, region, strength = 1 }) {
  const { data: pdata, info: pinfo } = await sharp(patchPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = pinfo.width; const H = pinfo.height; const n = W * H;
  // Mask → weights 0..1 at the patch size.
  const wts = new Float32Array(n).fill(1);
  if (maskPath) {
    const { data: m } = await sharp(maskPath).ensureAlpha().resize(W, H, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    for (let i = 0; i < n; i += 1) wts[i] = m[i * 4 + 3] / 255;
  }
  // The AI image under the patch, resampled to the patch grid.
  const meta = await sharp(targetPath).rotate().metadata();
  const swap = (meta.orientation || 1) >= 5;
  const TW = swap ? meta.height : meta.width; const TH = swap ? meta.width : meta.height;
  const bx = Math.round(region.x * TW); const by = Math.round(region.y * TH);
  const bw = Math.max(1, Math.round(region.width * TW)); const bh = Math.max(1, Math.round(region.height * TH));
  // Pad when the patch box runs past the AI image's edge (extract must stay inside).
  const ex = { left: Math.max(0, bx), top: Math.max(0, by) };
  ex.width = Math.max(1, Math.min(TW, bx + bw) - ex.left); ex.height = Math.max(1, Math.min(TH, by + bh) - ex.top);
  const sx = W / bw; const sy = H / bh;
  const inner = await sharp(targetPath).rotate().extract(ex).ensureAlpha()
    .resize(Math.max(1, Math.round(ex.width * sx)), Math.max(1, Math.round(ex.height * sy)), { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const tdata = Buffer.alloc(n * 4); const tvalid = new Uint8Array(n);
  const ox = Math.round((ex.left - bx) * sx); const oy = Math.round((ex.top - by) * sy);
  for (let y = 0; y < inner.info.height; y += 1) {
    const ty = y + oy; if (ty < 0 || ty >= H) continue;
    for (let x = 0; x < inner.info.width; x += 1) {
      const tx = x + ox; if (tx < 0 || tx >= W) continue;
      const s = (y * inner.info.width + x) * 4; const d = (ty * W + tx) * 4;
      tdata[d] = inner.data[s]; tdata[d + 1] = inner.data[s + 1]; tdata[d + 2] = inner.data[s + 2]; tdata[d + 3] = 255; tvalid[ty * W + tx] = 1;
    }
  }
  for (let i = 0; i < n; i += 1) if (!tvalid[i] || pdata[i * 4 + 3] < 128) wts[i] = 0;

  const P = toLab(pdata, n); const T = toLab(tdata, n);
  // 1. Global Reinhard over the visible face core.
  const mP = [0, 0, 0]; const mT = [0, 0, 0]; const qP = [0, 0, 0]; const qT = [0, 0, 0]; let cnt = 0;
  for (let i = 0; i < n; i += 1) {
    if (wts[i] < 0.5) continue;
    for (let c = 0; c < 3; c += 1) { const p = P[i * 3 + c]; const t = T[i * 3 + c]; mP[c] += p; mT[c] += t; qP[c] += p * p; qT[c] += t * t; }
    cnt += 1;
  }
  if (cnt < 64) throw new Error('Too little of this face is visible to match its lighting.');
  const ratio = [1, 1, 1];
  for (let c = 0; c < 3; c += 1) {
    mP[c] /= cnt; mT[c] /= cnt;
    const sP = Math.sqrt(Math.max(1e-6, qP[c] / cnt - mP[c] ** 2)); const sT = Math.sqrt(Math.max(1e-6, qT[c] / cnt - mT[c] ** 2));
    ratio[c] = Math.max(0.7, Math.min(1.4, sT / sP));
  }
  const M = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) for (let c = 0; c < 3; c += 1) M[i * 3 + c] = (P[i * 3 + c] - mP[c]) * ratio[c] + mT[c];

  // 2. Low-frequency light (direction / cast): blurred AI − blurred matched, face-weighted.
  let minX = W; let maxX = 0; for (let i = 0; i < n; i += 1) if (wts[i] >= 0.5) { const x = i % W; if (x < minX) minX = x; if (x > maxX) maxX = x; }
  const faceW = Math.max(8, maxX - minX);
  const r = Math.max(3, Math.round(faceW * 0.15));
  const k = Math.max(0, Math.min(1, strength));
  const out = Buffer.from(pdata);
  const lows = [0, 1, 2].map((c) => [weightedBlur(T, c, wts, W, H, r), weightedBlur(M, c, wts, W, H, r)]);
  for (let i = 0; i < n; i += 1) {
    const v = [0, 0, 0];
    for (let c = 0; c < 3; c += 1) {
      const [bt, bm] = lows[c];
      const d = Number.isFinite(bt[i]) && Number.isFinite(bm[i]) ? bt[i] - bm[i] : 0;
      const lit = M[i * 3 + c] + d;
      v[c] = P[i * 3 + c] + (lit - P[i * 3 + c]) * k;
    }
    labToRgb(v[0], v[1], v[2], out, i * 4);
  }
  const buffer = await sharp(out, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
  const r1 = (x) => Math.round(x * 10) / 10;
  return { buffer, shift: { L: r1((mT[0] - mP[0]) * k), a: r1((mT[1] - mP[1]) * k), b: r1((mT[2] - mP[2]) * k) } };
}
