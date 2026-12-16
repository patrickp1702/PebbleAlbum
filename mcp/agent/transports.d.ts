import type { AgentSettings } from '../../src/types/agent.types';
import type { McpServerEntry } from '../enhance/mcpServers';
export interface AgentImage { data: string; mime?: string }
export interface AgentSendRequest { text: string; images?: AgentImage[]; chatId?: string; lastReply?: string | null; apiMessages?: { role: 'user' | 'assistant'; text: string }[] }
export interface AgentSendResult { text: string; chatId: string; chatUrl: string; elapsedMs: number }
export interface AgentTransport {
  supportsImages: boolean;
  send(req: AgentSendRequest, onStatus?: (detail: string) => void): Promise<AgentSendResult>;
  abort(): void;
  close(): void;
}
export class StoppedError extends Error { stopped: true }
export class McpChatTransport implements AgentTransport {
  constructor(mcp: NonNullable<AgentSettings['mcp']>, server: McpServerEntry);
  supportsImages: boolean;
  send(req: AgentSendRequest, onStatus?: (detail: string) => void): Promise<AgentSendResult>;
  abort(): void;
  close(): void;
}
export class ApiChatTransport implements AgentTransport {
  constructor(api: NonNullable<AgentSettings['api']>, fetchImpl?: typeof fetch);
  supportsImages: boolean;
  send(req: AgentSendRequest): Promise<AgentSendResult>;
  abort(): void;
  close(): void;
}
export function createTransport(settings: AgentSettings, o: { getServer: (name: string) => Promise<McpServerEntry | null>; fetchImpl?: typeof fetch }): Promise<AgentTransport>;
