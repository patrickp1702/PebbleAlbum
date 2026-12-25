/**
 * protocol.mjs — what the Album agent says to its chat model, and how it reads the answers.
 * -----------------------------------------------------------------------------
 * The chat model (normally Gemini in the user's browser through TabBridge) never sees
 * MCP itself. Pebble talks to it in plain text:
 *   • the FIRST message of a chat = role + reply protocol + album context + a compact
 *     one-line-per-tool catalogue of Pebble's own MCP tools + "USER REQUEST:" …;
 *   • a LATER user message = a short reminder prefix + "USER REQUEST:" (or "ANSWER FROM
 *     THE USER:" when the last run ended with a question);
 *   • after each batch of tool calls, a "TOOL RESULTS (round N)" message (text, with
 *     images attached by the transport), ending with the reply-format reminder.
 * The model answers with ONE JSON object (AgentReply in src/types/agent.types.ts), in a
 * ```text code block — NOT ```json: since ~Dec 19 2026 the Gemini web app shows a json
 * block as a collapsible "Tree | Code" viewer, and the text TabBridge reads from the page is
 * that tree: unquoted keys, no closing braces, nested objects collapsed to "{ … }\n1 key".
 * The arguments are simply not there. A ```text block comes back intact as
 * `Plaintext\n{…}` (the fence label leaks in, the backticks do not).
 * `parseAgentReply` digs the object out of whatever came back; a tree is recognised and
 * answered with a specific correction (or, when it is flat — done / ask — read as is).
 *
 * Pure functions only (no IO) so they are unit-tested in protocol.test.mjs.
 */

/**
 * Version of the FIRST message (rules + tool catalogue). A chat started with another one knows
 * other tools and rules, so the runner starts a new chat. Raise it when either changes.
 * 3 = replies in a ```text block (Gemini's json viewer loses the arguments); 2 = AI pictures
 * (enhance_photo / enhance_decide) + root skill; 1 / absent = before that.
 * (3 also drops the old chats on purpose: their many ```json replies pull Gemini back to json.)
 */
// Video pages (app add-on) did NOT raise it: the tools are the same (they refuse a video page with
// a clear error) and every message names the album's video pages (videoPagesLine) — so existing
// chats, e.g. on photo-only albums, are not reset by that add-on.
export const PROTOCOL_VERSION = 3;

/**
 * Tools the agent never gets: other albums, the whole disk, and the low-level AI Enhance
 * queue tools — enhance_photo / enhance_decide do all of that in one step each, and two
 * ways to do the same thing only confuse the model.
 */
const DENIED = new Set(['list_projects', 'find_duplicate_folders']);
const ENHANCE_ALLOWED = new Set(['enhance_photo', 'enhance_decide', 'enhance_view', 'enhance_compare_faces', 'enhance_provider_status']);
export function isDeniedTool(name) {
  const n = String(name || '');
  return DENIED.has(n) || (n.startsWith('enhance_') && !ENHANCE_ALLOWED.has(n));
}
/** Read-only tools: they never trigger `project_changed`. */
/** Names that look read-only but save to the album (find_duplicates stores its groups + scores). */
const READ_ONLY_OTHERS = new Set(['pebble_guide', 'describe_tools', 'enhance_view', 'enhance_compare_faces', 'enhance_provider_status']);
const WRITES_DESPITE_PREFIX = new Set(['find_duplicates']);
export function isReadOnlyTool(name) {
  const n = String(name || '');
  if (WRITES_DESPITE_PREFIX.has(n)) return false;
  return /^(get_|list_|render_|view_|find_|read_)/.test(n) || READ_ONLY_OTHERS.has(n);
}

/** The LOCAL meta-tool (answered by the runner, never sent to the MCP server). Listed FIRST in the catalogue. */
export const DESCRIBE_TOOLS = {
  name: 'describe_tools',
  description: 'Full description + full argument schema of the named tools. Use it whenever a tool\'s one-line summary is not enough: before the first call of any tool with object/array arguments, and after a tool error you don\'t understand.',
  inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' }, description: 'Tool names (up to 10 per call).' } }, required: ['names'], additionalProperties: false },
};
export const DESCRIBE_MAX_NAMES = 10;

