/**
 * runner.mjs — the Album agent loop, its tool execution and its per-album chat history.
 * -----------------------------------------------------------------------------
 * One run = one user message:
 *   1. send the model a message (first message of a chat / follow-up, protocol.mjs)
 *      through a transport (transports.mjs);
 *   2. parse its ONE JSON reply: {calls} → run them, strictly ONE AT A TIME (the Pebble
 *      tool server has no file lock: every write is load → mutate → save), against ONE
 *      child `mcp/pebble-mcp-server.mjs` with the `project` arg forced to the open album;
 *      {done} / {ask} → end the run;
 *   3. send the results (text + downscaled images) back to the SAME chat; repeat.
 * Every step is streamed as AgentEvent (src/types/agent.types.ts) through `emit`, and
 * kept in `<PEBBLE_HOME>/.agent/<sha1(path)[:16]>.json` (AgentHistory).
 *
 * Guards: one run per album (in-memory map); a run stops after maxRounds model replies
 * ('limit') or 3 unusable replies in a row ('error'); Stop sets a flag checked between
 * steps and aborts a model call in flight ('stopped'). Denied tools (other albums, the
 * whole disk, enhance_* which would use the same Gemini tab) are never listed and fail
 * if called. `project_changed` is emitted once after every round with ≥1 successful write.
 *
 * Pure Node (no Electron): electron/ipc/agent.ipc.ts wires it up; runner.test.mjs runs it
 * with a fake transport against the real tool server.
 */
import { promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { StdioMcpClient } from '../enhance/mcpClient.mjs';
import {
  PROTOCOL_VERSION, DESCRIBE_TOOLS, LIMITS, compactCatalogue, describeTools, isDeniedTool, isReadOnlyTool, forceProjectArg,
  buildFirstMessage, buildFollowUpMessage, buildResultsMessage, buildCorrectionMessage, parseAgentReply, summariseArgs, replyExcerpt,
} from './protocol.mjs';
import { AGENT_DEFAULTS, transportKey } from './settings.mjs';
import { readProviderConfig } from '../enhance/providerConfig.mjs';
import { readVersionStates, restoreVersionStates, listResults, versionsByPhoto, findVersion } from '../enhance/aiFiles.mjs';

export const HISTORY_DIR = '.agent';
const MAX_ENTRIES = 300;
/** Only the newest entries keep their panel images (keeps the history file small). */
const IMAGE_ENTRIES = 30;
/** transport 'api': first exchange (protocol + catalogue) + the newest messages. */
const MAX_API_MESSAGES = 42;
const MAX_BAD_REPLIES = 3;
/** What is kept of an unusable reply: on the error line (panel: excerpt + "Copy raw reply") and in `badReplies`. */
const RAW_REPLY_CHARS = 8000;
const KEEP_BAD_REPLIES = 3;
const TOOL_TIMEOUT_MS = 180_000;
/** enhance_photo = the image provider's own limit + this, for finding and restoring the faces
 *  (a group photo takes about a minute on the CPU). */
const ENHANCE_EXTRA_MS = 180_000;
/** The HTTP image providers' limit (GEN_TIMEOUT_MS in mcp/enhance/providers.mjs). */
const API_PICTURE_SEC = 180;
/** Connector limits: ≤ 10 images per message, each well under ~700 KB of base64. */
const MAX_IMAGES_PER_MESSAGE = 10;
const MAX_IMAGE_B64 = 650 * 1024;

// ── History file ────────────────────────────────────────────────────────────

const albumKey = (projectPath) => createHash('sha1').update(path.resolve(projectPath)).digest('hex').slice(0, 16);
export function historyFile(home, projectPath) {
  return path.join(path.resolve(home), HISTORY_DIR, `${albumKey(projectPath)}.json`);
}
/** The album as it was just before the last run started (ONE per album, overwritten per run). */
export function undoFile(home, projectPath) {
  return path.join(path.resolve(home), HISTORY_DIR, `${albumKey(projectPath)}-undo.pebble`);
}

/**
 * The AI-picture decisions (sidecar states) as they were at that moment. The .pebble copy alone
 * is not enough: an accepted version would show again on the next load (aiFiles.mjs syncVersions).
 */
export function undoStatesFile(home, projectPath) {
  return path.join(path.resolve(home), HISTORY_DIR, `${albumKey(projectPath)}-undo-ai.json`);
}

export function emptyHistory(projectPath) {
  return { projectPath, chatId: '', chatUrl: '', transportKey: '', entries: [], apiMessages: [], running: false, undoAvailable: false };
}

export async function readHistory(home, projectPath) {
  try {
    const h = JSON.parse(await fs.readFile(historyFile(home, projectPath), 'utf-8'));
    return {
      ...emptyHistory(projectPath), ...h, projectPath,
      entries: Array.isArray(h?.entries) ? h.entries : [],
      apiMessages: Array.isArray(h?.apiMessages) ? h.apiMessages : [],
    };
  } catch { return emptyHistory(projectPath); }
}

/** Entries ≤ 300, images only on the newest 30, api messages capped (keeps the first exchange). */
export function capHistory(h) {
  h.entries = h.entries.slice(-MAX_ENTRIES);
  const cut = h.entries.length - IMAGE_ENTRIES;
  h.entries.forEach((e, i) => { if (i < cut && e.images) delete e.images; });
  if (h.apiMessages && h.apiMessages.length > MAX_API_MESSAGES) {
    let tail = h.apiMessages.slice(2).slice(-(MAX_API_MESSAGES - 2));
    while (tail.length && tail[0].role !== 'user') tail = tail.slice(1); // keep user/assistant alternation
    h.apiMessages = [...h.apiMessages.slice(0, 2), ...tail];
  }
  return h;
}

/** Atomic write, serialised per file (a run saves after every step). */
const writeChains = new Map();
export function writeHistory(home, h) {
  const file = historyFile(home, h.projectPath);
  const data = JSON.stringify(capHistory(h));
  const prev = writeChains.get(file) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, data, { encoding: 'utf-8', mode: 0o600 });
    await fs.rename(tmp, file);
  });
  writeChains.set(file, next);
  return next;
}

