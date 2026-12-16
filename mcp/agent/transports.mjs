/**
 * transports.mjs — how the Album agent reaches its chat model.
 * -----------------------------------------------------------------------------
 * A transport turns ONE message (text + optional images) into ONE reply text:
 *   send({ text, images: [{ data (base64), mime }], chatId, apiMessages }) →
 *     { text, chatId, chatUrl, elapsedMs }
 *   abort() — cancel the request in flight (Stop button); close() — at the end of a run.
 *
 *  • 'mcp' — an MCP chat tool over stdio (mcp/enhance/mcpClient.mjs), normally the
 *    TabBridge connector: `Gemini__chat {prompt, chatId?, timeoutSeconds}` for text and
 *    `Gemini__image {prompt, chatId, image, images[], imageTool:false, output:'none'}`
 *    when the message carries images. Both return text JSON
 *    `{status:'ok'|'pending', chatId, chatUrl, text}`; while 'pending' we poll with ONLY
 *    the chatId (fetches the latest reply) until replyTimeoutSec. ONE client per run.
 *    "…took the prompt but showed no reply" (the tab was slow) is not the end: with a chat id
 *    we poll that chat; on the first message we wait ~10 s and send it once more.
 *  • 'api' — an HTTP chat API: Gemini generateContent or OpenAI(-compatible)
 *    chat/completions. The caller keeps the text-only conversation (apiMessages); images
 *    go only with the current message. The key never appears in a log or an error.
 */
import { StdioMcpClient } from '../enhance/mcpClient.mjs';
import { API_DEFAULTS } from './settings.mjs';

/** One connector call stays under TabBridge's own ~90 s request limit. */
// TabBridge drops any request after 90 s, and typing a long first message into Gemini eats
// into that, so ask Gemini for at most 55 s per call (it answers "pending" and we poll).
const MCP_CALL_SECONDS = 55;
const API_TIMEOUT_MS = 180_000;
const PENDING = ['pending', 'running', 'queued', 'in_progress', 'processing', 'working'];