/** These answers are documents: a longer cap, and what to do when even that is too short. */
const LONG_RESULTS = {
  describe_tools: 'call describe_tools with fewer names',
  read_skill: 'call read_skill for it alone, or with "section"',
  pebble_guide: 'call pebble_guide again, alone',
};
export const LIMITS = { callTextChars: 6000, describeChars: 14_000, resultsChars: 24_000, panelTextChars: 1500 };

// ── Tool catalogue ───────────────────────────────────────────────────────────

/** First sentence of a description (not fooled by "e.g." / "i.e."), max ~180 chars. */
export function firstSentence(desc) {
  const s = String(desc || '').replace(/\s+/g, ' ').trim();
  const re = /[.!?](?=\s|$)/g;
  let m;
  let end = s.length;
  while ((m = re.exec(s))) {
    const before = s.slice(Math.max(0, m.index - 4), m.index + 1).toLowerCase();
    if (/(e\.g\.|i\.e\.|etc\.|vs\.|\be\.g|\bi\.e)$/.test(before) || m.index < 12) continue;
    end = m.index + 1; break;
  }
  const out = s.slice(0, end);
  return out.length > 180 ? `${out.slice(0, 177).trimEnd()}…` : out;
}

/** JSON-schema property → short type text: string, int, number, bool, object, string[], "a"|"b", number|null. */
export function typeOf(p) {
  if (!p || typeof p !== 'object') return 'any';
  if (Array.isArray(p.enum) && p.enum.length) {
    const vals = p.enum.map((v) => JSON.stringify(v));
    return vals.length <= 6 && vals.join('|').length <= 60 ? vals.join('|') : 'enum';
  }
  const alts = p.anyOf || p.oneOf;
  if (Array.isArray(alts) && alts.length) return [...new Set(alts.map(typeOf))].join('|');
  const types = Array.isArray(p.type) ? p.type : [p.type];
  return types.filter(Boolean).map((t) => {
    if (t === 'integer') return 'int';
    if (t === 'boolean') return 'bool';
    if (t === 'array') return `${p.items ? typeOf(p.items) : 'any'}[]`.replace(/^(.+\|.+)\[\]$/, '($1)[]');
    return t;
  }).join('|') || 'any';
}

/** `name(arg:type, opt?:type, …) — first sentence`. `project` is left out: Pebble fills it in. */
export function toolSignature(tool) {
  const props = tool?.inputSchema?.properties || {};
  const req = new Set(tool?.inputSchema?.required || []);
  const args = Object.entries(props)
    .filter(([k]) => k !== 'project')
    .map(([k, p]) => `${k}${req.has(k) ? '' : '?'}:${typeOf(p)}`);
  const d = firstSentence(tool?.description);
  return `${tool.name}(${args.join(', ')})${d ? ` — ${d}` : ''}`;
}

/** Catalogue text for the first message: allowed tools (minus `hide`) + the local describe_tools. */
export function compactCatalogue(tools, hide = []) {
  const lines = (tools || []).filter((t) => t?.name && !isDeniedTool(t.name) && !hide.includes(t.name) && t.name !== DESCRIBE_TOOLS.name).map(toolSignature);
  return [`describe_tools(names:array) — ${DESCRIBE_TOOLS.description}`, ...lines].join('\n');
}

/**
 * describe_tools → for each name { name, description (the FULL original text), inputSchema (full
 * JSON: nested items / enums / defaults) }, or { name, error } for unknown / denied names / over
 * the limit. → { ok (≥1 tool described), text (JSON) }. `project` stays in the schema, marked as
 * filled in by Pebble, so the model does not think it has to send it.
 */
