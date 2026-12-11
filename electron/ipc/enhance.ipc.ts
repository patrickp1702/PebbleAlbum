/**
 * enhance.ipc.ts
 * -----------------------------------------------------------------------------
 * Main-process side of the AI Enhance studio (src/views/EnhanceView.vue):
 *  • enhance:provider*  — the image-generation provider settings. They live in
 *    ONE file, `<Pebble>/ai-provider.json` (mode 0600), read and written ONLY
 *    through mcp/enhance/providerConfig.mjs so the app and the MCP server can
 *    never disagree about its shape. The key never goes into a .pebble, the MCP
 *    config JSON, or an MCP tool result; `providerStatus` is the key-free view.
 *  • enhance:providerTest — a cheap live check via mcp/enhance/providers.mjs
 *    (e.g. list models). No photo is ever sent from here: photos are uploaded
 *    only when the AGENT calls the MCP tool `enhance_generate`.
 *  • enhance:findProjectForFolder — which saved .pebble (if any) belongs to a
 *    folder, so opening a folder in the studio reuses its project.
 *  • enhance:mcp*  — Pebble's own MCP server list (<Pebble>/mcp-servers.json, via
 *    mcp/enhance/mcpServers.mjs) for the "MCP" provider tab: add (paste JSON or a
 *    command line), remove, refresh tools. Env values never go to the renderer.
 *  • enhance:providerSample — one REAL edit of a tiny built-in test image (the
 *    user clicks "Try sample edit"; no photo of theirs is sent).
 *  • enhance:try / enhance:composite — run ONE enhance_generate / enhance_composite
 *    from the studio without the agent, by starting Pebble's own MCP server
 *    (Electron as Node) and calling the tool, so the attempt is written exactly
 *    as the agent's would be. The renderer then merge-reloads the project.
 *
 * The two .mjs modules are imported by relative path WITHOUT the extension on
 * purpose: TypeScript maps an explicit `.mjs` specifier only to a `.d.mts`, so
 * the extensionless form lets it pick up the `.d.ts` siblings, while Vite's
 * resolver (extensions list starts with `.mjs`) bundles the real modules into
 * out/main.
 */
import { ipcMain } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pebbleRoot } from './project.ipc';
import {
  readProviderConfig, writeProviderConfig, clearProviderConfig, providerStatus, normalizeProviderConfig,
} from '../../mcp/enhance/providerConfig';
import { testProvider, generateImage } from '../../mcp/enhance/providers';
import {
  readServers, upsertServer, setServerTools, removeServer, serverSummary, parseServerInput, suggestServer, getServer,
} from '../../mcp/enhance/mcpServers';
import { listMcpTools, presetForTool, withMcpClient } from '../../mcp/enhance/mcpClient';
import { pebbleMcpLaunch } from './ai.ipc';
import sharp from 'sharp';
import type {
  AiProviderConfig, AiProviderStatus, AiProviderTestResult, EnhanceTryResult, McpServerList, McpServerSummary,
  McpServerSuggestion, McpToolPreset,
} from '../../src/types/ipc.types';
import type { PebbleProject } from '../../src/types/pebble.types';

/** Case-insensitive on macOS/Windows file systems; exact elsewhere. */
function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a).replace(/[\\/]+$/, '');
  const rb = path.resolve(b).replace(/[\\/]+$/, '');
  return process.platform === 'linux' ? ra === rb : ra.toLowerCase() === rb.toLowerCase();
}

/** The saved .pebble in the Pebble folder whose meta.sourceFolder is `folder`, else null.
 *  Most recently modified wins when several projects share a folder. */
export async function findProjectForFolder(folder: string): Promise<string | null> {
  if (!folder) return null;
  const dir = pebbleRoot();
  let files: string[] = [];
  try { files = (await fs.readdir(dir)).filter((f) => f.endsWith('.pebble')); } catch { return null; }
  let best: { path: string; mtime: number } | null = null;
  for (const f of files) {
    const full = path.join(dir, f);
    try {
      // eslint-disable-next-line no-await-in-loop
      const [stat, raw] = await Promise.all([fs.stat(full), fs.readFile(full, 'utf-8')]);
      const proj = JSON.parse(raw) as PebbleProject;
      const src = proj.meta?.sourceFolder;
      if (src && samePath(src, folder) && (!best || stat.mtimeMs > best.mtime)) best = { path: full, mtime: stat.mtimeMs };
    } catch { /* skip unreadable/corrupt file */ }
  }
  return best?.path ?? null;
}

async function serverList(): Promise<McpServerList> {
  const { servers, last } = await readServers(pebbleRoot());
  return { servers: servers.map((x) => serverSummary(x)), last };
}

