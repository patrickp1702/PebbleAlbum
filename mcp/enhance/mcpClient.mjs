/**
 * mcpClient.mjs — a minimal MCP *client* over stdio, plus the "MCP" image provider.
 * -----------------------------------------------------------------------------
 * Lets the Enhance provider edit a photo through ANY MCP server's image tool (the
 * user's main case: the TabBridge Gemini connector's `Gemini__image`) instead of an
 * HTTP image API with a key. Used by providers.mjs (generation + test), by the app
 * (electron/ipc/enhance.ipc.ts: list tools, sample edit) and therefore by the
 * Pebble MCP server's `enhance_generate`.
 *
 * Wire format: newline-delimited JSON-RPC 2.0 on the child's stdin/stdout —
 * `initialize` → `notifications/initialized` → `tools/list` / `tools/call`.
 * One child process per operation, killed afterwards.
 *
 * Secrets: a server's env (and its command line) can carry tokens. They are never
 * logged; error messages are scrubbed of every env value before they leave here.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import sharp from 'sharp';

const PROTOCOL_VERSION = '2025-06-18';
const START_TIMEOUT_MS = 25_000;
const LIST_TIMEOUT_MS = 30_000;

/** Extra PATH entries: an app started from Finder gets a bare PATH without Homebrew/node. */
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

function scrubWith(server) {
  const secrets = Object.values(server?.env || {}).map(String).filter((v) => v.length >= 6);
  return (msg) => {
    let s = String(msg ?? '');
    for (const v of secrets) s = s.split(v).join('[secret]');
    return s.replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[secret]').slice(0, 800);
  };
}

/**
 * Every running child. A process that ends while a call is in flight (the Pebble MCP server
 * being stopped during a generation) must take its connector down with it: SIGTERM lets
 * TabBridge's script withdraw the pending request.
 */
const live = new Set();
const killLive = (signal) => { for (const p of live) { try { p.kill(signal); } catch { /* gone */ } } };
process.once('exit', () => killLive('SIGTERM'));
/** Orderly shutdown: SIGTERM all children, wait up to `ms`, then SIGKILL what is left. */
export async function closeAllMcpClients(ms = 1200) {
  killLive('SIGTERM');
  for (const until = Date.now() + ms; live.size && Date.now() < until;) await new Promise((r) => { setTimeout(r, 25); }); // eslint-disable-line no-await-in-loop
  killLive('SIGKILL');
}

export class StdioMcpClient {
  /** @param {{name?:string, command:string, args?:string[], env?:Record<string,string>, cwd?:string}} server */
  constructor(server) {
    this.server = server;
    this.scrub = scrubWith(server);
    this.proc = null;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.stderrTail = '';
    this.exited = null;
    this.serverInfo = null;
  }

  label() { return this.server?.name ? `MCP server "${this.server.name}"` : 'MCP server'; }

