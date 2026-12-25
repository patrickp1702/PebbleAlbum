// node mcp/agent/runner.test.mjs <dir with a .pebble album> [album file name]
// Full Album-agent loop with a FAKE chat model against the REAL mcp/pebble-mcp-server.mjs child.
// The album is copied into a fresh scratch PEBBLE_HOME next to the given dir (never edited in place).
// Checks: first message, project forcing, deny list, describe_tools, a bad reply + correction,
// add_text → update_text → render_page (image attached) → done, project_changed, the file changed,
// history + follow-up message, one-run-per-album, Stop, the round limit and 3 bad replies.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRun, stopRun, readHistory, historyFile, newChat, resetRunningFlags, writeHistory, undoLastRun, getHistory, agentBusy, isAgentRunning, undoFile } from './runner.mjs';
import { normaliseSettings } from './settings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'pebble-mcp-server.mjs');
const srcDir = process.argv[2];
if (!srcDir) { console.error('usage: node mcp/agent/runner.test.mjs <dir with .pebble albums> [album.pebble]'); process.exit(2); }
const albumName = process.argv[3] || fs.readdirSync(srcDir).find((f) => f.endsWith('.pebble'));
const home = path.join(path.resolve(srcDir), '..', `agent-runner-test-${Date.now()}`);
fs.mkdirSync(home, { recursive: true });
const album = path.join(home, albumName);
fs.copyFileSync(path.join(srcDir, albumName), album);
const before = fs.readFileSync(album, 'utf-8');
const sourceFolder = JSON.parse(before).meta.sourceFolder;
// A second album (another .pebble in the dir, or a copy) for the one-run-per-chat-model check.
const album2 = path.join(home, 'second album.pebble');
fs.copyFileSync(path.join(srcDir, albumName), album2);
const pebbleServer = { command: process.execPath, args: [SERVER], env: { PEBBLE_HOME: home } };
const settings = normaliseSettings({ transport: 'mcp', mcp: { server: 'fake', chatTool: 'Fake__chat', imageTool: 'Fake__image' } });

/** A scripted chat model: `script(message, images, i)` → reply text (or a Promise). */
function fakeTransport(script) {
  const t = {
    supportsImages: true, sent: [], aborted: false, closed: false,
    async send(req) {
      t.sent.push(req);
      const text = await script(req.text, req.images || [], t.sent.length - 1, t);
      return { text, chatId: 'chat-1', chatUrl: 'https://example.invalid/chat-1', elapsedMs: 1 };
    },
    abort() { t.aborted = true; t.onAbort?.(); },
    close() { t.closed = true; },
  };
  return t;
}
const collect = () => { const ev = []; return { ev, emit: (e) => ev.push(e) }; };

