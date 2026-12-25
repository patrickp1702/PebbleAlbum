// node mcp/agent/protocol.test.mjs — Album agent protocol: reply extraction, catalogue, describe_tools,
// results-message budgeting, project-arg forcing, deny list, settings normalisation. No network, no child process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractReplyObject, parseAgentReply, summariseArgs, PAGE_RULE, jsonCandidates, compactCatalogue, toolSignature, firstSentence, typeOf,
  describeTools, buildResultsMessage, buildFirstMessage, buildFollowUpMessage, forceProjectArg, isDeniedTool, isReadOnlyTool, LIMITS, PROTOCOL_VERSION,
  looksLikeJsonTree, fromFlatTree, TREE_PROBLEM, replyExcerpt, replySuffix, buildCorrectionMessage, REPLY_FENCE,
} from './protocol.mjs';
import { normaliseSettings, toView, saveAgentSettings, getAgentSettings, agentPresets, keyHint, transportKey, settingsForTest } from './settings.mjs';

let n = 0;
const t = (name, fn) => { fn(); n += 1; console.log(`ok - ${name}`); };
const at = async (name, fn) => { await fn(); n += 1; console.log(`ok - ${name}`); };

// ── JSON reply extraction ──
t('TabBridge form: "JSON\\n{…}" (fence label leaked, no backticks)', () => {
  const r = parseAgentReply('JSON\n{"calls":[{"id":"c1","tool":"get_project","args":{}}],"note":"Looking"}');
  assert.equal(r.ok, true);
  assert.deepEqual(r.reply, { calls: [{ id: 'c1', tool: 'get_project', args: {} }], note: 'Looking' });
});
t('```json fence', () => {
  const r = parseAgentReply('Sure!\n```json\n{"done":true,"summary":"All set"}\n```\nBye');
  assert.deepEqual(r.reply, { done: true, summary: 'All set' });
});
t('braces and quotes inside strings', () => {
  const s = '{"calls":[{"id":"a","tool":"update_text","args":{"content":"a } tricky { \\"quoted\\" text"}}]}';
  assert.equal(jsonCandidates(`x ${s} y`).length, 1);
  const r = parseAgentReply(s);
  assert.equal(r.reply.calls[0].args.content, 'a } tricky { "quoted" text');
});
t('several objects → the LAST one with calls/done/ask wins', () => {
  const txt = 'Example: {"foo":1}. First {"ask":"which page?"} then the real one {"done":true,"summary":"final"} and {"bar":2}';
  assert.deepEqual(extractReplyObject(txt), { done: true, summary: 'final' });
});
t('stray unclosed brace in prose does not hide the object', () => {
  assert.deepEqual(extractReplyObject('I think { this is prose\n{"ask":"ok?"}'), { ask: 'ok?' });
});
t('a fenced EXAMPLE first, the real reply after → the real reply wins', () => {
  const txt = 'For example:\n```json\n{"calls":[{"id":"x","tool":"delete_page","args":{"page":0}}]}\n```\nMy actual reply:\n```json\n{"done":true,"summary":"real"}\n```';
  assert.deepEqual(extractReplyObject(txt), { done: true, summary: 'real' });
  const txt2 = 'JSON\n{"ask":"example?"}\nJSON\n{"calls":[{"id":"c1","tool":"get_page","args":{"page":1}}]}';
  assert.equal(parseAgentReply(txt2).reply.calls[0].tool, 'get_page');
});
t('smart quotes fallback', () => {
  assert.deepEqual(extractReplyObject('{“done”:true,“summary”:“ok”}'), { done: true, summary: 'ok' });
});
// ── Gemini's JSON tree viewer (Dec 2026) — REAL strings TabBridge returned ──
// The Shawn album's failing run (history `lastReply`, 2026-12-25): a ```json reply read from the page.
const TREE_SHAWN = 'JSON\n{\ncalls:\n[\n0:\n{\nid:\n"c1"\ntool:\n"read_skill"\nargs:\n{ … }\n1 key\n1:\n{\nid:\n"c2"\ntool:\n"get_project"\nargs:\n{}\nnote:\n"Reading the design guide and checking the album structure."';
// Reproduced in a fresh chat (Gemini__chat, same prompt shape as the agent's): ```json block …
const TREE_REPRO = 'JSON\n{\ncalls:\n[\n0:\n{\nid:\n"c1"\ntool:\n"read_skill"\nargs:\n{ … }\n1 key\n1:\n{\nid:\n"c2"\ntool:\n"get_project"\nargs:\n{}\n2:\n{\nid:\n"c3"\ntool:\n"render_album"\nargs:\n{ … }\n5 keys\nnote:\n"Reading the guide."';
// … and the same object asked for in a ```text block: intact.
const TEXT_REPRO = 'Plaintext\n{"calls":[{"id":"c1","tool":"read_skill","args":{"name":"frames"}},{"id":"c2","tool":"get_project","args":{}},{"id":"c3","tool":"render_album","args":{"from":0,"to":5,"width":640,"cols":3,"label":true}}],"note":"Reading the guide."}';
t('REAL tree replies (```json → Gemini tree viewer): recognised, specific correction, never half-run', () => {
  for (const txt of [TREE_SHAWN, TREE_REPRO]) {
    assert.equal(extractReplyObject(txt), null);
    assert.equal(looksLikeJsonTree(txt), true);
    assert.equal(fromFlatTree(txt), null, 'nested (calls) trees have lost their args: not guessed');
    const r = parseAgentReply(txt);
    assert.equal(r.ok, false);
    assert.equal(r.tree, true);
    assert.equal(r.problem, TREE_PROBLEM);
  }
  assert.match(buildCorrectionMessage(TREE_PROBLEM, 8), /collapsed JSON tree.*```text code block instead — never ```json\.\nNo tools were run\. Reply with exactly ONE JSON object in a ```text code block/s);
});
t('REAL ```text reply ("Plaintext\\n{…}") parses in full', () => {
  const r = parseAgentReply(TEXT_REPRO, { knownTools: new Set(['read_skill', 'get_project', 'render_album']) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.reply.calls[2], { id: 'c3', tool: 'render_album', args: { from: 0, to: 5, width: 640, cols: 3, label: true } });
  assert.equal(r.reply.note, 'Reading the guide.');
  assert.equal(REPLY_FENCE, '```text');
  // Gemini's answer to the REAL new first message (buildFirstMessage, protocol 3), fresh chat, Dec 25 2026.
  const FIRST = 'Plaintext\n{"calls":[{"id":"c1","tool":"pebble_guide","args":{}},{"id":"c2","tool":"get_project","args":{}},{"id":"c3","tool":"render_album","args":{"label":true}},{"id":"c4","tool":"describe_tools","args":{"names":["set_image_border"]}}],"note":"Inspecting the album, reading the Pebble guide, and checking border tool options."}';
  const f = parseAgentReply(FIRST);
  assert.deepEqual(f.reply.calls.map((c) => c.tool), ['pebble_guide', 'get_project', 'render_album', 'describe_tools']);
  assert.deepEqual(f.reply.calls[3].args, { names: ['set_image_border'] });
  assert.match(replySuffix(4), /in a ```text code block \(the label must be text, NOT json/);
});
t('flat trees (done / ask) are read back; prose and odd shapes are not trees', () => {
  assert.deepEqual(parseAgentReply('JSON\n{\ndone:\ntrue\nsummary:\n"Framed pages 2–5."').reply, { done: true, summary: 'Framed pages 2–5.' });
  assert.deepEqual(parseAgentReply('JSON\n{\nask:\n"Which page?"\n}').reply, { ask: 'Which page?' });
  assert.deepEqual(fromFlatTree('JSON\n{\nsummary:\n"two\nlines"\ndone:\ntrue'), { summary: 'two\nlines', done: true });
  assert.deepEqual(fromFlatTree('JSON\n{\u00a0\nask:\n“ok?”'), { ask: 'ok?' });
  assert.equal(fromFlatTree('JSON\n{\ndone:\ntrue\nextra:\n{ … }\n2 keys'), null);
  // Trailing blank lines / a fold footer are not values (review finding).
  assert.deepEqual(fromFlatTree('JSON\n{\ndone:\ntrue\nsummary:\n"ok"\n\n'), { done: true, summary: 'ok' });
  assert.deepEqual(fromFlatTree('JSON\n{\nask:\n"ok?"\n1 key\n'), { ask: 'ok?' });
  // A smart quote INSIDE a straight-quoted multi-line string does not end it early (review finding).
  assert.deepEqual(fromFlatTree('JSON\n{\ndone:\ntrue\nsummary:\n"Title is “\nnew” now"'), { done: true, summary: 'Title is “\nnew” now' });
  assert.equal(looksLikeJsonTree('I will make these calls:\nget_page'), false);
  assert.equal(looksLikeJsonTree('{\nfoo:\n1'), false);
  assert.match(parseAgentReply('I will make these calls: get_page').problem, /did not contain a JSON object/);
});
t('replyExcerpt: short text whole; long text = start + end with the cut counted', () => {
  assert.equal(replyExcerpt('abc', 10), 'abc');
  const long = `${'a'.repeat(5000)}${'z'.repeat(1000)}`;
  const e = replyExcerpt(long, 4000);
  assert.ok(e.startsWith('a'.repeat(3000)) && e.endsWith('z'.repeat(400)));
  assert.match(e, /…\[2000 more characters\]…/);
});
t('bad replies', () => {
  assert.equal(parseAgentReply('no json here').ok, false);
  assert.equal(parseAgentReply('').ok, false);
  assert.match(parseAgentReply('{"calls":[]}').problem, /empty/);
  const many = { calls: Array.from({ length: 13 }, (_, i) => ({ id: `c${i}`, tool: 'get_page', args: {} })) };
  assert.match(parseAgentReply(JSON.stringify(many), { maxCalls: 12 }).problem, /limit is 12/);
  assert.match(parseAgentReply('{"calls":[{"id":"c1","tool":"nope"}]}', { knownTools: new Set(['get_page']) }).problem, /unknown tool "nope"/);
  assert.match(parseAgentReply('{"calls":[{"id":"c1","tool":"get_page","args":[1]}]}').problem, /args/);
});
t('ids filled in / de-duplicated; calls win over done', () => {
  const r = parseAgentReply('{"calls":[{"tool":"get_page","args":{"page":0}},{"id":"c1","tool":"render_page"},{"id":"c1","tool":"get_page"}],"done":true}');
  assert.deepEqual(r.reply.calls.map((c) => c.id), ['c1', 'c1_2', 'c1_3']);
  assert.deepEqual(r.reply.calls[1].args, {});
});

// ── catalogue + describe_tools ──
const TOOLS = [
  { name: 'pebble_guide', description: 'START HERE. Returns an overview of PebbleAlbum. Always call this first.', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_projects', description: 'List all projects.', inputSchema: { type: 'object', properties: {} } },
  { name: 'find_duplicate_folders', description: 'Scan disks.', inputSchema: { type: 'object', properties: { roots: { type: 'array', items: { type: 'string' } } } } },
  { name: 'enhance_generate', description: 'Gen.', inputSchema: { type: 'object', properties: { project: { type: 'string' } } } },
  {
    name: 'update_page', description: 'Update a page (e.g. background, layout). More text follows here.',
    inputSchema: {
      type: 'object', required: ['project', 'page'],
      properties: {
        project: { type: 'string' }, page: { type: 'integer' },
        backgroundGradient: { type: ['object', 'null'], properties: { angle: { type: 'number', default: 90 }, stops: { type: 'array', items: { type: 'object', properties: { color: { type: 'string' } } } } } },
        align: { type: 'string', enum: ['left', 'center', 'right'] }, locked: { type: 'boolean' },
      },
    },
  },
];
t('firstSentence / typeOf', () => {
  assert.equal(firstSentence('Update a page (e.g. background, layout). More.'), 'Update a page (e.g. background, layout).');
  assert.equal(firstSentence('START HERE. Returns an overview. More.'), 'START HERE. Returns an overview.');
  assert.equal(typeOf({ type: ['number', 'null'] }), 'number|null');
  assert.equal(typeOf({ type: 'array', items: { type: 'object' } }), 'object[]');
  assert.equal(typeOf({ enum: ['a', 'b'] }), '"a"|"b"');
});
t('catalogue: describe_tools first, denied tools hidden, project omitted', () => {
  const c = compactCatalogue(TOOLS);
  const lines = c.split('\n');
  assert.match(lines[0], /^describe_tools\(names:array\) — Full description \+ full argument schema of the named tools\. Use it whenever/);
  assert.ok(!/list_projects|find_duplicate_folders|enhance_generate/.test(c));
  assert.equal(toolSignature(TOOLS[4]), 'update_page(page:int, backgroundGradient?:object|null, align?:"left"|"center"|"right", locked?:bool) — Update a page (e.g. background, layout).');
  assert.ok(!/project/.test(lines.find((l) => l.startsWith('update_page'))));
});
t('real tool list → compact catalogue (PEBBLE_AGENT_TOOLS_JSON = a saved tools/list, optional)', () => {
  const f = process.env.PEBBLE_AGENT_TOOLS_JSON;
  if (!f || !fs.existsSync(f)) return;
  const c = compactCatalogue(JSON.parse(fs.readFileSync(f, 'utf-8')));
  assert.ok(c.length < 20000, `catalogue ${c.length} chars`);
  console.log(`   (catalogue of the real server: ${c.split('\n').length} lines, ${c.length} chars)`);
});
t('describe_tools: full description + nested schema; unknown/denied → error entries', () => {
  const r = describeTools(TOOLS, ['update_page', 'nope', 'list_projects', 'enhance_generate']);
  assert.equal(r.ok, true);
  const out = JSON.parse(r.text);
  assert.equal(out[0].name, 'update_page');
  assert.equal(out[0].description, TOOLS[4].description); // FULL text, not the first sentence
  assert.equal(out[0].inputSchema.properties.backgroundGradient.properties.stops.items.properties.color.type, 'string');
  assert.equal(out[0].inputSchema.properties.backgroundGradient.properties.angle.default, 90);
  assert.deepEqual(out[0].inputSchema.properties.align.enum, ['left', 'center', 'right']);
  assert.match(out[0].inputSchema.properties.project.description, /Filled in by Pebble/);
  assert.match(out[1].error, /Unknown tool/);
  assert.match(out[2].error, /Not available/);
  assert.match(out[3].error, /Not available/);
  const none = describeTools(TOOLS, ['nope']);
  assert.equal(none.ok, false);
  assert.equal(describeTools(TOOLS, undefined).ok, false);
  const eleven = JSON.parse(describeTools(TOOLS, Array.from({ length: 11 }, () => 'pebble_guide')).text);
  assert.match(eleven[10].error, /at most 10/);
  const self = JSON.parse(describeTools(TOOLS, ['describe_tools']).text);
  assert.ok(self[0].inputSchema.properties.names);
});

// ── messages ──
const album = { name: 'A', path: '/h/A.pebble', pageCount: 3, activePage: 1, width: 3600, height: 2400, theme: 'white_gold' };
t('video pages are named in the album lines, briefly (users count from 1)', () => {
  assert.doesNotMatch(buildFirstMessage({ album, catalogue: 'X', text: 'x', maxCalls: 4 }), /video page/i);
  const one = buildFirstMessage({ album: { ...album, videoPages: [2] }, catalogue: 'X', text: 'x', maxCalls: 4 });
  assert.match(one, /^- Page 3 is a video page: not editable, leave it alone\.$/m);
  const m = buildFirstMessage({ album: { ...album, videoPages: [1, 4] }, catalogue: 'X', text: 'x', maxCalls: 4 });
  assert.match(m, /^- Pages 2, 5 are video pages: not editable, leave them alone\.$/m);
  // Follow-ups too (a video page may have been added since the chat began); photo-only albums: unchanged.
  assert.doesNotMatch(buildFollowUpMessage({ album, text: 'x', maxCalls: 4 }), /video page/i);
  assert.match(buildFollowUpMessage({ album: { ...album, videoPages: [2] }, text: 'x', maxCalls: 4 }), /^\(Page 3 is a video page: not editable, leave it alone\.\)$/m);
  assert.equal(PROTOCOL_VERSION, 3, 'video pages did not raise it; the ```text reply rule (3) did');
});
t('first + follow-up messages', () => {
  const m = buildFirstMessage({ album, catalogue: 'X', text: 'do it', maxCalls: 12 });
  assert.match(m, /^You are the Pebble album agent/);
  assert.match(m, /exactly ONE JSON object in a ```text code block \(the label must be text, NOT json/);
  assert.doesNotMatch(m, /in a ```json code block/);
  assert.match(m, /Up to 12 calls per reply/);
  assert.match(m, /may call describe_tools any time you are unsure/);
  assert.match(m, /call pebble_guide first\. It is the ROOT SKILL/);
  assert.doesNotMatch(m, /AI PICTURES/);
  assert.match(buildFirstMessage({ album, catalogue: 'X', text: 'do it', maxCalls: 12, maxPictures: 5 }), /AI PICTURES \(enhance_photo\): only when the user asks.*at most 5 per request/);
  assert.match(m, /The user is looking at: page 2 \(index 1\)/);
  assert.ok(m.includes(PAGE_RULE));
  assert.match(PAGE_RULE, /user's page N = page index N-1/);
  assert.ok(!m.includes('/h/A.pebble'), 'no absolute album path');
  assert.match(m, /3600×2400 px; theme: white_gold/);
  assert.match(m, /USER REQUEST:\ndo it$/);
  const f = buildFollowUpMessage({ album, text: 'yes', maxCalls: 12, isAnswer: true });
  assert.match(f, /album "A", 3 pages, the user is looking at page 2 \(index 1\)/);
  assert.ok(f.includes(PAGE_RULE));
  assert.match(f, /different kind of task, check pebble_guide/);
  assert.ok(!/interrupted/.test(f));
  const g = buildFollowUpMessage({ album, text: 'go on', maxCalls: 12, interrupted: 'stopped' });
  assert.match(g, /\(Your previous turn was interrupted: stopped by the user\. Its last tool calls may not have run; re-check with get_page before continuing\.\)/);
  assert.match(f, /ANSWER FROM THE USER:\nyes$/);
});
t('results message: per-call cap, total cap, images, suffix', () => {
  const big = 'x'.repeat(10_000);
  const m = buildResultsMessage(2, [
    { id: 'c1', tool: 'get_page', ok: true, text: big },
    { id: 'c2', tool: 'render_page', ok: true, text: 'rendered', attached: [1], dropped: 0 },
    { id: 'c3', tool: 'render_page', ok: true, text: 'rendered', attached: [], dropped: 1 },
    { id: 'c4', tool: 'update_text', ok: false, text: 'Error: bad id' },
  ], { maxCalls: 12 });
  assert.match(m, /^TOOL RESULTS \(round 2\)/);
  assert.match(m, /\[c1\] get_page → ok/);
  assert.match(m, /truncated: 4000 more characters/);
  assert.match(m, /image #1 attached/);
  assert.match(m, /not attached \(size limit\) — call render_page again for it alone/);
  assert.match(m, /\[c4\] update_text → error\nError: bad id/);
  assert.match(m, /Reply with exactly ONE JSON object/);
  const many = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, tool: 'get_page', ok: true, text: big }));
  const capped = buildResultsMessage(3, many, { maxCalls: 12 });
  assert.ok(capped.length <= LIMITS.resultsChars + 400, `length ${capped.length}`);
  assert.match(capped, /omitted: message size limit|truncated: message size limit/);
  const d = buildResultsMessage(4, [{ id: 'd', tool: 'describe_tools', ok: true, text: 'y'.repeat(20_000) }], { maxCalls: 12 });
  assert.match(d, /call describe_tools with fewer names/);
  for (const tool of ['read_skill', 'pebble_guide']) {
    const text = 'z'.repeat(10_000);
    assert.ok(buildResultsMessage(5, [{ id: 's', tool, ok: true, text }], { maxCalls: 12 }).includes(text), `${tool} is not cut at 6k`);
  }
  assert.match(buildResultsMessage(6, [{ id: 'e', tool: 'enhance_photo', ok: true, text: 'x', dropped: 1 }], { maxCalls: 12 }), /see it with enhance_view \(do not make it again\)/);
});

// ── guards ──
t('project arg forced / removed', () => {
  const withProj = { inputSchema: { properties: { project: {}, page: {} } } };
  assert.deepEqual(forceProjectArg(withProj, { project: '/other.pebble', page: 1 }, '/h/A.pebble'), { project: '/h/A.pebble', page: 1 });
  assert.deepEqual(forceProjectArg(withProj, { page: 1 }, '/h/A.pebble'), { page: 1, project: '/h/A.pebble' });
  assert.deepEqual(forceProjectArg({ inputSchema: { properties: {} } }, { project: 'x' }, '/h/A.pebble'), {});
});
t('deny list + read-only list', () => {
  for (const d of ['list_projects', 'find_duplicate_folders', 'enhance_generate', 'enhance_get_queue', 'enhance_set_settings', 'enhance_set_queue', 'enhance_set_status', 'enhance_composite']) assert.ok(isDeniedTool(d), d);
  for (const a of ['enhance_photo', 'enhance_decide', 'enhance_view', 'enhance_compare_faces', 'enhance_provider_status']) assert.ok(!isDeniedTool(a), a);
  for (const r of ['enhance_view', 'enhance_compare_faces', 'enhance_provider_status']) assert.ok(isReadOnlyTool(r), r);
  for (const w of ['enhance_photo', 'enhance_decide']) assert.ok(!isReadOnlyTool(w), w);
  const photoTool = { name: 'enhance_photo', description: 'Improve.', inputSchema: {} };
  assert.match(compactCatalogue([photoTool]), /\nenhance_photo\(/); assert.doesNotMatch(compactCatalogue([photoTool], ['enhance_photo']), /\nenhance_photo/);
  for (const a of ['get_project', 'render_page', 'update_text', 'list_images']) assert.ok(!isDeniedTool(a), a);
  for (const r of ['get_page', 'list_catalog', 'render_album', 'view_image', 'read_skill', 'pebble_guide', 'describe_tools']) assert.ok(isReadOnlyTool(r), r);
  for (const w of ['update_text', 'add_text', 'set_theme', 'select_photos', 'remove_background', 'find_duplicates']) assert.ok(!isReadOnlyTool(w), w);
});
t('panel summary: user-facing page numbers, raw args below', () => {
  assert.equal(summariseArgs('update_text', { project: '/x.pebble', page: 2, textId: 't1', content: 'Hi' }), 'page 3, textId="t1", content="Hi"\n{"page":2,"textId":"t1","content":"Hi"}');
  assert.equal(summariseArgs('move_page', { from: 0, to: 3 }).split('\n')[0], 'from page 1, to page 4');
  assert.equal(summariseArgs('view_images', { from: 0, to: 3 }).split('\n')[0], 'from=0, to=3');
  assert.equal(summariseArgs('move_image_to_page', { page: 0, imageId: 'i', toPage: 1 }).split('\n')[0], 'page 1, imageId="i", to page 2');
  assert.equal(summariseArgs('pebble_guide', {}), '');
});

// ── settings ──
t('settings normalisation + view never carries the key', () => {
  const s = normaliseSettings({ transport: 'mcp', mcp: { server: 'ai', chatTool: 'Gemini__chat', imageTool: 'Gemini__image' }, maxRounds: 999 });
  assert.equal(s.maxRounds, 200);
  assert.deepEqual([undefined, null, '', 0, 7, 999].map((maxEnhancePerRun) => normaliseSettings({ maxEnhancePerRun }).maxEnhancePerRun), [5, 5, 5, 0, 7, 50]);
  assert.equal(normaliseSettings({ mcp: { server: 'a', chatTool: 'b', maxImagesKB: 5000 } }).mcp.maxImagesKB, 950);
  assert.equal(s.mcp.promptArg, 'prompt');
  assert.deepEqual(s.mcp.imageToolArgs, { imageTool: false, output: 'none' });
  const v = toView(normaliseSettings({ transport: 'api', api: { provider: 'openai', model: 'm', apiKey: 'sk-secret-1234' } }), true, '/f');
  assert.equal(v.api.keyHint, '…1234');
  assert.ok(!JSON.stringify(v).includes('secret'));
  assert.equal(keyHint(''), null);
  assert.equal(transportKey(s), 'mcp:ai:Gemini__chat');
});
await at('settings file: default from preset, save keeps key, mode 0600', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-agent-settings-'));
  try {
    fs.writeFileSync(path.join(home, 'mcp-servers.json'), JSON.stringify({ servers: [{ name: 'ai', command: 'bash', args: ['x.sh'], tools: [{ name: 'Gemini__chat' }, { name: 'Gemini__image' }, { name: 'ChatGPT__chat' }] }] }));
    const presets = await agentPresets(home);
    assert.deepEqual(presets.map((p) => [p.label, p.chatTool, p.imageTool]), [['Gemini (TabBridge)', 'Gemini__chat', 'Gemini__image'], ['ChatGPT (TabBridge)', 'ChatGPT__chat', '']]);
    const d = await getAgentSettings(home);
    assert.equal(d.stored, false); assert.equal(d.configured, true);
    assert.equal(d.settings.mcp.chatTool, 'Gemini__chat');
    await saveAgentSettings(home, { transport: 'api', api: { provider: 'gemini', model: 'g', apiKey: 'AIza-key-9876' } });
    const v2 = await saveAgentSettings(home, { transport: 'api', api: { provider: 'gemini', model: 'g2', apiKey: '' } });
    assert.equal(v2.api.keyHint, '…9876');
    const raw = JSON.parse(fs.readFileSync(path.join(home, 'ai-agent.json'), 'utf-8'));
    assert.equal(raw.api.apiKey, 'AIza-key-9876');
    assert.equal(fs.statSync(path.join(home, 'ai-agent.json')).mode & 0o777, 0o600);
    // A different provider or base URL never inherits the stored key (save + test).
    const v3 = await saveAgentSettings(home, { transport: 'api', api: { provider: 'gemini', model: 'g2', baseUrl: 'https://proxy.example', apiKey: '' } });
    assert.equal(v3.api.keyHint, null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'ai-agent.json'), 'utf-8')).api.apiKey, undefined);
    const tOther = await settingsForTest(home, { transport: 'api', api: { provider: 'openai', model: 'o', apiKey: '' } });
    assert.equal(tOther.api.apiKey, undefined);
    // The AI Enhance image provider's key for the SAME provider + base URL is used (not written).
    fs.writeFileSync(path.join(home, 'ai-provider.json'), JSON.stringify({ provider: 'openai', apiKey: 'sk-image-key-5555', model: 'gpt-image-1', baseUrl: 'https://api.openai.com/v1' }));
    const v4 = await saveAgentSettings(home, { transport: 'api', api: { provider: 'openai', model: 'gpt-x', apiKey: '' } });
    assert.equal(v4.api.keyHint, '…5555 (AI Enhance key)');
    assert.equal(v4.configured, true);
    assert.ok(!JSON.stringify(v4).includes('sk-image-key-5555'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'ai-agent.json'), 'utf-8')).api.apiKey, undefined);
    assert.equal((await getAgentSettings(home)).settings.api.apiKey, 'sk-image-key-5555');
    assert.equal((await settingsForTest(home, { transport: 'api', api: { provider: 'openai', model: 'x' } })).api.apiKey, 'sk-image-key-5555');
    assert.equal((await settingsForTest(home, { transport: 'api', api: { provider: 'gemini', model: 'x' } })).api.apiKey, undefined);
    assert.equal((await settingsForTest(home, { transport: 'api', api: { provider: 'openai', model: 'x', baseUrl: 'https://other.example/v1' } })).api.apiKey, undefined);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

console.log(`\n${n} protocol/settings tests passed`);