export function describeTools(tools, names) {
  const list = Array.isArray(names) ? names.map((n) => String(n).trim()).filter(Boolean) : typeof names === 'string' && names.trim() ? [names.trim()] : [];
  if (!list.length) return { ok: false, text: 'Error: describe_tools needs {"names":["tool_name", …]}.' };
  const byName = new Map((tools || []).map((t) => [t.name, t]));
  byName.set(DESCRIBE_TOOLS.name, DESCRIBE_TOOLS);
  const out = [];
  let found = 0;
  list.forEach((n, i) => {
    if (i >= DESCRIBE_MAX_NAMES) { out.push({ name: n, error: `Not described: at most ${DESCRIBE_MAX_NAMES} names per call — ask again for the rest.` }); return; }
    const t = byName.get(n);
    if (!t) { out.push({ name: n, error: 'Unknown tool: not in the catalogue.' }); return; }
    if (isDeniedTool(n)) { out.push({ name: n, error: 'Not available to the album agent.' }); return; }
    const inputSchema = JSON.parse(JSON.stringify(t.inputSchema || { type: 'object', properties: {} }));
    if (inputSchema.properties?.project) inputSchema.properties.project = { type: 'string', description: 'Filled in by Pebble automatically with the open album — leave it out.' };
    out.push({ name: n, description: String(t.description || ''), inputSchema });
    found += 1;
  });
  return { ok: found > 0, text: JSON.stringify(out, null, 1) };
}

// ── Messages ────────────────────────────────────────────────────────────────

/**
 * The code block the reply goes in. `text`, never `json`: the chat app renders a json block as a
 * collapsed tree and the page text then lacks the arguments (see the header).
 */
export const REPLY_FENCE = '```text';
const FENCE_RULE = `in a ${REPLY_FENCE} code block (the label must be text, NOT json: a json block is shown as a collapsed tree and Pebble cannot read it)`;

/** Reminder appended to every results / correction message. */
export function replySuffix(maxCalls) {
  return `Reply with exactly ONE JSON object ${FENCE_RULE} and nothing else: {"calls":[{"id":"c1","tool":"…","args":{…}}],"note":"…"} (at most ${maxCalls} calls), {"done":true,"summary":"…"} or {"ask":"…"}.`;
}

/** 0-based index → "page N (index N-1)" as the user sees it in the app. */
const pageForUser = (i) => `page ${i + 1} (index ${i})`;
/** The page-numbering rule, stated plainly in every user message (the app shows pages 1-based). */
export const PAGE_RULE = 'The user numbers pages from 1 as shown in the app (cover = page 1). Tool `page` args are 0-based: user\'s page N = page index N-1.';

/** "Page N is a video page …" (users count from 1), or '' when the album has none. */
function videoPagesLine(album) {
  const v = Array.isArray(album?.videoPages) ? album.videoPages.filter((i) => Number.isInteger(i) && i >= 0) : [];
  if (!v.length) return '';
  return v.length === 1
    ? `Page ${v[0] + 1} is a video page: not editable, leave it alone.`
    : `Pages ${v.map((i) => i + 1).join(', ')} are video pages: not editable, leave them alone.`;
}

/**
 * Album context lines. `album` = { name, pageCount, activePage, width, height, theme, videoPages? }.
 * The album's absolute path is NOT sent (privacy): every `project` argument is forced anyway.
 */
function albumLines(album) {
  const size = album.width && album.height ? `${album.width}×${album.height} px` : 'unknown';
  const page = Number.isInteger(album.activePage) ? pageForUser(album.activePage) : 'unknown';
  return [
    `- Name: ${album.name} (every "project" argument is filled in with this album automatically; you cannot open another album)`,
    `- Pages: ${album.pageCount} (user's pages 1–${album.pageCount} = indexes 0–${Math.max(0, album.pageCount - 1)})`,
    `- The user is looking at: ${page}`,
    `- Album size: ${size}; theme: ${album.theme || 'default'}`,
    ...(videoPagesLine(album) ? [`- ${videoPagesLine(album)}`] : []),
  ];
}

const requestLabel = (isAnswer) => (isAnswer ? 'ANSWER FROM THE USER:' : 'USER REQUEST:');