/** App start: a crash mid-run left `running: true` behind. */
export async function resetRunningFlags(home) {
  const dir = path.join(path.resolve(home), HISTORY_DIR);
  let files = [];
  try { files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')); } catch { return 0; }
  let n = 0;
  for (const f of files) {
    try {
      const h = JSON.parse(await fs.readFile(path.join(dir, f), 'utf-8'));
      if (!h?.running || !h.projectPath || active.has(path.resolve(h.projectPath))) continue;
      h.running = false;
      await writeHistory(home, h);
      n += 1;
    } catch { /* skip unreadable */ }
  }
  return n;
}

let entrySeq = 0;
function makeEntry(kind, text, extra = {}) {
  entrySeq = (entrySeq + 1) % 1e6;
  return { id: `${Date.now().toString(36)}-${entrySeq.toString(36)}`, kind, text: String(text ?? ''), at: new Date().toISOString(), ...extra };
}

// ── Active runs ─────────────────────────────────────────────────────────────

/** resolved project path → Run */
const active = new Map();
export function isRunning(projectPath) { return !!projectPath && active.has(path.resolve(projectPath)); }
/** For the main process's save / autosave / delete guard (electron/ipc/project.ipc.ts). */
export const isAgentRunning = isRunning;

/** The run using this chat model (transportKey), on any album — one Gemini tab = one run. */
export function runUsing(tk) {
  for (const run of active.values()) if (run.transportKey === tk) return { projectPath: run.projectPath, transportKey: run.transportKey, albumName: run.albumName };
  return null;
}
/** The run using this MCP server — for its chat or for its pictures (Enhance job guard). */
export function runOnServer(server) {
  for (const run of active.values()) if (run.transportKey.startsWith(`mcp:${server}:`) || run.pictureServer === server) return { projectPath: run.projectPath, transportKey: run.transportKey, albumName: run.albumName };
  return null;
}
/** AgentApi.agentBusy: the run on `preferKey` if any, else any active run. */
export function agentBusy(preferKey) {
  const runs = [...active.values()];
  const r = runs.find((x) => x.transportKey === preferKey) || runs[0];
  return r ? { running: true, projectPath: r.projectPath, transportKey: r.transportKey } : { running: false };
}

/** The live history of a running album (fresher than the file), else the file; `running` is always live. */
export async function getHistory(home, projectPath) {
  const run = active.get(path.resolve(projectPath));
  const h = run ? JSON.parse(JSON.stringify(run.h)) : await readHistory(home, projectPath);
  h.running = isRunning(projectPath);
  return h;
}

/** Nothing of the old chat counts any more: its id, its messages, the pictures the model saw in it. */
function forgetChat(h) { h.chatId = ''; h.chatUrl = ''; h.apiMessages = []; h.lastReply = ''; h.unread = false; h.seenVersions = []; h.undone = false; }

/** Forget the chat (next message starts a new one); keeps the entries + an info line. */
export async function newChat(home, projectPath) {
  if (isRunning(projectPath)) throw new Error('The agent is still working on this album — stop it first.');
  const h = await readHistory(home, projectPath);
  forgetChat(h); h.running = false;
  h.entries.push(makeEntry('info', 'New chat: the next message starts a fresh conversation with the model.'));
  await writeHistory(home, h);
  return h;
}

export async function clearHistory(home, projectPath) {
  if (isRunning(projectPath)) throw new Error('The agent is still working on this album — stop it first.');
  const prev = await readHistory(home, projectPath);
  const h = emptyHistory(projectPath);
  // The undo copy belongs to the album, not to the transcript: keep it.
  if (prev.undoAvailable) { h.undoAvailable = true; h.lastRunAt = prev.lastRunAt; }
  await writeHistory(home, h);
  return h;
}

/** Atomic write next to the target (tmp + rename). */
async function writeAtomic(target, data) {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, target);
}

