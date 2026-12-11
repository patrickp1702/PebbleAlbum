/**
 * providerConfig.mjs — the ONE place the AI image-provider settings live.
 * -----------------------------------------------------------------------------
 * Written by the desktop app (Enhance studio → electron/ipc/enhance.ipc.ts) and
 * read by the MCP server (mcp/enhance/tools.mjs). The file sits NEXT to the
 * projects: `<PEBBLE_HOME>/ai-provider.json`, created with mode 0600. The key is
 * never written into a .pebble, never returned by an MCP tool, and never put in
 * the agent's MCP config JSON — the agent only learns that a provider IS set.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const PROVIDER_FILE = 'ai-provider.json';

/** Per-provider defaults. `supportsMask` = accepts an inpainting mask (keep-face). */
export const PROVIDER_DEFAULTS = {
  openai: { label: 'OpenAI Images', model: 'gpt-image-2.5-sunburst', baseUrl: 'https://api.openai.com/v1', supportsMask: true, size: 'auto', quality: 'high' },
  gemini: { label: 'Google Gemini (image)', model: 'gemini-3.1-flash-image', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', supportsMask: false, size: '', quality: '' },
  openai_compatible: { label: 'OpenAI-compatible endpoint', model: '', baseUrl: '', supportsMask: true, size: 'auto', quality: '' },
  mock: { label: 'Mock (offline test)', model: 'mock', baseUrl: '', supportsMask: true, size: '', quality: '' },
  // An image tool of an MCP server the user added (mcp/enhance/mcpServers.mjs), e.g. the TabBridge
  // Gemini connector's Gemini__image. No key: the settings live in `cfg.mcp`.
  mcp: { label: 'MCP tool', model: '', baseUrl: '', supportsMask: false, size: '', quality: '' },
};
export const PROVIDER_KINDS = Object.keys(PROVIDER_DEFAULTS);
/** The kinds the "API key" tab offers (everything except `mcp`). */
export const API_PROVIDER_KINDS = PROVIDER_KINDS.filter((k) => k !== 'mcp');
export const MCP_DEFAULTS = { followUpArg: '', maxImageKB: 700, timeoutSec: 300, imageEncoding: 'dataUrl' };

const clampNum = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };

/** The `mcp` block; `strict` = it is the active provider, so the essentials must be set. */
export function normalizeMcpSettings(m, strict) {
  if (!m || typeof m !== 'object') { if (strict) throw new Error('Choose an MCP server and tool first.'); return undefined; }
  const str = (v) => String(v ?? '').trim();
  const out = {
    server: str(m.server), tool: str(m.tool), imageArg: str(m.imageArg), promptArg: str(m.promptArg),
    followUpArg: str(m.followUpArg),
    args: {},
    maxImageKB: clampNum(m.maxImageKB, 50, 5000, MCP_DEFAULTS.maxImageKB),
    timeoutSec: clampNum(m.timeoutSec, 30, 900, MCP_DEFAULTS.timeoutSec),
    imageEncoding: m.imageEncoding === 'base64' ? 'base64' : 'dataUrl',
  };
  for (const [k, v] of Object.entries(m.args && typeof m.args === 'object' ? m.args : {})) {
    const key = str(k);
    if (!key || [out.imageArg, out.promptArg, out.followUpArg].includes(key)) continue;
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out.args[key] = typeof v === 'string' ? v.trim() : v;
  }
  if (strict) {
    if (!out.server) throw new Error('Choose an MCP server.');
    if (!out.tool) throw new Error('Choose the MCP tool that edits images.');
    if (!out.imageArg) throw new Error('Choose the image argument of the tool (Advanced).');
    if (!out.promptArg) throw new Error('Choose the prompt argument of the tool (Advanced).');
    if (out.imageArg === out.promptArg) throw new Error('The image and prompt arguments must be different.');
  }
  return out;
}

export function providerConfigPath(home) { return path.join(path.resolve(home), PROVIDER_FILE); }

