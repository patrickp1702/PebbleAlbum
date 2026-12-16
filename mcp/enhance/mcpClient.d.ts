import type { McpProviderSettings, McpToolInfo } from '../../src/types/ipc.types';
import type { McpServerEntry } from './mcpServers';
export interface McpCallResult { content?: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }
export class StdioMcpClient {
  constructor(server: Pick<McpServerEntry, 'command' | 'args' | 'env' | 'cwd'> & { name?: string });
  start(): Promise<unknown>;
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>, timeoutMs: number, onProgress?: (progress: number, message: string) => void): Promise<McpCallResult>;
  scrub(msg: unknown): string;
  close(): void;
}
export function closeAllMcpClients(ms?: number): Promise<void>;
export function withMcpClient<T>(server: Pick<McpServerEntry, 'command' | 'args' | 'env' | 'cwd'> & { name?: string }, fn: (c: StdioMcpClient) => Promise<T>): Promise<T>;
export function listMcpTools(server: Pick<McpServerEntry, 'command' | 'args' | 'env' | 'cwd'> & { name?: string }): Promise<McpToolInfo[]>;
export interface McpToolPresetDef {
  match: RegExp; label: string; imageArg: string; promptArg: string; followUpArg: string;
  args: Record<string, string | number | boolean>; maxImageKB: number; timeoutSec: number; note: string;
}
export const MCP_TOOL_PRESETS: McpToolPresetDef[];
export function presetForTool(toolName: string): McpToolPresetDef | null;
export function guessToolArgs(tool: McpToolInfo): { imageArg: string; promptArg: string; followUpArg: string };
export function fitImage(image: Buffer, maxKB: number): Promise<{ buffer: Buffer; mime: string }>;
export function coerceArgs(args: Record<string, unknown> | undefined, schemaProps: Record<string, unknown> | undefined): Record<string, unknown>;
export function mcpGenerate(mcp: McpProviderSettings, server: McpServerEntry, req: { image: Buffer; images?: Buffer[]; prompt: string; followUpId?: string; noImage?: boolean }, onStatus?: (msg: string) => void): Promise<{ buffer: Buffer; mime: string; note?: string; followUpId?: string }>;