/**
 * AgentApi.agentUndoLastRun: put back the album copy taken just before the last run
 * (album + its .bak crash-recovery copy, both atomically), and the accept / reject decisions
 * about AI pictures made since then. Picture files stay. Refused while a run is active.
 */
export async function undoLastRun(home, projectPath) {
  const h = await readHistory(home, projectPath);
  if (isRunning(projectPath)) return { ok: false, message: 'The AI agent is still working on this album — stop it first.', history: { ...h, running: true } };
  const file = undoFile(home, projectPath);
  let data;
  try { data = await fs.readFile(file); } catch { data = null; }
  if (!h.undoAvailable || !data) {
    if (h.undoAvailable) { h.undoAvailable = false; await writeHistory(home, h); }
    return { ok: false, message: 'There is no AI run to undo for this album.', history: h };
  }
  let was;
  try { was = JSON.parse(data.toString('utf-8')); } catch { return { ok: false, message: 'The saved copy from before the last AI run is damaged; nothing was changed.', history: h }; }
  // Decisions first: once the album is back, a load must not bring an accepted picture back.
  let message = 'Restored the album to before the last AI run.';
  const statesFile = undoStatesFile(home, projectPath);
  let snap = null;
  try { snap = JSON.parse(await fs.readFile(statesFile, 'utf-8')); } catch { /* a run of an older build */ }
  if (snap?.folder) {
    try {
      // The run may have renamed the album: decisions after that carry the new name.
      let now = null; try { now = JSON.parse(await fs.readFile(projectPath, 'utf-8')); } catch { /* unreadable: the old name only */ }
      await restoreVersionStates(snap.folder, snap.states || {}, snap.at, [was.meta?.name, now?.meta?.name, ...(now?.meta?.formerNames || []).map((x) => x.name)]);
    } catch (e) {
      message += ` The AI pictures it accepted could not be undone (${e?.message || e}) — they may still show.`;
    }
  }
  await writeAtomic(projectPath, data);
  await writeAtomic(`${projectPath}.bak`, data);
  await fs.rm(file, { force: true });
  await fs.rm(statesFile, { force: true });
  h.undoAvailable = false;
  h.undone = true; // the next message tells the model
  h.entries.push(makeEntry('info', message));
  await writeHistory(home, h);
  return { ok: true, message, history: h };
}

/** Stop button. Resolves at once; the run finishes with outcome 'stopped' shortly after. */
export function stopRun(projectPath) {
  const run = active.get(path.resolve(projectPath));
  if (run) run.stop();
}

// ── Images ──────────────────────────────────────────────────────────────────

/** Image blocks of an MCP tool result → Buffers. */
function imagesOf(result) {
  const out = [];
  for (const b of result?.content || []) {
    if (b?.type === 'image' && b.data) out.push(Buffer.from(b.data, 'base64'));
    else if (b?.type === 'resource' && b.resource?.blob && /^image\//.test(b.resource.mimeType || '')) out.push(Buffer.from(b.resource.blob, 'base64'));
  }
  return out;
}
const textOf = (result) => (result?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();

/** For the model: long side ≤ 1024, JPEG q72 (smaller if still too big). → base64. */
async function modelImage(buf) {
  for (const [side, q] of [[1024, 72], [900, 62], [720, 55]]) {
    const out = await sharp(buf).rotate().resize(side, side, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: q }).toBuffer();
    const b64 = out.toString('base64');
    if (b64.length <= MAX_IMAGE_B64) return b64;
  }
  return null;
}
/** For the chat panel: ≤ 320 px wide JPEG data URL. */
async function panelImage(buf) {
  const out = await sharp(buf).rotate().resize(320, 320, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 68 }).toBuffer();
  return `data:image/jpeg;base64,${out.toString('base64')}`;
}

// ── Album context ───────────────────────────────────────────────────────────

