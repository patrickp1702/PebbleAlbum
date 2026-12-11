/**
 * mcpServers.mjs — the MCP servers the user added to Pebble (Enhance → Image API → MCP).
 * -----------------------------------------------------------------------------
 * Stored in `<PEBBLE_HOME>/mcp-servers.json` (mode 0600, next to ai-provider.json):
 *   { servers: [{ name, command, args, env, cwd, addedAt, tools, toolsAt }], last }
 * `tools` is the cached tools/list result (refreshed by "Test connection"), so the
 * Tool / argument dropdowns fill instantly without re-connecting. `env` may hold
 * tokens: it is only ever read here and in the main process; the renderer gets
 * `envKeys` (names only) through `serverSummary`.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVERS_FILE = 'mcp-servers.json';
export function serversPath(home) { return path.join(path.resolve(home), SERVERS_FILE); }

function cleanServer(s) {
  const name = String(s?.name || '').trim();
  const command = String(s?.command || '').trim();
  if (!name) throw new Error('The MCP server needs a name.');
  if (!command) throw new Error(`MCP server "${name}" has no command.`);
  const env = {};
  for (const [k, v] of Object.entries(s.env || {})) if (String(k).trim()) env[String(k).trim()] = String(v ?? '');
  return {
    name: name.slice(0, 80), command,
    args: Array.isArray(s.args) ? s.args.map(String) : [],
    env, cwd: s.cwd ? String(s.cwd) : undefined,
    addedAt: s.addedAt || new Date().toISOString(),
    tools: Array.isArray(s.tools) ? s.tools : undefined,
    toolsAt: s.toolsAt || undefined,
  };
}

export async function readServers(home) {
  try {
    const j = JSON.parse(await fs.readFile(serversPath(home), 'utf-8'));
    const servers = [];
    for (const s of Array.isArray(j?.servers) ? j.servers : []) { try { servers.push(cleanServer(s)); } catch { /* skip broken entry */ } }
    return { servers, last: typeof j?.last === 'string' ? j.last : servers[servers.length - 1]?.name || '' };
  } catch (e) {
    if (e?.code === 'ENOENT') return { servers: [], last: '' };
    if (e instanceof SyntaxError) throw new Error(`${SERVERS_FILE} is not valid JSON — remove it or re-add the servers.`);
    throw e;
  }
}

async function writeServers(home, data) {
  const file = serversPath(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  await fs.rename(tmp, file);
  try { await fs.chmod(file, 0o600); } catch { /* best effort */ }
}

export async function getServer(home, name) {
  const { servers } = await readServers(home);
  return servers.find((s) => s.name === name) || null;
}

/** Add or replace (same name) a server; it becomes `last`. */
export async function upsertServer(home, server) {
  const s = cleanServer(server);
  const data = await readServers(home);
  const i = data.servers.findIndex((x) => x.name === s.name);
  if (i >= 0) data.servers[i] = { ...data.servers[i], ...s, tools: s.tools ?? data.servers[i].tools, toolsAt: s.toolsAt ?? data.servers[i].toolsAt };
  else data.servers.push(s);
  data.last = s.name;
  await writeServers(home, data);
  return data.servers.find((x) => x.name === s.name);
}

export async function setServerTools(home, name, tools) {
  const data = await readServers(home);
  const s = data.servers.find((x) => x.name === name);
  if (!s) throw new Error(`No MCP server named "${name}".`);
  s.tools = tools; s.toolsAt = new Date().toISOString();
  data.last = name;
  await writeServers(home, data);
  return s;
}

export async function removeServer(home, name) {
  const data = await readServers(home);
  data.servers = data.servers.filter((x) => x.name !== name);
  if (data.last === name) data.last = data.servers[data.servers.length - 1]?.name || '';
  await writeServers(home, data);
}

/** Renderer-safe view: env values dropped (names only). */
export function serverSummary(s) {
  if (!s) return null;
  return {
    name: s.name, command: s.command, args: s.args, cwd: s.cwd, envKeys: Object.keys(s.env || {}),
    addedAt: s.addedAt, tools: s.tools || [], toolsAt: s.toolsAt || null,
  };
}

/** Split a shell-like command line: `bash "/my dir/x.sh" --stdio` → ['bash', '/my dir/x.sh', '--stdio']. */
function splitCommandLine(line) {
  const out = []; let cur = ''; let q = null; let any = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (q) { if (ch === q) q = null; else if (ch === '\\' && q === '"' && i + 1 < line.length) cur += line[++i]; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) { out.push(cur); cur = ''; any = false; } continue; }
    if (ch === '\\' && i + 1 < line.length) { cur += line[++i]; continue; }
    cur += ch;
  }
  if (q) throw new Error('Unclosed quote in the command line.');
  if (cur || any) out.push(cur);
  return out;
}
const expandHome = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

