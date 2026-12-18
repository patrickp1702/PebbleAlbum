// Cuts math + lane rules of video pages / album audio (src/engine/videoPages.ts).
// Run: node --experimental-strip-types --no-warnings --test src/engine/videoPages.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_CUT, sanitizeCuts, videoCuts, cutsLength, videoOutputLength, cutOffsets, cutIndexAt, outToSrc, srcToOut,
  splitCutsAt, trimCut, trimBounds, deleteCut, storedCuts, placeNewClip, applyClipPatch, splitClip,
  partSpeed, partOutLen, partLevel, duplicateCut, patchParts, transitionAt, transitionWindow, sanitizeTransition, sanitizeFilter,
  videoLook, storeLook, lookSize, firstFrame, SOUND_MAX_SPEED,
} from './videoPages.ts';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);
const V = (o = {}) => ({ durationSec: 10, ...o });

test('no cuts = the whole video; no video = nothing', () => {
  assert.deepEqual(videoCuts(V()), [{ from: 0, to: 10 }]);
  near(videoOutputLength(V()), 10);
  assert.deepEqual(videoCuts(undefined), []);
  near(videoOutputLength(null), 0);
  near(videoOutputLength(V({ durationSec: 0 })), 0);
});

test('sanitize: clamp into the video, drop too-short parts, keep play order (overlaps allowed: duplicates)', () => {
  assert.deepEqual(sanitizeCuts([{ from: -1, to: 3 }, { from: 8, to: 12 }], 10), [{ from: 0, to: 3 }, { from: 8, to: 10 }]);
  assert.deepEqual(sanitizeCuts([{ from: 1, to: 1 + MIN_CUT / 2 }, { from: 2, to: 4 }], 10), [{ from: 2, to: 4 }]);
  // v3: parts may overlap in the source (Duplicate plays a region again).
  assert.deepEqual(sanitizeCuts([{ from: 2, to: 5 }, { from: 4, to: 6 }, { from: 6, to: 7 }], 10), [{ from: 2, to: 5 }, { from: 4, to: 6 }, { from: 6, to: 7 }]);
  assert.deepEqual(sanitizeCuts([{ from: 6, to: 7 }, { from: 1, to: 2 }], 10), [{ from: 6, to: 7 }, { from: 1, to: 2 }]);
  assert.deepEqual(sanitizeCuts([], 10), [{ from: 0, to: 10 }]); // nothing valid → whole video
  assert.deepEqual(sanitizeCuts([{ from: NaN, to: 3 }], 10), [{ from: 0, to: 10 }]);
});

const C = [{ from: 1, to: 3 }, { from: 5, to: 6 }, { from: 8, to: 10 }]; // 2 + 1 + 2 = 5 s

test('output length, offsets, cut at output time (a seam belongs to the next cut)', () => {
  near(cutsLength(C), 5);
  assert.deepEqual(cutOffsets(C), [0, 2, 3]);
  assert.equal(cutIndexAt(C, 0), 0);
  assert.equal(cutIndexAt(C, 1.99), 0);
  assert.equal(cutIndexAt(C, 2), 1);
  assert.equal(cutIndexAt(C, 3), 2);
  assert.equal(cutIndexAt(C, 5), 2); // the very end → last cut
  assert.equal(cutIndexAt(C, 99), 2);
  assert.equal(cutIndexAt([], 1), -1);
});

test('out → src and back; clamping', () => {
  assert.deepEqual(outToSrc(C, 0), { index: 0, src: 1 });
  assert.deepEqual(outToSrc(C, 2.5), { index: 1, src: 5.5 });
  assert.deepEqual(outToSrc(C, 4), { index: 2, src: 9 });
  assert.deepEqual(outToSrc(C, -3), { index: 0, src: 1 });
  assert.deepEqual(outToSrc(C, 50), { index: 2, src: 10 });
  near(srcToOut(C, 1), 0); near(srcToOut(C, 5.5), 2.5); near(srcToOut(C, 10), 5);
  assert.equal(srcToOut(C, 4), null); // in a removed part
  assert.equal(srcToOut(C, 0.5), null);
  // a source time on a seam of two adjacent cuts: the hint (the cut playing) wins
  const A = [{ from: 0, to: 2 }, { from: 2, to: 4 }];
  near(srcToOut(A, 2, 0), 2); near(srcToOut(A, 2, 1), 2); near(srcToOut(A, 2), 2);
});