/** The first message of a new chat. */
export function buildFirstMessage({ album, catalogue, text, maxCalls, isAnswer = false, maxPictures = 0 }) {
  return [
    'You are the Pebble album agent. You edit ONE photo album in PebbleAlbum (a desktop photo-album app) for the user, by calling the app\'s tools. You cannot call tools yourself: you write the calls as JSON, the app runs them and sends you the results in this chat.',
    '',
    `OUTPUT RULE: reply with exactly ONE JSON object ${FENCE_RULE}, and nothing else (no prose before or after). Plain JSON with quoted keys, as below. It has one of three shapes:`,
    '1. Tool calls: {"calls":[{"id":"c1","tool":"tool_name","args":{…}}],"note":"one short line for the user about what you are doing"}',
    '2. Finished:   {"done":true,"summary":"what you changed, in a few sentences for the user"}',
    '3. Question:   {"ask":"a question for the user"} (only when you really cannot go on without an answer)',
    '',
    'HOW CALLS RUN:',
    `- Up to ${maxCalls} calls per reply. They run in order, one at a time. A call that fails does not stop the others; its error comes back to you.`,
    '- After each reply you get "TOOL RESULTS (round N)" with the text of every result; image results (page renders, photos) are attached to that message as images, labelled "image #k".',
    '- In a new chat call pebble_guide first. It is the ROOT SKILL: it tells you which skill to read for which kind of request. Read the skill(s) it recommends with read_skill before you start, and again when the task changes.',
    '- Use get_project / get_page to learn the album, and render_page to SEE a page (use it after edits to check the result).',
    '- Before the first call of a tool with object or array arguments, call describe_tools {"names":[…]} to get its full description and exact schema.',
    '- You may call describe_tools any time you are unsure how a tool works or why it failed; it costs nothing to the album (it changes nothing).',
    `- PAGES: ${PAGE_RULE}`,
    '- Never invent ids: read them from get_page / get_project.',
    ...(maxPictures > 0 ? [
      `- AI PICTURES (enhance_photo): only when the user asks for it or a photo clearly needs it, at most ${maxPictures} per request. Each usually takes 1–3 minutes. A picture is NOT in the album until enhance_decide accepts it: look at the preview and the faces first, and accept in your NEXT reply, never in the one that makes it. AI pictures are usually at most 2048 px, so check the print DPI in the result before accepting one for a large frame. Name every photo you enhanced in the done summary.`,
    ] : []),
    '- Keep going until the request is done, then reply {"done":true,…}. Do not ask for confirmation of things the user already asked for.',
    '',
    'ALBUM:',
    ...albumLines(album),
    '',
    'TOOLS (name(arg:type, optional?:type) — what it does):',
    catalogue,
    '',
    requestLabel(isAnswer),
    String(text || '').trim(),
  ].join('\n');
}

const INTERRUPTED = { stopped: 'stopped by the user', limit: 'the round limit was reached', error: 'it ended with an error' };

/**
 * A later user message in the same chat. `interrupted` = how the previous run ended when it
 * did not finish normally ('stopped' | 'limit' | 'error'): the model is told to re-check.
 * `undone` = the user undid that run since.
 */
export function buildFollowUpMessage({ album, text, maxCalls, isAnswer = false, interrupted = '', undone = false }) {
  const page = Number.isInteger(album.activePage) ? `, the user is looking at ${pageForUser(album.activePage)}` : '';
  const lines = [
    `(Pebble album agent — album "${album.name}", ${album.pageCount} pages${page}. Same protocol as before: reply with one JSON object in a ${REPLY_FENCE} code block, never \`\`\`json — calls (max ${maxCalls}), done or ask.)`,
    `(${PAGE_RULE})`,
    '(If this is a different kind of task, check pebble_guide for the skill to read.)',
    ...(videoPagesLine(album) ? [`(${videoPagesLine(album)})`] : []), // video pages may have been added since the chat began
  ];
  if (undone) lines.push('(The user undid your last run: the album is back to how it was before it. Re-read it before you continue.)');
  else if (INTERRUPTED[interrupted]) lines.push(`(Your previous turn was interrupted: ${INTERRUPTED[interrupted]}. Its last tool calls may not have run; re-check with get_page before continuing.)`);
  lines.push('', requestLabel(isAnswer), String(text || '').trim());
  return lines.join('\n');
}

