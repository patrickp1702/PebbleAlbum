// node mcp/enhance/aiFiles.test.mjs — AI versions: which one an album shows, decisions per album, rename,
// undo, a damaged sidecar, the lock file, face sheets; and src/engine/aiVersions.ts gives the same answers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { transform } from 'esbuild';
import {
  SIDECAR, readSidecar, updateSidecar, listResults, setVersionStates, readVersionStates, restoreVersionStates, reviewOf, autoFor, preferredVersion, syncVersions,
} from './aiFiles.mjs';
import { faceSheets } from './enhancePhoto.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(path.resolve(process.argv[2] || os.tmpdir()), 'ai-files-test-'));
const ok = (m) => console.log(`ok - ${m}`);
const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer();
let dirN = 0;
/** A photo folder with result files: { 'ai-generated/x__ai01.png': sidecarEntry } */
function folder(files) {
  const f = path.join(work, `f${dirN += 1}`);
  for (const d of ['ai-generated', 'ai-edited']) {
    fs.mkdirSync(path.join(f, d), { recursive: true });
    const side = {};
    for (const [rel, m] of Object.entries(files)) if (rel.startsWith(d)) { fs.writeFileSync(path.join(f, rel), png); if (m) side[path.basename(rel)] = { source: 'x.jpg', ...m }; }
    fs.writeFileSync(path.join(f, d, SIDECAR), JSON.stringify({ files: side }));
  }
  return f;
}
const shows = async (f, meta) => preferredVersion(autoFor(await listResults(f), typeof meta === 'string' ? { name: meta } : meta))?.relativePath ?? null;
const review = async (f, rel, name) => reviewOf((await listResults(f)).find((r) => r.relativePath === rel), { name })?.state ?? null;
const pause = () => new Promise((r) => { setTimeout(r, 5); });
const G = 'ai-generated/x__ai01.png'; const G2 = 'ai-generated/x__ai02.png'; const E = 'ai-edited/x__edit01.png';

