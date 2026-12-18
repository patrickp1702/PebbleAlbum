// The show clock (src/engine/showClock.ts): slots, totals, lookups, video cut lengths, v1 migration.
// Run: node --experimental-strip-types --no-warnings --test src/engine/showClock.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// showClock.ts imports './videoPages' without an extension (Vite style): let node try `.ts`.
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); } catch (e) {
    if (/^\\.\\.?\\//.test(spec) && !/\\.[cm]?[jt]s$/.test(spec)) return next(spec + '.ts', ctx);
    throw e;
  }
}`)}`);
const { showSlots, showTotal, slotAt, pageDuration, turnSec, restAt, migrateV1PageAudio } = await import('./showClock.ts');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);
const meta = (o = {}) => ({ pageTurnSpeed: 'normal', slideshowInterval: 4, ...o });
const photo = (o = {}) => ({ id: Math.random().toString(36), type: 'spread', images: [], decorations: [], textBlocks: [], ...o });
const video = (o = {}) => photo({ type: 'video', video: { file: 'v.mp4', width: 1920, height: 1080, durationSec: 10, poster: 'p.jpg', volume: 1, hasAudio: true, ...o } });

test('page durations: default, per page, album interval, video = its cut length', () => {
  near(pageDuration(photo(), meta()), 4);
  near(pageDuration(photo(), null), 4);
  near(pageDuration(photo({ durationSec: 7 }), meta()), 7);
  near(pageDuration(photo(), meta({ slideshowInterval: 2 })), 2);
  near(pageDuration(photo({ durationSec: 0.2 }), meta()), 1); // ≥ 1 s
  near(pageDuration(video(), meta()), 10);
  near(pageDuration(video({ cuts: [{ from: 1, to: 3 }, { from: 6, to: 7.5 }] }), meta()), 3.5);
  near(pageDuration(photo({ type: 'video' }), meta({ slideshowInterval: 3 })), 3); // video page without a video
});

test('turn lengths follow the page-turn speed', () => {
  near(turnSec(meta({ pageTurnSpeed: 'slow' })), 1.2);
  near(turnSec(meta()), 0.6);
  near(turnSec(meta({ pageTurnSpeed: 'fast' })), 0.3);
  near(turnSec(undefined), 0.6);
});

test('slots are back to back: turn into each page (none for the first), then its dwell', () => {
  const pages = [photo(), video({ cuts: [{ from: 0, to: 5 }] }), photo({ durationSec: 2 })];
  const s = showSlots(pages, meta());
  assert.deepEqual(s.map((x) => [x.index, +x.start.toFixed(3), x.turnIn, x.dwell, +x.end.toFixed(3)]), [
    [0, 0, 0, 4, 4],
    [1, 4, 0.6, 5, 9.6],
    [2, 9.6, 0.6, 2, 12.2],
  ]);
  near(showTotal(s), 12.2);
  near(restAt(s[1]), 4.6); // the video starts when the turn has finished
  near(showTotal([]), 0);
  near(showTotal(showSlots([photo()], meta())), 4);
});

test('slotAt: the page under the playhead', () => {
  const s = showSlots([photo(), photo(), photo()], meta()); // 0–4, 4–8.6, 8.6–13.2
  assert.equal(slotAt(s, -1), 0);
  assert.equal(slotAt(s, 0), 0);
  assert.equal(slotAt(s, 3.99), 0);
  assert.equal(slotAt(s, 4), 1);
  assert.equal(slotAt(s, 8.6), 2);
  assert.equal(slotAt(s, 13.2), 2);
  assert.equal(slotAt(s, 99), 2);
  assert.equal(slotAt([], 1), -1);
});

test('v1 migration: page audio clips move to the album timeline, at the video start of their page', () => {
  const clip = (o) => ({ id: 'c', track: '/m.mp3', name: 'm', lane: 0, at: 1, from: 0, to: 3, volume: 1, fadeIn: 0, fadeOut: 0, ...o });
  const v = video(); v.audioClips = [clip({ id: 'a' }), clip({ id: 'b', lane: 2, at: 0 })];
  const empty = photo({ type: 'video' }); empty.audioClips = [];
  const proj = { meta: meta(), pages: [photo(), v, empty] };
  assert.equal(migrateV1PageAudio(proj), true);
  assert.ok(!('audioClips' in v) && !('audioClips' in empty));
  assert.deepEqual(proj.meta.audioClips.map((c) => [c.id, c.lane, c.at]), [['a', 0, 5.6], ['b', 2, 4.6]]); // page 2 rests at 4.6
  assert.equal(migrateV1PageAudio(proj), false); // nothing left to do
  const none = { meta: meta(), pages: [photo()] };
  assert.equal(migrateV1PageAudio(none), false);
  assert.equal(none.meta.audioClips, undefined);
});

test('v3: a video page lasts its parts at their speeds (transitions never change it)', () => {
  const meta = { slideshowInterval: 4, pageTurnSpeed: 'normal' };
  const vp = { id: 'v', type: 'video', video: { durationSec: 10, cuts: [
    { from: 0, to: 4, speed: 2, transition: { style: 'fade', sec: 1 } }, { from: 6, to: 7, speed: 0.5 },
  ] } };
  assert.equal(pageDuration(vp, meta), 4); // 4/2 + 1/0.5
  const slots = showSlots([{ id: 'a', type: 'single' }, vp], meta);
  assert.equal(slots[1].dwell, 4);
  assert.equal(slots[1].end, 4 + 0.6 + 4);
});