test('split at the playhead', () => {
  const r = splitCutsAt([{ from: 0, to: 10 }], 4);
  assert.deepEqual(r, { cuts: [{ from: 0, to: 4 }, { from: 4, to: 10 }], index: 1 });
  const r2 = splitCutsAt(C, 2.5); // inside the second cut, at source 5.5
  assert.deepEqual(r2.cuts, [{ from: 1, to: 3 }, { from: 5, to: 5.5 }, { from: 5.5, to: 6 }, { from: 8, to: 10 }]);
  assert.equal(r2.index, 2);
  near(cutsLength(r2.cuts), 5); // a split never changes the length
  assert.equal(splitCutsAt(C, 0.1), null); // too close to the start of a part
  assert.equal(splitCutsAt(C, 1.9), null); // too close to its end
  assert.equal(splitCutsAt(C, 2), null); // exactly on a seam
  assert.equal(splitCutsAt([], 1), null);
});

test('trim a cut edge: clamped by its neighbours, the video and MIN_CUT', () => {
  assert.deepEqual(trimCut(C, 1, 'start', 4, 10), [C[0], { from: 4, to: 6 }, C[2]]); // grow back into the removed part
  assert.deepEqual(trimCut(C, 1, 'start', 2, 10)[1], { from: 3, to: 6 }); // not into the previous cut
  assert.deepEqual(trimCut(C, 1, 'start', 5.95, 10)[1], { from: 6 - MIN_CUT, to: 6 }); // ≥ MIN_CUT
  assert.deepEqual(trimCut(C, 1, 'end', 9, 10)[1], { from: 5, to: 8 }); // not into the next cut
  assert.deepEqual(trimCut(C, 2, 'end', 11, 10)[2], { from: 8, to: 10 }); // not past the video
  assert.deepEqual(trimCut(C, 0, 'start', -2, 10)[0], { from: 0, to: 3 }); // not before 0
  assert.deepEqual(trimCut([{ from: 0, to: 10 }], 0, 'start', 2.5, 10), [{ from: 2.5, to: 10 }]); // InShot: trim the start
  assert.deepEqual(trimCut([{ from: 0, to: 10 }], 0, 'end', 7, 10), [{ from: 0, to: 7 }]); // …and the end
  assert.deepEqual(trimBounds(C, 1, 'start', 10), [3, 6 - MIN_CUT]);
  assert.equal(trimCut(C, 7, 'start', 1, 10), null);
});

test('delete a part (never the last one); stored form', () => {
  assert.deepEqual(deleteCut(C, 1), [C[0], C[2]]);
  near(cutsLength(deleteCut(C, 1)), 4);
  assert.equal(deleteCut([{ from: 0, to: 10 }], 0), null);
  assert.equal(deleteCut(C, 5), null);
  assert.equal(storedCuts([{ from: 0, to: 10 }], 10), undefined);
  assert.deepEqual(storedCuts([{ from: 0, to: 4 }, { from: 4, to: 10 }], 10), [{ from: 0, to: 4 }, { from: 4, to: 10 }]); // a split is kept
  assert.deepEqual(storedCuts(C, 10), C);
  near(videoOutputLength(V({ cuts: C })), 5);
});

const clip = (o) => ({ id: 'a', track: '/m.mp3', name: 'm', lane: 0, at: 0, from: 0, to: 5, volume: 1, fadeIn: 0, fadeOut: 0, ...o });

test('album lanes: new clip goes to the first free lane at the playhead, within the show', () => {
  const base = { id: 'n', track: '/t.mp3', name: 't', volume: 1, fadeIn: 0, fadeOut: 0 };
  const c = placeNewClip([clip()], base, 2, 100, 30);
  assert.equal(c.lane, 1); near(c.at, 2); near(c.to, 28); // up to the show end
  const d = placeNewClip([], base, 29.95, 100, 30);
  near(d.at, 29.8); near(d.to, 0.2);
  assert.equal(placeNewClip([clip({ lane: 0, to: 30 }), clip({ id: 'b', lane: 1, to: 30 }), clip({ id: 'c', lane: 2, to: 30 })], base, 3, 10, 30), null);
});

test('album lanes: move refuses overlap, trim keeps the source aligned, split', () => {
  const clips = [clip(), clip({ id: 'b', at: 10, to: 4 })];
  assert.equal(applyClipPatch(clips, 'b', { at: 3 }, 60).at, 5); // pushed to the free spot next to "a"
  const t = applyClipPatch(clips, 'b', { from: 1, at: 11 }, 60);
  near(t.at, 11); near(t.from, 1);
  const [l, r] = splitClip(clip({ at: 2 }), 4, 'z');
  near(l.to, 2); near(r.at, 4); near(r.from, 2); assert.equal(r.id, 'z');
});