try {
  // ── several albums, one folder ──
  {
    const f = folder({ [G]: { album: 'A', review: true } });
    for (const a of ['A', 'B', 'C']) assert.equal(await shows(f, a), null);
    await setVersionStates(f, [G], 'rejected', 'B');
    assert.equal(await review(f, G, 'A'), 'candidate'); assert.equal(await shows(f, 'A'), null, 'A\'s candidate stays hidden after B rejects it');
    await setVersionStates(f, [G], 'accepted', 'C');
    assert.deepEqual([await shows(f, 'A'), await shows(f, 'B'), await shows(f, 'C')], [null, null, G]);
    await setVersionStates(f, [G], 'accepted', 'A'); await setVersionStates(f, [G], 'rejected', 'C');
    assert.deepEqual([await shows(f, 'A'), await shows(f, 'B'), await shows(f, 'C')], [G, null, null]);
    // studio pictures: automatic as before; a rejection counts for one album only
    const s = folder({ [G]: {}, [E]: { album: 'A' } });
    assert.deepEqual([await shows(s, 'A'), await shows(s, 'B')], [E, G]);
    await setVersionStates(s, [G], 'rejected', 'B');
    assert.deepEqual([await shows(s, 'A'), await shows(s, 'B'), await shows(s, 'C')], [E, null, G]);
    ok('decisions are kept per album; an enhance_photo picture is hidden in every album until that album accepts it');
  }
  // ── the first build's single slot ──
  {
    const at = '2026-12-16T05:00:00.000Z';
    const f = folder({ [G]: { album: 'A', agent: true, width: 8, height: 8, state: 'candidate', stateAlbum: 'A', decidedAt: at }, [G2]: { album: 'A', agent: true, width: 8, height: 8, state: 'accepted', stateAlbum: 'A', decidedAt: at } });
    assert.deepEqual([await shows(f, 'A'), await shows(f, 'B')], [G2, null]);
    await setVersionStates(f, [G, G2], 'rejected', 'B');
    assert.deepEqual([await shows(f, 'A'), await review(f, G, 'A'), await review(f, G2, 'B')], [G2, 'candidate', 'rejected']);
    const m = (await readSidecar(path.join(f, 'ai-generated'))).files['x__ai02.png'];
    assert.equal(m.state, undefined); assert.equal(m.review, true); assert.deepEqual(m.states.A, { state: 'accepted', decidedAt: at });
    ok('entries written by the first build are read, and converted on the next decision');
  }
  // ── rename ──
  {
    const f = folder({ [G]: { album: 'A', review: true }, [G2]: { album: 'A', review: true } });
    await setVersionStates(f, [G], 'accepted', 'A'); await setVersionStates(f, [G2], 'rejected', 'A'); await pause();
    const renamed = { name: 'B', formerNames: [{ name: 'A', until: new Date().toISOString() }] };
    assert.equal(await shows(f, renamed), G); await pause();
    // another album (a copy that kept the name "A") decides later: not B's business any more
    await setVersionStates(f, [G], 'rejected', 'A'); await setVersionStates(f, [G2], 'accepted', 'A');
    assert.equal(await shows(f, 'A'), G2);
    assert.equal(await shows(f, renamed), null, 'a later decision under the old name is not inherited');
    const s = folder({ [G]: { album: 'A', createdAt: '2026-01-01T00:00:00Z' } });
    assert.equal(await shows(s, renamed), G, 'studio pictures made for the album before the rename still show');
    ok('rename: decisions and pictures follow the album');
  }
  // ── undo ──
  {
    const f = folder({ [G]: { album: 'A', review: true }, [G2]: {} });
    await setVersionStates(f, [G], 'accepted', 'B'); await pause();
    const before = await readVersionStates(f); const since = new Date().toISOString();
    await setVersionStates(f, [G], 'accepted', 'A'); await setVersionStates(f, [G2], 'rejected', 'A'); await setVersionStates(f, [G2], 'rejected', 'B');
    await restoreVersionStates(f, before, since, ['A', undefined]);
    assert.deepEqual([await review(f, G, 'A'), await review(f, G2, 'A')], ['candidate', null]);
    assert.deepEqual([await review(f, G, 'B'), await review(f, G2, 'B')], ['accepted', 'rejected'], 'another album\'s decisions are not undone');
    ok('undo puts back this album\'s decisions only');
  }
  // ── an accepted version gives way only to a newer edit (or a newer accept) ──
  {
    const f = folder({ [G]: { review: true, album: 'A' } });
    await setVersionStates(f, [G], 'accepted', 'A');
    const add = async (rel, createdAt) => { fs.writeFileSync(path.join(f, rel), png); await updateSidecar(path.join(f, path.dirname(rel)), (files) => { files[path.basename(rel)] = { source: 'x.jpg', createdAt }; }); };
    await add(G2, '2030-01-01T00:00:00Z'); assert.equal(await shows(f, 'A'), G, 'not a newer raw studio picture');
    await add('ai-edited/x__edit01.png', '2001-01-01T00:00:00Z'); assert.equal(await shows(f, 'A'), G, 'not an older edit');
    await add('ai-edited/x__edit02.png', '2030-01-01T00:00:00Z'); assert.equal(await shows(f, 'A'), 'ai-edited/x__edit02.png');
    ok('an accepted version gives way only to a newer edit');
  }
  // ── a damaged sidecar ──
  {
    const f = folder({ [G]: { album: 'A', review: true } }); const dir = path.join(f, 'ai-generated'); const main = path.join(dir, SIDECAR);
    const proj = { meta: { name: 'A' }, imageRegistry: [{ relativePath: 'x.jpg' }], pages: [{ images: [{ filename: 'x.jpg' }] }] };
    for (const bad of ['{"files": {"x__ai', '', '[]', '{"other":1}']) {
      fs.writeFileSync(main, bad); fs.rmSync(`${main}.bak`, { force: true });
      await assert.rejects(listResults(f), /is damaged and there is no good copy/);
      await assert.rejects(updateSidecar(dir, (files) => { files.y = {}; }), /is damaged/);
      await assert.rejects(setVersionStates(f, [G], 'accepted', 'A'), /is damaged/);
      assert.equal(fs.readFileSync(main, 'utf-8'), bad, 'a damaged list is never overwritten');
    }
    fs.writeFileSync(main, JSON.stringify({ files: { 'x__ai01.png': { source: 'x.jpg', album: 'A', review: true } } }));
    await updateSidecar(dir, (files) => { files['x__ai01.png'].prompt = 'last'; });
    fs.writeFileSync(main, '{"files": {"x__');
    assert.equal((await readSidecar(dir)).files['x__ai01.png'].prompt, 'last', 'the copy holds the last write');
    assert.equal(syncVersions(proj, await listResults(f)), 0); assert.equal(await shows(f, 'A'), null, 'the candidate stays hidden');
    await setVersionStates(f, [G], 'accepted', 'A');
    assert.equal(await shows(f, 'A'), G); JSON.parse(fs.readFileSync(main, 'utf-8'));
    assert.equal(fs.readdirSync(dir).filter((n) => /damaged/.test(n)).length, 1, 'the damaged file is set aside');
    fs.chmodSync(main, 0o000); if (process.getuid?.() !== 0) await assert.rejects(listResults(f), /EACCES/); fs.chmodSync(main, 0o600);
    fs.rmSync(main); fs.rmSync(`${main}.bak`);
    assert.deepEqual(await readSidecar(dir), { files: {} }, 'only a missing list is empty');
    ok('damaged sidecar: the copy is used, else reading fails; never overwritten or taken for empty');
  }
  // ── the lock ──
  {
    const f = folder({ [G]: {} }); const dir = path.join(f, 'ai-generated'); const lock = path.join(dir, `${SIDECAR}.lock`);
    for (const [name, token, when] of [['old', '', Date.now() - 60_000], ['future', '', Date.now() + 3_600_000], ['old token', `1-${Date.now() - 60_000}-x`, Date.now()], ['future token', `1-${Date.now() + 3_600_000}-x`, Date.now()]]) {
      fs.writeFileSync(lock, token); fs.utimesSync(lock, when / 1000, when / 1000);
      const t = Date.now(); await updateSidecar(dir, (files) => { files[name] = {}; });
      assert.ok(Date.now() - t < 2000, `${name} lock was taken over`); assert.ok(!fs.existsSync(lock));
    }
    fs.writeFileSync(lock, `999999-${Date.now()}-other`); setTimeout(() => fs.rmSync(lock), 400);
    const t = Date.now(); await updateSidecar(dir, (files) => { files.waited = {}; }); assert.ok(Date.now() - t >= 380, 'a live lock is respected');
    const mod = path.join(HERE, 'aiFiles.mjs'); const { spawn } = await import('node:child_process');
    await Promise.all([0, 1, 2, 3].map((p) => new Promise((res, rej) => {
      spawn(process.execPath, ['--input-type=module', '-e', `const { updateSidecar } = await import(${JSON.stringify(mod)}); for (let i = 0; i < 25; i++) await updateSidecar(${JSON.stringify(dir)}, (f) => { f['p${p}-' + i] = {}; });`], { stdio: 'inherit' }).on('exit', (c) => (c ? rej(new Error(`exit ${c}`)) : res()));
    })));
    assert.equal(Object.keys((await readSidecar(dir)).files).filter((k) => /^p\d-/.test(k)).length, 100, '4 processes × 25 writes, none lost');
    ok('lock: abandoned ones are taken over (also dated in the future), live ones respected, no lost writes');
  }
  // ── face sheets for a big group ──
  {
    const crop = await sharp({ create: { width: 60, height: 70, channels: 3, background: '#c96' } }).jpeg().toBuffer();
    const sheet = (n) => { const d = { width: 10, height: 10, faces: Array.from({ length: n }, () => ({})) }; return faceSheets({ faceCrop: async () => crop }, 'a', 'b', d, d, Array.from({ length: n }, (_, i) => ({ t: i, j: i }))); };
    assert.equal((await sheet(8)).sheets.length, 1);
    const s11 = await sheet(11); assert.equal(s11.sheets.length, 2); assert.match(s11.note, /people 1–8, people 9–11/); assert.doesNotMatch(s11.note, /NOT/);
    const s30 = await sheet(30); assert.equal(s30.sheets.length, 3); assert.match(s30.note, /6 more people are NOT on the sheets/);
    ok('face sheets: 8 people each, up to 3, and it says who is missing');
  }
  // ── the app's twin ──
  const js = path.join(work, 'aiVersions.mjs');
  fs.writeFileSync(js, (await transform(fs.readFileSync(path.join(HERE, '..', '..', 'src', 'engine', 'aiVersions.ts'), 'utf-8'), { loader: 'ts', format: 'esm' })).code);
  const twin = await import(js);
  const pick = (a) => a[Math.floor(Math.random() * a.length)]; const iso = () => new Date(1.7e12 + Math.floor(Math.random() * 20) * 1000).toISOString();
  for (let i = 0; i < 5000; i += 1) {
    const states = () => Object.fromEntries(['A', 'B', 'Old', '*'].filter(() => Math.random() < 0.3).map((a) => [a, { state: pick(['accepted', 'rejected']), decidedAt: pick([undefined, iso()]) }]));
    const list = Array.from({ length: Math.floor(Math.random() * 6) }, (_, j) => ({ kind: pick(['ai', 'edit']), n: j + 1, relativePath: `f${j}`, createdAt: pick([undefined, iso()]), mtimeMs: 1.7e12 + j, album: pick([undefined, 'A', 'B', 'Old']), ...pick([{}, { review: true }]), ...pick([{}, { states: states() }]) }));
    const meta = { name: 'A', ...pick([{}, { formerNames: [{ name: 'Old', until: iso() }] }]) };
    for (const f of list) assert.deepEqual(twin.reviewOf(f, meta), reviewOf(f, meta));
    assert.deepEqual(twin.autoFor(list, meta), autoFor(list, meta));
    assert.deepEqual(twin.preferredVersion(twin.autoFor(list, meta)), preferredVersion(autoFor(list, meta)));
  }
  ok('src/engine/aiVersions.ts applies the same rules (5000 random lists)');
  console.log('\naiFiles tests passed');
} finally { fs.rmSync(work, { recursive: true, force: true }); }
