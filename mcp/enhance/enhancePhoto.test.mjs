// node mcp/enhance/enhancePhoto.test.mjs <album.pebble with a group photo> [work dir]
// enhance_photo / enhance_decide end to end: the REAL mcp/pebble-mcp-server.mjs child, the offline
// `mock` image provider and a fake stdio "image chat" connector. The album AND its photos are copied
// into a fresh work folder (results are written next to the photos); nothing else is touched. ~3 min:
// finding the faces of a group photo is slow on the CPU.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { StdioMcpClient } from './mcpClient.mjs';
import { detectFaces } from './face.mjs';
import { readSidecar, reviewOf } from './aiFiles.mjs';
import { startRun, stopRun, undoLastRun } from '../agent/runner.mjs';
import { normaliseSettings } from '../agent/settings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'pebble-mcp-server.mjs');
const srcAlbum = process.argv[2];
if (!srcAlbum) { console.error('usage: node mcp/enhance/enhancePhoto.test.mjs <album.pebble> [work dir]'); process.exit(2); }
const work = fs.mkdtempSync(path.join(path.resolve(process.argv[3] || os.tmpdir()), 'enhance-photo-test-'));
const home = path.join(work, 'home'); const photos = path.join(work, 'photos');
fs.mkdirSync(home); fs.mkdirSync(photos);
const ok = (m) => console.log(`ok - ${m}`);

// ── fixture: group.jpg (everyone), pair.jpg (a crop with 1–2 people: fast), sky.jpg (no face) ──
const src = JSON.parse(fs.readFileSync(srcAlbum, 'utf-8'));
const group = src.imageRegistry.find((r) => /original/.test(r.relativePath)) || src.imageRegistry[0];
await sharp(path.join(src.meta.sourceFolder, group.relativePath)).rotate().resize(3000).jpeg({ quality: 92 }).toFile(path.join(photos, 'group.jpg'));
const all = await detectFaces(path.join(photos, 'group.jpg'));
assert.ok(all.faces.length >= 4, `a group photo is needed (found ${all.faces.length} faces)`);
const big = [...all.faces].sort((a, b) => b.box.width - a.box.width)[0].box;
const cx = big.x + big.width / 2; const cy = big.y + big.height / 2; const side = Math.round(big.width * 3.2);
const left = Math.max(0, Math.round(cx - side / 2)); const top = Math.max(0, Math.round(cy - side / 2));
await sharp(path.join(photos, 'group.jpg')).extract({ left, top, width: Math.min(side, all.width - left), height: Math.min(side, all.height - top) }).resize(1200).jpeg({ quality: 92 }).toFile(path.join(photos, 'pair.jpg'));
await sharp({ create: { width: 900, height: 600, channels: 3, background: '#88aadd' } }).jpeg().toFile(path.join(photos, 'sky.jpg'));
const reg = [];
for (const f of ['group.jpg', 'pair.jpg', 'sky.jpg']) { const m = await sharp(path.join(photos, f)).metadata(); reg.push({ ...group, id: f, filename: f, relativePath: f, absolutePath: path.join(photos, f), width: m.width, height: m.height, exif: {}, usedOnPages: [] }); }
const image = src.pages[0].images[0];
const put = (id, filename, width, extra = {}) => ({ ...image, id, filename, position: { ...image.position, width, height: width * 0.66 }, ...extra });
const NAME = 'Enhance test';
const makeAlbum = (file) => {
  const p = structuredClone(src);
  p.meta.name = NAME; p.meta.sourceFolder = photos; p.meta.dpi = 300; p.imageRegistry = reg; delete p.enhance;
  for (const im of p.pages[0].images) { delete im.version; delete im.versionPinned; }
  const clean = (o) => { delete o.version; delete o.versionPinned; return o; };
  p.pages = [0, 1].map((i) => ({ ...structuredClone(src.pages[0]), id: `pg${i}`, images: i ? [clean(put('b1', 'pair.jpg', 3600)), clean(put('b2', 'sky.jpg', 600))] : [clean(put('a1', 'group.jpg', 3000)), clean(put('a2', 'pair.jpg', 900))] }));
  fs.writeFileSync(file, JSON.stringify(p, null, 2));
  return file;
};
const album = makeAlbum(path.join(home, 'enhance-test.pebble'));
const read = () => JSON.parse(fs.readFileSync(album, 'utf-8'));
const provider = (cfg) => { const f = path.join(home, 'ai-provider.json'); if (cfg) fs.writeFileSync(f, JSON.stringify(cfg)); else fs.rmSync(f, { force: true }); };

