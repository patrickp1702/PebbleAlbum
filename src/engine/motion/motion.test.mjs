// Page motion, the pure math (src/engine/motion/{overlays,camera,stickerAnim}.ts):
// seeded particles are deterministic, camera views never show past the page edge,
// sticker animations rest at t = 0 and stay finite.
// Run: node --experimental-strip-types --no-warnings --test src/engine/motion/motion.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { overlayParticles, particleAt, particleCount, normalizeOverlay, OVERLAY_KINDS, OVERLAY_ORDER, mulberry32, wrap } = await import('./overlays.ts');
const { cameraView, clampView, viewCorners, viewUvMatrix, minScale, CAMERA_MOVES } = await import('./camera.ts');
const { stickerAnimAt, normalizeAnim, STICKER_ANIMS, REST_POSE } = await import('./stickerAnim.ts');

const spec = (o = {}) => normalizeOverlay({ id: 'o1', kind: 'snow', density: 0.5, speed: 1, size: 1, opacity: 1, seed: 1234, ...o });
const snap = (s, t) => overlayParticles(s).map((p) => particleAt(s, p, t, 1.5));

test('mulberry32: same seed, same sequence; other seed, other sequence', () => {
  const a = mulberry32(42); const b = mulberry32(42); const c = mulberry32(43);
  const sa = Array.from({ length: 20 }, a); const sb = Array.from({ length: 20 }, b); const sc = Array.from({ length: 20 }, c);
  assert.deepEqual(sa, sb);
  assert.notDeepEqual(sa, sc);
  for (const v of sa) assert.ok(v >= 0 && v < 1);
});

test('wrap keeps values in [lo, hi)', () => {
  for (const v of [-3.2, -0.1, 0, 0.5, 1, 1.04, 7.9]) { const w = wrap(v, -0.05, 1.05); assert.ok(w >= -0.05 && w < 1.05, `${v} → ${w}`); }
});

test('overlay particles are deterministic per seed (first frame and replays identical)', () => {
  for (const kind of OVERLAY_ORDER) {
    const s = spec({ kind, seed: 777 });
    assert.deepEqual(snap(s, 0), snap(s, 0), `${kind} t=0`);
    assert.deepEqual(snap(s, 3.7), snap(spec({ kind, seed: 777 }), 3.7), `${kind} replay at 3.7s`);
    // Closed form: the state at t does not depend on frames drawn before.
    const s2 = spec({ kind, seed: 777 });
    snap(s2, 1); snap(s2, 2);
    assert.deepEqual(snap(s2, 3.7), snap(s, 3.7));
    if (OVERLAY_KINDS[kind].max > 3) assert.notDeepEqual(snap(spec({ kind, seed: 778 }), 0), snap(s, 0), `${kind} other seed differs`);
  }
});

test('density changes add/remove particles without reshuffling the others', () => {
  const lo = overlayParticles(spec({ density: 0.3 }));
  const hi = overlayParticles(spec({ density: 0.9 }));
  assert.ok(hi.length > lo.length);
  assert.deepEqual(hi.slice(0, lo.length), lo);
});

test('particle counts are capped per kind', () => {
  for (const kind of OVERLAY_ORDER) {
    assert.ok(particleCount({ kind, density: 1 }) <= OVERLAY_KINDS[kind].max);
    assert.ok(particleCount({ kind, density: 5 }) <= OVERLAY_KINDS[kind].max);
    assert.ok(particleCount({ kind, density: 0 }) >= 1);
  }
});