  async start() {
    const s = this.server;
    if (!s || !String(s.command || '').trim()) throw new Error('The MCP server has no command.');
    const envPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const p of EXTRA_PATH) if (!envPath.includes(p)) envPath.push(p);
    // The Pebble MCP server may itself run under ELECTRON_RUN_AS_NODE — don't leak that into
    // a child unless the server entry asks for it explicitly.
    const base = { ...process.env };
    delete base.ELECTRON_RUN_AS_NODE;
    const env = { ...base, PATH: envPath.join(path.delimiter), ...(s.env || {}) };
    await new Promise((resolve, reject) => {
      let settled = false;
      try {
        this.proc = spawn(s.command, Array.isArray(s.args) ? s.args.map(String) : [], {
          cwd: s.cwd || undefined, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        });
      } catch (e) { reject(new Error(`${this.label()}: could not start — ${this.scrub(e.message)}`)); return; }
      this.proc.once('spawn', () => { settled = true; resolve(); });
      this.proc.once('error', (e) => {
        const msg = e?.code === 'ENOENT' ? `command "${path.basename(s.command)}" not found` : e.message;
        const err = new Error(`${this.label()}: could not start — ${this.scrub(msg)}`);
        if (!settled) { settled = true; reject(err); }
        this.failAll(err);
      });
    });
    const child = this.proc;
    live.add(child);
    child.once('exit', () => live.delete(child));
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this.onData(d));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => { this.stderrTail = (this.stderrTail + d).slice(-1500); });
    this.proc.stdin.on('error', () => { /* EPIPE after the child died — reported via exit */ });
    this.proc.once('exit', (code, signal) => {
      this.exited = { code, signal };
      const tail = this.stderrTail.trim().split('\n').slice(-3).join(' · ');
      this.failAll(new Error(`${this.label()} exited (${signal || `code ${code}`})${tail ? ` — ${this.scrub(tail)}` : ''}`));
    });
    const init = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'pebble-album-enhance', version: '1.0.0' },
    }, START_TIMEOUT_MS);
    this.serverInfo = init?.serverInfo || null;
    this.notify('notifications/initialized');
    return init;
  }

  onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; } // servers sometimes print banners on stdout
      if (m && m.id !== undefined && m.id !== null && (m.result !== undefined || m.error !== undefined)) {
        const p = this.pending.get(m.id);
        if (!p) continue;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error(`${this.label()}: ${this.scrub(m.error.message || JSON.stringify(m.error))}`));
        else p.resolve(m.result);
      } else if (m && m.method === 'notifications/progress') {
        const p = this.pending.get(m.params?.progressToken);
        try { p?.onProgress?.(Number(m.params.progress) || 0, String(m.params.message ?? '')); } catch { /* listener's problem */ }
      } else if (m && m.method && m.id !== undefined && m.id !== null) {
        // A request from the server (ping, roots/list, sampling…): answer politely.
        const reply = m.method === 'ping' ? { jsonrpc: '2.0', id: m.id, result: {} }
          : m.method === 'roots/list' ? { jsonrpc: '2.0', id: m.id, result: { roots: [] } }
            : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Not supported by this client' } };
        this.write(reply);
      }
    }
  }

  write(obj) {
    if (!this.proc || this.exited) return;
    try { this.proc.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* reported via exit */ }
  }

  notify(method, params) { this.write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); }

  request(method, params, timeoutMs, onProgress) {
    if (this.exited) return Promise.reject(new Error(`${this.label()} is not running.`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label()}: no answer to ${method} after ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, onProgress });
      this.write({ jsonrpc: '2.0', id, method, params: { ...(params ?? {}), ...(onProgress ? { _meta: { progressToken: id } } : {}) } });
    });
  }

  failAll(err) {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(err); this.pending.delete(id); }
  }

  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await this.request('tools/list', cursor ? { cursor } : {}, LIST_TIMEOUT_MS);
      for (const t of r?.tools || []) tools.push({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || { type: 'object', properties: {} } });
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  /** `onProgress(progress, message)` — asks the server for progress notifications. */
  callTool(name, args, timeoutMs, onProgress) { return this.request('tools/call', { name, arguments: args }, timeoutMs, onProgress); }

  close() {
    this.failAll(new Error(`${this.label()} was closed.`));
    const p = this.proc;
    if (!p || this.exited) return;
    try { p.stdin.end(); } catch { /* ignore */ }
    try { p.kill('SIGTERM'); } catch { /* ignore */ }
    const t = setTimeout(() => { try { if (!this.exited) p.kill('SIGKILL'); } catch { /* ignore */ } }, 2000);
    t.unref?.();
  }
}

/** Connect, run `fn(client)`, always close. */
export async function withMcpClient(server, fn) {
  const c = new StdioMcpClient(server);
  try {
    await c.start();
    return await fn(c);
  } finally { c.close(); }
}

/** tools/list of a server → [{ name, description, inputSchema }]. */
export async function listMcpTools(server) {
  return withMcpClient(server, (c) => c.listTools());
}

// ── Tool presets ────────────────────────────────────────────────────────────

