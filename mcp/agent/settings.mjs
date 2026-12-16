/**
 * settings.mjs — the Album agent's chat-model settings (src/types/agent.types.ts → AgentSettings).
 * -----------------------------------------------------------------------------
 * Stored in `<PEBBLE_HOME>/ai-agent.json` (mode 0600), SEPARATE from ai-provider.json
 * (the AI Enhance image provider) so neither settings screen can clobber the other.
 *
 *  • transport 'mcp' — a chat tool of an MCP server from the SHARED
 *    `<PEBBLE_HOME>/mcp-servers.json` (mcp/enhance/mcpServers.mjs), normally the
 *    TabBridge connector's `Gemini__chat` / `Gemini__image`. No key.
 *  • transport 'api' — an HTTP chat API (Gemini / OpenAI / OpenAI-compatible) with a key.
 *    The key is write-only from the renderer: `toView` returns only a `keyHint`, and a
 *    save with an empty key keeps the stored one.
 *
 * When ai-agent.json does not exist, the effective settings are derived from the first
 * TabBridge Gemini preset, so the agent works out of the box for a user who already
 * added that connector for AI Enhance.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readServers } from '../enhance/mcpServers.mjs';
import { readProviderConfig, PROVIDER_DEFAULTS } from '../enhance/providerConfig.mjs';

export const AGENT_FILE = 'ai-agent.json';
export const AGENT_DEFAULTS = { maxRounds: 40, maxCallsPerRound: 12, maxEnhancePerRun: 5, replyTimeoutSec: 240, maxImagesKB: 900 };
/** TabBridge argument names (also the fallback for any MCP chat tool). */
export const TABBRIDGE_ARGS = { promptArg: 'prompt', chatIdArg: 'chatId', imageArg: 'image', imagesArg: 'images' };
/** Fixed extra args for TabBridge `Gemini__image` used as a multimodal CHAT (no image generation). */
export const TABBRIDGE_IMAGE_TOOL_ARGS = { imageTool: false, output: 'none' };
export const API_DEFAULTS = {
  gemini: { model: 'gemini-flash-latest', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  openai: { model: 'gpt-4.1', baseUrl: 'https://api.openai.com/v1' },
  openai_compatible: { model: '', baseUrl: '' },
};

export function agentSettingsPath(home) { return path.join(path.resolve(home), AGENT_FILE); }

const str = (v) => String(v ?? '').trim();
const clampInt = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };

/** "…a1b2" — the last 4 characters of a key, for the settings screen. */
export function keyHint(key) {
  const k = str(key);
  return k ? `…${k.slice(-4)}` : null;
}

/** Clean an `mcp` block (missing argument names fall back to the TabBridge ones). */
function normaliseMcp(m) {
  if (!m || typeof m !== 'object') return undefined;
  const out = {
    server: str(m.server),
    chatTool: str(m.chatTool),
    imageTool: str(m.imageTool),
    promptArg: str(m.promptArg) || TABBRIDGE_ARGS.promptArg,
    chatIdArg: str(m.chatIdArg) || TABBRIDGE_ARGS.chatIdArg,
    imageArg: str(m.imageArg) || TABBRIDGE_ARGS.imageArg,
    imagesArg: str(m.imagesArg) || TABBRIDGE_ARGS.imagesArg,
    replyTimeoutSec: clampInt(m.replyTimeoutSec, 30, 1800, AGENT_DEFAULTS.replyTimeoutSec),
    // The TabBridge connector refuses a request over ~1 MB: images + text must stay under it.
    maxImagesKB: clampInt(m.maxImagesKB, 50, 950, AGENT_DEFAULTS.maxImagesKB),
  };
  const extra = {};
  for (const [k, v] of Object.entries(m.imageToolArgs && typeof m.imageToolArgs === 'object' ? m.imageToolArgs : {})) {
    const key = str(k);
    if (!key || [out.promptArg, out.chatIdArg, out.imageArg, out.imagesArg].includes(key)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') extra[key] = v;
  }
  // TabBridge Gemini__image must be told NOT to generate an image (it is used as a chat with attachments).
  if (!Object.keys(extra).length && /(^|__)Gemini__image$/.test(out.imageTool)) Object.assign(extra, TABBRIDGE_IMAGE_TOOL_ARGS);
  if (Object.keys(extra).length) out.imageToolArgs = extra;
  return out;
}

function normaliseApi(a) {
  if (!a || typeof a !== 'object') return undefined;
  const provider = ['gemini', 'openai', 'openai_compatible'].includes(a.provider) ? a.provider : 'gemini';
  const out = { provider, model: str(a.model) || API_DEFAULTS[provider].model };
  const base = str(a.baseUrl).replace(/\/+$/, '');
  if (base) out.baseUrl = base;
  if (str(a.apiKey)) out.apiKey = str(a.apiKey);
  return out;
}

/** Any AgentSettings-ish object → a clean AgentSettings (the key is kept if present). */
export function normaliseSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const out = {
    transport: s.transport === 'api' ? 'api' : 'mcp',
    maxRounds: clampInt(s.maxRounds, 1, 200, AGENT_DEFAULTS.maxRounds),
    maxCallsPerRound: clampInt(s.maxCallsPerRound, 1, 40, AGENT_DEFAULTS.maxCallsPerRound),
    // null / '' must mean "default", not 0 (= off).
    maxEnhancePerRun: clampInt(s.maxEnhancePerRun === '' || s.maxEnhancePerRun === null ? undefined : s.maxEnhancePerRun, 0, 50, AGENT_DEFAULTS.maxEnhancePerRun),
  };
  const mcp = normaliseMcp(s.mcp);
  if (mcp) out.mcp = mcp;
  const api = normaliseApi(s.api);
  if (api) out.api = api;
  if (s.updatedAt) out.updatedAt = String(s.updatedAt);
  return out;
}