async function albumInfo(projectPath, activePage) {
  let proj;
  try { proj = JSON.parse(await fs.readFile(projectPath, 'utf-8')); } catch (e) {
    throw new Error(e?.code === 'ENOENT' ? 'The album file does not exist (save the album first).' : 'The album file could not be read.');
  }
  const m = proj?.meta || {};
  const pageCount = Array.isArray(proj?.pages) ? proj.pages.length : 0;
  const ap = Number.isInteger(activePage) && activePage >= 0 && activePage < pageCount ? activePage : null;
  return {
    name: m.name || path.basename(projectPath, '.pebble'), path: projectPath, pageCount, sourceFolder: m.sourceFolder || '',
    activePage: ap, width: m.albumWidth, height: m.albumHeight, theme: m.theme,
    // Video pages (app add-on): the model is told to leave them alone (protocol.mjs albumLines).
    videoPages: (Array.isArray(proj?.pages) ? proj.pages : []).map((p, i) => (p?.type === 'video' ? i : -1)).filter((i) => i >= 0),
  };
}

// ── Privacy: no absolute paths to the model ──────────────────────────────────

/** [path, label] pairs, longest first: the Pebble folder, the album's photo folder, the home folder. */
function hiddenPaths(home, sourceFolder) {
  const pairs = [];
  const add = (p, label) => {
    if (!p) return;
    for (const v of new Set([path.resolve(p), (() => { try { return realpathSync(p); } catch { return ''; } })()])) if (v && v.length > 1) pairs.push([v, label]);
  };
  add(home, '<Pebble folder>');
  add(sourceFolder, '<photo folder>');
  add(os.homedir(), '~');
  return pairs.sort((a, b) => b[0].length - a[0].length);
}
/** Tool texts (pebble_guide prints the projects folder, get_project the photo folder…) with paths replaced. */
export function hidePaths(text, pairs = []) {
  let s = String(text ?? '');
  for (const [p, label] of pairs) s = s.split(p).join(label);
  return s;
}

// ── The run ─────────────────────────────────────────────────────────────────

/**
 * Start a run. Resolves with { runId, done } once it has STARTED (done = Promise of the outcome).
 * opts: { home, projectPath, text, ctx?: {activePage}, settings, emit(e),
 *         pebbleServer: {command, args, env}, transport (from createTransport / a fake) }.
 * The transport is closed at the end of the run.
 */
export async function startRun(opts) {
  const { home, projectPath, settings, emit = () => {} } = opts;
  const text = String(opts.text || '').trim();
  if (!text) throw new Error('Type a message for the agent.');
  if (!projectPath || !String(projectPath).endsWith('.pebble')) throw new Error('Save the album first: the agent works on the saved .pebble file.');
  const key = path.resolve(projectPath);
  if (active.has(key)) throw new Error('The AI agent is already working on this album — wait or stop it.');
  const busy = runUsing(transportKey(settings));
  if (busy) throw new Error(`The AI agent is already working on ${busy.albumName} — wait or stop it.`);
  if (!opts.transport) throw new Error('No chat model transport.');
  const run = new Run({ ...opts, text, emit });
  active.set(key, run); // (before the first await: two sends can't both get in)
  try {
    await run.init();
  } catch (e) {
    active.delete(key);
    opts.transport.close?.();
    throw e;
  }
  const done = run.loop().finally(() => active.delete(key));
  return { runId: run.runId, done };
}