test('particle states stay finite and near the page over a long time', () => {
  for (const kind of OVERLAY_ORDER) {
    const s = spec({ kind, wind: 0.8, speed: 3, size: 3 });
    const m = OVERLAY_KINDS[kind].margin + 0.2;
    for (const t of [0, 0.016, 1, 10, 123.4, 3600]) {
      for (const st of snap(s, t)) {
        for (const v of [st.x, st.y, st.r, st.rot, st.flip, st.alpha]) assert.ok(Number.isFinite(v), `${kind} t=${t}`);
        assert.ok(st.x >= -m && st.x <= 1 + m && st.y >= -m && st.y <= 1 + m, `${kind} t=${t} (${st.x}, ${st.y})`);
        assert.ok(st.alpha >= 0 && st.alpha <= 1);
        assert.ok(st.r > 0);
      }
    }
  }
});

test('falling kinds move down, rising kinds move up (speed 1, no wind)', () => {
  const meanDy = (kind) => {
    const s = spec({ kind, density: 1 });
    const a = snap(s, 0); const b = snap(s, 0.2);
    let n = 0; let d = 0;
    a.forEach((p, i) => { const dy = b[i].y - p.y; if (Math.abs(dy) < 0.3) { d += dy; n += 1; } });
    return d / n;
  };
  for (const k of ['snow', 'rain', 'confetti', 'petals', 'leaves']) assert.ok(meanDy(k) > 0, k);
  for (const k of ['hearts', 'bubbles']) assert.ok(meanDy(k) < 0, k);
});

test('normalizeOverlay clamps and drops bad values', () => {
  const n = normalizeOverlay({ id: 'x', kind: 'nope', density: 9, speed: -1, size: NaN, opacity: 2, seed: 5, color: 'red', wind: 0 });
  assert.equal(n.kind, 'snow');
  assert.equal(n.density, 1); assert.equal(n.speed, 0.2); assert.equal(n.size, 1); assert.equal(n.opacity, 1);
  assert.equal(n.color, undefined); assert.equal('wind' in n, false);
  assert.equal(normalizeOverlay({ id: 'y', kind: 'sparkles', density: 0.5, speed: 1, size: 1, opacity: 1, seed: 1, wind: 0.5 }).wind, undefined); // no wind on sparkles
});

const PAGES = [[3600, 2400], [2400, 3600], [3000, 3000], [4200, 1400]];
const EPS = 1e-6;

test('camera views never show past the page edge (every move, strength, time, aspect)', () => {
  for (const [W, H] of PAGES) {
    for (const { id } of CAMERA_MOVES) {
      for (const strength of [0.25, 1, 2, 5]) {
        for (let i = 0; i <= 40; i += 1) {
          const t = (i / 40) * 6;
          const v = cameraView({ move: id, strength }, t, 5, W, H);
          assert.ok(v.s >= 1 - EPS, `${id} s=${v.s}`);
          for (const [x, y] of viewCorners(v, W, H)) {
            assert.ok(x >= -EPS * W && x <= W * (1 + EPS) && y >= -EPS * H && y <= H * (1 + EPS), `${id} k=${strength} t=${t} ${W}x${H}: corner (${x.toFixed(2)}, ${y.toFixed(2)})`);
          }
          // The texture matrix samples only inside the page.
          const m = viewUvMatrix(v, W, H);
          for (const [u, w] of [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5]]) {
            const uu = m[0] * u + m[1] * w + m[2]; const vv = m[3] * u + m[4] * w + m[5];
            assert.ok(uu >= -EPS && uu <= 1 + EPS && vv >= -EPS && vv <= 1 + EPS, `${id} uv (${uu}, ${vv})`);
          }
        }
      }
    }
  }
});

test('clampView fixes any window (too small, off-centre, rotated)', () => {
  for (const [W, H] of PAGES) {
    for (const raw of [{ s: 0.5, cx: 0, cy: 1, rot: 0 }, { s: 1, cx: 0.9, cy: 0.1, rot: 0.3 }, { s: 3, cx: -2, cy: 5, rot: -1 }, { s: NaN, cx: NaN, cy: 0.5, rot: NaN }]) {
      const v = clampView(raw, W, H);
      for (const [x, y] of viewCorners(v, W, H)) assert.ok(x >= -1e-6 && x <= W + 1e-6 && y >= -1e-6 && y <= H + 1e-6, JSON.stringify(raw));
    }
  }
  assert.equal(minScale(0, 3600, 2400), 1);
});

