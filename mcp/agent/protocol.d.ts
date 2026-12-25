import type { AgentReply, AgentToolCall } from '../../src/types/agent.types';
import type { McpToolInfo } from '../../src/types/ipc.types';
export interface AgentAlbumContext { name: string; path?: string; sourceFolder?: string; pageCount: number; activePage: number | null; width?: number; height?: number; theme?: string; videoPages?: number[] }
export interface AgentCallResult { id: string; tool: string; ok: boolean; text: string; attached?: number[]; dropped?: number; droppedReason?: string }
export function isDeniedTool(name: string): boolean;
export function isReadOnlyTool(name: string): boolean;
export const DESCRIBE_TOOLS: McpToolInfo;
export const DESCRIBE_MAX_NAMES: number;
export const LIMITS: { callTextChars: number; describeChars: number; resultsChars: number; panelTextChars: number };
export function firstSentence(desc: string): string;
export function typeOf(p: unknown): string;
export function toolSignature(tool: McpToolInfo): string;
export function compactCatalogue(tools: McpToolInfo[], hide?: string[]): string;
export function describeTools(tools: McpToolInfo[], names: unknown): { ok: boolean; text: string };
export const REPLY_FENCE: string;
export function replySuffix(maxCalls: number): string;
export function buildFirstMessage(o: { album: AgentAlbumContext; catalogue: string; text: string; maxCalls: number; isAnswer?: boolean; maxPictures?: number }): string;
export const PROTOCOL_VERSION: number;
export const PAGE_RULE: string;
export function buildFollowUpMessage(o: { album: AgentAlbumContext; text: string; maxCalls: number; isAnswer?: boolean; interrupted?: '' | 'stopped' | 'limit' | 'error'; undone?: boolean }): string;
export function buildResultsMessage(round: number, results: AgentCallResult[], o?: { maxCalls?: number; callTextChars?: number; totalChars?: number }): string;
export function buildCorrectionMessage(problem: string, maxCalls: number): string;
export function jsonCandidates(text: string): string[];
export function extractReplyObject(text: string): Record<string, unknown> | null;
export function looksLikeJsonTree(text: string): boolean;
export function fromFlatTree(text: string): Record<string, unknown> | null;
export const TREE_PROBLEM: string;
export function replyExcerpt(text: string, max?: number): string;
export function parseAgentReply(text: string, o?: { maxCalls?: number; knownTools?: Set<string> }):
  | { ok: true; reply: AgentReply & { calls?: Array<AgentToolCall & { args: Record<string, unknown> }> } }
  | { ok: false; problem: string; tree?: boolean };
export function forceProjectArg(tool: McpToolInfo | undefined, args: Record<string, unknown> | undefined, projectPath: string): Record<string, unknown>;
export function summariseArgs(tool: string, args: Record<string, unknown> | undefined, max?: number): string;