class Run {
  constructor(o) {
    this.o = o;
    this.home = o.home;
    this.projectPath = o.projectPath;
    this.settings = o.settings;
    this.transport = o.transport;
    this.emit = o.emit;
    this.runId = `run_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    this.maxRounds = settings_(o.settings).maxRounds;
    this.maxCalls = settings_(o.settings).maxCallsPerRound;
    this.maxImagesB64 = (o.settings.transport === 'mcp' ? o.settings.mcp?.maxImagesKB || AGENT_DEFAULTS.maxImagesKB : 4000) * 1024;
    this.maxPictures = Number.isFinite(Number(o.settings.maxEnhancePerRun ?? undefined)) ? Number(o.settings.maxEnhancePerRun) : AGENT_DEFAULTS.maxEnhancePerRun;
    this.pictures = 0;
    this.imageCfg = null; // the Image generation provider (ai-provider.json), read at the start of the run
    this.pictureServer = null; // …its MCP server, when it is one (the same browser tab as an Enhance job)
    this.transportKey = transportKey(o.settings);
    this.albumName = path.basename(o.projectPath, '.pebble');
    this.stopped = false;
    this.inModelCall = false;
    this.inTool = null; // { started } while a Pebble tool call runs
    this.pebble = null;
    this.tools = [];
    this.h = null;
  }

  // ── events + history ──
  ev(e) { try { this.emit({ ...e, projectPath: this.projectPath, runId: this.runId }); } catch { /* a closed window */ } }
  save() { return writeHistory(this.home, this.h).catch(() => {}); }
  add(kind, text, extra) {
    const entry = makeEntry(kind, text, extra);
    this.h.entries.push(entry);
    this.ev({ type: 'entry', entry });
    this.save();
    return entry;
  }
  state(state, round, detail) { this.ev({ type: 'state', state, round, ...(detail ? { detail } : {}) }); }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.state('stopping', this.round || 0);
    if (this.inModelCall) this.transport.abort?.();
    // A tool call still running ~3 s after Stop: kill the tool-server child (every write is an
    // atomic tmp + rename, so the album file is never half-written). The call returns an error.
    const t = this.inTool;
    if (t) {
      setTimeout(() => { if (this.inTool === t) { this.killedTool = true; this.pebble?.close(); } }, Math.max(0, 3000 - (Date.now() - t.started))).unref?.();
    }
  }

  async init() {
    const h = await readHistory(this.home, this.projectPath);
    const lastKind = h.entries[h.entries.length - 1]?.kind;
    this.isAnswer = lastKind === 'ask';
    this.album = await albumInfo(this.projectPath, this.o.ctx?.activePage);
    const tk = transportKey(this.settings);
    if (h.transportKey !== tk) {
      if (h.chatId || h.apiMessages?.length) h.entries.push(makeEntry('info', 'New chat started (the chat model changed).'));
      forgetChat(h); h.transportKey = tk;
    }
    // A chat that was told other rules / tools (an older Pebble) can't use the new ones.
    if ((h.protocol || 1) !== PROTOCOL_VERSION && (h.chatId || h.apiMessages?.length)) {
      forgetChat(h);
      h.entries.push(makeEntry('info', 'New chat started (the agent has new tools or reply rules).'));
    }
    h.protocol = PROTOCOL_VERSION;
    h.seenVersions = Array.isArray(h.seenVersions) ? h.seenVersions : [];
    this.newChat = this.settings.transport === 'api' ? !h.apiMessages.length : !h.chatId;
    if (this.newChat) this.isAnswer = false; // the question was asked in a chat the model no longer has
    // How the previous run ended, if it did not finish (stored in the file only; not in the contract).
    this.interrupted = !this.newChat && ['stopped', 'limit', 'error'].includes(h.lastOutcome) ? h.lastOutcome : '';
    this.album.name = this.album.name || this.albumName;
    this.albumName = this.album.name;
    // Undo: the album exactly as it is before the first tool call of this run.
    const undo = undoFile(this.home, this.projectPath);
    await fs.mkdir(path.dirname(undo), { recursive: true });
    await writeAtomic(undo, await fs.readFile(this.projectPath));
    const at = new Date().toISOString(); const folder = this.album.sourceFolder;
    await writeAtomic(undoStatesFile(this.home, this.projectPath), JSON.stringify({ folder, at, states: folder ? await readVersionStates(folder) : {} }));
    try { this.imageCfg = await readProviderConfig(this.home); } catch (e) { this.imageCfgError = e.message; }
    if (this.maxPictures > 0 && this.imageCfg?.provider === 'mcp') this.pictureServer = this.imageCfg.mcp?.server || null;
    h.undoAvailable = true;
    h.running = true; h.runId = this.runId;
    this.h = h;
    await writeHistory(this.home, h);
    this.pathsToHide = hiddenPaths(this.home, this.album.sourceFolder);
  }

  /** ONE Pebble tool-server child for the run (restarted if it died). */
  async ensurePebble() {
    if (this.pebble && !this.pebble.exited) return this.pebble;
    this.pebble?.close();
    const c = new StdioMcpClient({ name: 'pebble-album', ...this.o.pebbleServer });
    c.scrub = (m) => String(m ?? '').slice(0, 800); // no secrets in its env; keep paths readable
    await c.start();
    this.pebble = c;
    return c;
  }

  async loop() {
    let outcome = 'error';
    try {
      outcome = await this.body();
    } catch (e) {
      if (this.stopped || e?.stopped) { this.add('info', 'Stopped by you.'); outcome = 'stopped'; } else { this.add('error', e?.message || String(e)); outcome = 'error'; }
    } finally {
      try { this.transport.close?.(); } catch { /* ignore */ }
      try { this.pebble?.close(); } catch { /* ignore */ }
      this.h.running = false;
      this.h.lastOutcome = outcome;
      this.h.lastRunAt = new Date().toISOString();
      await this.save();
      this.state('idle', this.round || 0);
      this.ev({ type: 'finished', outcome });
    }
    return outcome;
  }

  async body() {
    if (this.newChat && this.h.entries.length && this.h.entries[this.h.entries.length - 1].kind !== 'info') this.add('info', 'New chat started.');
    this.add('user', this.o.text);
    this.round = 0;
    this.state('thinking', 0, 'starting the album tools');
    const pebble = await this.ensurePebble();
    this.tools = await pebble.listTools();
    this.toolByName = new Map(this.tools.map((t) => [t.name, t]));
    const known = new Set([...this.tools.map((t) => t.name), DESCRIBE_TOOLS.name]);

    let message = this.newChat
      ? buildFirstMessage({ album: this.album, catalogue: compactCatalogue(this.tools, this.picturesOff() ? ['enhance_photo'] : []), maxPictures: this.picturesOff() ? 0 : this.maxPictures, text: this.o.text, maxCalls: this.maxCalls, isAnswer: this.isAnswer })
      : buildFollowUpMessage({ album: this.album, text: this.o.text, maxCalls: this.maxCalls, isAnswer: this.isAnswer, interrupted: this.interrupted, undone: !!this.h.undone });
    let images = [];
    let showing = []; // AI versions whose picture is attached to the message being sent
    let bad = 0;
    let retryNote = ''; // shown in the panel status while Pebble asks again after an unusable reply

    for (;;) {
      if (this.stopped) { this.add('info', 'Stopped by you.'); return 'stopped'; }
      if (this.round >= this.maxRounds) { this.add('error', `Stopped after ${this.maxRounds} model replies (the round limit in Settings).`); return 'limit'; }
      this.round += 1;
      const round = this.round;
      this.state('thinking', round, retryNote || undefined);

      // ── model call ──
      this.inModelCall = true;
      // An earlier message whose answer we never read (Stop, an error): its late answer may sit in the
      // chat, so the transport can't tell it from the next one (null = don't recover by polling).
      const lastReply = this.h.unread ? null : this.h.lastReply || '';
      this.h.unread = true;
      this.save();
      let r;
      try {
        r = await this.transport.send(
          { text: message, images, chatId: this.h.chatId, lastReply, apiMessages: this.h.apiMessages },
          (detail) => this.state('thinking', round, retryNote ? `${retryNote} · ${detail}` : detail),
        );
      } finally { this.inModelCall = false; }
      if (this.stopped) { this.add('info', 'Stopped by you.'); return 'stopped'; }
      if (r.chatId && r.chatId !== this.h.chatId) this.h.chatId = r.chatId;
      if (r.chatUrl) this.h.chatUrl = r.chatUrl;
      // Answered: the model has now seen what was attached, and knows about an undo.
      this.h.unread = false;
      this.h.lastReply = String(r.text || '').slice(0, 60_000);
      this.h.seenVersions = [...new Set([...this.h.seenVersions, ...showing])].slice(-200);
      showing = [];
      this.h.undone = false;
      if (this.settings.transport === 'api') {
        this.h.apiMessages.push({ role: 'user', text: message }, { role: 'assistant', text: String(r.text || '') });
      }
      this.save();

      // ── reply ──
      const parsed = parseAgentReply(r.text, { maxCalls: this.maxCalls, knownTools: known });
      if (!parsed.ok) {
        bad += 1;
        // Keep what actually came back, so a format failure can be diagnosed (by the user or an agent)
        // from the panel ("What Pebble received") or the history file, without guessing.
        const raw = replyExcerpt(r.text, RAW_REPLY_CHARS);
        const prev = Array.isArray(this.h.badReplies) ? this.h.badReplies : [];
        this.h.badReplies = [...prev, { at: new Date().toISOString(), round, problem: parsed.problem, length: String(r.text || '').length, text: raw }].slice(-KEEP_BAD_REPLIES);
        if (bad >= MAX_BAD_REPLIES) {
          this.add('error', `The model did not answer in the expected format ${MAX_BAD_REPLIES} times in a row (${parsed.problem}) — try again or start a new chat.`, { round, raw });
          return 'error';
        }
        retryNote = `last reply not readable — asking again (${bad}/${MAX_BAD_REPLIES - 1})`;
        message = buildCorrectionMessage(parsed.problem, this.maxCalls);
        images = [];
        continue;
      }
      bad = 0;
      retryNote = '';
      const reply = parsed.reply;
      if (reply.done) { this.add('done', reply.summary, { round }); return 'done'; }
      if (reply.ask) { this.add('ask', reply.ask, { round }); return 'ask'; }
      if (reply.note) this.add('note', reply.note, { round });

      // ── tool calls, strictly one at a time ──
      const results = [];
      const wrote = [];
      for (const call of reply.calls) {
        if (this.stopped) break;
        this.add('tool_call', summariseArgs(call.tool, call.args), { tool: call.tool, callId: call.id, round });
        this.state('running_tool', round, call.tool);
        const res = await this.execTool(call, (detail) => { if (!this.stopped) this.state('running_tool', round, `${call.tool} — ${detail}`); });
        let panel;
        if (res.images.length) {
          panel = [];
          for (const b of res.images.slice(0, 4)) { try { panel.push(await panelImage(b)); } catch { /* skip */ } }
        }
        const shown = res.text.length > LIMITS.panelTextChars ? `${res.text.slice(0, LIMITS.panelTextChars)}…` : res.text;
        this.add('tool_result', shown || (res.ok ? 'ok' : 'error'), { tool: call.tool, callId: call.id, ok: res.ok, round, ...(panel?.length ? { images: panel } : {}) });
        results.push({ ...res, id: call.id, tool: call.tool });
        if (res.ok && !isReadOnlyTool(call.tool)) wrote.push(call.tool);
      }
      if (wrote.length) this.ev({ type: 'project_changed', tools: [...new Set(wrote)] });
      if (this.stopped) { this.add('info', 'Stopped by you.'); return 'stopped'; }

      // ── results back to the same chat (images within the size budget) ──
      images = [];
      showing = [];
      let budget = this.maxImagesB64;
      const sendImages = !!this.transport.supportsImages;
      for (const res of results) {
        res.attached = []; res.dropped = 0;
        for (const [k, b] of res.images.entries()) {
          if (!sendImages) { res.dropped += 1; res.droppedReason = 'this chat model takes text only'; continue; }
          let b64 = null;
          try { b64 = await modelImage(b); } catch { /* unreadable image */ }
          if (!b64 || b64.length > budget || images.length >= MAX_IMAGES_PER_MESSAGE) { res.dropped += 1; continue; }
          budget -= b64.length;
          images.push({ data: b64, mime: 'image/jpeg' });
          res.attached.push(images.length);
          if (k === 0 && res.shows) showing.push(res.shows); // (image 0 = the whole picture, not the face sheet)
        }
      }
      message = buildResultsMessage(round, results, { maxCalls: this.maxCalls });
    }
  }

  /** Why enhance_photo cannot be used in this run ('' = it can). */
  picturesOff() {
    if (this.maxPictures <= 0) return 'AI pictures are turned off for the album agent (AI settings → Album agent → Max AI pictures). Tell the user if they asked for one.';
    if (!this.imageCfg) return `No image provider is set up${this.imageCfgError ? ` (${this.imageCfgError})` : ''}. Tell the user: AI settings → Image generation.`;
    return '';
  }

  /**
   * Why this enhance_decide accept must wait ('' = fine): the model may accept a version only after
   * a message with its picture was answered — not in the reply that makes it, not unseen.
   */
  async acceptUnseen({ filename, version }) {
    if (!this.transport.supportsImages) return 'you cannot see pictures in this chat, so you cannot accept one. Tell the user it is ready: select the photo in the album and choose it under "AI versions".';
    let rel = '';
    try {
      const proj = JSON.parse(await fs.readFile(this.projectPath, 'utf-8'));
      const rec = (proj.imageRegistry || []).find((x) => x.relativePath === filename || x.filename === filename);
      const list = rec ? versionsByPhoto(proj, await listResults(proj.meta.sourceFolder)).by.get(rec.relativePath) || [] : [];
      rel = findVersion(list, version)?.relativePath || '';
    } catch { /* the tool itself reports it */ }
    if (!rel || this.h.seenVersions.includes(rel)) return ''; // unknown photo / version: the tool's own error is clearer
    return `Look at the preview first; decide in your next reply. (You have not seen ${version} yet — if its picture was not attached, call enhance_view {"filename":${JSON.stringify(filename)},"version":${JSON.stringify(version)}}.)`;
  }

  /** Run ONE call → { ok, text, images: Buffer[] }. Never throws. `onDetail` = progress text for the panel. */
  async execTool(call, onDetail = () => {}) {
    const { tool, args } = call;
    if (tool === DESCRIBE_TOOLS.name) {
      const r = describeTools(this.tools, args?.names);
      return { ok: r.ok, text: r.text, images: [] };
    }
    if (isDeniedTool(tool)) return { ok: false, text: `Error: ${tool} is not available to the album agent.`, images: [] };
    const def = this.toolByName.get(tool);
    if (!def) return { ok: false, text: `Error: unknown tool "${tool}".`, images: [] };
    if (tool === 'enhance_decide' && args?.decision === 'accept') {
      const why = await this.acceptUnseen(args);
      if (why) return { ok: false, text: `Error: ${why}`, images: [] };
    }
    let timeout = TOOL_TIMEOUT_MS;
    const picture = tool === 'enhance_photo';
    if (picture) {
      const off = this.picturesOff();
      if (off) return { ok: false, text: `Error: ${off}`, images: [] };
      if (this.pictures >= this.maxPictures) {
        return { ok: false, text: `Error: the limit of ${this.maxPictures} AI picture${this.maxPictures === 1 ? '' : 's'} per request is reached. Finish with what you have: decide on the versions you made (enhance_decide), then reply done and tell the user what is left.`, images: [] };
      }
      timeout = (this.imageCfg.provider === 'mcp' ? Number(this.imageCfg.mcp?.timeoutSec) || 300 : API_PICTURE_SEC) * 1000 + ENHANCE_EXTRA_MS;
    }
    // A picture counts once the provider was asked for it (stage 1) — a wrong file name does not.
    let counted = false;
    const onProgress = picture ? (stage, message) => {
      if (stage >= 1 && !counted) { counted = true; this.pictures += 1; }
      if (message) onDetail(message);
    } : undefined;
    try {
      const pebble = await this.ensurePebble();
      this.inTool = { started: Date.now() };
      const result = await pebble.callTool(tool, forceProjectArg(def, args, this.projectPath), timeout, onProgress);
      let text = hidePaths(textOf(result), this.pathsToHide);
      const shows = !result?.isError && (picture || tool === 'enhance_view') ? versionIn(text) : '';
      if (tool === 'enhance_provider_status') text = withoutKeyHint(text);
      return { ok: !result?.isError, text, images: imagesOf(result), ...(shows ? { shows } : {}) };
    } catch (e) {
      // No answer (time-out, crash): end that server, so a late finish can't save over later calls.
      if (!this.killedTool) { this.pebble?.close(); this.pebble = null; }
      if (this.killedTool) return { ok: false, text: 'Error: cancelled by Stop (the tool did not finish).', images: [] };
      return { ok: false, text: hidePaths(`Error: ${e?.message || String(e)}`, this.pathsToHide), images: [] };
    } finally { this.inTool = null; }
  }
}

/** The AI version a tool result shows: enhance_photo → `file`, enhance_view → `path`. */
function versionIn(text) {
  try { const j = JSON.parse(text); const p = String(j.file || j.path || ''); return /^ai-(generated|edited)\//.test(p) ? p : ''; } catch { return ''; }
}
/** enhance_provider_status: the chat model has no use for a piece of the user's key. */
function withoutKeyHint(text) {
  try { const j = JSON.parse(text); delete j.keyHint; return JSON.stringify(j, null, 2); } catch { return text.replace(/"keyHint":\s*("[^"]*"|null),?/g, ''); }
}

function settings_(s) {
  return {
    maxRounds: Number(s?.maxRounds) > 0 ? Number(s.maxRounds) : AGENT_DEFAULTS.maxRounds,
    maxCallsPerRound: Number(s?.maxCallsPerRound) > 0 ? Number(s.maxCallsPerRound) : AGENT_DEFAULTS.maxCallsPerRound,
  };
}

/**
 * Settings → "Test": one "Reply with exactly: OK" through the transport, in a NEW chat
 * (no album involved). → AgentTestResult.
 */
export async function testTransport(transport) {
  const started = Date.now();
  try {
    const r = await transport.send({ text: 'Reply with exactly: OK', images: [], chatId: '', apiMessages: [] });
    const reply = String(r.text || '').trim();
    const elapsedMs = Date.now() - started;
    const secs = (elapsedMs / 1000).toFixed(1);
    if (!reply) return { ok: false, message: `The model answered with no text (${secs} s).`, elapsedMs, chatUrl: r.chatUrl || undefined };
    const okReply = /\bOK\b/i.test(reply);
    return {
      ok: true,
      message: okReply ? `The model replied "OK" in ${secs} s.` : `The model replied in ${secs} s, but not with "OK": ${reply.slice(0, 120)}`,
      elapsedMs, chatUrl: r.chatUrl || undefined,
    };
  } catch (e) {
    return { ok: false, message: e?.message || String(e), elapsedMs: Date.now() - started };
  } finally {
    try { transport.close?.(); } catch { /* ignore */ }
  }
}