test('camera: identity matrix for no move; pans go the named way; zoom in grows', () => {
  assert.deepEqual(viewUvMatrix(cameraView({ move: 'none' }, 1, 4, 3600, 2400), 3600, 2400), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const lr0 = cameraView({ move: 'pan_lr' }, 0, 4, 3600, 2400); const lr1 = cameraView({ move: 'pan_lr' }, 4, 4, 3600, 2400);
  assert.ok(lr1.cx > lr0.cx);
  const tb0 = cameraView({ move: 'pan_tb' }, 0, 4, 3600, 2400); const tb1 = cameraView({ move: 'pan_tb' }, 4, 4, 3600, 2400);
  assert.ok(tb1.cy > tb0.cy);
  const bt0 = cameraView({ move: 'pan_bt' }, 0, 4, 3600, 2400); const bt1 = cameraView({ move: 'pan_bt' }, 4, 4, 3600, 2400);
  assert.ok(bt1.cy < bt0.cy);
  assert.ok(cameraView({ move: 'zoom_in' }, 4, 4, 3600, 2400).s > cameraView({ move: 'zoom_in' }, 0, 4, 3600, 2400).s);
  assert.ok(cameraView({ move: 'zoom_out' }, 4, 4, 3600, 2400).s < cameraView({ move: 'zoom_out' }, 0, 4, 3600, 2400).s);
  // gentle by default
  assert.ok(cameraView({ move: 'zoom_in' }, 4, 4, 3600, 2400).s <= 1.13);
});

test('sticker animations: rest at t = 0 (except Pop-in), finite, rest pose without anim', () => {
  assert.deepEqual(stickerAnimAt(undefined, 3), REST_POSE);
  assert.deepEqual(stickerAnimAt({ preset: 'nope' }, 3), REST_POSE);
  for (const { id } of STICKER_ANIMS) {
    const p0 = stickerAnimAt({ preset: id }, 0);
    if (id === 'popin') { assert.equal(p0.scale, 0); assert.equal(p0.alpha, 0); } else {
      assert.ok(Math.abs(p0.scale - 1) < 1e-9 && Math.abs(p0.dx) < 1e-9 && Math.abs(p0.dy) < 1e-9 && Math.abs(p0.rot) < 1e-9 && Math.abs(p0.alpha - 1) < 1e-9, `${id} at rest: ${JSON.stringify(p0)}`);
    }
    for (let t = 0; t < 20; t += 0.37) {
      for (const speed of [0.25, 1, 3]) {
        const p = stickerAnimAt({ preset: id, speed }, t);
        for (const v of Object.values(p)) assert.ok(Number.isFinite(v), `${id} ${t}`);
        assert.ok(p.alpha >= 0 && p.alpha <= 1 && p.scale >= 0 && p.scale < 1.5, `${id} ${t}`);
      }
    }
  }
  // Pop-in settles at rest and stays there.
  for (const t of [0.7, 2, 30]) { const p = stickerAnimAt({ preset: 'popin' }, t); assert.ok(Math.abs(p.scale - 1) < 1e-9 && p.alpha === 1); }
  // Speed scales time.
  assert.deepEqual(stickerAnimAt({ preset: 'pulse', speed: 2 }, 0.5), stickerAnimAt({ preset: 'pulse' }, 1));
  // Swing actually moves.
  assert.ok(Math.abs(stickerAnimAt({ preset: 'swing' }, 0.3).rot) > 1);
});

test('normalizeAnim', () => {
  assert.equal(normalizeAnim(null), null);
  assert.deepEqual(normalizeAnim({ preset: 'spin', speed: 1 }), { preset: 'spin' });
  assert.deepEqual(normalizeAnim({ preset: 'spin', speed: 99 }), { preset: 'spin', speed: 3 });
});

// ── Camera default (none) and "All pages" (src/engine/allPages.ts) ─────────────────────────
const { pageCamera, isCameraMove, DEFAULT_CAMERA } = await import('./camera.ts');
const {
  allPagesTargets, applyBackgroundAll, backgroundTargets, applyDurationAll, durationTargets, applyCameraAll, cameraTargets,
} = await import('../allPages.ts');

test('camera: absent = none (still); own camera wins over the album default; video pages none', () => {
  assert.deepEqual(DEFAULT_CAMERA, { move: 'none' });
  assert.deepEqual(pageCamera({ type: 'single' }, {}), { move: 'none' });
  assert.deepEqual(pageCamera({ type: 'single' }, null), { move: 'none' });
  assert.deepEqual(pageCamera({ type: 'single' }, { motionDefaults: { camera: { move: 'zoom_in', strength: 1.5 } } }), { move: 'zoom_in', strength: 1.5 });
  assert.deepEqual(pageCamera({ type: 'single', motion: { camera: { move: 'auto' } } }, { motionDefaults: { camera: { move: 'zoom_in' } } }), { move: 'auto' });
  assert.deepEqual(pageCamera({ type: 'single', motion: { camera: { move: 'none' } } }, { motionDefaults: { camera: { move: 'pan_lr' } } }), { move: 'none' });
  assert.deepEqual(pageCamera({ type: 'video', motion: { camera: { move: 'pan_lr' } } }, { motionDefaults: { camera: { move: 'pan_lr' } } }), { move: 'none' });
  assert.equal(isCameraMove({ move: 'none' }), false);
  assert.equal(isCameraMove({ move: 'auto' }), false);
  assert.equal(isCameraMove({ move: 'tilt' }), true);
  assert.equal(isCameraMove(undefined), false);
  // 'none' is still the identity view
  assert.deepEqual(cameraView(pageCamera({ type: 'single' }, {}), 2, 4, 3600, 2400), { s: 1, cx: 0.5, cy: 0.5, rot: 0 });
  assert.equal(CAMERA_MOVES[0].id, 'none'); // first in the dropdown
});

const P = (o = {}) => ({ id: Math.random().toString(36).slice(2), type: 'single', locked: false, images: [], decorations: [], textBlocks: [], ...o });

test('all pages: targets skip locked (and video) pages; without Override pages with their own value too', () => {
  const pages = [P(), P({ ownBackground: true }), P({ locked: true }), P({ type: 'video' }), P()];
  assert.deepEqual(backgroundTargets(pages, false), [0, 4]);
  assert.deepEqual(backgroundTargets(pages, true), [0, 1, 4]);
  assert.deepEqual(allPagesTargets(pages, () => false, false), [0, 1, 3, 4]);
});

test('all pages: background without / with Override', () => {
  const mk = () => [
    P({ backgroundColor: '#111111' }),
    P({ backgroundColor: '#222222', backgroundPattern: 'dots', ownBackground: true }),
    P({ backgroundColor: '#333333', locked: true }),
    P({ type: 'video' }),
  ];
  let pages = mk();
  assert.deepEqual(applyBackgroundAll(pages, { backgroundColor: '#abcdef' }, false), [0]);
  assert.equal(pages[0].backgroundColor, '#abcdef');
  assert.equal(pages[1].backgroundColor, '#222222'); // own: kept
  assert.equal(pages[1].ownBackground, true);
  assert.equal(pages[2].backgroundColor, '#333333'); // locked
  assert.equal(pages[3].backgroundColor, undefined); // video
  pages = mk();
  const g = { from: '#000000', to: '#ffffff', angle: 90 };
  assert.deepEqual(applyBackgroundAll(pages, { backgroundGradient: g, backgroundPattern: undefined }, true), [0, 1]);
  assert.deepEqual(pages[1].backgroundGradient, g);
  assert.notEqual(pages[1].backgroundGradient, pages[0].backgroundGradient); // copies, not one shared object
  assert.equal('backgroundPattern' in pages[1], false); // removed
  assert.equal('ownBackground' in pages[1], false); // follows the album again
  assert.equal(pages[2].backgroundGradient, undefined);
});

test('all pages: time on screen = album default; Override clears own values; locked pages keep theirs', () => {
  const pages = [P(), P({ durationSec: 9 }), P({ locked: true }), P({ locked: true, durationSec: 2 }), P({ type: 'video' })];
  const meta = { slideshowInterval: 5 };
  assert.deepEqual(durationTargets(pages, false), [0]);
  assert.deepEqual(durationTargets(pages, true), [0, 1]);
  assert.deepEqual(applyDurationAll(meta, pages, 7, false), []);
  assert.equal(meta.slideshowInterval, 7);
  assert.equal(pages[0].durationSec, undefined); // follows the default (7)
  assert.equal(pages[1].durationSec, 9); // own: kept
  assert.equal(pages[2].durationSec, 5); // locked: pinned to the old default — stays as it was
  assert.equal(pages[3].durationSec, 2);
  assert.deepEqual(applyDurationAll(meta, pages, 3, true), [1]);
  assert.equal(meta.slideshowInterval, 3);
  assert.equal(pages[1].durationSec, undefined);
  assert.equal(pages[2].durationSec, 5); // locked: untouched
  assert.equal(pages[3].durationSec, 2);
  applyDurationAll(meta, pages, 500, false);
  assert.equal(meta.slideshowInterval, 60); // clamped
  const m2 = {}; const p2 = [P({ locked: true })];
  applyDurationAll(m2, p2, 4, false); // same as the absent default (4): nothing to pin
  assert.equal(p2[0].durationSec, undefined);
});

test('all pages: camera = album default; Override clears own cameras; none = no default stored', () => {
  const mk = () => [
    P(),
    P({ motion: { camera: { move: 'pan_lr' } } }),
    P({ motion: { camera: { move: 'tilt' }, overlays: [{ id: 'o', kind: 'snow' }] } }),
    P({ locked: true }),
    P({ type: 'video', motion: { camera: { move: 'zoom_in' } } }),
  ];
  let pages = mk(); const meta = {};
  assert.deepEqual(cameraTargets(pages, false), [0]);
  assert.deepEqual(applyCameraAll(meta, pages, { move: 'zoom_out', strength: 1 }, false), []);
  assert.deepEqual(meta.motionDefaults, { camera: { move: 'zoom_out' } }); // strength 1 left out
  assert.deepEqual(pageCamera(pages[0], meta), { move: 'zoom_out' });
  assert.deepEqual(pageCamera(pages[1], meta), { move: 'pan_lr' }); // own: kept
  assert.deepEqual(pages[3].motion, { camera: { move: 'none' } }); // locked: keeps the old (none)
  assert.deepEqual(pageCamera(pages[3], meta), { move: 'none' });
  pages = mk();
  assert.deepEqual(applyCameraAll(meta, pages, { move: 'auto', strength: 9 }, true), [1, 2]);
  assert.deepEqual(meta.motionDefaults, { camera: { move: 'auto', strength: 2 } });
  assert.equal('motion' in pages[1], false); // emptied motion removed
  assert.deepEqual(pages[2].motion, { overlays: [{ id: 'o', kind: 'snow' }] }); // overlays stay
  assert.deepEqual(pages[4].motion, { camera: { move: 'zoom_in' } }); // video page untouched
  assert.deepEqual(pageCamera(pages[2], meta), { move: 'auto', strength: 2 });
  applyCameraAll(meta, pages, { move: 'none', strength: 1.5 }, false);
  assert.equal('motionDefaults' in meta, false); // none = absent, whatever the strength
});
