// Pure scheduling math of the video-page mixer (src/engine/videoMix.ts).
// Run: node --experimental-strip-types --no-warnings --test src/engine/videoMix.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clipPlan, clipGainAt, clipLength, clockDrift } from './videoMix.ts';

const clip = (o) => ({ id: 'c', track: '/m/a.mp3', name: 'a', lane: 0, at: 2, from: 10, to: 16, volume: 1, fadeIn: 0, fadeOut: 0, ...o });
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test('clipLength / clipGainAt basics', () => {
  near(clipLength(clip()), 6);
  near(clipLength(clip({ to: 5 })), 0);
  const c = clip({ volume: 0.5, fadeIn: 1, fadeOut: 2 }); // plays video 2..8
  near(clipGainAt(c, 1.9), 0);
  near(clipGainAt(c, 2), 0);
  near(clipGainAt(c, 2.5), 0.25); // half-way through the fade-in × 0.5
  near(clipGainAt(c, 4), 0.5);
  near(clipGainAt(c, 7), 0.25); // 1 s before the end of a 2 s fade-out
  near(clipGainAt(c, 8.01), 0);
});

test('future clip: delay, full region, envelope from its start', () => {
  const [p] = clipPlan([clip({ fadeIn: 1, fadeOut: 1 })], 0.5);
  near(p.delay, 1.5); near(p.offset, 10); near(p.duration, 6);
  assert.deepEqual(p.envelope.map((e) => [+e.dt.toFixed(6), +e.gain.toFixed(6)]), [[1.5, 0], [2.5, 1], [6.5, 1], [7.5, 0]]);
});

test('clip in progress: starts now at the right offset, envelope starts at current gain', () => {
  const [p] = clipPlan([clip({ fadeIn: 2 })], 3); // 1 s into a 2 s fade-in
  near(p.delay, 0); near(p.offset, 11); near(p.duration, 5);
  near(p.envelope[0].dt, 0); near(p.envelope[0].gain, 0.5);
  near(p.envelope[1].dt, 1); near(p.envelope[1].gain, 1);
  near(p.envelope.at(-1).dt, 5); near(p.envelope.at(-1).gain, 1); // no fade-out: holds to the end
});

const env = (p) => p.envelope.map((e) => [+e.dt.toFixed(6), +e.gain.toFixed(6)]);

test('no fades: constant volume over the whole clip (no ramp to 0)', () => {
  const [p] = clipPlan([clip({ volume: 0.8 })], 0); // plays video 2..8
  assert.deepEqual(env(p), [[2, 0.8], [8, 0.8]]);
  const [q] = clipPlan([clip({ volume: 0.8 })], 5); // in progress
  assert.deepEqual(env(q), [[0, 0.8], [3, 0.8]]);
  near(clipGainAt(clip({ volume: 0.8 }), 8), 0.8);
});

test('fade-in only: ramps up then holds to the end', () => {
  const [p] = clipPlan([clip({ volume: 0.5, fadeIn: 1 })], 0);
  assert.deepEqual(env(p), [[2, 0], [3, 0.5], [8, 0.5]]);
});

test('fade-out only: holds then ramps to 0 at the end', () => {
  const [p] = clipPlan([clip({ fadeOut: 2 })], 0);
  assert.deepEqual(env(p), [[2, 1], [6, 1], [8, 0]]);
  const [q] = clipPlan([clip({ fadeOut: 2 })], 7); // inside the fade-out
  assert.deepEqual(env(q), [[0, 0.5], [1, 0]]);
});

test('both fades: up, hold, down', () => {
  const [p] = clipPlan([clip({ volume: 0.8, fadeIn: 1, fadeOut: 1 })], 0);
  assert.deepEqual(env(p), [[2, 0], [3, 0.8], [7, 0.8], [8, 0]]);
});

test('ended / empty / muted clips are not scheduled', () => {
  assert.equal(clipPlan([clip()], 8).length, 0); // ended at 8
  assert.equal(clipPlan([clip({ to: 10 })], 0).length, 0);
  assert.equal(clipPlan([clip({ volume: 0 })], 0).length, 0);
});

test('playback rate maps video seconds to context seconds; offsets stay in track seconds', () => {
  const [p] = clipPlan([clip()], 0, 2);
  near(p.delay, 1); near(p.offset, 10); near(p.duration, 6);
  near(p.envelope.at(-1).dt, 4); // clip ends at video 8 → 4 context seconds at 2×
  const [q] = clipPlan([clip()], 4, 0.5); // 2 s into the clip at half speed
  near(q.delay, 0); near(q.offset, 12); near(q.duration, 4); near(q.envelope.at(-1).dt, 8);
});

test('overlapping fades: the triangle peak is a breakpoint', () => {
  const c = clip({ from: 0, to: 2, at: 0, fadeIn: 2, fadeOut: 2 });
  const [p] = clipPlan([c], 0);
  const peak = p.envelope.find((e) => Math.abs(e.dt - 1) < 1e-9);
  assert.ok(peak, 'peak at the crossing');
  near(peak.gain, 0.5);
  near(clipGainAt(c, 1), 0.5);
});

test('track shorter than "to": region clamped to the decoded length', () => {
  const [p] = clipPlan([clip({ from: 1, to: 30, at: 0 })], 0, 1, () => 6);
  near(p.duration, 5); near(p.envelope.at(-1).dt, 5);
  assert.equal(clipPlan([clip({ from: 7, to: 9 })], 0, 1, () => 6).length, 0);
});

test('several clips on lanes: only the live/future ones, each with its own timing', () => {
  const clips = [
    clip({ id: 'a', lane: 0, at: 0, from: 0, to: 3 }), // 0..3
    clip({ id: 'b', lane: 1, at: 2, from: 5, to: 9 }), // 2..6
    clip({ id: 'c', lane: 0, at: 6, from: 0, to: 2 }), // 6..8
  ];
  const plan = clipPlan(clips, 4);
  assert.deepEqual(plan.map((p) => p.id), ['b', 'c']);
  near(plan[0].delay, 0); near(plan[0].offset, 7); near(plan[0].duration, 2);
  near(plan[1].delay, 2); near(plan[1].offset, 0);
});

test('clockDrift', () => {
  near(clockDrift(5, 100, 1, 101, 6), 0);
  near(clockDrift(5, 100, 1, 101, 6.2), 0.2, 1e-9);
  near(clockDrift(5, 100, 2, 101, 7), 0);
});