/** The stored file (key included) or null when there is none / it is unreadable. */
export async function readStoredSettings(home) {
  try {
    return normaliseSettings(JSON.parse(await fs.readFile(agentSettingsPath(home), 'utf-8')));
  } catch (e) {
    if (e?.code === 'ENOENT' || e instanceof SyntaxError) return null;
    throw e;
  }
}

const hasTool = (server, name) => (server.tools || []).some((t) => t?.name === name);
const looksLikeTabBridge = (server) => /tabbridge/i.test(`${server.name} ${server.command} ${(server.args || []).join(' ')}`);

/**
 * Ready-made settings for known MCP chat tools (AgentMcpPreset[]). A server offers the
 * Gemini preset when its cached tools/list has `Gemini__chat` (or, before its tools were
 * ever listed, when it is a TabBridge connector); ChatGPT is text-only (no image chat).
 */
export async function agentPresets(home) {
  const { servers } = await readServers(home);
  const out = [];
  for (const s of servers) {
    const unlisted = !(s.tools || []).length && looksLikeTabBridge(s);
    if (hasTool(s, 'Gemini__chat') || unlisted) {
      out.push({
        label: 'Gemini (TabBridge)', server: s.name, chatTool: 'Gemini__chat',
        imageTool: hasTool(s, 'Gemini__image') || unlisted ? 'Gemini__image' : '',
        note: 'Runs in your signed-in Gemini tab: each new agent chat appears in your Gemini history.',
      });
    }
    if (hasTool(s, 'ChatGPT__chat')) {
      out.push({
        label: 'ChatGPT (TabBridge)', server: s.name, chatTool: 'ChatGPT__chat', imageTool: '',
        note: 'Text only: page renders are described, not shown. Each new agent chat appears in your ChatGPT history.',
      });
    }
  }
  return out;
}

/** A preset → full AgentSettings (TabBridge argument names). */
export function settingsFromPreset(p) {
  return normaliseSettings({
    transport: 'mcp',
    mcp: { server: p.server, chatTool: p.chatTool, imageTool: p.imageTool, ...TABBRIDGE_ARGS },
  });
}