/**
 * "TOOL RESULTS (round N)".
 * results = [{ id, tool, ok, text, attached: number[] (image #k, 1-based), dropped: number, droppedReason? }]
 */
export function buildResultsMessage(round, results, { maxCalls, callTextChars = LIMITS.callTextChars, totalChars = LIMITS.resultsChars } = {}) {
  const head = `TOOL RESULTS (round ${round})`;
  const suffix = replySuffix(maxCalls);
  const blocks = [];
  let used = head.length + suffix.length + 4;
  let omitted = 0;
  for (const r of results) {
    const lines = [`[${r.id}] ${r.tool} → ${r.ok ? 'ok' : 'error'}`];
    const body = String(r.text ?? '').trim();
    const long = LONG_RESULTS[r.tool];
    const cap = long ? Math.max(callTextChars, LIMITS.describeChars) : callTextChars;
    const hint = long ? ` — ${long}` : '';
    if (body) lines.push(body.length > cap ? `${body.slice(0, cap)}\n…[truncated: ${body.length - cap} more characters${hint}]` : body);
    for (const k of r.attached || []) lines.push(`image #${k} attached`);
    if (r.dropped) lines.push(`${r.dropped} image(s) not attached (${r.droppedReason || 'size limit'}) — ${r.tool === 'enhance_photo' ? 'see it with enhance_view (do not make it again)' : `call ${r.tool} again for it alone`}`);
    let block = lines.join('\n');
    const room = totalChars - used;
    if (room < 200) { omitted += 1; continue; }
    if (block.length > room) block = `${block.slice(0, Math.max(0, room - 130))}\n…[truncated: message size limit${hint}]`;
    blocks.push(block);
    used += block.length + 2;
  }
  if (omitted) blocks.push(`…[${omitted} more result(s) omitted: message size limit — repeat those calls if you need their output]`);
  return [head, ...blocks, suffix].join('\n\n');
}

/** Correction after a reply Pebble could not use. */
export function buildCorrectionMessage(problem, maxCalls) {
  return `PEBBLE could not use your last reply: ${problem}\nNo tools were run. ${replySuffix(maxCalls)}`;
}

// ── Reading the reply ──────────────────────────────────────────────────────

/** Every balanced top-level `{…}` in `text` (string- and escape-aware). */
export function jsonCandidates(text) {
  const s = String(text || '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const start = s.indexOf('{', i);
    if (start < 0) break;
    let depth = 0; let inStr = false; let esc = false; let end = -1;
    for (let j = start; j < s.length; j += 1) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) { i = start + 1; continue; } // unclosed: maybe a stray brace in prose
    out.push(s.slice(start, end + 1));
    i = end + 1;
  }
  return out;
}

const isReplyShape = (o) => o && typeof o === 'object' && !Array.isArray(o) && ('calls' in o || 'done' in o || 'ask' in o);

/** Smart quotes → straight (only used when nothing parsed as is). */
const straighten = (s) => s.replace(/[“”„‟″]/g, '"').replace(/[‘’‚‛′]/g, "'");

/**
 * The LAST JSON object in `text` that parses and has calls / done / ask, or null. Fences are
 * just text here: an example in an earlier ```json block can never beat the real reply after it.
 */
export function extractReplyObject(text) {
  const raw = String(text || '');
  for (const src of [raw, straighten(raw)]) {
    const pool = jsonCandidates(src);
    for (let k = pool.length - 1; k >= 0; k -= 1) {
      try { const o = JSON.parse(pool[k]); if (isReplyShape(o)) return o; } catch { /* next */ }
    }
  }
  return null;
}

// ── The chat app's JSON tree viewer ───────────────────────────────────────
// What TabBridge reads from Gemini's page when the reply was a ```json block (Dec 2026), e.g.
//   JSON\n{\ncalls:\n[\n0:\n{\nid:\n"c1"\ntool:\n"read_skill"\nargs:\n{ … }\n1 key\n1:\n…\nnote:\n"…"
// One token per line, keys unquoted, no closing brackets, nested objects folded to "{ … }" + "N keys".

const TREE_KEY = /^([A-Za-z_][\w-]*):$/;
const REPLY_KEYS = new Set(['calls', 'done', 'ask']);

