/**
 * agent.ipc.ts — the in-app "Album agent" (AgentApi in src/types/agent.types.ts).
 * -----------------------------------------------------------------------------
 * An outside chat model (normally Gemini in the user's browser through the TabBridge
 * MCP connector, or an HTTP chat API) edits the OPEN album through Pebble's own MCP
 * tools. The loop, the protocol and the history live in mcp/agent/*.mjs (pure Node,
 * unit-tested); this file only wires them to IPC:
 *  • agent:settings* / agent:presets — <Pebble>/ai-agent.json (mode 0600; the API key
 *    never goes back to the renderer) and presets from <Pebble>/mcp-servers.json.
 *  • agent:send / agent:stop / agent:busy — start / stop a run; one run per chat model
 *    across ALL albums (one Gemini tab), and none while an AI Enhance job uses the same
 *    MCP server. The tool server is a child `mcp/pebble-mcp-server.mjs` run by Electron
 *    as Node (one per run).
 *  • agent:history / agent:newChat / agent:clearHistory / agent:undoLastRun —
 *    <Pebble>/.agent/<hash>.json (+ <hash>-undo.pebble, the album before the last run).
 * Album paths from the renderer must be saved .pebble files inside the Pebble folder.
 * Progress goes to EVERY window as `agent:event` (AgentEvent).
 *
 * The .mjs modules are imported WITHOUT the extension (see enhance.ipc.ts): TypeScript
 * picks up their .d.ts siblings and Vite bundles the real modules.
 */
import { ipcMain, BrowserWindow } from 'electron';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pebbleRoot } from './project.ipc';
import { pebbleMcpLaunch } from './ai.ipc';
import { activeEnhanceMcpServer } from './enhanceJobs';
import { getServer } from '../../mcp/enhance/mcpServers';
import { readProviderConfig } from '../../mcp/enhance/providerConfig';
import { getAgentSettings, getAgentSettingsView, saveAgentSettings, settingsForTest, agentPresets, transportKey } from '../../mcp/agent/settings';
import { createTransport } from '../../mcp/agent/transports';
import {
  startRun, stopRun, getHistory, newChat, clearHistory, resetRunningFlags, testTransport, undoLastRun, agentBusy,
} from '../../mcp/agent/runner';
import type { AgentEvent, AgentSettings, AgentSettingsView, AgentTestResult, AgentMcpPreset, AgentHistory } from '../../src/types/agent.types';

function broadcast(e: AgentEvent): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('agent:event', e);
  }
}

/** How to spawn Pebble's own tool server: Electron as Node, same env as the "Connect AI" config. */
function pebbleServer(): { command: string; args: string[]; env: Record<string, string> } {
  const { serverPath, env } = pebbleMcpLaunch();
  return { command: process.execPath, args: [serverPath], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
}

const transportFor = (s: AgentSettings) => createTransport(s, { getServer: (name) => getServer(pebbleRoot(), name) });

/**
 * The renderer's album path, accepted only as an existing .pebble file inside the Pebble
 * folder (where the tool server may write). Returned as given (events / history keep it).
 */
function albumPath(p: unknown): string {
  const root = pebbleRoot();
  const refuse = (): never => { throw new Error(`The AI agent works on albums saved in ${root}. Save the album there first.`); };
  if (typeof p !== 'string' || !p.trim() || !p.endsWith('.pebble')) refuse();
  const abs = path.resolve(p as string);
  if (!existsSync(abs)) refuse();
  const real = (x: string): string => { try { return realpathSync(x); } catch { return path.resolve(x); } };
  const r = real(root);
  if (!real(abs).startsWith(r + path.sep)) refuse();
  return p as string;
}

export function registerAgentIpc(): void {
  // A crash mid-run leaves `running: true` in a history file.
  void resetRunningFlags(pebbleRoot()).catch(() => { /* no .agent folder yet */ });

  ipcMain.handle('agent:settingsGet', async (): Promise<AgentSettingsView | null> => getAgentSettingsView(pebbleRoot()));
  ipcMain.handle('agent:settingsSave', async (_e, s: AgentSettings): Promise<AgentSettingsView> => saveAgentSettings(pebbleRoot(), s));
  ipcMain.handle('agent:presets', async (): Promise<AgentMcpPreset[]> => agentPresets(pebbleRoot()));

  ipcMain.handle('agent:settingsTest', async (_e, s?: AgentSettings): Promise<AgentTestResult> => {
    try {
      const settings = await settingsForTest(pebbleRoot(), s ?? null);
      return await testTransport(await transportFor(settings));
    } catch (err) {
      return { ok: false, message: (err as Error)?.message || String(err) };
    }
  });

  ipcMain.handle('agent:history', async (_e, projectPath: string): Promise<AgentHistory> => getHistory(pebbleRoot(), albumPath(projectPath)));

  ipcMain.handle('agent:send', async (_e, projectPath: string, text: string, ctx?: { activePage?: number }): Promise<{ runId: string }> => {
    const home = pebbleRoot();
    const album = albumPath(projectPath);
    const { settings, configured } = await getAgentSettings(home);
    if (!configured) throw new Error('Set up the agent\'s chat model first (AI settings → Album agent).');
    // One browser tab: an AI Enhance job generating through the same MCP server goes first.
    const enhanceServer = activeEnhanceMcpServer();
    const imageCfg = enhanceServer && settings.maxEnhancePerRun !== 0 ? await readProviderConfig(home).catch(() => null) : null;
    const uses = [settings.transport === 'mcp' ? settings.mcp?.server : null, imageCfg?.provider === 'mcp' ? imageCfg.mcp?.server : null];
    if (enhanceServer && uses.includes(enhanceServer)) {
      throw new Error(`An AI Enhance run is using "${enhanceServer}" (the same browser tab) — wait for it or stop it first.`);
    }
    const transport = await transportFor(settings);
    const { runId } = await startRun({
      home, projectPath: album, text, ctx, settings, transport, emit: broadcast, pebbleServer: pebbleServer(),
    });
    return { runId };
  });

  ipcMain.handle('agent:stop', async (_e, projectPath: string): Promise<void> => { stopRun(projectPath); });
  ipcMain.handle('agent:newChat', async (_e, projectPath: string): Promise<AgentHistory> => newChat(pebbleRoot(), albumPath(projectPath)));
  ipcMain.handle('agent:clearHistory', async (_e, projectPath: string): Promise<AgentHistory> => clearHistory(pebbleRoot(), albumPath(projectPath)));
  ipcMain.handle('agent:undoLastRun', async (_e, projectPath: string): Promise<{ ok: boolean; message: string; history: AgentHistory }> =>
    undoLastRun(pebbleRoot(), albumPath(projectPath)));
  ipcMain.handle('agent:busy', async (): Promise<{ running: boolean; projectPath?: string; transportKey?: string }> => {
    let prefer: string | undefined;
    try { prefer = transportKey((await getAgentSettings(pebbleRoot())).settings); } catch { /* unreadable settings */ }
    return agentBusy(prefer);
  });
}