/** Defaults for well-known image tools. Matched by tool name. */
export const MCP_TOOL_PRESETS = [
  {
    match: /(^|__)Gemini__image$|^Gemini__image$/,
    label: 'Gemini (TabBridge)',
    imageArg: 'image',
    promptArg: 'prompt',
    followUpArg: 'chatId',
    // 60 s < the connector's own 90 s request limit: a slow image comes back as "pending"
    // with a chatId (which Pebble follows up) instead of the whole request timing out.
    args: { format: 'png', maxDimension: 2048, timeoutSeconds: 60, output: 'inline', imageTool: true },
    maxImageKB: 700,
    timeoutSec: 300,
    note: 'Runs in your signed-in Gemini tab — every edit adds a chat to your Gemini history.',
  },
  {
    match: /(^|__)ChatGPT__image$|^ChatGPT__image$/,
    label: 'ChatGPT (TabBridge)',
    imageArg: 'image',
    promptArg: 'prompt',
    followUpArg: 'chatId',
    args: { format: 'png', timeoutSeconds: 75, output: 'inline' },
    maxImageKB: 700,
    timeoutSec: 420,
    note: 'Runs in your signed-in ChatGPT tab (1–2 min per image) — each edit adds a chat to your ChatGPT history and counts against its image allowance.',
  },
];
export function presetForTool(toolName) {
  return MCP_TOOL_PRESETS.find((p) => p.match.test(String(toolName || ''))) || null;
}

const IMAGE_NAMES = ['image', 'input_image', 'inputImage', 'image_url', 'imageUrl', 'image_base64', 'imageBase64', 'source_image', 'images', 'file'];
const PROMPT_NAMES = ['prompt', 'instruction', 'instructions', 'text', 'message', 'query', 'description', 'edit'];

/** Best guesses for the image / prompt arguments of an arbitrary tool schema. */
export function guessToolArgs(tool) {
  const props = tool?.inputSchema?.properties || {};
  const names = Object.keys(props);
  const pick = (cands, test) => cands.find((n) => names.includes(n)) || names.find(test) || '';
  const imageArg = pick(IMAGE_NAMES, (n) => /image|photo|picture/i.test(n) || /image/i.test(props[n]?.description || ''));
  const promptArg = pick(PROMPT_NAMES, (n) => n !== imageArg && /prompt|instruct|text|message/i.test(n));
  const followUpArg = names.includes('chatId') ? 'chatId' : names.find((n) => /^(chat|conversation|session|job|task)_?id$/i.test(n)) || '';
  return { imageArg, promptArg, followUpArg };
}

// ── Generation through an MCP tool ─────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Re-encode `image` so its base64 stays under `maxKB` (Gemini's tab bridge caps
 * input around 700 KB): JPEG, stepping quality then size down. Returns {buffer, mime}.
 */
export async function fitImage(image, maxKB) {
  const limit = Math.max(40, Number(maxKB) || 700) * 1024 * 0.75; // base64 inflates by 4/3
  if (image.length <= limit) {
    const m = await sharp(image).metadata().catch(() => ({}));
    if (m.format === 'jpeg' || m.format === 'png' || m.format === 'webp') return { buffer: image, mime: `image/${m.format}` };
  }
  const meta = await sharp(image).metadata();
  let w = meta.width || 2048; let h = meta.height || 2048;
  for (let round = 0; round < 12; round += 1) {
    for (const q of [90, 82, 74]) {
      // eslint-disable-next-line no-await-in-loop
      const buf = await sharp(image).resize(w, h, { fit: 'inside', withoutEnlargement: true }).removeAlpha().jpeg({ quality: q, mozjpeg: true }).toBuffer();
      if (buf.length <= limit) return { buffer: buf, mime: 'image/jpeg' };
    }
    w = Math.max(256, Math.round(w * 0.82)); h = Math.max(256, Math.round(h * 0.82));
  }
  throw new Error(`Could not shrink the photo under ${maxKB} KB.`);
}