/** Lines of `text` (trimmed, non-breaking spaces as spaces) and the index of the tree's opening `{`, or -1. */
function treeStart(text) {
  const lines = String(text || '').replace(/\u00a0/g, ' ').split(/\r?\n/).map((l) => l.trim());
  // Trailing blank lines, and a fold footer ("2 keys") after the last value, are not part of the tree.
  while (lines.length && (lines[lines.length - 1] === '' || /^\d+ (keys?|items?)$/.test(lines[lines.length - 1]))) lines.pop();
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const k = TREE_KEY.exec(lines[i + 1]);
    if (lines[i] === '{' && k && (REPLY_KEYS.has(k[1]) || k[1] === 'note' || k[1] === 'summary')) {
      // The reply keys must be keys of THIS object (on their own line), not words in a string.
      if (lines.slice(i + 1).some((l) => REPLY_KEYS.has(TREE_KEY.exec(l)?.[1]))) return { lines, start: i };
    }
  }
  return { lines, start: -1 };
}

/** True when `text` is the json tree viewer's text, not JSON (see above). */
export function looksLikeJsonTree(text) {
  return treeStart(text).start >= 0;
}

/**
 * A FLAT tree (every value a string / number / bool / null, as in {"done":…} or {"ask":…}) read
 * back into its object; null for anything nested (calls): those trees have lost their arguments.
 */
export function fromFlatTree(text) {
  const { lines, start } = treeStart(text);
  if (start < 0) return null;
  const o = {};
  let i = start + 1;
  while (i < lines.length) {
    if (lines[i] === '}') break;
    const k = TREE_KEY.exec(lines[i]);
    if (!k || i + 1 >= lines.length) return null;
    let v;
    let end = i + 1;
    // A string may run over several lines: join until it parses (at most 200 lines).
    for (; end < lines.length && end < i + 201; end += 1) {
      const cand = lines.slice(i + 1, end + 1).join('\\n');
      const smart = /^[“”]/.test(cand); // smart quotes only when the string itself opens with one
      try { v = JSON.parse(smart ? straighten(cand) : cand); break; } catch { /* next line */ }
      if (!cand.startsWith('"') && !smart) return null; // not a string: no joining
    }
    if (v === undefined || (v !== null && typeof v === 'object')) return null; // nested (or "{ … }"): lossy
    o[k[1]] = v;
    i = end + 1;
  }
  return isReplyShape(o) && !('calls' in o) ? o : null;
}

/** The correction for a tree reply (the model must change the code block, not the JSON). */
export const TREE_PROBLEM = 'it reached Pebble as a collapsed JSON tree (the chat shows a ```json block as a tree viewer, which hides the arguments), so its tool calls could not be read. Put the JSON in a ```text code block instead — never ```json.';

/**
 * A model reply cut down for the chat panel / history (diagnosing a format failure): the start and
 * the end, with what was left out counted. Text only; a model reply holds no secrets of Pebble's.
 */
export function replyExcerpt(text, max = 4000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const tail = Math.min(400, Math.floor(max / 4));
  const head = max - tail;
  return `${s.slice(0, head)}\n…[${s.length - head - tail} more characters]…\n${s.slice(-tail)}`;
}

/**
 * Parse + validate a model reply.
 * → { ok:true, reply } with reply = {calls:[{id,tool,args}],note?} | {done:true,summary} | {ask}
 * → { ok:false, problem } (a short sentence for the correction message).
 * `knownTools` (Set) = tools the model may name (catalogue + describe_tools + denied ones,
 * which get a per-call error instead of rejecting the whole reply).
 */