/**
 * Parse what the user pasted into "Add MCP server":
 *  • `{"mcpServers": {"name": {command, args, env}}}` (Claude / Cursor config) — every stdio entry
 *  • `{"name": {command, args, env}}`
 *  • `{command, args, env}` (uses `fallbackName`)
 *  • a plain command line: `bash ~/.tabbridge/bin/x.sh --stdio`
 * → [{ name, command, args, env, cwd }]. URL-only (HTTP/SSE) servers are rejected with a hint.
 */
export function parseServerInput(text, fallbackName = '') {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Paste an MCP server config (JSON) or a command line.');
  const fb = String(fallbackName || '').trim();
  if (!raw.startsWith('{')) {
    const parts = splitCommandLine(raw).map(expandHome);
    if (!parts.length) throw new Error('Empty command line.');
    const guess = path.basename(parts.find((p, i) => i > 0 && /[\\/]/.test(p)) || parts[0]).replace(/\.(sh|js|mjs|py|cmd|exe)$/i, '');
    return [{ name: fb || guess || 'mcp-server', command: parts[0], args: parts.slice(1), env: {} }];
  }
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error(`That is not valid JSON (${String(e.message).replace(/ in JSON at.*$/, '')}).`); }
  const entryOf = (name, v) => {
    if (!v || typeof v !== 'object') return null;
    if (!v.command) {
      if (v.url || v.type === 'http' || v.type === 'sse') throw new Error(`"${name}" is an HTTP/SSE server — only stdio servers (with a "command") are supported.`);
      return null;
    }
    return { name: name || fb || 'mcp-server', command: expandHome(String(v.command)), args: (v.args || []).map((a) => expandHome(String(a))), env: v.env || {}, cwd: v.cwd ? expandHome(String(v.cwd)) : undefined };
  };
  if (j.command) return [entryOf(fb || 'mcp-server', j)];
  const map = j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : j;
  const out = [];
  for (const [name, v] of Object.entries(map)) { const e = entryOf(name, v); if (e) out.push(e); }
  if (!out.length) throw new Error('No stdio MCP server (an entry with "command") found in that JSON.');
  if (fb && out.length === 1) out[0].name = fb;
  return out;
}

/**
 * A ready-to-add suggestion for the "Add MCP server" box: the TabBridge Gemini
 * connector, if this machine has one (found in Claude Desktop's config or in
 * ~/.tabbridge/bin). Returns the JSON text to prefill — env values are NOT included
 * in what the renderer sees beyond what the user's own config already holds.
 */
export async function suggestServer() {
  const home = os.homedir();
  const desktopCfg = process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    : process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json')
      : path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
  try {
    const j = JSON.parse(await fs.readFile(desktopCfg, 'utf-8'));
    for (const [name, v] of Object.entries(j?.mcpServers || {})) {
      const blob = `${name} ${v?.command || ''} ${(v?.args || []).join(' ')}`;
      if (v?.command && /tabbridge/i.test(blob) && !Object.keys(v.env || {}).length) {
        return { name, source: 'Claude Desktop config', text: JSON.stringify({ [name]: { command: v.command, args: v.args || [] } }, null, 2) };
      }
    }
  } catch { /* no Claude Desktop config */ }
  try {
    const dir = path.join(home, '.tabbridge', 'bin');
    const files = (await fs.readdir(dir)).filter((f) => /^tabbridge-connector-.*\.sh$/.test(f) && !/test/i.test(f));
    if (files.length) {
      const f = files.sort()[0];
      const name = f.replace(/^tabbridge-connector-/, 'tabbridge-').replace(/\.sh$/, '');
      return { name, source: '~/.tabbridge/bin', text: JSON.stringify({ [name]: { command: 'bash', args: [path.join(dir, f), '--stdio'] } }, null, 2) };
    }
  } catch { /* no TabBridge */ }
  return null;
}