/** The JSON summary a tool returned (text block or structuredContent), if any. */
function summaryOf(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  for (const b of result?.content || []) {
    if (b?.type !== 'text' || !b.text) continue;
    const t = String(b.text).trim();
    if (!t.startsWith('{')) continue;
    try { return JSON.parse(t); } catch { /* not JSON */ }
  }
  return null;
}
function textOf(result) {
  return (result?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join(' ').trim();
}
/** First image in a tool result → { buffer, mime } | null. */
function imageOf(result) {
  for (const b of result?.content || []) {
    if (b?.type === 'image' && b.data) return { buffer: Buffer.from(b.data, 'base64'), mime: b.mimeType || 'image/png' };
    if (b?.type === 'resource' && b.resource?.blob && /^image\//.test(b.resource.mimeType || '')) {
      return { buffer: Buffer.from(b.resource.blob, 'base64'), mime: b.resource.mimeType };
    }
    if (b?.type === 'text' && /data:image\/[a-z+]+;base64,/i.test(b.text || '')) {
      const m = /data:(image\/[a-z+]+);base64,([A-Za-z0-9+/=]+)/i.exec(b.text);
      if (m) return { buffer: Buffer.from(m[2], 'base64'), mime: m[1] };
    }
  }
  return null;
}
/** Find the follow-up id (e.g. chatId) anywhere shallow in the summary. */
function followUpIdOf(summary, key) {
  if (!summary || !key) return null;
  if (summary[key] != null && summary[key] !== '') return String(summary[key]);
  for (const v of Object.values(summary)) if (v && typeof v === 'object' && v[key] != null && v[key] !== '') return String(v[key]);
  return null;
}
function isPending(summary) {
  const s = String(summary?.status || summary?.state || '').toLowerCase();
  return ['pending', 'running', 'queued', 'in_progress', 'processing', 'working'].includes(s);
}

/** Coerce the saved extra-argument values to the schema's types ("2048" → 2048). */
export function coerceArgs(args, schemaProps) {
  const out = {};
  for (const [k, raw] of Object.entries(args || {})) {
    if (raw === undefined || raw === null || raw === '') continue;
    const type = schemaProps?.[k]?.type;
    const t = Array.isArray(type) ? type[0] : type;
    let v = raw;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (t === 'number' || t === 'integer') { const n = Number(s); if (Number.isFinite(n)) v = t === 'integer' ? Math.round(n) : n; }
      else if (t === 'boolean') { if (/^(true|1|yes|on)$/i.test(s)) v = true; else if (/^(false|0|no|off)$/i.test(s)) v = false; }
      else if (t === 'array' || t === 'object') { try { v = JSON.parse(s); } catch { v = s; } }
      else v = s;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Edit `req.image` with `req.prompt` through the configured MCP tool.
 * @param {object} mcp     the provider's mcp settings (tool, imageArg, promptArg, followUpArg, args, maxImageKB, timeoutSec, imageEncoding)
 * @param {object} server  the resolved server ({ name, command, args, env, cwd })
 * @param {{image:Buffer, images?:Buffer[], prompt:string, followUpId?:string, noImage?:boolean}} req
 *   `images` (2+) = merge: all in ONE call. `followUpId` = continue that chat (sent as `mcp.followUpArg` on the first call);
 *   `noImage` = omit the image argument (a follow-up edits the tool's own last image).
 * @param {(msg:string)=>void} [onStatus]
 * @returns {Promise<{buffer:Buffer, mime:string, note?:string, followUpId?:string}>}
 */
export async function mcpGenerate(mcp, server, req, onStatus = () => {}) {
  if (!mcp?.tool) throw new Error('No MCP tool chosen.');
  if (!mcp.imageArg || !mcp.promptArg) throw new Error('Choose the image and prompt arguments of the MCP tool (Advanced).');
  const deadline = Date.now() + Math.max(30, Number(mcp.timeoutSec) || 300) * 1000;
  return withMcpClient(server, async (c) => {
    const tools = await c.listTools();
    const tool = tools.find((t) => t.name === mcp.tool);
    if (!tool) throw new Error(`${c.label()} has no tool "${mcp.tool}" (it has: ${tools.map((t) => t.name).join(', ') || 'none'}).`);
    const props = tool.inputSchema?.properties || {};
    const extra = coerceArgs(mcp.args, props);
    delete extra[mcp.imageArg]; delete extra[mcp.promptArg];
    if (mcp.followUpArg) delete extra[mcp.followUpArg];
    const typeOf = (n) => (Array.isArray(props[n]?.type) ? props[n].type[0] : props[n]?.type);
    const encode = (f) => { const b = f.buffer.toString('base64'); return mcp.imageEncoding === 'base64' ? b : `data:${f.mime};base64,${b}`; };
    const noImage = !!req.noImage;
    const all = noImage ? [] : Array.isArray(req.images) && req.images.length > 1 ? req.images : [req.image];
    const fittedAll = [];
    // ONE budget for the whole call: bridges like TabBridge pass the request through Chrome
    // native messaging (≈1 MB per message) — 3 × 700 KB was silently dropped. Merges share it.
    const perImageKB = Math.max(120, Math.floor((mcp.maxImageKB || 700) / Math.max(1, all.length)));
    for (const b of all) fittedAll.push(await fitImage(b, perImageKB)); // eslint-disable-line no-await-in-loop
    const fitted = fittedAll[0];
    const imgType = typeOf(mcp.imageArg);
    const args = { ...extra, [mcp.promptArg]: req.prompt };
    if (!noImage) { const imgVal = encode(fitted); args[mcp.imageArg] = imgType === 'array' ? [imgVal] : imgVal; }
    if (req.followUpId && mcp.followUpArg) args[mcp.followUpArg] = String(req.followUpId);
    if (fittedAll.length > 1) {
      // Merge: every photo in the SAME call. The image argument itself may be a list (then all
      // go there); else photo 1 → the image argument and the rest → a list argument.
      const vals = fittedAll.map(encode);
      const listArg = imgType === 'array' ? mcp.imageArg
        : Object.keys(props).find((n) => n !== mcp.imageArg && typeOf(n) === 'array' && /image|photo|picture|file/i.test(n));
      if (!listArg) throw new Error(`${mcp.tool} takes only one image ("${mcp.imageArg}") — merging needs a tool with a list of images (e.g. Gemini__image "images").`);
      if (listArg === mcp.imageArg) args[mcp.imageArg] = vals;
      else {
        // A separate list is "further" images (Gemini__image: "Optional further input images …
        // up to 10 in total"): photo 1 stays in the image argument, photos 2…N go in the list.
        args[mcp.imageArg] = vals[0];
        args[listArg] = vals.slice(1);
      }
    }
    if (!noImage && mcp.imageEncoding === 'base64' && props.mimeType && !args.mimeType) args.mimeType = fitted.mime;
    // Per-call wait: the tool's own timeout argument (if any) + slack; never past the deadline.
    const toolWait = Number(extra.timeoutSeconds ?? extra.timeout ?? 0) || 0;
    const callMs = () => Math.max(15_000, Math.min(deadline - Date.now(), (toolWait ? toolWait + 30 : 180) * 1000));

    onStatus(noImage
      ? `Continuing the chat with ${mcp.tool}…`
      : fittedAll.length > 1
      ? `Sending ${fittedAll.length} photos (${Math.round(fittedAll.reduce((s, f) => s + f.buffer.length, 0) / 1024)} KB) to ${mcp.tool}…`
      : `Sending the photo (${Math.round(fitted.buffer.length / 1024)} KB) to ${mcp.tool}…`);
    let result = await c.callTool(mcp.tool, args, callMs());
    let polls = 0;
    let lastId = null;
    for (;;) {
      if (result?.isError) throw new Error(`${mcp.tool}: ${c.scrub(textOf(result) || 'the tool reported an error')}`);
      const img = imageOf(result);
      const summary = summaryOf(result);
      const id = followUpIdOf(summary, mcp.followUpArg);
      if (id) lastId = id;
      if (img) {
        const out = { ...img, note: `via MCP ${server.name || ''} ${mcp.tool}${polls ? ` (after ${polls} follow-up${polls === 1 ? '' : 's'})` : ''}`.replace(/\s+/g, ' ').trim() };
        if (lastId) out.followUpId = lastId;
        return out;
      }
      if (!(isPending(summary) && id && mcp.followUpArg)) {
        const said = c.scrub(summary?.text || textOf(result)).slice(0, 300);
        const st = summary?.status ? ` (status ${summary.status})` : '';
        throw new Error(`${mcp.tool} returned no image${st}${said ? ` — ${said}` : ''}.`);
      }
      if (Date.now() > deadline - 5_000) throw new Error(`${mcp.tool}: still pending after ${Math.round(Number(mcp.timeoutSec) || 300)} s — the result may still appear later (${mcp.followUpArg} ${id}).`);
      polls += 1;
      onStatus(`Still working (${mcp.followUpArg} ${id.slice(0, 12)}…) — checking again (${polls})`);
      // eslint-disable-next-line no-await-in-loop
      await sleep(2000);
      const pollArgs = { ...extra, [mcp.followUpArg]: id };
      // eslint-disable-next-line no-await-in-loop
      result = await c.callTool(mcp.tool, pollArgs, callMs());
    }
  });
}
