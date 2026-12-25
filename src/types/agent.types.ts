/**
 * agent.types.ts — CONTRACT for the in-app "Album agent" (AI chat that edits the
 * open album through Pebble's own MCP tools, driven by an outside chat model).
 * -----------------------------------------------------------------------------
 * Shared by the main process (electron/ipc/agent.ipc.ts + mcp/agent/*.mjs) and the
 * renderer (src/components/agent/*). Change it only together with both sides.
 *
 * How a run works
 *   1. Renderer saves the album, locks editing, calls `agentSend(projectPath, text)`.
 *   2. Main sends the model a message (first message of a chat = protocol + compact
 *      tool catalogue + album context + request; later ones = a short prefix + the
 *      request). Transport 'mcp' = an MCP chat tool such as TabBridge `Gemini__chat`
 *      (text) / `Gemini__image` with imageTool:false (text + attached images), always
 *      continuing ONE chat via its chatId. Transport 'api' = an HTTP chat API.
 *   3. The model answers with ONE JSON object (see AgentReply). Main runs the tool
 *      calls one by one against a child `mcp/pebble-mcp-server.mjs` (project arg
 *      forced to the open album), sends results (text + downscaled images) back to
 *      the SAME chat, and repeats until {done} / {ask} / Stop / maxRounds / error.
 *   4. Every step is streamed to the renderer as AgentEvent. After a round that ran
 *      a write tool, main emits `project_changed`; the renderer reloads the album
 *      from disk (it does NOT autosave while a run is active).
 */

/** Where the agent's chat model lives. */
export type AgentTransport = 'mcp' | 'api';
export type AgentApiProvider = 'gemini' | 'openai' | 'openai_compatible';

/** Stored in <PEBBLE_HOME>/ai-agent.json (mode 0600). Separate from ai-provider.json
 *  (the image provider) so neither settings screen can clobber the other. */
export interface AgentSettings {
  transport: AgentTransport;
  /** transport 'mcp': server name from the SHARED <PEBBLE_HOME>/mcp-servers.json. */
  mcp?: {
    server: string;
    /** Text chat tool, e.g. 'Gemini__chat'. */
    chatTool: string;
    /** Multimodal tool used when a message carries images, e.g. 'Gemini__image'
     *  (called with `imageTool: false`). '' = images are not sent (described in text). */
    imageTool: string;
    /** Argument names (TabBridge defaults: prompt / chatId / image / images). */
    promptArg: string;
    chatIdArg: string;
    imageArg: string;
    imagesArg: string;
    /** Extra fixed args for the image tool (TabBridge: { imageTool: false, output: 'none' }). */
    imageToolArgs?: Record<string, string | number | boolean>;
    /** Seconds to wait for one reply, pending polls included. Default 240. */
    replyTimeoutSec?: number;
    /** Max total base64 size of the images attached to ONE message (KB). Default 900. */
    maxImagesKB?: number;
  };
  /** transport 'api'. */
  api?: {
    provider: AgentApiProvider;
    model: string;
    baseUrl?: string;
    /** Write-only from the renderer: '' / undefined on save = keep the stored key. */
    apiKey?: string;
  };
  /** Stop after this many model replies in one run. Default 40. */
  maxRounds?: number;
  /** Max tool calls the model may request in one reply. Default 12. */
  maxCallsPerRound?: number;
  /** AI pictures (enhance_photo) the agent may make in one run. Default 5, 0 = not allowed. */
  maxEnhancePerRun?: number;
  updatedAt?: string;
}

/** What the renderer gets back (never the key). */
export interface AgentSettingsView extends Omit<AgentSettings, 'api'> {
  api?: Omit<NonNullable<AgentSettings['api']>, 'apiKey'> & { keyHint: string | null };
  configured: boolean;
  file: string;
}

/** Ready-made settings for known MCP chat tools (TabBridge Gemini / ChatGPT). */
export interface AgentMcpPreset { label: string; server: string; chatTool: string; imageTool: string; note?: string }

/** The ONE JSON object the model must reply with (protocol, parsed by main). */
export type AgentReply =
  | { calls: AgentToolCall[]; note?: string }
  | { done: true; summary: string }
  | { ask: string };
export interface AgentToolCall { id: string; tool: string; args?: Record<string, unknown> }