// ── v3: per-part settings ──────────────────────────────────────────────────────

test('speed: a part lasts (to − from) / speed; clamped 0.25–4; output ⇄ source follow it', () => {
  const S = [{ from: 0, to: 4, speed: 2 }, { from: 6, to: 7, speed: 0.5 }]; // 2 + 2 = 4 s
  near(partOutLen(S[0]), 2);
  near(partOutLen(S[1]), 2);
  near(cutsLength(S), 4);
  assert.deepEqual(cutOffsets(S), [0, 2]);
  assert.equal(cutIndexAt(S, 1.99), 0);
  assert.equal(cutIndexAt(S, 2), 1);
  assert.deepEqual(outToSrc(S, 1), { index: 0, src: 2 });
  assert.deepEqual(outToSrc(S, 3), { index: 1, src: 6.5 });
  near(srcToOut(S, 3, 0), 1.5);
  near(srcToOut(S, 6.75), 3.5);
  near(partSpeed({ speed: 9 }), 4);
  near(partSpeed({ speed: 0.01 }), 0.25);
  near(partSpeed({}), 1);
  near(partSpeed({ speed: NaN }), 1);
  near(videoOutputLength({ durationSec: 10, cuts: [{ from: 0, to: 10, speed: 4 }] }), 2.5);
});

test('speed: sound plays up to SOUND_MAX_SPEED, part volume multiplies', () => {
  near(partLevel({ from: 0, to: 1 }), 1);
  near(partLevel({ from: 0, to: 1, volume: 0.4 }), 0.4);
  near(partLevel({ from: 0, to: 1, speed: SOUND_MAX_SPEED }), 1);
  near(partLevel({ from: 0, to: 1, speed: 4 }), 0);
});

test('sanitize keeps valid settings, drops defaults / junk, no transition after the last part', () => {
  const out = sanitizeCuts([
    { from: 0, to: 2, speed: 1, stabilize: false, volume: 1, filter: { preset: 'none', brightness: 0 }, transition: { style: 'fade', sec: 9 } },
    { from: 3, to: 5, speed: 1.333, stabilize: true, volume: 0.25, filter: { preset: 'warm', contrast: 2 }, transition: { style: 'fade', sec: 0.5 } },
  ], 10);
  assert.deepEqual(out, [
    { from: 0, to: 2, transition: { style: 'fade', sec: 2 } },
    { from: 3, to: 5, speed: 1.33, stabilize: true, volume: 0.25, filter: { preset: 'warm', contrast: 0.5 } },
  ]);
  assert.equal(sanitizeTransition({ style: 'wipe', sec: 1 }), undefined);
  assert.deepEqual(sanitizeTransition({ style: 'curl', sec: 0.01 }), { style: 'curl', sec: 0.2 });
  assert.equal(sanitizeFilter({ preset: 'none', saturation: 0 }), undefined);
  // The whole video with a setting is stored; with none it is "no cuts".
  assert.equal(storedCuts([{ from: 0, to: 10 }], 10), undefined);
  assert.deepEqual(storedCuts([{ from: 0, to: 10, speed: 2 }], 10), [{ from: 0, to: 10, speed: 2 }]);
});

test('split keeps settings on both halves; the transition stays on the right half', () => {
  const S = [{ from: 0, to: 4, speed: 2, volume: 0.5, transition: { style: 'fade', sec: 0.5 } }, { from: 5, to: 7 }];
  const r = splitCutsAt(S, 1); // output 1 s at 2× = source 2
  assert.equal(r.index, 1);
  assert.deepEqual(r.cuts, [
    { from: 0, to: 2, speed: 2, volume: 0.5 },
    { from: 2, to: 4, speed: 2, volume: 0.5, transition: { style: 'fade', sec: 0.5 } },
    { from: 5, to: 7 },
  ]);
  near(cutsLength(r.cuts), cutsLength(S)); // a split never changes the length
});