/** ≤ 320 px JPEG data URL of an image buffer (for the studio's previews). */
async function previewUrl(buf: Buffer, max = 320): Promise<string | undefined> {
  try {
    const out = await sharp(buf).rotate().resize(max, max, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  } catch { return undefined; }
}

/** A tiny, recognisable test picture: a sun over hills (no user photo involved). */
async function sampleImage(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240">
    <rect width="320" height="240" fill="#bfe3f5"/><circle cx="235" cy="70" r="34" fill="#f7c948"/>
    <path d="M0 190 Q80 120 160 180 T320 165 V240 H0 Z" fill="#6aa84f"/><path d="M0 215 Q110 170 220 210 T320 205 V240 H0 Z" fill="#38761d"/>
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
}

type ToolBlock = { type?: string; text?: string; data?: string; mimeType?: string };
/** Call one tool of Pebble's own MCP server (spawned with Electron as Node). */
async function callPebbleTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<{ text: string; json: Record<string, unknown> | null; image?: Buffer; isError: boolean }> {
  const { serverPath, env } = pebbleMcpLaunch();
  return withMcpClient({ name: 'pebble-album', command: process.execPath, args: [serverPath], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } }, async (c) => {
    const r = await c.callTool(name, args, timeoutMs);
    const blocks = (r.content || []) as ToolBlock[];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('\n').trim();
    let json: Record<string, unknown> | null = null;
    for (const b of blocks) {
      if (b.type !== 'text' || !b.text?.trim().startsWith('{')) continue;
      try { json = JSON.parse(b.text); break; } catch { /* not JSON */ }
    }
    const img = blocks.find((b) => b.type === 'image' && b.data);
    return { text, json, image: img?.data ? Buffer.from(img.data, 'base64') : undefined, isError: !!r.isError };
  });
}

/** How long one in-app generate may take: the provider's own budget + face checks. */
async function generateBudgetMs(): Promise<number> {
  let cfg: AiProviderConfig | null = null;
  try { cfg = await readProviderConfig(pebbleRoot()); } catch { cfg = null; }
  const providerSec = cfg?.provider === 'mcp' ? (cfg.mcp?.timeoutSec ?? 300) : 180;
  return (providerSec + 90) * 1000;
}