/** One line of the chat as shown in the panel and stored in the history file. */
export type AgentEntryKind =
  | 'user'          // the user's request
  | 'note'          // the model's short status note ("Placing photos on page 3")
  | 'tool_call'     // a tool the model asked for (args summarised)
  | 'tool_result'   // ok / error + short text; `images` = small JPEG data URLs of image results
  | 'done'          // final summary
  | 'ask'           // the model needs the user's answer (the run ends; the next message answers)
  | 'error'         // transport / protocol / limit error
  | 'info';         // e.g. "New chat started", "Stopped by you"
export interface AgentEntry {
  id: string;
  kind: AgentEntryKind;
  text: string;
  at: string;               // ISO time
  tool?: string;
  callId?: string;
  ok?: boolean;
  images?: string[];        // data URLs, ≤ ~320px wide, for the panel only
  round?: number;
  /** 'error' after unusable replies: what the model actually sent (excerpt, about 8000 chars) — shown
   *  under the error with a "Copy raw reply" button, so a format failure can be diagnosed. */
  raw?: string;
}

export type AgentRunState = 'idle' | 'thinking' | 'running_tool' | 'stopping';

/** Streamed main → renderer on channel 'agent:event'. */
export type AgentEvent =
  | { type: 'entry'; projectPath: string; runId: string; entry: AgentEntry }
  | { type: 'state'; projectPath: string; runId: string; state: AgentRunState; round: number; detail?: string }
  | { type: 'project_changed'; projectPath: string; runId: string; tools: string[] }
  | { type: 'finished'; projectPath: string; runId: string; outcome: 'done' | 'ask' | 'stopped' | 'error' | 'limit' };

/** Per-album chat history, <PEBBLE_HOME>/.agent/<sha1(path)[:16]>.json. */
export interface AgentHistory {
  projectPath: string;
  /** Chat id of the outside model (transport 'mcp'); '' = next message starts a new chat. */
  chatId: string;
  chatUrl?: string;
  /** transport + server/tool or provider/model the chat was started with; a change starts a new chat. */
  transportKey: string;
  entries: AgentEntry[];      // newest last, capped at 300
  /** transport 'api' only: the model-side message history (text only, capped). */
  apiMessages?: { role: 'user' | 'assistant'; text: string }[];
  running: boolean;
  runId?: string;
  /** A copy of the album taken just before the last run started exists, so
   *  agentUndoLastRun can put it back. Cleared once used or when a new run starts. */
  undoAvailable?: boolean;
  /** When the last run ended (ISO), for the "Undo last AI run" tooltip. */
  lastRunAt?: string;
  /** The last (≤ 3) replies Pebble could not use: when, why, and an excerpt of the raw text. */
  badReplies?: { at: string; round: number; problem: string; length: number; text: string }[];
}

export interface AgentTestResult { ok: boolean; message: string; elapsedMs?: number; chatUrl?: string }

/** Methods added to window.pebble (preload) — see electron/ipc/agent.ipc.ts. */
export interface AgentApi {
  agentSettingsGet: () => Promise<AgentSettingsView | null>;
  agentSettingsSave: (s: AgentSettings) => Promise<AgentSettingsView>;
  /** Sends a one-line "reply OK" through the configured transport (no album involved). */
  agentSettingsTest: (s?: AgentSettings) => Promise<AgentTestResult>;
  /** Presets derived from the shared MCP server list (e.g. TabBridge Gemini). */
  agentPresets: () => Promise<AgentMcpPreset[]>;
  agentHistory: (projectPath: string) => Promise<AgentHistory>;
  /** Start a run (or refuse with an error if one is already running for this album). Resolves when the run has STARTED. */
  agentSend: (projectPath: string, text: string, ctx?: { activePage?: number }) => Promise<{ runId: string }>;
  agentStop: (projectPath: string) => Promise<void>;
  /** Forget the chat id (and api history) so the next message starts a new chat; keeps entries + an 'info' line. */
  agentNewChat: (projectPath: string) => Promise<AgentHistory>;
  agentClearHistory: (projectPath: string) => Promise<AgentHistory>;
  /** Restore the album copy taken before the last run (refused while a run is active).
   *  Adds an 'info' entry; the renderer then reloads the album from disk. */
  agentUndoLastRun: (projectPath: string) => Promise<{ ok: boolean; message: string; history: AgentHistory }>;
  /** True while ANY album's run is using the given MCP server / API (one Gemini tab = one run). */
  agentBusy: () => Promise<{ running: boolean; projectPath?: string; transportKey?: string }>;
  /** Subscribe to AgentEvent; returns an unsubscribe function. */
  onAgentEvent: (cb: (e: AgentEvent) => void) => () => void;
}