test('duplicate: the same region again, right after; settings copied; transition moves to the copy', () => {
  const S = [{ from: 1, to: 3, speed: 2, filter: { preset: 'mono' }, transition: { style: 'slide', sec: 0.5 } }, { from: 5, to: 6 }];
  const r = duplicateCut(S, 0);
  assert.equal(r.index, 1);
  assert.deepEqual(r.cuts, [
    { from: 1, to: 3, speed: 2, filter: { preset: 'mono' } },
    { from: 1, to: 3, speed: 2, filter: { preset: 'mono' }, transition: { style: 'slide', sec: 0.5 } },
    { from: 5, to: 6 },
  ]);
  r.cuts[0].filter.preset = 'warm';
  assert.equal(S[0].filter.preset, 'mono'); // no shared objects
  assert.deepEqual(sanitizeCuts(r.cuts, 10).length, 3); // overlapping parts survive sanitize
  near(cutsLength(r.cuts), 3);
  assert.equal(duplicateCut(S, 5), null);
  // Trimming a duplicate is bounded by disjoint neighbours only (not by its twin).
  assert.deepEqual(trimBounds(r.cuts, 1, 'end', 10), [1 + 0.2, 5]);
});

test('trim and delete keep the other settings', () => {
  const S = [{ from: 1, to: 3, speed: 2 }, { from: 5, to: 6, volume: 0.3 }];
  assert.deepEqual(trimCut(S, 0, 'end', 2.5, 10), [{ from: 1, to: 2.5, speed: 2 }, { from: 5, to: 6, volume: 0.3 }]);
  assert.deepEqual(deleteCut(S, 0), [{ from: 5, to: 6, volume: 0.3 }]);
  assert.deepEqual(patchParts(S, null, (c) => ({ ...c, speed: 1.5 })).map((c) => c.speed), [1.5, 1.5]);
  assert.deepEqual(patchParts(S, 1, (c) => ({ ...c, speed: 3 })).map((c) => c.speed), [2, 3]);
});

test('transitions overlap the seam: the length never changes; windows and progress', () => {
  const S = [{ from: 0, to: 2, transition: { style: 'fade', sec: 1 } }, { from: 4, to: 8, speed: 2, transition: { style: 'push', sec: 2 } }, { from: 9, to: 9.5 }];
  near(cutsLength(S), 2 + 2 + 0.5);
  assert.deepEqual(transitionAt(S, 0), { style: 'fade', sec: 1 });
  // Into a 0.5 s part: shortened to it.
  assert.deepEqual(transitionAt(S, 1), { style: 'push', sec: 0.5 });
  assert.equal(transitionAt(S, 2), null);
  assert.equal(transitionWindow(S, 1.2), null);
  const w = transitionWindow(S, 1.75); // seam at 2, window 1.5..2.5
  assert.equal(w.k, 0); near(w.p, 0.25); near(w.seam, 2);
  near(transitionWindow(S, 2).p, 0.5);
  near(transitionWindow(S, 2.49).p, 0.99, 1e-9);
  assert.equal(transitionWindow(S, 2.5), null);
  const w2 = transitionWindow(S, 4); // seam at 4, window 3.75..4.25
  assert.equal(w2.k, 1); assert.equal(w2.style, 'push'); near(w2.p, 0.5);
});

test('page look: defaults, validation, stored without defaults; rotated size; first frame', () => {
  assert.deepEqual(videoLook(undefined), { background: '#000000', fit: 'fit', rotate: 0, flip: false });
  assert.deepEqual(videoLook({ background: '#FFAA00', fit: 'fill', rotate: -90, flip: true }), { background: '#ffaa00', fit: 'fill', rotate: 270, flip: true });
  assert.equal(videoLook({ background: 'red' }).background, '#000000');
  const v = { file: 'a.mp4', width: 1920, height: 1080, durationSec: 10, poster: 'p.jpg', volume: 1, hasAudio: true, background: '#000000', fit: 'fit', rotate: 90, flip: false };
  storeLook(v);
  assert.equal('background' in v, false); assert.equal('fit' in v, false); assert.equal(v.rotate, 90); assert.equal('flip' in v, false);
  assert.deepEqual(lookSize(v), { w: 1080, h: 1920 });
  assert.deepEqual(firstFrame({ ...v, cuts: [{ from: 2, to: 4, stabilize: true }], stabFile: 's.mp4' }), { file: 's.mp4', at: 2, part: { from: 2, to: 4, stabilize: true } });
  assert.equal(firstFrame({ ...v, cuts: [{ from: 2, to: 4, stabilize: true }] }).file, 'a.mp4'); // no copy yet
  assert.equal(firstFrame(v).at, 0);
});
