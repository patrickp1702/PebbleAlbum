import type { McpServerSummary, McpServerSuggestion, McpToolInfo } from '../../src/types/ipc.types';
export interface McpServerEntry {
  name: string; command: string; args: string[]; env: Record<string, string>; cwd?: string;
  addedAt?: string; tools?: McpToolInfo[]; toolsAt?: string;
}
export const SERVERS_FILE: string;
export function serversPath(home: string): string;
export function readServers(home: string): Promise<{ servers: McpServerEntry[]; last: string }>;
export function getServer(home: string, name: string): Promise<McpServerEntry | null>;
export function upsertServer(home: string, server: Partial<McpServerEntry>): Promise<McpServerEntry>;
export function setServerTools(home: string, name: string, tools: McpToolInfo[]): Promise<McpServerEntry>;
export function removeServer(home: string, name: string): Promise<void>;
export function serverSummary(s: McpServerEntry): McpServerSummary;
export function serverSummary(s: McpServerEntry | null): McpServerSummary | null;
export function parseServerInput(text: string, fallbackName?: string): Array<Pick<McpServerEntry, 'name' | 'command' | 'args' | 'env' | 'cwd'>>;
export function suggestServer(): Promise<McpServerSuggestion | null>;