// ── a fake image-chat connector (TabBridge-like): remembers chats, logs its calls, can hang ──
const callsLog = path.join(work, 'connector.log'); const pidFile = path.join(work, 'connector.pid');
fs.writeFileSync(path.join(work, 'connector.mjs'), `
import fs from 'node:fs'; import readline from 'node:readline';
process.on('SIGTERM', () => {}); // stubborn on purpose: must still be gone after Stop
setInterval(() => {}, 1000);     // …and it does not end with stdin either
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const last = ${JSON.stringify(path.join(work, 'chat-'))};
readline.createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'fake' } } });
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'Fake__image', inputSchema: { type: 'object', properties: { image: { type: 'string' }, prompt: { type: 'string' }, chatId: { type: 'string' } } } }] } });
  const a = m.params.arguments; const id = a.chatId || 'chat' + Date.now();
  fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ chatId: a.chatId || null, image: !!a.image, prompt: a.prompt }) + '\\n');
  if (/HANG/.test(a.prompt)) return; // never answers
  const data = a.image ? a.image.split(',')[1] : fs.readFileSync(last + id, 'utf-8'); fs.writeFileSync(last + id, data);
  send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', chatId: id }) }, { type: 'image', data, mimeType: 'image/jpeg' }] } });
});`);
fs.writeFileSync(path.join(home, 'mcp-servers.json'), JSON.stringify({ servers: [{ name: 'fakechat', command: process.execPath, args: [path.join(work, 'connector.mjs')], env: {} }], last: 'fakechat' }));
const mcpProvider = { provider: 'mcp', mcp: { server: 'fakechat', tool: 'Fake__image', imageArg: 'image', promptArg: 'prompt', followUpArg: 'chatId', args: {}, timeoutSec: 60 } };
const connectorCalls = () => fs.readFileSync(callsLog, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));

// ── the server ──
const launch = { command: process.execPath, args: [SERVER], env: { PEBBLE_HOME: home } };
let server = null;
async function call(name, args, onProgress) {
  if (!server) { server = new StdioMcpClient({ name: 'pebble', ...launch }); await server.start(); }
  const r = await server.callTool(name, { project: album, ...args }, 300_000, onProgress);
  const text = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  let json = null; try { json = JSON.parse(text); } catch { /* an error text */ }
  return { error: r.isError ? text : null, text, json, images: (r.content || []).filter((b) => b.type === 'image').map((b) => Buffer.from(b.data, 'base64')) };
}
/** What every placement of a photo shows after a fresh load (the server applies the rules on load). */
async function shown(filename) {
  const out = [];
  for (const page of [0, 1]) { const r = await call('get_page', { page }); for (const im of r.json.images) if (im.filename === filename) out.push(im.version || null); }
  return out;
}
/** …and what the saved file itself says. */
const saved = (filename) => read().pages.flatMap((p) => p.images).filter((i) => i.filename === filename).map((i) => i.version || null);
const entryOf = async (rel) => (await readSidecar(path.join(photos, path.dirname(rel)))).files[path.basename(rel)] || {};
const stateOf = async (rel) => reviewOf(await entryOf(rel), { name: NAME })?.state;