// ── 1. the full loop ──
let textId = '';
const t1 = fakeTransport((msg, images, i) => {
  switch (i) {
    case 0:
      assert.match(msg, /^You are the Pebble album agent/);
      assert.match(msg, /USER REQUEST:\nPut a title on page 0/);
      assert.match(msg, /The user is looking at: page 1 \(index 0\)/);
      assert.ok(!msg.includes(album), 'the absolute album path is not sent');
      assert.ok(!/list_projects\(|enhance_generate\(/.test(msg), 'denied tools are not listed');
      return 'JSON\n{"calls":[{"id":"c1","tool":"get_project","args":{"project":"/etc/elsewhere.pebble"}},{"id":"c2","tool":"list_projects","args":{}},{"id":"c3","tool":"describe_tools","args":{"names":["add_text","nope"]}}],"note":"Looking at the album"}';
    case 1:
      assert.match(msg, /^TOOL RESULTS \(round 1\)/);
      assert.match(msg, /\[c1\] get_project → ok/);
      assert.ok(msg.includes(`"name": "${JSON.parse(before).meta.name}"`), 'get_project ran on the open album despite the bogus project arg');
      assert.match(msg, /\[c2\] list_projects → error\nError: list_projects is not available/);
      assert.ok(!msg.includes(sourceFolder) && msg.includes('<photo folder>'), 'the photo folder path is hidden');
      assert.ok(!msg.includes(home), 'the Pebble folder path is hidden');
      assert.match(msg, /\[c3\] describe_tools → ok/);
      assert.match(msg, /"description": "Add a text block\. type:/);
      assert.match(msg, /Unknown tool/);
      return 'Sorry, here you go: nothing useful';
    case 2:
      assert.match(msg, /^PEBBLE could not use your last reply/);
      return '```json\n{"calls":[{"id":"a1","tool":"add_text","args":{"page":0,"content":"Draft title","fontSize":120}}]}\n```';
    case 3: {
      const m = /id ([\w-]+)\)/.exec(msg);
      assert.ok(m, `add_text id in: ${msg.slice(0, 300)}`);
      textId = m[1];
      return JSON.stringify({ calls: [{ id: 'u1', tool: 'update_text', args: { page: 0, textId, content: 'QA Agent Test' } }, { id: 'r1', tool: 'render_page', args: { page: 0, maxWidth: 480 } }], note: 'Setting the title' });
    }
    case 4:
      assert.match(msg, /\[u1\] update_text → ok/);
      assert.match(msg, /\[r1\] render_page → ok[\s\S]*image #1 attached/);
      assert.equal(images.length, 1);
      assert.ok(images[0].data.length > 1000 && images[0].data.length < 650 * 1024);
      return '{"done":true,"summary":"Added the title QA Agent Test on page 0."}';
    default: throw new Error(`unexpected round ${i}`);
  }
});
const c1 = collect();
const r1 = await startRun({ home, projectPath: album, text: 'Put a title on page 0', ctx: { activePage: 0 }, settings, emit: c1.emit, pebbleServer, transport: t1 });
await assert.rejects(startRun({ home, projectPath: album, text: 'again', settings, pebbleServer, transport: fakeTransport(() => '') }), /already working/);
const out1 = await r1.done;
assert.equal(out1, 'done');
assert.ok(t1.closed, 'transport closed');
const changed = c1.ev.filter((e) => e.type === 'project_changed');
assert.deepEqual(changed.map((e) => e.tools), [['add_text'], ['update_text']]);
assert.deepEqual(c1.ev.at(-1), { type: 'finished', outcome: 'done', projectPath: album, runId: r1.runId });
const after = JSON.parse(fs.readFileSync(album, 'utf-8'));
assert.notEqual(JSON.stringify(after), before);
assert.ok(after.pages[0].textBlocks.some((tb) => tb.id === textId && tb.content === 'QA Agent Test'), 'title is in the file');
const kinds = c1.ev.filter((e) => e.type === 'entry').map((e) => e.entry.kind);
assert.deepEqual(kinds, ['user', 'note', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'note', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'done']);
const renderEntry = c1.ev.find((e) => e.type === 'entry' && e.entry.kind === 'tool_result' && e.entry.tool === 'render_page').entry;
assert.match(renderEntry.images[0], /^data:image\/jpeg;base64,/);
const h1 = await readHistory(home, album);
assert.equal(h1.running, false);
assert.equal(h1.chatId, 'chat-1');
assert.equal(h1.transportKey, 'mcp:fake:Fake__chat');
assert.equal(h1.entries.length, kinds.length);
assert.equal(h1.undoAvailable, true);
assert.ok(h1.lastRunAt);
assert.equal(fs.readFileSync(undoFile(home, album), 'utf-8'), before);
console.log(`ok - full loop: ${t1.sent.length} model replies, ${changed.length} project_changed, title written (${historyFile(home, album)})`);

// ── 1b. undo the last run ──
const u = await undoLastRun(home, album);
assert.equal(u.ok, true);
assert.equal(fs.readFileSync(album, 'utf-8'), before);
assert.equal(fs.readFileSync(`${album}.bak`, 'utf-8'), before);
assert.equal(u.history.undoAvailable, false);
assert.match(u.history.entries.at(-1).text, /Restored the album to before the last AI run/);
assert.equal((await undoLastRun(home, album)).ok, false);
console.log('ok - undo restores the album (+ .bak) and clears undoAvailable');

// ── 2. follow-up in the same chat + an ask, then the answer ──
const t2 = fakeTransport((msg, _im, i) => {
  if (i === 0) { assert.match(msg, /^\(Pebble album agent — album "/); assert.match(msg, /USER REQUEST:\nMake it red/); return '{"ask":"Which red?"}'; }
  throw new Error('unexpected');
});
assert.equal(await (await startRun({ home, projectPath: album, text: 'Make it red', settings, pebbleServer, transport: t2 })).done, 'ask');
assert.equal(t2.sent[0].chatId, 'chat-1');
const t3 = fakeTransport((msg) => { assert.match(msg, /ANSWER FROM THE USER:\nCrimson/); return '{"done":true,"summary":"ok"}'; });
assert.equal(await (await startRun({ home, projectPath: album, text: 'Crimson', settings, pebbleServer, transport: t3 })).done, 'done');
console.log('ok - follow-up prefix, ask → answer label, chat id reused');

// ── 3. Stop while the model call is in flight ──
const t4 = fakeTransport((_m, _i, _n, t) => new Promise((_, reject) => {
  t.onAbort = () => reject(Object.assign(new Error('closed'), { stopped: true }));
  setTimeout(() => stopRun(album), 200); // the user presses Stop while the model is "thinking"
}));
const c4 = collect();
const r4 = await startRun({ home, projectPath: album, text: 'slow', settings, emit: c4.emit, pebbleServer, transport: t4 });
assert.equal(await r4.done, 'stopped');
assert.ok(t4.aborted);
assert.ok(c4.ev.some((e) => e.type === 'state' && e.state === 'stopping'));
assert.ok(c4.ev.some((e) => e.type === 'entry' && e.entry.kind === 'info' && /Stopped by you/.test(e.entry.text)));
{
  const after = fakeTransport(() => '{"done":true,"summary":"after stop"}');
  assert.equal(await (await startRun({ home, projectPath: album, text: 'go on', settings, pebbleServer, transport: after })).done, 'done');
  assert.equal(after.sent[0].lastReply, null, 'the stopped message may still be answered in the chat');
}
console.log('ok - Stop aborts the model call → stopped');

// ── 4. round limit + three bad replies ──
const lim = normaliseSettings({ ...settings, maxRounds: 2 });
const t5 = fakeTransport(() => '{"calls":[{"id":"g","tool":"get_page","args":{"page":0}}]}');
assert.equal(await (await startRun({ home, projectPath: album, text: 'loop', settings: lim, pebbleServer, transport: t5 })).done, 'limit');
assert.equal(t5.sent.length, 2);
const t6 = fakeTransport(() => 'I refuse to speak JSON');
const c6 = collect();
assert.equal(await (await startRun({ home, projectPath: album, text: 'bad', settings, emit: c6.emit, pebbleServer, transport: t6 })).done, 'error');
assert.equal(t6.sent.length, 3);
assert.ok(c6.ev.some((e) => e.type === 'entry' && e.entry.kind === 'error' && /3 times in a row/.test(e.entry.text)));
const t6b = fakeTransport((msg) => { assert.match(msg, /Your previous turn was interrupted: it ended with an error\./); return '{"done":true,"summary":"ok"}'; });
assert.equal(await (await startRun({ home, projectPath: album, text: 'retry', settings, pebbleServer, transport: t6b })).done, 'done');
console.log('ok - round limit → limit; 3 bad replies → error; next message says the turn was interrupted');

// ── 4a. Gemini's JSON tree viewer (real text): specific correction; the raw reply is kept + shown ──
{
  const TREE = 'JSON\n{\ncalls:\n[\n0:\n{\nid:\n"c1"\ntool:\n"read_skill"\nargs:\n{ … }\n1 key\n1:\n{\nid:\n"c2"\ntool:\n"get_project"\nargs:\n{}\nnote:\n"Reading the design guide and checking the album structure."';
  const t7 = fakeTransport(() => TREE);
  const c7 = collect();
  assert.equal(await (await startRun({ home, projectPath: album, text: 'frames', settings, emit: c7.emit, pebbleServer, transport: t7 })).done, 'error');
  assert.equal(t7.sent.length, 3);
  assert.match(t7.sent[1].text, /collapsed JSON tree.*```text code block instead/s);
  const err = c7.ev.find((e) => e.type === 'entry' && e.entry.kind === 'error')?.entry;
  assert.ok(err && /3 times in a row \(it reached Pebble as a collapsed JSON tree/.test(err.text));
  assert.equal(err.raw, TREE, 'the error line carries what Pebble actually got');
  const h7 = await readHistory(home, album);
  assert.equal(h7.badReplies.length, 3);
  assert.equal(h7.badReplies[2].text, TREE);
  assert.equal(h7.entries.at(-1).raw, TREE);
  // A flat tree (done) is read back instead of failing.
  const t8 = fakeTransport(() => 'JSON\n{\ndone:\ntrue\nsummary:\n"ok"');
  assert.equal(await (await startRun({ home, projectPath: album, text: 'finish', settings, pebbleServer, transport: t8 })).done, 'done');
  console.log('ok - tree reply → specific correction ×2 → error with the raw reply kept (panel + badReplies); a flat tree is read');
}

// ── 4b. one run per chat model across albums; live running flag; Stop kills a slow tool call ──
const SLOW_SERVER = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'slow' } } });
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'slow_write', description: 'Never answers.', inputSchema: { type: 'object', properties: { project: { type: 'string' } } } }] } });
  /* tools/call: never answers */ });`;
const slowServer = { command: process.execPath, args: ['-e', SLOW_SERVER], env: {} };
let stopAt = 0;
const t9 = fakeTransport((_m, _i, n) => {
  if (n === 0) {
    setTimeout(async () => {
      assert.equal((await getHistory(home, album)).running, true);
      assert.ok(isAgentRunning(album));
      assert.deepEqual(agentBusy(), { running: true, projectPath: album, transportKey: 'mcp:fake:Fake__chat' });
      await assert.rejects(startRun({ home, projectPath: album2, text: 'x', settings, pebbleServer, transport: fakeTransport(() => '') }), /already working on .+ — wait or stop it/);
      stopAt = Date.now(); stopRun(album);
    }, 500);
    return '{"calls":[{"id":"s1","tool":"slow_write","args":{}},{"id":"s2","tool":"slow_write","args":{}}]}';
  }
  throw new Error('no second reply expected');
});
const c9 = collect();
const r9 = await startRun({ home, projectPath: album, text: 'slow tool', settings, emit: c9.emit, pebbleServer: slowServer, transport: t9 });
assert.equal(await r9.done, 'stopped');
const took = Date.now() - stopAt;
assert.ok(took < 5000, `Stop took ${took} ms`);
const res9 = c9.ev.filter((e) => e.type === 'entry' && e.entry.kind === 'tool_result');
assert.equal(res9.length, 1);
assert.match(res9[0].entry.text, /cancelled by Stop/);
assert.equal((await getHistory(home, album)).running, false);
assert.ok(!isAgentRunning(album));
assert.deepEqual(agentBusy(), { running: false });
const r10 = await startRun({ home, projectPath: album2, text: 'now free', settings, pebbleServer, transport: fakeTransport(() => '{"done":true,"summary":"ok"}') });
assert.equal(await r10.done, 'done');
console.log(`ok - one run per chat model across albums, live running flag, Stop killed a hung tool call in ${took} ms`);

// ── 4c. undo is told to the model once; a chat of an older protocol is not continued ──
{
  const edit = fakeTransport((_m, _i, n) => (n ? '{"done":true,"summary":"ok"}' : '{"calls":[{"id":"a","tool":"add_text","args":{"page":0,"content":"Undo me"}}]}'));
  assert.equal(await (await startRun({ home, projectPath: album, text: 'add', settings, pebbleServer, transport: edit })).done, 'done');
  assert.equal((await undoLastRun(home, album)).ok, true);
  const told = fakeTransport((msg) => { assert.match(msg, /^\(Pebble album agent/); assert.match(msg, /The user undid your last run: the album is back to how it was before it\. Re-read it before you continue\./); return '{"done":true,"summary":"ok"}'; });
  assert.equal(await (await startRun({ home, projectPath: album, text: 'next', settings, pebbleServer, transport: told })).done, 'done');
  const once = fakeTransport((msg) => { assert.doesNotMatch(msg, /undid your last run/); return '{"done":true,"summary":"ok"}'; });
  assert.equal(await (await startRun({ home, projectPath: album, text: 'next', settings, pebbleServer, transport: once })).done, 'done');
  assert.equal(once.sent[0].lastReply, '{"done":true,"summary":"ok"}');
  const old = await readHistory(home, album); delete old.protocol; await writeHistory(home, old); // as an older Pebble left it
  const fresh = fakeTransport((msg) => { assert.match(msg, /^You are the Pebble album agent/); return '{"done":true,"summary":"ok"}'; });
  assert.equal(await (await startRun({ home, projectPath: album, text: 'hi', settings, pebbleServer, transport: fresh })).done, 'done');
  assert.equal(fresh.sent[0].chatId, '');
  const infos = (await readHistory(home, album)).entries.filter((e) => e.kind === 'info').map((e) => e.text);
  assert.equal(infos.at(-1), 'New chat started (the agent has new tools or reply rules).');
  const same = fakeTransport((msg) => { assert.match(msg, /^\(Pebble album agent/); return '{"done":true,"summary":"ok"}'; });
  assert.equal(await (await startRun({ home, projectPath: album, text: 'hi', settings, pebbleServer, transport: same })).done, 'done');
  console.log('ok - undo is told once; an older protocol version starts a new chat, the same one continues');
}

// ── 5. new chat, crash recovery, a different chat model ──
const h5 = await newChat(home, album);
assert.equal(h5.chatId, '');
const t7 = fakeTransport((msg) => { assert.match(msg, /^You are the Pebble album agent/); return '{"done":true,"summary":"x"}'; });
assert.equal(await (await startRun({ home, projectPath: album, text: 'fresh', settings, pebbleServer, transport: t7 })).done, 'done');
const h6 = await readHistory(home, album);
h6.running = true; await writeHistory(home, h6);
assert.equal(await resetRunningFlags(home), 1);
assert.equal((await readHistory(home, album)).running, false);
const other = normaliseSettings({ transport: 'mcp', mcp: { server: 'fake2', chatTool: 'Other__chat', imageTool: '' } });
const t8 = fakeTransport((msg) => { assert.match(msg, /^You are the Pebble album agent/); return '{"done":true,"summary":"x"}'; });
assert.equal(await (await startRun({ home, projectPath: album, text: 'other model', settings: other, pebbleServer, transport: t8 })).done, 'done');
assert.ok((await readHistory(home, album)).entries.some((e) => /chat model changed/.test(e.text)));
console.log('ok - new chat, running flag reset, model change starts a new chat');

fs.rmSync(home, { recursive: true, force: true });
console.log('\nrunner tests passed');
