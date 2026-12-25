// AI Enhance: parked items of unselected photos (src/engine/enhanceQueue.ts).
// Run: node --experimental-strip-types --no-warnings --test src/engine/enhanceQueue.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { hasWork, mergeParked, takeParked } = await import('./enhanceQueue.ts');

const item = (filename, o = {}) => ({ filename, status: 'pending', attempts: [], updatedAt: '2026-01-01T00:00:00.000Z', ...o });
const T = (m) => `2026-01-01T00:0${m}:00.000Z`;
const merge = (o) => mergeParked({ diskParked: [], diskItems: new Map(), removes: [], localParked: new Map(), prompts: new Map(), inQueue: new Set(), ...o });

test('hasWork: prompt, attempts or a result', () => {
  assert.equal(hasWork(item('a')), false);
  assert.equal(hasWork(item('a', { prompt: '  ' })), false);
  assert.equal(hasWork(item('a', { prompt: 'beach' })), true);
  assert.equal(hasWork(item('a', { attempts: [{ n: 1 }] })), true);
  assert.equal(hasWork(item('a', { resultPath: 'ai-edited/a__edit01.jpg' })), true);
  assert.equal(hasWork(null), false);
});

test('a prompt typed, then the photo unticked before the save: the prompt is kept', () => {
  // disk still has the item without the prompt (the save never happened); memory parked a copy without it too
  const disk = item('a', { updatedAt: T(1) });
  const out = merge({ diskItems: new Map([['a', disk]]), removes: ['a'], localParked: new Map([['a', item('a', { updatedAt: T(1) })]]), prompts: new Map([['a', 'golden beach']]) });
  assert.deepEqual(out.map((i) => [i.filename, i.prompt]), [['a', 'golden beach']]);
  assert.equal(disk.prompt, undefined, 'inputs are not mutated');
});

test('newer in-memory copy wins over the file; the agent\'s newer record wins over memory', () => {
  const mem = item('a', { prompt: 'mine', updatedAt: T(5) });
  const disk = item('a', { prompt: 'old', updatedAt: T(1) });
  assert.equal(merge({ diskItems: new Map([['a', disk]]), removes: ['a'], localParked: new Map([['a', mem]]) })[0].prompt, 'mine');
  const agent = item('a', { prompt: 'mine', attempts: [{ n: 1 }, { n: 2 }], updatedAt: T(9) });
  const out = merge({ diskItems: new Map([['a', agent]]), removes: ['a'], localParked: new Map([['a', mem]]) });
  assert.equal(out[0].attempts.length, 2);
});

test('disk parked kept; queued photos and items without work are left out; prompts apply to disk parked', () => {
  const out = merge({
    diskParked: [item('p', { prompt: 'x' }), item('q', { prompt: 'y' }), item('empty')],
    removes: ['r', 'gone'],
    localParked: new Map([['r', item('r')]]), // no work → not kept
    prompts: new Map([['q', 'y2']]),
    inQueue: new Set(['p']),
  });
  assert.deepEqual(out.map((i) => [i.filename, i.prompt]), [['q', 'y2']]);
});

test('takeParked removes the item (and the empty list)', () => {
  const e = { parked: [item('a', { prompt: 'x' }), item('b', { prompt: 'y' })] };
  assert.equal(takeParked(e, 'a').prompt, 'x');
  assert.deepEqual(e.parked.map((i) => i.filename), ['b']);
  assert.equal(takeParked(e, 'zz'), null);
  takeParked(e, 'b');
  assert.equal('parked' in e, false);
  assert.equal(takeParked({}, 'a'), null);
});