try {
  // get_page must tell us the version (else `shown` proves nothing): checked after the first accept.

  // ── provider missing ──
  provider(null);
  const none = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'x' });
  assert.match(none.error, /No image provider/);
  ok('no provider → a clear error');

  // ── one photo: candidate → not shown → accept ──
  provider({ provider: 'mock' });
  const stages = [];
  const before = read();
  const p1 = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'A soft church background.' }, (n, m) => stages.push([n, m]));
  assert.equal(p1.error, null, p1.error);
  assert.ok(stages.some(([n]) => n >= 1) && stages.every(([n], i) => !i || n > stages[i - 1][0]), 'progress grows');
  assert.equal(p1.json.version, 'edit01'); assert.equal(p1.json.file, 'ai-edited/pair__edit01.jpg');
  assert.ok(p1.json.faces.inOriginal >= 1); assert.equal(p1.json.faces.restored, p1.json.faces.inOriginal);
  assert.equal(p1.images.length, 2, 'preview + face sheet');
  assert.ok(Math.max(...(({ width, height }) => [width, height])(await sharp(p1.images[0]).metadata())) <= 640);
  const w = p1.json.width;
  const dpi = (px, frame) => Math.round(px / (frame / 300)); // = runPrintChecklist
  assert.deepEqual(p1.json.print.map((x) => [x.page, x.dpiOriginal, x.dpiNew]), [[1, dpi(1200, 900), dpi(w, 900)], [2, dpi(1200, 3600), dpi(w, 3600)]]);
  assert.match(p1.json.printWarning, /page 2/); assert.doesNotMatch(p1.json.printWarning, /page 1 /);
  assert.equal(await stateOf(p1.json.file), 'candidate'); assert.equal(await stateOf('ai-generated/pair__ai01.png'), 'candidate');
  assert.deepEqual(await shown('pair.jpg'), [null, null]); assert.deepEqual(saved('pair.jpg'), [null, null]);
  assert.deepEqual(read().pages.map((p) => p.images.length), before.pages.map((p) => p.images.length));
  ok('enhance_photo: faces restored, DPI per placement, candidate NOT shown (file and fresh load)');

  const a1 = await call('enhance_decide', { filename: 'pair.jpg', version: 'edit01', decision: 'accept' });
  assert.equal(a1.error, null, a1.error);
  assert.deepEqual(await shown('pair.jpg'), [p1.json.file, p1.json.file]); assert.deepEqual(saved('pair.jpg'), [p1.json.file, p1.json.file]);
  assert.ok(!read().pages.some((p) => p.images.some((i) => i.versionPinned)), 'accept does not pin');
  ok('accept → shown on every page, saved, not pinned');

  // ── a second album on the same photo folder; rename ──
  const second = path.join(home, 'second.pebble');
  { const p = read(); p.meta.name = 'Second'; for (const im of p.pages.flatMap((x) => x.images)) delete im.version; fs.writeFileSync(second, JSON.stringify(p)); }
  const inSecond = async () => (await call('get_page', { project: second, page: 0 })).json.images.find((i) => i.filename === 'pair.jpg').version || null;
  assert.equal(await inSecond(), null, 'accepted in one album only');
  await call('enhance_decide', { project: second, filename: 'pair.jpg', version: 'edit01', decision: 'reject' });
  assert.deepEqual(await shown('pair.jpg'), [p1.json.file, p1.json.file]);
  await call('enhance_decide', { project: second, filename: 'pair.jpg', version: 'edit01', decision: 'accept' });
  assert.equal(await inSecond(), p1.json.file);
  assert.equal((await call('update_album', { project: second, name: 'Renamed' })).error, null);
  assert.equal(await inSecond(), p1.json.file, 'still accepted after the rename');
  ok('two albums on one folder decide separately; a renamed album keeps its decisions');

  // ── the generated picture itself (no face restore) wins once accepted, though an edit exists ──
  const p2 = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'Evening light.', restoreFaces: false });
  assert.equal(p2.json.version, 'ai02'); assert.equal(p2.json.faces.restored, 0); assert.match(p2.json.faces.note, /NOT restored/);
  assert.deepEqual(await shown('pair.jpg'), [p1.json.file, p1.json.file]);
  await call('enhance_decide', { filename: 'pair.jpg', version: 'AI 02', decision: 'accept' });
  assert.deepEqual(await shown('pair.jpg'), [p2.json.file, p2.json.file]);
  await call('enhance_decide', { filename: 'pair.jpg', version: 'ai02', decision: 'reject' });
  assert.deepEqual(await shown('pair.jpg'), [p1.json.file, p1.json.file]); assert.equal(await stateOf(p2.json.file), 'rejected');
  ok('restoreFaces:false; the accepted version wins over an older edit; reject falls back to the one accepted before');

  // ── original ──
  await call('enhance_decide', { filename: 'pair.jpg', decision: 'original' });
  assert.deepEqual(await shown('pair.jpg'), [null, null]);
  assert.ok(fs.existsSync(path.join(photos, p1.json.file)), 'files are kept');
  ok('original → the photo is back, files kept');

  // ── the user's own pick is respected ──
  const pin = (list) => { const p = read(); const im = p.pages.flatMap((x) => x.images).filter((i) => i.filename === 'pair.jpg'); list.forEach((v, i) => { if (v === undefined) delete im[i].versionPinned; else { im[i].versionPinned = true; if (v) im[i].version = v; else delete im[i].version; } }); fs.writeFileSync(album, JSON.stringify(p)); };
  pin([p2.json.file, p2.json.file]);
  const refuse = await call('enhance_decide', { filename: 'pair.jpg', version: 'edit01', decision: 'accept' });
  assert.match(refuse.error, /user chose ai02 by hand on page 1, 2.*force:true/s);
  assert.equal(await stateOf(p1.json.file), 'rejected', 'nothing changed');
  pin([p2.json.file, undefined]);
  const part = await call('enhance_decide', { filename: 'pair.jpg', version: 'edit01', decision: 'accept' });
  assert.match(part.json.kept, /page 1/); assert.deepEqual(await shown('pair.jpg'), [p2.json.file, p1.json.file]);
  assert.match((await call('enhance_decide', { filename: 'pair.jpg', decision: 'reject', version: 'ai02' })).error, /force:true/);
  await call('enhance_decide', { filename: 'pair.jpg', version: 'edit01', decision: 'accept', force: true });
  assert.deepEqual(await shown('pair.jpg'), [p1.json.file, p1.json.file]);
  ok('pinned by the user: refused / kept and reported; force replaces it');

  // ── enhance_view / compare with a version id; the old queue tools ──
  const view = await call('enhance_view', { filename: 'pair.jpg', version: 'edit01' });
  assert.equal(view.images.length, 1); assert.match(view.json.which, /edit01 \(accepted\)/);
  const cmp = await call('enhance_compare_faces', { filename: 'pair.jpg', variant: 'edit01' });
  assert.equal(cmp.images.length, 1); assert.equal(cmp.json.version, 'edit01');
  const g = await call('enhance_generate', { filename: 'pair.jpg', prompt: 'Queue loop.' });
  assert.equal(g.error, null, g.error);
  assert.deepEqual(await shown('pair.jpg'), [p1.json.file, p1.json.file], 'a newer raw studio picture does not replace an accepted version');
  const comp = await call('enhance_composite', { filename: 'pair.jpg' });
  assert.equal(comp.error, null, `enhance_composite: ${comp.error}`); assert.equal(comp.json.ok, true); assert.equal(comp.json.shownInPlacements, 2);
  assert.deepEqual(await shown('pair.jpg'), [comp.json.path, comp.json.path]);
  ok('enhance_view / compare by version id; enhance_generate unchanged; enhance_composite no longer throws');

  // ── no face ──
  const sky = await call('enhance_photo', { filename: 'sky.jpg', prompt: 'Add clouds.' });
  assert.equal(sky.error, null, sky.error);
  assert.equal(sky.json.version, 'ai01'); assert.equal(sky.json.faces.inOriginal, 0); assert.match(sky.json.faces.note, /No face/); assert.equal(sky.images.length, 1);
  assert.match((await call('enhance_photo', { filename: 'ai-generated/sky__ai01.png', prompt: 'x' })).error, /is an AI version/);
  ok('photo without faces: no restore, and it says so');

  // ── the group ──
  const t = Date.now();
  const gr = await call('enhance_photo', { filename: 'group.jpg', prompt: 'Warm evening light.' });
  assert.equal(gr.error, null, gr.error);
  assert.equal(gr.json.faces.inOriginal, all.faces.length); assert.equal(gr.json.faces.restored, all.faces.length); assert.equal(gr.json.faces.unmatched, 0);
  assert.equal(gr.json.pose.length, all.faces.length);
  fs.writeFileSync(path.join(work, 'group-preview.jpg'), gr.images[0]); fs.writeFileSync(path.join(work, 'group-faces.jpg'), gr.images[1]);
  // Really put back: around every face the final differs from the (re-tinted) generated picture, elsewhere it does not.
  const px = async (f, b) => sharp(path.join(photos, f)).extract(b).removeAlpha().raw().toBuffer();
  const k = gr.json.width / all.width;
  const diff = async (b) => { const [x, y] = [await px(gr.json.file, b), await px('ai-generated/group__ai01.png', b)]; let s = 0; for (let i = 0; i < x.length; i += 1) s += Math.abs(x[i] - y[i]); return s / x.length; };
  const inFace = [];
  for (const f of all.faces) inFace.push(await diff({ left: Math.round((f.box.x + f.box.width * 0.3) * k), top: Math.round((f.box.y + f.box.height * 0.4) * k), width: Math.max(4, Math.round(f.box.width * 0.4 * k)), height: Math.max(4, Math.round(f.box.height * 0.3 * k)) }));
  const outside = await diff({ left: 0, top: 0, width: 60, height: 60 });
  assert.ok(Math.min(...inFace) > outside * 2, `faces ${inFace.map((x) => x.toFixed(1))} vs outside ${outside.toFixed(1)}`);
  ok(`group: ${gr.json.faces.restored} of ${all.faces.length} faces put back (${Math.round((Date.now() - t) / 1000)} s)`);

  // ── refine: without a chat → that version's picture is the input of a new one; with one → the same chat ──
  const r0 = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'Less blue.', refine: 'edit01' });
  assert.match(r0.json.refined, /edit01 \(its picture was sent as the input of a new one\)/);
  assert.match((await readSidecar(path.join(photos, 'ai-edited'))).files[path.basename(r0.json.file)].prompt, /soft church background\.\n\nCorrection: Less blue\./);
  provider(mcpProvider);
  const m0 = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'Softer.', refine: r0.json.version });
  assert.equal(m0.error, null, m0.error);
  const c0 = connectorCalls()[0]; assert.equal(c0.image, true); assert.equal(c0.chatId, null); assert.ok(c0.prompt.startsWith('Softer.') && !/church|Less blue/.test(c0.prompt), 'only the correction');
  {
    const small = (x) => sharp(x).rotate().resize(64, 64, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const sentPic = await small(Buffer.from(fs.readFileSync(path.join(work, fs.readdirSync(work).find((n) => n.startsWith('chat-'))), 'utf-8'), 'base64'));
    const far = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
    const toVersion = far(sentPic, await small(path.join(photos, r0.json.file))); const toOriginal = far(sentPic, await small(path.join(photos, 'pair.jpg')));
    assert.ok(toVersion < 2 && toOriginal > toVersion * 3, `sent the version, not the original (${toVersion.toFixed(1)} vs ${toOriginal.toFixed(1)})`);
  }
  fs.rmSync(callsLog);
  const m1 = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'A garden.' });
  assert.equal(m1.error, null, m1.error);
  const m2 = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'Fewer flowers.', refine: m1.json.version });
  assert.equal(m2.error, null, m2.error); assert.match(m2.json.refined, /same image chat/);
  const m3 = await call('enhance_photo', { filename: 'pair.jpg', prompt: 'More light.', refine: m1.json.version });
  assert.equal(m3.error, null, m3.error);
  const c = connectorCalls();
  assert.deepEqual(c.map((x) => x.image), [true, false, true], 'the last picture of the chat is refined without sending it; an older one is sent along');
  assert.equal(c[0].chatId, null); assert.ok(c[1].chatId); assert.equal(c[2].chatId, c[1].chatId);
  assert.ok(c[1].prompt.startsWith('Fewer flowers.'));
  assert.match((await call('enhance_photo', { filename: 'pair.jpg', prompt: 'x', refine: 'edit77' })).error, /has no AI version "edit77"/);
  ok('refine continues the version\'s image chat, else sends that version\'s picture with the correction');
  server.close(); server = null;

  // ── the agent: cap, off, undo, stop ──
  const settings = (max) => normaliseSettings({ transport: 'mcp', mcp: { server: 'x', chatTool: 'F__chat' }, maxEnhancePerRun: max });
  const agent = (replies, max, onEvent = () => {}, supportsImages = true) => {
    const sent = [];
    return startRun({
      home, projectPath: album, text: 'go', settings: settings(max), pebbleServer: launch, emit: onEvent,
      transport: { supportsImages, async send(req) { sent.push(req); const r = replies[sent.length - 1]; return { text: JSON.stringify(typeof r === 'function' ? r(req) : r), chatId: `c${max}`, chatUrl: '' }; }, abort() {}, close() {} },
    }).then((r) => ({ ...r, sent }));
  };
  const photo = (prompt = 'Nice light.', filename = 'sky.jpg') => ({ id: `p${Math.random()}`, tool: 'enhance_photo', args: { filename, prompt } });
  makeAlbum(album); provider({ provider: 'mock' });
  const details = [];
  const r1 = await agent([
    { calls: [{ id: 'e0', tool: 'enhance_photo', args: { filename: 'nope.jpg', prompt: 'x' } }, { ...photo(), id: 'e1' }, { id: 'e2', tool: 'enhance_generate', args: {} }] },
    (req) => {
      assert.match(req.text, /\[e0\] enhance_photo → error\nError: "nope\.jpg"/); assert.match(req.text, /\[e1\] enhance_photo → ok/); assert.match(req.text, /\[e2\] enhance_generate → error/);
      assert.ok(req.images.length >= 1, 'the preview goes to the model');
      const v = /"version": "(ai\d+)"/.exec(req.text)[1];
      return { calls: [{ id: 'd1', tool: 'enhance_decide', args: { filename: 'sky.jpg', version: v, decision: 'accept' } }, { ...photo(), id: 'e3' }] };
    },
    (req) => { assert.match(req.text, /\[e3\] enhance_photo → error\nError: the limit of 1 AI picture per request/); return { done: true, summary: 'ok' }; },
  ], 1, (e) => { if (e.type === 'state' && e.detail) details.push(e.detail); });
  assert.equal(await r1.done, 'done');
  assert.match(r1.sent[0].text, /\nenhance_photo\(/); assert.match(r1.sent[0].text, /at most 1 per request/); assert.doesNotMatch(r1.sent[0].text, /\nenhance_(generate|composite|set_queue)\(/);
  assert.ok(details.some((d) => /^enhance_photo — /.test(d)), 'progress in the panel');
  const accepted = saved('sky.jpg')[0];
  assert.match(accepted, /^ai-generated\/sky__ai\d+\.png$/);
  ok('agent: allowed tools, progress, the cap (a wrong file name does not count)');

  const u = await undoLastRun(home, album);
  assert.equal(u.ok, true, u.message);
  assert.deepEqual(saved('sky.jpg'), [null]); assert.deepEqual(await shown('sky.jpg'), [null], 'still hidden after a fresh load');
  assert.equal(await stateOf(accepted), 'candidate'); assert.ok(fs.existsSync(path.join(photos, accepted)));
  // 'original' in a run, on a photo that showed a version before it → undo shows that version again.
  await call('enhance_decide', { filename: 'sky.jpg', version: path.basename(accepted), decision: 'accept' });
  // (and a file without any sidecar entry, as old builds left them)
  fs.copyFileSync(path.join(photos, accepted), path.join(photos, 'ai-generated', 'group__ai09.png'));
  assert.deepEqual(await shown('group.jpg'), ['ai-generated/group__ai09.png']);
  server.close(); server = null;
  const r2 = await agent([{ calls: [{ id: 'o', tool: 'enhance_decide', args: { filename: 'sky.jpg', decision: 'original' } }, { id: 'o2', tool: 'enhance_decide', args: { filename: 'group.jpg', decision: 'original' } }] }, { done: true, summary: 'ok' }], 1);
  assert.equal(await r2.done, 'done');
  assert.deepEqual(saved('sky.jpg'), [null]); assert.deepEqual(saved('group.jpg'), [null]);
  assert.equal((await undoLastRun(home, album)).ok, true);
  assert.deepEqual(await shown('sky.jpg'), [accepted]); assert.deepEqual(await shown('group.jpg'), ['ai-generated/group__ai09.png']);
  server.close(); server = null;
  ok('undo puts the decisions back (accept → hidden again, original → shown again), files kept');

  // ── accept only what the model has seen ──
  const decide = (version, id = 'd') => ({ id, tool: 'enhance_decide', args: { filename: 'sky.jpg', version, decision: 'accept' } });
  const next = `ai${String(1 + Math.max(...fs.readdirSync(path.join(photos, 'ai-generated')).map((f) => Number(/^sky__ai(\d+)/.exec(f)?.[1] || 0)))).padStart(2, '0')}`;
  const was = saved('sky.jpg')[0];
  const rs = await agent([
    { calls: [{ ...photo(), id: 'm' }, decide(next, 'd1')] }, // made and accepted in one reply
    (req) => { assert.match(req.text, /\[d1\] enhance_decide → error\nError: Look at the preview first; decide in your next reply/); assert.equal(saved('sky.jpg')[0], was); return { calls: [decide(next, 'd2')] }; },
    (req) => { assert.match(req.text, /\[d2\] enhance_decide → ok/); return { calls: [decide('ai01', 'd3'), { id: 'v', tool: 'enhance_view', args: { filename: 'sky.jpg', version: 'ai01' } }, { id: 'ps', tool: 'enhance_provider_status', args: {} }] }; },
    (req) => { assert.match(req.text, /\[d3\] enhance_decide → error/); assert.match(req.text, /\[v\] enhance_view → ok/); assert.doesNotMatch(req.text, /keyHint/); return { calls: [decide('ai01', 'd4')] }; },
    (req) => { assert.match(req.text, /\[d4\] enhance_decide → ok/); return { done: true, summary: 'ok' }; },
  ], 5);
  assert.equal(await rs.done, 'done');
  assert.equal(saved('sky.jpg')[0], 'ai-generated/sky__ai01.png');
  const blind = await agent([{ calls: [decide(next)] }, (req) => { assert.match(req.text, /you cannot see pictures in this chat/); return { done: true, summary: 'ok' }; }], 5, () => {}, false);
  assert.equal(await blind.done, 'done');
  ok('accept: refused in the same reply and unseen; allowed after the preview (or enhance_view) was answered; never by a text-only model');

  const r3 = await agent([{ calls: [photo()] }, (req) => { assert.match(req.text, /turned off for the album agent/); return { done: true, summary: 'ok' }; }], 0);
  assert.equal(await r3.done, 'done'); assert.doesNotMatch(r3.sent[0].text, /\nenhance_photo\(/);
  provider(null);
  const r4 = await agent([{ calls: [photo()] }, (req) => { assert.match(req.text, /No image provider is set up/); return { done: true, summary: 'ok' }; }], 5);
  assert.equal(await r4.done, 'done'); assert.doesNotMatch(r4.sent[0].text, /\nenhance_photo\(/);
  ok('0 or no provider: not in the catalogue, and the error says why');

  provider(mcpProvider); fs.rmSync(pidFile, { force: true });
  const beforeStop = fs.readFileSync(album, 'utf-8'); const filesBefore = fs.readdirSync(path.join(photos, 'ai-generated')).length;
  const r5 = await agent([{ calls: [photo('HANG')] }], 4);
  for (let i = 0; i < 600 && !(fs.existsSync(callsLog) && /HANG/.test(fs.readFileSync(callsLog, 'utf-8'))); i += 1) await new Promise((r) => { setTimeout(r, 100); });
  const pid = Number(fs.readFileSync(pidFile, 'utf-8'));
  process.kill(pid, 0); // alive
  const s0 = Date.now(); stopRun(album);
  assert.equal(await r5.done, 'stopped');
  const took = Date.now() - s0;
  let dead = false;
  for (let i = 0; i < 50 && !dead; i += 1) { try { process.kill(pid, 0); } catch { dead = true; } if (!dead) await new Promise((r) => { setTimeout(r, 100); }); }
  const gone = Date.now() - s0;
  assert.ok(dead, 'the connector process is still running'); assert.ok(took < 4500, `Stop took ${took} ms`);
  assert.equal(fs.readFileSync(album, 'utf-8'), beforeStop); assert.equal(fs.readdirSync(path.join(photos, 'ai-generated')).length, filesBefore);
  ok(`Stop during a generation: run over in ${took} ms, connector gone after ${gone} ms (it ignores SIGTERM), album untouched`);

  console.log(`\nenhance_photo tests passed${process.env.KEEP ? ` — kept ${work}` : ''}`);
} finally {
  server?.close();
  if (!process.env.KEEP) fs.rmSync(work, { recursive: true, force: true });
}