/** TabBridge: the prompt went in but no answer appeared in time (NOT a connector time-out). */
const NO_REPLY = /showed no reply/i;
const RESEND_WAIT_MS = 10_000;
const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The JSON summary in a tool result's text (TabBridge) or structuredContent. */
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
const textOf = (result) => (result?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();

export class StoppedError extends Error {
  constructor() { super('Stopped.'); this.name = 'StoppedError'; this.stopped = true; }
}

// ── MCP chat tool ─────────────────────────────────────────────────────────

export class McpChatTransport {
  /** @param {object} mcp settings.mcp  @param {object} server mcp-servers.json entry */
  constructor(mcp, server) {
    this.mcp = mcp;
    this.server = server;
    this.client = null;
    this.aborted = false;
    this.supportsImages = !!mcp.imageTool;
    this.resendWaitMs = RESEND_WAIT_MS; // (shorter in tests)
  }

  async ensureClient() {
    if (this.aborted) throw new StoppedError();
    if (this.client && !this.client.exited) return this.client;
    this.client = new StdioMcpClient(this.server);
    await this.client.start();
    return this.client;
  }

  async call(tool, args) {
    try {
      const c = await this.ensureClient();
      return await c.callTool(tool, args, (MCP_CALL_SECONDS + 35) * 1000);
    } catch (e) {
      if (this.aborted) throw new StoppedError();
      // A silent browser side (tab asleep / hidden, extension waiting for "Retry") shows up as a
      // timeout: say what to do instead of a bare protocol error.
      if (/did not answer within|no answer to tools\/call/i.test(String(e?.message))) {
        throw new Error(`${this.server?.name ? `"${this.server.name}"` : 'The chat connector'} did not answer in time. In Chrome: keep the ${/chatgpt/i.test(tool) ? 'ChatGPT' : 'Gemini'} tab open, then in the TabBridge plugin's Settings → Web MCP click Retry now (or switch "Expose tools via Web MCP" on). Then send your message again.`);
      }
      throw e;
    }
  }

  /** Read {status, chatId, chatUrl, text} from a chat-tool result (errors thrown). */
  read(result) {
    const sum = summaryOf(result);
    const plain = textOf(result);
    if (result?.isError) throw new Error(`${this.mcp.chatTool}: ${(sum?.error || sum?.message || plain || 'the chat tool failed').toString().slice(0, 500)}`);
    if (!sum) return { status: 'ok', text: plain, chatId: '', chatUrl: '' };
    const status = String(sum.status || 'ok').toLowerCase();
    if (status === 'error' || status === 'failed') throw new Error(`${this.mcp.chatTool}: ${String(sum.error || sum.message || sum.text || 'error').slice(0, 500)}`);
    return {
      status: PENDING.includes(status) ? 'pending' : 'ok',
      text: typeof sum.text === 'string' ? sum.text : typeof sum.reply === 'string' ? sum.reply : '',
      chatId: String(sum[this.mcp.chatIdArg] ?? sum.chatId ?? ''),
      chatUrl: String(sum.chatUrl ?? sum.url ?? ''),
    };
  }

  /** Wait, but not past Stop. */
  async pause(ms) {
    for (const until = Date.now() + ms; Date.now() < until;) {
      if (this.aborted) throw new StoppedError();
      await sleep(Math.min(200, until - Date.now())); // eslint-disable-line no-await-in-loop
    }
    if (this.aborted) throw new StoppedError();
  }

  /**
   * `lastReply` = the chat's previous reply: while recovering, it must not pass for the new one.
   * null = not known (an answer was never read): then a lost reply is an error, not guessed at.
   */
  async send({ text, images = [], chatId = '', lastReply = '' }, onStatus) {
    const m = this.mcp;
    const started = Date.now();
    const deadline = started + (m.replyTimeoutSec || 240) * 1000;
    const withImages = images.length > 0 && !!m.imageTool;
    const args = { [m.promptArg]: text, timeoutSeconds: MCP_CALL_SECONDS };
    if (chatId) args[m.chatIdArg] = chatId;
    if (withImages) {
      const urls = images.slice(0, 10).map((im) => `data:${im.mime || 'image/jpeg'};base64,${im.data}`);
      Object.assign(args, m.imageToolArgs || {});
      args[m.imageArg] = urls[0];
      if (urls.length > 1) args[m.imagesArg] = urls.slice(1);
    }
    const ask = async () => this.read(await this.call(withImages ? m.imageTool : m.chatTool, args));
    let noReply = null; // the "showed no reply" error we are recovering from
    let r;
    try { r = await ask(); } catch (e) {
      if (!NO_REPLY.test(e?.message || '') || (chatId && lastReply === null)) throw e;
      if (chatId) { noReply = e; r = { status: 'pending', chatId, chatUrl: '', text: '' }; } else {
        onStatus?.('no reply yet — sending it once more');
        await this.pause(this.resendWaitMs);
        r = await ask(); // once: a second failure ends the run
      }
    }
    let id = r.chatId || chatId;
    let url = r.chatUrl;
    // Long answers come back 'pending': poll the same chat (only the chat id) until the deadline.
    while (r.status === 'pending') {
      if (this.aborted) throw new StoppedError();
      if (!id) throw new Error(`${m.chatTool} answered "pending" without a chat id to follow up.`);
      if (Date.now() > deadline && noReply) throw new Error(`${noReply.message} (waited ${Math.round((Date.now() - started) / 1000)} s for it)`);
      if (Date.now() > deadline) throw new Error(`No reply from ${m.chatTool} after ${m.replyTimeoutSec || 240} s.`);
      onStatus?.(`waiting for the reply (${Math.round((Date.now() - started) / 1000)} s)`);
      await this.pause(1500);
      const left = Math.max(15, Math.min(MCP_CALL_SECONDS, Math.round((deadline - Date.now()) / 1000)));
      try { r = this.read(await this.call(m.chatTool, { [m.chatIdArg]: id, timeoutSeconds: left })); } catch (e) {
        if (!noReply || !NO_REPLY.test(e?.message || '')) throw e;
        continue;
      }
      // The chat's latest reply may still be the one BEFORE our message: running it again would repeat its calls.
      if (noReply && r.status === 'ok' && (!squash(r.text) || squash(r.text).startsWith(squash(lastReply) || '\0'))) r.status = 'pending';
      id = r.chatId || id;
      url = r.chatUrl || url;
    }
    return { text: r.text, chatId: id, chatUrl: url, elapsedMs: Date.now() - started };
  }

  /** Stop button: closing the client rejects the call in flight. */
  abort() { this.aborted = true; this.client?.close(); }
  close() { this.client?.close(); this.client = null; }
}

// ── HTTP chat API ─────────────────────────────────────────────────────────

export class ApiChatTransport {
  constructor(api, fetchImpl = globalThis.fetch) {
    this.api = api;
    this.fetch = fetchImpl;
    this.controller = null;
    this.aborted = false;
    this.supportsImages = true;
  }

  /** Remove the key (and any Bearer token) from a message before it leaves this module. */
  scrub(msg) {
    let s = String(msg ?? '');
    const k = this.api.apiKey;
    if (k && k.length >= 4) s = s.split(k).join('[key]');
    return s.replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[key]').replace(/([?&]key=)[^&\s"']+/gi, '$1[key]').slice(0, 600);
  }

  async post(url, headers, body) {
    if (this.aborted) throw new StoppedError();
    this.controller = new AbortController();
    const timer = setTimeout(() => this.controller?.abort(), API_TIMEOUT_MS);
    let res;
    try {
      res = await this.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: this.controller.signal });
    } catch (e) {
      if (this.aborted) throw new StoppedError();
      throw new Error(e?.name === 'AbortError' ? `No reply from the API after ${API_TIMEOUT_MS / 1000} s.` : `API request failed: ${this.scrub(e?.message || e)}`);
    } finally { clearTimeout(timer); }
    const raw = await res.text();
    let j = null;
    try { j = JSON.parse(raw); } catch { /* not JSON */ }
    if (!res.ok) {
      const msg = j?.error?.message || j?.message || raw || res.statusText;
      throw new Error(`API error ${res.status}: ${this.scrub(msg)}`);
    }
    if (!j) throw new Error('The API returned an unreadable answer.');
    return j;
  }

  /** `history` = earlier [{role, text}] of this conversation (text only). */
  async send({ text, images = [], apiMessages = [] }) {
    const a = this.api;
    if (!a.apiKey) throw new Error('No API key saved for the agent (AI settings → Album agent).');
    const started = Date.now();
    let reply = '';
    if (a.provider === 'gemini') {
      const base = a.baseUrl || API_DEFAULTS.gemini.baseUrl;
      const contents = apiMessages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] }));
      contents.push({ role: 'user', parts: [{ text }, ...images.map((im) => ({ inline_data: { mime_type: im.mime || 'image/jpeg', data: im.data } }))] });
      const url = `${base}/models/${encodeURIComponent(a.model)}:generateContent?key=${encodeURIComponent(a.apiKey)}`;
      const j = await this.post(url, {}, { contents, generationConfig: { temperature: 0.2, responseMimeType: 'application/json' } });
      const cand = j?.candidates?.[0];
      reply = (cand?.content?.parts || []).map((p) => p?.text || '').join('').trim();
      if (!reply) throw new Error(`The model returned no text${cand?.finishReason ? ` (${cand.finishReason})` : j?.promptFeedback?.blockReason ? ` (blocked: ${j.promptFeedback.blockReason})` : ''}.`);
    } else {
      const base = a.baseUrl || API_DEFAULTS.openai.baseUrl;
      const messages = apiMessages.map((m) => ({ role: m.role, content: m.text }));
      messages.push({
        role: 'user',
        content: images.length
          ? [{ type: 'text', text }, ...images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime || 'image/jpeg'};base64,${im.data}` } }))]
          : text,
      });
      const body = { model: a.model, messages };
      if (a.provider === 'openai') body.response_format = { type: 'json_object' };
      const j = await this.post(`${base}/chat/completions`, { Authorization: `Bearer ${a.apiKey}` }, body);
      const c = j?.choices?.[0]?.message?.content;
      reply = (Array.isArray(c) ? c.map((p) => p?.text || '').join('') : String(c ?? '')).trim();
      if (!reply) throw new Error('The model returned no text.');
    }
    return { text: reply, chatId: '', chatUrl: '', elapsedMs: Date.now() - started };
  }

  abort() { this.aborted = true; this.controller?.abort(); }
  close() { this.controller = null; }
}

/**
 * Settings → transport. `getServer(name)` resolves an MCP server entry (mcpServers.mjs).
 * Throws a user-readable error when the settings are incomplete.
 */
export async function createTransport(settings, { getServer, fetchImpl } = {}) {
  if (settings.transport === 'api') {
    if (!settings.api?.model) throw new Error('The agent\'s API model is not set (AI settings → Album agent).');
    return new ApiChatTransport(settings.api, fetchImpl);
  }
  const m = settings.mcp;
  if (!m?.server || !m.chatTool) throw new Error('Choose the agent\'s chat model first (AI settings → Album agent).');
  const server = await getServer(m.server);
  if (!server) throw new Error(`MCP server "${m.server}" is not in Pebble's MCP server list any more (AI settings → Album agent).`);
  return new McpChatTransport(m, server);
}