/** Fill defaults + trim; throws on an unknown provider or a missing key/model/baseUrl. */
export function normalizeProviderConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('Provider config must be an object.');
  const provider = String(cfg.provider || '').trim();
  const d = PROVIDER_DEFAULTS[provider];
  if (!d) throw new Error(`Unknown provider "${provider}". Valid: ${PROVIDER_KINDS.join(', ')}.`);
  if (provider === 'mcp') {
    // Active = MCP. The API-key tab's values are kept as they are (unvalidated) so switching back restores them.
    const mcp = normalizeMcpSettings(cfg.mcp, true);
    const apiProvider = API_PROVIDER_KINDS.includes(cfg.apiProvider) ? cfg.apiProvider : 'openai';
    return {
      provider, apiProvider,
      apiKey: apiProvider === 'mock' ? '' : String(cfg.apiKey || '').trim(),
      model: String(cfg.model || '').trim(),
      baseUrl: String(cfg.baseUrl || '').trim().replace(/\/+$/, ''),
      size: String(cfg.size ?? '').trim(),
      quality: String(cfg.quality ?? '').trim(),
      mcp,
      updatedAt: new Date().toISOString(),
    };
  }
  // The offline mock never needs (or keeps) a key — switching to it must not carry a real key along.
  const apiKey = provider === 'mock' ? '' : String(cfg.apiKey || '').trim();
  const model = String(cfg.model || d.model || '').trim();
  const baseUrl = String(cfg.baseUrl || d.baseUrl || '').trim().replace(/\/+$/, '');
  if (provider !== 'mock') {
    if (!apiKey) throw new Error('An API key is required.');
    if (!model) throw new Error('A model id is required.');
    if (!baseUrl) throw new Error('A base URL is required for this provider.');
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error('Base URL must start with http:// or https://.');
  }
  return {
    provider, apiKey, model, baseUrl,
    size: String(cfg.size ?? d.size ?? '').trim(),
    quality: String(cfg.quality ?? d.quality ?? '').trim(),
    // The MCP tab's settings ride along (unvalidated) so switching tabs never loses them.
    ...(cfg.mcp ? { mcp: normalizeMcpSettings(cfg.mcp, false) } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export async function readProviderConfig(home) {
  try {
    const raw = await fs.readFile(providerConfigPath(home), 'utf-8');
    const cfg = JSON.parse(raw);
    return normalizeProviderConfig(cfg);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    // A JSON SyntaxError can quote a snippet of the file (i.e. of the key) — never echo it.
    if (e instanceof SyntaxError) throw new Error(`Could not read ${PROVIDER_FILE}: the file is not valid JSON — save the settings again in the Enhance studio.`);
    throw new Error(`Could not read ${PROVIDER_FILE}: ${e.message}`);
  }
}

export async function writeProviderConfig(home, cfg) {
  const norm = normalizeProviderConfig(cfg);
  const file = providerConfigPath(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(norm, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try { await fs.chmod(file, 0o600); } catch { /* best effort (Windows) */ }
  return norm;
}

export async function clearProviderConfig(home) {
  try { await fs.unlink(providerConfigPath(home)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export function keyHint(apiKey) {
  const k = String(apiKey || '');
  if (!k) return null;
  if (k.length <= 8) return '••••';
  return `${k.slice(0, 3)}…${k.slice(-4)}`;
}

/** The safe, key-free summary (what the UI shows and the MCP tool returns). */
export function providerStatus(cfg, home) {
  const file = providerConfigPath(home);
  if (!cfg) return { configured: false, provider: null, model: null, baseUrl: null, keyHint: null, supportsMask: false, file };
  if (cfg.provider === 'mcp') {
    return { configured: true, provider: 'mcp', model: cfg.mcp?.tool || null, baseUrl: null, keyHint: null, supportsMask: false, file, mcpServer: cfg.mcp?.server || null, mcpTool: cfg.mcp?.tool || null };
  }
  const d = PROVIDER_DEFAULTS[cfg.provider] || {};
  return { configured: true, provider: cfg.provider, model: cfg.model || null, baseUrl: cfg.baseUrl || null, keyHint: keyHint(cfg.apiKey), supportsMask: !!d.supportsMask, file };
}
