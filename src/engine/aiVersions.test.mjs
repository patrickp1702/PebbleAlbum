// AI Enhance grid filters + Album → Enhance name resolution (src/engine/aiVersions.ts).
// Run: node --experimental-strip-types --no-warnings --test src/engine/aiVersions.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { versionsByPhoto, aiKindsOf, matchesAiFilter, countAiFilters, resolveStudioPhotos, stemOf } = await import('./aiVersions.ts');

const res = (relativePath, o = {}) => {
  const file = relativePath.split('/').pop();
  const m = /^(.*)__(ai|edit)(\d+)\.\w+$/.exec(file);
  return { kind: m[2] === 'edit' ? 'edit' : 'ai', file, relativePath, absolutePath: `/f/${relativePath}`, stem: m[1], n: Number(m[3]), mtimeMs: 1, ...o };
};
const originals = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'trip/e.jpg'];
const results = [
  res('ai-generated/a__ai01.png', { source: 'a.jpg' }),
  res('ai-generated/a__ai02.png'), // no sidecar: by stem
  res('ai-edited/b__edit01.jpg', { source: 'b.jpg' }),
  res('ai-generated/c__ai01.png'),
  res('ai-edited/c__edit01.jpg'),
  // merged picture of d (photo 1) + a: counts for d only
  res('ai-generated/merged-d+a__ai01.png', { source: 'd.jpg', merged: ['d.jpg', 'a.jpg'] }),
  res(`ai-generated/${stemOf('trip/e.jpg')}__ai01.png`),
  res('ai-generated/gone__ai01.png'), // its photo is not in the album
];
const by = versionsByPhoto(originals, results, true);

test('aiKindsOf: generated / edited / both / none', () => {
  assert.deepEqual(aiKindsOf(by.get('a.jpg')), { generated: true, edited: false });
  assert.deepEqual(aiKindsOf(by.get('b.jpg')), { generated: false, edited: true });
  assert.deepEqual(aiKindsOf(by.get('c.jpg')), { generated: true, edited: true });
  assert.deepEqual(aiKindsOf(undefined), { generated: false, edited: false });
  assert.deepEqual(aiKindsOf([]), { generated: false, edited: false });
});

test('merged pictures count as AI generated for their photo 1 only', () => {
  assert.equal(matchesAiFilter(by.get('d.jpg'), 'generated'), true);
  assert.equal(by.get('a.jpg').some((f) => f.merged), false);
  // without includeMerged (the album's view) d has nothing
  assert.equal(versionsByPhoto(originals, results).get('d.jpg'), undefined);
});

test('matchesAiFilter for each filter', () => {
  const pass = (f) => originals.filter((r) => matchesAiFilter(by.get(r), f));
  assert.deepEqual(pass('any'), originals);
  assert.deepEqual(pass('generated'), ['a.jpg', 'c.jpg', 'd.jpg', 'trip/e.jpg']);
  assert.deepEqual(pass('edited'), ['b.jpg', 'c.jpg']);
  assert.deepEqual(pass('none'), []);
  const by2 = versionsByPhoto([...originals, 'f.jpg'], results, true);
  assert.deepEqual(['f.jpg', 'a.jpg'].filter((r) => matchesAiFilter(by2.get(r), 'none')), ['f.jpg']);
});

test('countAiFilters: a photo can be in both generated and edited', () => {
  const c = countAiFilters([...originals, 'f.jpg'], versionsByPhoto([...originals, 'f.jpg'], results, true));
  assert.deepEqual(c, { any: 6, generated: 4, edited: 2, none: 1 });
  assert.deepEqual(countAiFilters([], by), { any: 0, generated: 0, edited: 0, none: 0 });
  assert.deepEqual(countAiFilters(['b.jpg'], by), { any: 1, generated: 0, edited: 1, none: 0 });
});

test('resolveStudioPhotos: originals, merged pictures, version files, unknown names', () => {
  assert.deepEqual(resolveStudioPhotos(['b.jpg', 'a.jpg'], originals, results), ['b.jpg', 'a.jpg']); // order kept
  assert.deepEqual(resolveStudioPhotos(['ai-generated/merged-d+a__ai01.png'], originals, results), ['d.jpg']);
  assert.deepEqual(resolveStudioPhotos(['ai-generated/a__ai02.png'], originals, results), ['a.jpg']); // by stem
  assert.deepEqual(resolveStudioPhotos(['a.jpg', 'ai-generated/a__ai01.png', 'nope.jpg', 'ai-generated/gone__ai01.png'], originals, results), ['a.jpg']);
  assert.deepEqual(resolveStudioPhotos([], originals, results), []);
});