export function parseAgentReply(text, { maxCalls = 12, knownTools } = {}) {
  const o = extractReplyObject(text) || fromFlatTree(text);
  if (!o) {
    if (looksLikeJsonTree(text)) return { ok: false, problem: TREE_PROBLEM, tree: true };
    return { ok: false, problem: String(text || '').trim() ? 'it did not contain a JSON object with "calls", "done" or "ask".' : 'it was empty.' };
  }
  // Calls win over done/ask when a confused reply has both: run them, the model finishes next round.
  const hasCalls = Array.isArray(o.calls) && o.calls.length > 0;
  if (!hasCalls && (o.done === true || o.done === 'true')) return { ok: true, reply: { done: true, summary: String(o.summary ?? o.note ?? '').trim() || 'Done.' } };
  if (!hasCalls && typeof o.ask === 'string' && o.ask.trim()) return { ok: true, reply: { ask: o.ask.trim() } };
  if (!Array.isArray(o.calls)) return { ok: false, problem: '"calls" must be an array of {"id","tool","args"} objects.' };
  if (!o.calls.length) return { ok: false, problem: '"calls" was empty. If you are finished, reply {"done":true,"summary":"…"}.' };
  if (o.calls.length > maxCalls) return { ok: false, problem: `it had ${o.calls.length} calls; the limit is ${maxCalls} per reply. Split them over several replies.` };
  const calls = [];
  const seen = new Set();
  for (let i = 0; i < o.calls.length; i += 1) {
    const c = o.calls[i];
    const tool = typeof c?.tool === 'string' ? c.tool.trim() : typeof c?.name === 'string' ? c.name.trim() : '';
    if (!tool) return { ok: false, problem: `call #${i + 1} has no "tool" name.` };
    if (knownTools && !knownTools.has(tool)) return { ok: false, problem: `unknown tool "${tool}" (call #${i + 1}). Use only the tools in the catalogue.` };
    const args = c.args ?? c.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args) || args === null) return { ok: false, problem: `"args" of call #${i + 1} (${tool}) must be a JSON object.` };
    let id = String(c.id ?? '').trim() || `c${i + 1}`;
    if (seen.has(id)) id = `${id}_${i + 1}`;
    seen.add(id);
    calls.push({ id, tool, args });
  }
  const note = typeof o.note === 'string' ? o.note.trim() : '';
  return { ok: true, reply: note ? { calls, note } : { calls } };
}

/** Force the open album into every call whose schema has a `project` property. */
export function forceProjectArg(tool, args, projectPath) {
  const out = { ...(args || {}) };
  if (tool?.inputSchema?.properties && 'project' in tool.inputSchema.properties) out.project = projectPath;
  else delete out.project;
  return out;
}

/** Arguments that are page indexes → the 1-based label the user sees (per tool for from/to). */
const PAGE_KEYS = { page: 'page', toPage: 'to page', fromPage: 'from page', leftPage: 'left page' };
const PAGE_RANGE_TOOLS = new Set(['move_page', 'render_album']);
const PAGE_AT_TOOLS = new Set(['add_page', 'add_pages']);

/**
 * The panel line of a tool call: page indexes shown as the user's 1-based page numbers
 * (`page 3` for index 2), `project` left out; then, on the next line, the raw args JSON
 * for the expanded view. → 'page 3, textId="t1", content="Hello"\n{"page":2,"textId":"t1",…}'
 */
export function summariseArgs(tool, args, max = 220) {
  const raw = Object.fromEntries(Object.entries(args || {}).filter(([k]) => k !== 'project'));
  const parts = Object.entries(raw).map(([k, v]) => {
    const isIdx = Number.isInteger(v) && v >= 0;
    if (isIdx && PAGE_KEYS[k]) return `${PAGE_KEYS[k]} ${v + 1}`;
    if (isIdx && PAGE_RANGE_TOOLS.has(tool) && (k === 'from' || k === 'to')) return `${k} page ${v + 1}`;
    if (isIdx && PAGE_AT_TOOLS.has(tool) && k === 'atIndex') return `at page ${v + 1}`;
    let s = JSON.stringify(v);
    if (s === undefined) s = String(v);
    return `${k}=${s.length > 60 ? `${s.slice(0, 57)}…` : s}`;
  });
  let line = parts.join(', ');
  if (line.length > max) line = `${line.slice(0, max - 1)}…`;
  let json = JSON.stringify(raw);
  if (json.length > 4000) json = `${json.slice(0, 4000)}…`;
  return Object.keys(raw).length ? `${line}\n${json}` : '';
}
