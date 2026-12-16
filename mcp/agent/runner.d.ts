import type { AgentSettings, AgentEvent, AgentHistory, AgentEntry, AgentTestResult } from '../../src/types/agent.types';
import type { AgentTransport } from './transports';
export const HISTORY_DIR: string;
export function historyFile(home: string, projectPath: string): string;
export function undoFile(home: string, projectPath: string): string;
export function undoStatesFile(home: string, projectPath: string): string;
export function emptyHistory(projectPath: string): AgentHistory;
export function readHistory(home: string, projectPath: string): Promise<AgentHistory>;
export function capHistory(h: AgentHistory): AgentHistory;
export function writeHistory(home: string, h: AgentHistory): Promise<void>;
export function resetRunningFlags(home: string): Promise<number>;
export function isRunning(projectPath: string): boolean;
export function isAgentRunning(projectPath: string): boolean;
export function runUsing(transportKey: string): { projectPath: string; transportKey: string; albumName: string } | null;
export function runOnServer(server: string): { projectPath: string; transportKey: string; albumName: string } | null;
export function agentBusy(preferKey?: string): { running: boolean; projectPath?: string; transportKey?: string };
export function undoLastRun(home: string, projectPath: string): Promise<{ ok: boolean; message: string; history: AgentHistory }>;
export function hidePaths(text: string, pairs?: Array<[string, string]>): string;
export function getHistory(home: string, projectPath: string): Promise<AgentHistory>;
export function newChat(home: string, projectPath: string): Promise<AgentHistory>;
export function clearHistory(home: string, projectPath: string): Promise<AgentHistory>;
export function stopRun(projectPath: string): void;
export interface StartRunOptions {
  home: string;
  projectPath: string;
  text: string;
  ctx?: { activePage?: number };
  settings: AgentSettings;
  emit?: (e: AgentEvent) => void;
  /** How to spawn mcp/pebble-mcp-server.mjs (one child for the whole run). */
  pebbleServer: { command: string; args: string[]; env?: Record<string, string>; cwd?: string };
  transport: AgentTransport;
}
export type AgentOutcome = Extract<AgentEvent, { type: 'finished' }>['outcome'];
export function startRun(o: StartRunOptions): Promise<{ runId: string; done: Promise<AgentOutcome> }>;
export function testTransport(transport: AgentTransport): Promise<AgentTestResult>;
export type { AgentEntry };