export function registerEnhanceIpc(): void {
  ipcMain.handle('enhance:providerStatus', async (): Promise<AiProviderStatus> => {
    const home = pebbleRoot();
    let cfg: AiProviderConfig | null = null;
    try { cfg = await readProviderConfig(home); } catch { cfg = null; } // unreadable ⇒ "not configured"
    return providerStatus(cfg, home);
  });

  // Full config (incl. key) for the local settings form only — never leaves the app.
  ipcMain.handle('enhance:providerGet', (): Promise<AiProviderConfig | null> => readProviderConfig(pebbleRoot()));

  // Validation errors (missing key/model/baseUrl, unknown provider) are thrown
  // with a readable message; the renderer toasts it.
  ipcMain.handle('enhance:providerSave', async (_e, cfg: AiProviderConfig): Promise<AiProviderStatus> => {
    const home = pebbleRoot();
    const saved = await writeProviderConfig(home, cfg);
    return providerStatus(saved, home);
  });

  // Test the form's (unsaved) config when given, else the saved one.
  ipcMain.handle('enhance:providerTest', async (_e, cfg?: AiProviderConfig): Promise<AiProviderTestResult> => {
    try {
      const use = cfg ? normalizeProviderConfig(cfg) : await readProviderConfig(pebbleRoot());
      if (!use) return { ok: false, message: 'No provider configured yet — fill in the form and save it.' };
      const res = await testProvider(use, { home: pebbleRoot() });
      // MCP: the test is a fresh tools/list — keep it as the server's cached tool list.
      if (use.provider === 'mcp' && use.mcp?.server && res.tools) {
        try { await setServerTools(pebbleRoot(), use.mcp.server, res.tools); } catch { /* server removed meanwhile */ }
      }
      return res;
    } catch (e) {
      return { ok: false, message: (e as Error).message || String(e) };
    }
  });

  ipcMain.handle('enhance:providerClear', (): Promise<void> => clearProviderConfig(pebbleRoot()));

  ipcMain.handle('enhance:findProjectForFolder', (_e, folder: string) => findProjectForFolder(folder));

  // ── MCP provider: Pebble's own server list ────────────────────────────────
  ipcMain.handle('enhance:mcpServers', (): Promise<McpServerList> => serverList());

  ipcMain.handle('enhance:mcpAdd', async (_e, text: string, name?: string): Promise<McpServerSummary[]> => {
    const home = pebbleRoot();
    const entries = parseServerInput(text, name);
    const added: McpServerSummary[] = [];
    const errors: string[] = [];
    for (const entry of entries) {
      // eslint-disable-next-line no-await-in-loop
      const saved = await upsertServer(home, entry);
      try {
        // eslint-disable-next-line no-await-in-loop
        const tools = await listMcpTools(saved);
        // eslint-disable-next-line no-await-in-loop
        added.push(serverSummary(await setServerTools(home, saved.name, tools)));
      } catch (err) {
        errors.push(`"${saved.name}" was added, but listing its tools failed: ${(err as Error).message}`);
        added.push(serverSummary(saved));
      }
    }
    if (errors.length) throw new Error(errors.join(' '));
    return added;
  });

  ipcMain.handle('enhance:mcpRemove', async (_e, name: string): Promise<McpServerList> => {
    await removeServer(pebbleRoot(), name);
    return serverList();
  });

  ipcMain.handle('enhance:mcpRefresh', async (_e, name: string): Promise<McpServerSummary> => {
    const home = pebbleRoot();
    const server = await getServer(home, name);
    if (!server) throw new Error(`No MCP server named "${name}".`);
    const tools = await listMcpTools(server);
    return serverSummary(await setServerTools(home, name, tools));
  });

  ipcMain.handle('enhance:mcpSuggest', (): Promise<McpServerSuggestion | null> => suggestServer());

  ipcMain.handle('enhance:mcpPreset', (_e, tool: string): McpToolPreset | null => {
    const p = presetForTool(tool);
    if (!p) return null;
    const { match: _match, ...rest } = p;
    return rest;
  });

  // One real round trip with a tiny built-in picture (never a user photo).
  ipcMain.handle('enhance:providerSample', async (_e, cfg: AiProviderConfig): Promise<AiProviderTestResult> => {
    const t0 = Date.now();
    try {
      const use = normalizeProviderConfig(cfg);
      const image = await sampleImage();
      const out = await generateImage(use, { image, mime: 'image/jpeg', prompt: 'Repaint this simple landscape as a soft watercolour painting. Keep the same composition.' }, { home: pebbleRoot() });
      const dims = out.width && out.height ? ` (${out.width}×${out.height})` : '';
      return { ok: true, message: `Sample edit worked — an image came back${dims}${out.note ? ` · ${out.note}` : ''}.`, latencyMs: Date.now() - t0, previewDataUrl: await previewUrl(out.buffer, 200) };
    } catch (e) {
      return { ok: false, message: (e as Error).message || String(e), latencyMs: Date.now() - t0 };
    }
  });

  // ── In-app runs (no agent): the Pebble MCP server's own enhance tools ─────
  ipcMain.handle('enhance:try', async (_e, projectPath: string, filename: string, prompt: string): Promise<EnhanceTryResult> => {
    const t0 = Date.now();
    try {
      if (!String(prompt || '').trim()) return { ok: false, message: 'Write a scene first — it is the prompt for the edit.' };
      const q = await callPebbleTool('enhance_set_queue', { project: projectPath, add: [filename] }, 60_000);
      if (q.isError) return { ok: false, message: q.text || 'Could not queue the photo.' };
      const r = await callPebbleTool('enhance_generate', { project: projectPath, filename, prompt }, await generateBudgetMs());
      if (r.isError) return { ok: false, message: r.text.replace(/^Error:\s*/, '') || 'Generation failed.', elapsedMs: Date.now() - t0 };
      const attempt = Number(r.json?.attempt) || undefined;
      const hint = typeof r.json?.verdictHint === 'string' ? r.json.verdictHint : '';
      return { ok: true, message: `Attempt${attempt ? ` ${attempt}` : ''} ready.${hint ? ` ${hint}` : ''}`, attempt, previewDataUrl: r.image ? await previewUrl(r.image) : undefined, elapsedMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, message: (e as Error).message || String(e), elapsedMs: Date.now() - t0 };
    }
  });

  ipcMain.handle('enhance:composite', async (_e, projectPath: string, filename: string, variant?: number): Promise<EnhanceTryResult> => {
    const t0 = Date.now();
    try {
      const r = await callPebbleTool('enhance_composite', { project: projectPath, filename, ...(variant ? { variant } : {}) }, 180_000);
      if (r.isError) return { ok: false, message: r.text.replace(/^Error:\s*/, '') || 'Composite failed.', elapsedMs: Date.now() - t0 };
      return { ok: true, message: 'Final saved — the original face was blended back onto the attempt.', previewDataUrl: r.image ? await previewUrl(r.image) : undefined, elapsedMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, message: (e as Error).message || String(e), elapsedMs: Date.now() - t0 };
    }
  });
}
