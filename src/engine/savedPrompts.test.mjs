// Saved prompts: validate, dedupe, save/overwrite, rename, delete, search (src/engine/savedPrompts.ts).
// Run: node --experimental-strip-types --no-warnings --test src/engine/savedPrompts.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  cleanPromptName, nameKey, validatePrompt, suggestName, parseSavedPrompts,
  addPrompt, renamePrompt, removePrompt, searchPrompts, PROMPT_NAME_MAX, PROMPT_TEXT_MAX,
} = await import('./savedPrompts.ts');

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-02-01T00:00:00.000Z';

test('names and texts are cleaned and validated', () => {
  assert.equal(cleanPromptName('  Golden \n  hour  '), 'Golden hour');
  assert.equal(cleanPromptName('x'.repeat(100)).length, PROMPT_NAME_MAX);
  assert.equal(nameKey(' GOLDEN   Hour'), 'golden hour');
  assert.match(validatePrompt('', 'text'), /name/);
  assert.match(validatePrompt('n', '   '), /empty/);
  assert.match(validatePrompt('n', 'x'.repeat(PROMPT_TEXT_MAX + 1)), /too long/);
  assert.equal(validatePrompt('n', ' a prompt '), '');
  assert.equal(suggestName('  A studio portrait in a navy suit, soft light.'), 'A studio portrait in a');
  assert.equal(suggestName(''), '');
});

test('parseSavedPrompts: tolerant, drops junk, dedupes names (newest wins), unique ids', () => {
  assert.deepEqual(parseSavedPrompts(null), []);
  assert.deepEqual(parseSavedPrompts('nonsense'), []);
  const list = parseSavedPrompts({ version: 1, prompts: [
    { id: 'a', name: 'Beach', text: 'old beach', createdAt: T1, updatedAt: T1 },
    { id: 'b', name: ' beach ', text: 'new beach', createdAt: T1, updatedAt: T2 },
    { id: 'b', name: 'Alps', text: 'snow', updatedAt: T1 }, // duplicate id → re-numbered
    { name: '', text: 'no name' },
    { name: 'No text', text: '  ' },
    42,
  ] });
  assert.deepEqual(list.map((p) => [p.name, p.text]), [['Alps', 'snow'], ['beach', 'new beach']]); // sorted by name
  assert.equal(new Set(list.map((p) => p.id)).size, 2);
  // a bare array is accepted too
  assert.equal(parseSavedPrompts([{ name: 'x', text: 'y' }]).length, 1);
});

test('addPrompt: saves the typed text; a taken name needs overwrite', () => {
  let r = addPrompt([], ' Golden hour ', '  warm sunset light \n', { now: T1 });
  assert.equal(r.ok, true);
  assert.equal(r.saved.name, 'Golden hour');
  assert.equal(r.saved.text, 'warm sunset light');
  const id = r.saved.id;
  let list = r.prompts;

  r = addPrompt(list, 'GOLDEN HOUR', 'other', { now: T2 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'exists');
  assert.equal(r.existing.id, id);
  assert.deepEqual(r.prompts, list); // unchanged

  r = addPrompt(list, 'GOLDEN HOUR', 'other', { now: T2, overwrite: true });
  assert.equal(r.ok, true);
  assert.equal(r.prompts.length, 1);
  assert.equal(r.saved.id, id); // same entry
  assert.equal(r.saved.text, 'other');
  assert.equal(r.saved.createdAt, T1);
  assert.equal(r.saved.updatedAt, T2);

  r = addPrompt(list, 'Beach', 'sand');
  assert.equal(r.prompts.length, 2);
  assert.deepEqual(r.prompts.map((p) => p.name), ['Beach', 'Golden hour']);

  assert.equal(addPrompt(list, '', 'x').reason, 'invalid');
  assert.equal(addPrompt(list, 'n', '').reason, 'invalid');
});

test('renamePrompt: rename, conflict, overwrite, missing', () => {
  let list = addPrompt([], 'A', 'one').prompts;
  list = addPrompt(list, 'B', 'two').prompts;
  const a = list.find((p) => p.name === 'A');
  let r = renamePrompt(list, a.id, '  Alpha ');
  assert.equal(r.ok, true);
  assert.deepEqual(r.prompts.map((p) => p.name), ['Alpha', 'B']);
  assert.equal(r.saved.text, 'one');

  r = renamePrompt(list, a.id, 'b');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'exists');
  r = renamePrompt(list, a.id, 'b', { overwrite: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.prompts.map((p) => [p.name, p.text]), [['b', 'one']]); // B replaced

  r = renamePrompt(list, a.id, 'a'); // only the case changes: not a conflict with itself
  assert.equal(r.ok, true);
  assert.equal(r.prompts.find((p) => p.id === a.id).name, 'a');

  assert.equal(renamePrompt(list, 'nope', 'X').reason, 'missing');
  assert.equal(renamePrompt(list, a.id, '   ').reason, 'invalid');
});

test('removePrompt and searchPrompts', () => {
  let list = addPrompt([], 'Beach', 'golden sand, turquoise sea').prompts;
  list = addPrompt(list, 'Snow', 'alpine village at dusk').prompts;
  assert.deepEqual(searchPrompts(list, '').map((p) => p.name), ['Beach', 'Snow']);
  assert.deepEqual(searchPrompts(list, 'SEA golden').map((p) => p.name), ['Beach']);
  assert.deepEqual(searchPrompts(list, 'snow').map((p) => p.name), ['Snow']); // name matches too
  assert.deepEqual(searchPrompts(list, 'zzz'), []);
  const snow = list.find((p) => p.name === 'Snow');
  const r = removePrompt(list, snow.id);
  assert.equal(r.ok, true);
  assert.deepEqual(r.prompts.map((p) => p.name), ['Beach']);
  assert.equal(removePrompt(list, 'nope').reason, 'missing');
});