/** Base URL with the provider default filled in, no trailing slash (for "same endpoint?" checks). */
function baseOf(provider, baseUrl) {
  return String(baseUrl || API_DEFAULTS[provider]?.baseUrl || PROVIDER_DEFAULTS[provider]?.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}
const sameEndpoint = (a, b) => !!a && !!b && a.provider === b.provider && baseOf(a.provider, a.baseUrl) === baseOf(b.provider, b.baseUrl);

/**
 * The key the AI Enhance image provider (ai-provider.json) holds for the SAME provider and base
 * URL (gemini↔gemini, openai↔openai), so the user enters a Gemini/OpenAI key once. Never returned
 * to the renderer; only used for the request.
 */
async function imageProviderKey(home, api) {
  let cfg = null;
  try { cfg = await readProviderConfig(home); } catch { return ''; }
  if (!cfg?.apiKey) return '';
  const provider = cfg.provider === 'mcp' ? cfg.apiProvider : cfg.provider;
  return sameEndpoint({ provider, baseUrl: cfg.baseUrl }, api) ? cfg.apiKey : '';
}

/**
 * Fill in the key of `s.api` when it has none: the stored agent key when provider AND base URL
 * are unchanged, else the image provider's key for the same endpoint. Marks `keySource`.
 */
async function withKey(home, s, prev) {
  if (!s.api || s.api.apiKey) return { s, keySource: s.api?.apiKey ? 'agent' : null };
  if (prev?.api?.apiKey && sameEndpoint(prev.api, s.api)) { s.api.apiKey = prev.api.apiKey; return { s, keySource: 'agent' }; }
  const k = await imageProviderKey(home, s.api);
  if (k) { s.api.apiKey = k; return { s, keySource: 'image' }; }
  return { s, keySource: null };
}

/** Is `s` usable as it stands? (`servers` = the mcp-servers.json list.) */
export function isConfigured(s, servers) {
  if (s.transport === 'api') return !!(s.api?.provider && s.api.model && s.api.apiKey && (s.api.provider !== 'openai_compatible' || s.api.baseUrl));
  return !!(s.mcp?.server && s.mcp.chatTool && servers.some((x) => x.name === s.mcp.server));
}

/**
 * The effective settings: the stored file, or (no file) the first Gemini preset, or an
 * empty MCP block. → { settings (key included), configured, stored }.
 */
export async function getAgentSettings(home) {
  const { servers } = await readServers(home);
  const stored = await readStoredSettings(home);
  if (stored) {
    const { s, keySource } = await withKey(home, stored, null);
    return { settings: s, configured: isConfigured(s, servers), stored: true, keySource };
  }
  const presets = await agentPresets(home);
  const gem = presets.find((p) => p.chatTool === 'Gemini__chat') || presets[0];
  const settings = gem ? settingsFromPreset(gem) : normaliseSettings({ transport: 'mcp', mcp: { server: '', chatTool: '', imageTool: '' } });
  return { settings, configured: isConfigured(settings, servers), stored: false, keySource: null };
}

/** AgentSettings → AgentSettingsView (never the key). */
export function toView(settings, configured, file, keySource = 'agent') {
  const { api, ...rest } = settings;
  const view = { ...rest, configured: !!configured, file };
  if (api) {
    const { apiKey, ...apiRest } = api;
    const hint = keyHint(apiKey);
    view.api = { ...apiRest, keyHint: hint && keySource === 'image' ? `${hint} (AI Enhance key)` : hint };
  }
  return view;
}

export async function getAgentSettingsView(home) {
  const { settings, configured, keySource } = await getAgentSettings(home);
  return toView(settings, configured, agentSettingsPath(home), keySource);
}

/** Save from the renderer: '' / missing apiKey keeps the stored key. → AgentSettingsView. */
export async function saveAgentSettings(home, incoming) {
  const s = normaliseSettings(incoming);
  const prev = await readStoredSettings(home);
  // An empty key keeps the stored one only for the same provider + base URL (never sent elsewhere).
  if (s.api && !s.api.apiKey && prev?.api?.apiKey && sameEndpoint(prev.api, s.api)) s.api.apiKey = prev.api.apiKey;
  if (s.transport === 'mcp' && (!s.mcp?.server || !s.mcp.chatTool)) throw new Error('Choose an MCP server and its chat tool (AI settings → Album agent).');
  if (s.transport === 'api' && !s.api?.model) throw new Error('Enter the model name.');
  if (s.transport === 'api' && s.api.provider === 'openai_compatible' && !s.api.baseUrl) throw new Error('Enter the base URL of the OpenAI-compatible endpoint.');
  s.updatedAt = new Date().toISOString();
  const file = agentSettingsPath(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(s, null, 2), { encoding: 'utf-8', mode: 0o600 });
  await fs.rename(tmp, file);
  try { await fs.chmod(file, 0o600); } catch { /* best effort */ }
  const { servers } = await readServers(home);
  // The view (and `configured`) count the AI Enhance key too; it is not written to ai-agent.json.
  const eff = await withKey(home, JSON.parse(JSON.stringify(s)), null);
  return toView(eff.s, isConfigured(eff.s, servers), file, eff.keySource);
}

/**
 * Settings to TEST (Settings → "Test"): the given (unsaved) settings with the stored key
 * filled in when the renderer left it empty, or the effective settings.
 */
export async function settingsForTest(home, incoming) {
  if (!incoming) return (await getAgentSettings(home)).settings;
  return (await withKey(home, normaliseSettings(incoming), await readStoredSettings(home))).s;
}

/** Identifies the chat model a chat was started with; a change starts a new chat. */
export function transportKey(s) {
  if (s.transport === 'api') return `api:${s.api?.provider || ''}:${s.api?.model || ''}:${s.api?.baseUrl || ''}`;
  return `mcp:${s.mcp?.server || ''}:${s.mcp?.chatTool || ''}`;
}
