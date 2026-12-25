/**
 * ipc.types.ts — Contract shared by preload, main-process IPC handlers, and the
 * renderer. Keeping these here avoids duplicate definitions and lets the
 * `window.pebble` typings stay in sync with the handlers.
 */
import type { ImageRecord, PebbleProject, ExifData, DuplicateGroup, Orientation } from './pebble.types';
import type { RecentProject } from './editor.types';
import type { AgentApi } from './agent.types';
import type { VideoApi } from './video.types';

/** Persisted "resume" state for the standalone Collage Creator (single temp file). */
export interface CollageSession {
  v: number;
  collage: {
    folder: string;
    selected: string[];
    layoutId: string;
    themeId: string;
    orientation: Orientation;
    bgColor: string;
    phase: 'setup' | 'edit';
    /** Folder photo list, stored only while in setup (in edit it lives in project.imageRegistry). */
    records?: ImageRecord[];
  };
  /** The one-page in-memory collage project (null until the editor is entered). */
  project: PebbleProject | null;
}

/** Result of duplicate/quality analysis over a source folder. */
export interface AnalyzeResult {
  records: ImageRecord[];
  groups: DuplicateGroup[];
}

/** Live progress while analyzing a folder. */
export interface AnalyzeProgress {
  phase: 'scan' | 'analyze' | 'done';
  done: number;
  total: number;
}

export interface ExportPageData {
  index: number;
  /** Full-resolution PNG data URL rendered by the renderer. */
  dataUrl: string;
}

export interface PDFExportOptions {
  outputDir: string;
  projectName: string;
  dpi: number;
  includeBleedMarks: boolean;
  includePageNumbers: boolean;
  widthPx: number;
  heightPx: number;
}

export interface ImageExportOptions {
  outputDir: string;
  projectName: string;
  quality: number;
  format: 'jpeg' | 'png';
}

export interface UpdateInfo {
  version: string;
  notes: string;
  url: string;
}

/** Details for connecting an external AI agent to the PebbleAlbum MCP server. */
export interface McpConnectInfo {
  /** Absolute path to the MCP server script. */
  serverPath: string;
  /** Launch command (usually "node"). */
  command: string;
  /** Launch args ([serverPath]). */
  args: string[];
  /** Env passed to the server (projects folder + app root). */
  env: Record<string, string>;
  /** Ready-to-paste MCP client config JSON. */
  configJson: string;
  /** Fast/efficient starter prompt ({{PROJECT}} placeholder). */
  promptFast: string;
  /** Thorough "deep analysis + complete" starter prompt ({{PROJECT}} placeholder). */
  promptDeep: string;
  /** AI Enhance prompt template. Placeholders: {{PROJECT}}, {{SCENE}}, {{IDENTITY}},
   *  {{COUNT}}, {{MAX_ATTEMPTS}} (filled by the Enhance studio from project.enhance). */
  promptEnhance: string;
  /** The ~/Documents/Pebble folder projects are saved in. */
  projectsFolder: string;
}

/** The full API surface exposed to the renderer via contextBridge. */
/** AgentApi (src/types/agent.types.ts) = the in-app Album agent chat. */
export interface PebbleApi extends AgentApi, VideoApi {
  // Folder & images
  openFolderDialog: () => Promise<string | null>;
  listImages: (folderPath: string) => Promise<ImageRecord[]>;
  readImageBase64: (absolutePath: string) => Promise<string>;
  watchFolder: (folderPath: string) => void;
  stopWatchFolder: () => void;
  getImageExif: (absolutePath: string) => Promise<ExifData>;
  onFolderChanged: (cb: (files: string[]) => void) => void;
  /** Analyze a folder for near-duplicates + photo quality (culling). */
  analyzeFolder: (folderPath: string) => Promise<AnalyzeResult>;
  /** Subscribe to analyze progress events (scan/analyze phases). */
  onAnalyzeProgress: (cb: (p: AnalyzeProgress) => void) => void;
  /** Move chosen photos into `<folder>/duplicate` (Duplicate Finder tool). */
  moveToDuplicates: (folder: string, files: string[]) => Promise<{ movedCount: number; duplicateFolder: string; skipped: number }>;
  /** Save a base64 image data URL to a user-chosen file (Save dialog). Returns the path or null. */
  saveImage: (dataUrl: string, defaultName?: string) => Promise<string | null>;
  /** Collage Creator resume-session (single hidden temp file in the Pebble folder). */
  collageSaveTemp: (session: CollageSession) => Promise<void>;
  collageLoadTemp: () => Promise<CollageSession | null>;
  collageClearTemp: () => Promise<void>;

  // Project
  saveProject: (project: PebbleProject, savePath?: string) => Promise<string>;
  loadProject: (filePath: string) => Promise<PebbleProject>;
  openProjectDialog: () => Promise<string | null>;
  saveProjectDialog: (project: PebbleProject) => Promise<string | null>;
  getRecentProjects: () => Promise<RecentProject[]>;
  addRecentProject: (path: string, name: string) => Promise<void>;
  deleteRecentProject: (path: string) => Promise<void>;
  autosave: (project: PebbleProject) => Promise<void>;
  /** List every saved .pebble project in the projects folder, with metadata. */
  listSavedProjects: () => Promise<RecentProject[]>;
  /** Cache the Welcome-screen thumbnail (first page) of a saved album; `lastOpened` is the mtime from listSavedProjects. */
  setAlbumThumbnail: (path: string, lastOpened: string, dataUrl: string) => Promise<boolean>;
  /** Delete a saved project file (+ backup) and drop it from recents. */
  deleteProject: (path: string) => Promise<void>;

  // Thumbnails
  generateThumbnail: (imagePath: string, size: number) => Promise<string>;
  getCachePath: (projectPath: string) => Promise<string>;
  clearThumbnailCache: (projectPath: string) => Promise<void>;

  // Export
  // Pages are streamed one at a time (begin → addPage… → end) so the album is
  // never held in memory as a whole. `exportEnd` returns the written file(s).
  exportBegin: (format: 'pdf' | 'jpeg' | 'png', options: PDFExportOptions | ImageExportOptions) => Promise<string>;
  exportAddPage: (sessionId: string, page: ExportPageData) => Promise<void>;
  exportEnd: (sessionId: string) => Promise<string[]>;
  exportAbort: (sessionId: string) => Promise<void>;
  onExportProgress: (callback: (progress: number, step: string) => void) => void;

  // App
  getAppVersion: () => Promise<string>;
  openExternal: (url: string) => Promise<void>;
  revealInExplorer: (path: string) => Promise<void>;
  /** Open a folder/file in the OS file manager (brings it to the front). */
  openPath: (path: string) => Promise<string>;
  getHomePath: () => Promise<string>;
  getPebbleFolderPath: () => Promise<string>;
  checkForUpdates: () => Promise<UpdateInfo | null>;

  // AI / MCP
  /** Get the MCP connect config JSON + starter prompt for an external AI agent. */
  getMcpConnectInfo: () => Promise<McpConnectInfo>;

  // AI Enhance — image-generation provider (key lives ONLY in <PEBBLE_HOME>/ai-provider.json, mode 0600)
  /** Masked summary (never the key) — what the MCP server will use. */
  getAiProviderStatus: () => Promise<AiProviderStatus>;
  /** Full config for the settings form (local app only), or null if none saved. */
  getAiProviderConfig: () => Promise<AiProviderConfig | null>;
  /** Validate + save; returns the new status. */
  saveAiProviderConfig: (cfg: AiProviderConfig) => Promise<AiProviderStatus>;
  /** Cheap live check of the given (or saved) config, e.g. list models. */
  testAiProvider: (cfg?: AiProviderConfig) => Promise<AiProviderTestResult>;
  clearAiProviderConfig: () => Promise<void>;
  /** Pebble's own MCP server list (Image API → MCP tab). */
  listMcpServers: () => Promise<McpServerList>;
  /** Parse pasted JSON / a command line, connect, list tools, store. Returns the added servers. */
  addMcpServer: (text: string, name?: string) => Promise<McpServerSummary[]>;
  removeMcpServer: (name: string) => Promise<McpServerList>;
  /** Connect and re-run tools/list (cached on the server entry). */
  refreshMcpTools: (name: string) => Promise<McpServerSummary>;
  /** A detected server (TabBridge Gemini) to prefill the Add box, or null. */
  suggestMcpServer: () => Promise<McpServerSuggestion | null>;
  /** Defaults for a known image tool, or null. */
  mcpToolPreset: (tool: string) => Promise<McpToolPreset | null>;
  /** One real edit of a tiny built-in test image with the given (unsaved) config. */
  sampleAiProvider: (cfg: AiProviderConfig) => Promise<AiProviderTestResult>;
  // AI Enhance — in-app batch generation (electron/ipc/enhanceJobs.ts)
  enhanceJobStart: (req: EnhanceJobRequest) => Promise<EnhanceJobState>;
  enhanceJobState: () => Promise<EnhanceJobState | null>;
  enhanceJobControl: (action: 'pause' | 'resume' | 'stop') => Promise<EnhanceJobState | null>;
  /** Forget a finished run (the progress strip goes away). */
  enhanceJobDismiss: () => Promise<null>;
  /** Live progress of the running job. Returns an unsubscribe function. */
  onEnhanceJob: (cb: (s: EnhanceJobState) => void) => () => void;
  /** Saved prompts (app-wide, `<Pebble>/saved-prompts.json`). */
  savedPromptsList: () => Promise<SavedPrompt[]>;
  savedPromptsSave: (name: string, text: string, overwrite?: boolean) => Promise<SavedPromptResult>;
  savedPromptsRename: (id: string, name: string, overwrite?: boolean) => Promise<SavedPromptResult>;
  savedPromptsDelete: (id: string) => Promise<SavedPromptResult>;
  /** Every file in <folder>/ai-generated and <folder>/ai-edited. */
  enhanceResults: (folder: string) => Promise<EnhanceResultFile[]>;
  /** Move a result file to the Trash. */
  enhanceTrashResult: (folder: string, absolutePath: string) => Promise<void>;
  /** Image Editor output → <folder>/ai-edited/<stem>__editNN.<png|jpg>. */
  enhanceSaveEdited: (folder: string, sourceRel: string, dataUrl: string, meta?: { from?: string; format?: 'png' | 'jpg'; quality?: number; album?: string }) => Promise<EnhanceResultFile>;
  /** Image Editor → Blend: face of one photo, aligned + tone-matched onto another, as a new layer. */
  editorFaceLayer: (req: FaceLayerRequest) => Promise<FaceLayerResult>;
  /** Image Editor → Blend: face restore for several people (one layer per person). */
  editorFaceLayers: (req: FaceLayersRequest) => Promise<FaceLayersResult>;
  /** Image Editor → Blend: match a face layer's lighting / temperature / saturation to the AI image. */
  editorFaceRelight: (req: FaceRelightRequest) => Promise<FaceRelightResult>;
  /** Photo editor → face photos: pick image files. Inside the photo folder they are used in
   *  place; anywhere else copied to `.pebble_work/uploads/`. [] = cancelled. */
  editorPickFacePhotos: (sourceFolder: string) => Promise<string[]>;
  /** Blend Studio — the AI-version + original-faces editor in its own window (one per photo + version). */
  openBlendWindow: (req: BlendWindowRequest) => Promise<{ reused: boolean }>;
  /** SVG Studio (tools/svg-studio) in its own window/process; builds it first when stale. Progress via onSvgStudioStatus. */
  openSvgStudio: () => Promise<{ ok: boolean; error?: string }>;
  onSvgStudioStatus: (cb: (s: { state: 'building' | 'opening' | 'opened' | 'error'; message?: string }) => void) => () => void;
  /** Blend Studio saved a result → every other window is told (onBlendSaved). */
  blendSaved: (info: BlendSavedInfo) => Promise<void>;
  onBlendSaved: (cb: (info: BlendSavedInfo) => void) => () => void;
  /** Bring the main window to the front (re-creates it if it was closed). */
  focusMainWindow: () => Promise<void>;
  /** Image Editor → Blend: AI edit of one photo with a prompt (saved Image API / MCP tool). */
  editorAiEdit: (req: AiEditRequest) => Promise<AiEditResult>;
  /** ImageRecords for files of a folder (relative paths). */
  enhanceRecords: (folder: string, rels: string[]) => Promise<ImageRecordLite[]>;
  /** Pick a folder and return a project for it: the saved .pebble whose
   *  sourceFolder matches, or null when none exists (the view then creates one). */
  findProjectForFolder: (folder: string) => Promise<string | null>;

  // Cutout Studio + custom stickers
  /** Save a transparent PNG cutout into `<sourceFolder>/cutouts/`. */
  saveCutout: (sourceFolder: string, baseName: string, dataUrl: string) => Promise<CutoutSaveResult>;
  /** Save a PNG into the global My Stickers library (~/PebbleAlbum/stickers). */
  saveSticker: (dataUrl: string, name?: string) => Promise<CustomSticker>;
  /** Save a mask PNG as a NEW file under `<sourceFolder>/.pebble_masks/` and
   *  return its project-relative path. `kind` 'erase' (default; alpha = keep →
   *  `<imageId>_<ts>.png`) or 'filter' (alpha = filter amount, the Filter brush →
   *  `<imageId>_fx_<ts>.png`). */
  saveEraseMask: (sourceFolder: string, imageId: string, dataUrl: string, kind?: 'erase' | 'filter') => Promise<{ relativePath: string }>;
  /** "Add photo": file dialog (multi-select). Files outside the album folder are
   *  copied into `<sourceFolder>/added/`. Returns a registry record per photo. */
  addPhotos: (sourceFolder: string) => Promise<ImageRecord[]>;
  listCustomStickers: () => Promise<CustomSticker[]>;
  deleteCustomSticker: (path: string) => Promise<void>;
  /** User-made corners/frames from <library>/corners + <library>/frames (sanitised SVGs; SVG Studio output). */
  listUserOverlays: () => Promise<UserOverlay[]>;

  // Slideshow music + video export
  /** Bundled default tracks + the user's ~/PebbleAlbum/music library. */
  listMusic: () => Promise<MusicTrack[]>;
  /** File-dialog: copy chosen audio files into the music library. */
  addMusic: () => Promise<MusicTrack[]>;
  /** Read a library track as a data URL (for WebAudio playback/recording). */
  readMusicBase64: (path: string) => Promise<string>;
  /**
   * A pitch-kept time-stretched copy of SOURCE seconds from..to (whole seconds) of a library
   * track at `speed` (0.25–4): ffmpeg atempo, cached under <library>/.pebble_cache/audio-speed/.
   * For album audio clips with a speed (src/engine/videoMix.ts stretchTrack).
   */
  stretchMusic: (path: string, speed: number, from: number, to: number) => Promise<MusicStretchResult>;
  /** Save a recorded slideshow video via a Save dialog. Returns path or null. */
  saveVideo: (data: ArrayBuffer, defaultName: string) => Promise<string | null>;
  /** Look for the user's yt-dlp (PATH, /opt/homebrew/bin, /usr/local/bin, ~/.local/bin). */
  ytDlpStatus: () => Promise<YtDlpStatus>;
  /** Fetch one YouTube video's audio into the music library (validated in main). */
  youtubeAudioDownload: (url: string) => Promise<YouTubeAudioResult>;
  /** Stop the running download and remove its partial files. */
  youtubeAudioCancel: () => Promise<void>;
  /** Progress of the running download; returns an unsubscribe. */
  onYoutubeAudioProgress: (cb: (p: YouTubeAudioProgress) => void) => () => void;

  // Duplicate Folder Finder
  /** Full scan (or cache-resume) + analysis of the given roots. */
  dupScan: (roots: string[], opts: DupScanOptions) => Promise<DupReport>;
  /** Incremental re-scan (mtime-skip) + re-analysis of the current session. */
  dupSync: () => Promise<DupReport>;
  /** Re-analyse the existing snapshot with a different match key (no disk I/O). */
  dupSetMatchBy: (matchBy: DupMatchBy) => Promise<DupReport>;
  onDupProgress: (cb: (p: DupProgress) => void) => void;
}

// ---- AI Enhance provider ----------------------------------------------------

/** Image-generation backends the Enhance studio can call. `mock` is an offline
 *  test provider (returns the input re-tinted) used by the smoke tests. */
export type AiProviderKind = 'openai' | 'gemini' | 'openai_compatible' | 'mock' | 'mcp';
/** The kinds the "API key" tab offers. */
export type AiApiProviderKind = Exclude<AiProviderKind, 'mcp'>;

/** Image editing through an MCP server's tool (Enhance → Image API → MCP tab). */
export interface McpProviderSettings {
  /** Server name in <Pebble>/mcp-servers.json. */
  server: string;
  tool: string;
  /** Tool argument that receives the photo (data: URL or raw base64). */
  imageArg: string;
  /** Tool argument that receives the prompt. */
  promptArg: string;
  /** Argument used to re-call the tool while it answers "pending" (e.g. chatId). '' = no polling. */
  followUpArg?: string;
  /** Other arguments sent with every call (e.g. format, maxDimension, timeoutSeconds). */
  args?: Record<string, string | number | boolean>;
  /** Shrink the photo so its base64 stays under this (KB). Default 700. */
  maxImageKB?: number;
  /** Total time for one edit, follow-ups included (s). Default 300. */
  timeoutSec?: number;
  imageEncoding?: 'dataUrl' | 'base64';
}

export interface AiProviderConfig {
  /** The ACTIVE provider ('mcp' = the MCP tab). */
  provider: AiProviderKind;
  /** When provider is 'mcp': the kind last chosen in the API-key tab (its values are kept). */
  apiProvider?: AiApiProviderKind;
  /** The MCP tab's settings (kept even while an API provider is active). */
  mcp?: McpProviderSettings;
  apiKey: string;
  /** Model id, e.g. gpt-image-2.5-sunburst / gemini-3.1-flash-image (defaults in mcp/enhance/providerConfig.mjs). */
  model: string;
  /** API base URL (required for openai_compatible; defaults otherwise). */
  baseUrl?: string;
  /** Provider-specific output size hint, e.g. "auto" | "1024x1536". */
  size?: string;
  /** Provider-specific quality hint, e.g. "high" | "medium". */
  quality?: string;
  updatedAt?: string;
}

export interface AiProviderStatus {
  configured: boolean;
  provider: AiProviderKind | null;
  model: string | null;
  baseUrl: string | null;
  /** e.g. "sk-…k3Qz" — never the full key. */
  keyHint: string | null;
  /** Whether this provider accepts an inpainting mask (keep-face mode). */
  supportsMask: boolean;
  /** Absolute path of the config file. */
  file: string;
  /** provider 'mcp' only. */
  mcpServer?: string | null;
  mcpTool?: string | null;
}

export interface McpToolSchemaProp { type?: string | string[]; description?: string; enum?: unknown[]; default?: unknown; items?: unknown }
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: { type?: string; properties?: Record<string, McpToolSchemaProp>; required?: string[] };
}
/** A server in Pebble's own MCP list — env VALUES never reach the renderer. */
export interface McpServerSummary {
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
  addedAt?: string;
  /** Cached tools/list (refreshed by Test connection / Refresh tools). */
  tools: McpToolInfo[];
  toolsAt: string | null;
}
export interface McpServerList { servers: McpServerSummary[]; last: string }
/** A detected server to prefill "Add MCP server" with (e.g. the TabBridge Gemini connector). */
export interface McpServerSuggestion { name: string; source: string; text: string }
/** Defaults for a known image tool (e.g. Gemini__image), from mcp/enhance/mcpClient.mjs. */
export interface McpToolPreset {
  label: string;
  imageArg: string;
  promptArg: string;
  followUpArg: string;
  args: Record<string, string | number | boolean>;
  maxImageKB: number;
  timeoutSec: number;
  note: string;
}

export interface AiProviderTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  /** MCP test: the fresh tools/list (also cached on the server). */
  tools?: McpToolInfo[];
  /** Sample edit / try: a small preview (data: URL) of the returned image. */
  previewDataUrl?: string;
}

/** An ImageRecord whose relativePath always uses "/" (for in-memory editor projects). */
export type ImageRecordLite = import('./pebble.types').ImageRecord;

/** A named AI prompt the user saved (app-wide: `<Pebble>/saved-prompts.json`). Only the text they typed. */
export interface SavedPrompt {
  id: string;
  name: string;
  text: string;
  createdAt: string;
  updatedAt: string;
}
/** Result of a saved-prompt change; `prompts` is always the current list. `exists` = the name is
 *  taken (repeat with overwrite), `invalid` = empty name/text, `missing` = unknown id. */
export interface SavedPromptResult {
  ok: boolean;
  reason?: 'exists' | 'invalid' | 'missing';
  message?: string;
  saved?: SavedPrompt;
  existing?: SavedPrompt;
  prompts: SavedPrompt[];
}

/** A file in <folder>/ai-generated or <folder>/ai-edited (mcp/enhance/aiFiles.mjs). */
export interface EnhanceResultFile {
  kind: 'ai' | 'edit';
  file: string;
  /** e.g. "ai-generated/IMG_1__ai02.png" (relative to the photo folder). */
  relativePath: string;
  absolutePath: string;
  stem: string;
  n: number;
  /** Source photo (relative path), from the sidecar. */
  source?: string;
  /** Merged picture (`merged-…`): every photo it was made from, in order (photo 1 = source). */
  merged?: string[];
  prompt?: string;
  provider?: string;
  /** Edited files: which result they were made from. */
  from?: string;
  createdAt?: string;
  mtimeMs: number;
  /** The album (meta.name) it was made for — that album shows it automatically; others list it. */
  album?: string;
  /** Made by enhance_photo: hidden in every album until that album accepts it. */
  review?: boolean;
  /** Decisions per album name (enhance_decide). Read them with reviewOf() — engine/aiVersions.ts. */
  states?: Record<string, { state: 'accepted' | 'rejected'; decidedAt?: string }>;
  /** Only on what autoFor() returns: this album accepted it, and when. */
  state?: 'accepted' | 'rejected' | 'candidate';
  decidedAt?: string;
  /** Pixel size (sidecar, else the file header). */
  width?: number;
  height?: number;
}

/** Image Editor → Blend → Face restore (electron/ipc/blend.ipc.ts). Paths relative to sourceFolder. */
export interface FaceLayerRequest {
  sourceFolder: string;
  /** Photo whose face is used (the original). */
  sourceRel: string;
  /** Photo that receives it (the one below, e.g. the AI version). */
  targetRel: string;
  feather?: number; toneMatch?: number; expand?: number; maskTop?: number; pad?: number;
}
export interface FaceLayerResult {
  ok: boolean;
  error?: string;
  /** The new face-patch layer file (under .pebble_work/). */
  record?: import('./pebble.types').ImageRecord;
  /** Patch box in the target photo's pixels. */
  box?: { x: number; y: number; width: number; height: number };
  targetWidth?: number;
  targetHeight?: number;
  /** Feathered face mask for the patch (alpha = keep), for the layer's erase mask. */
  maskDataUrl?: string;
  residualPx?: number; rotationDeg?: number; scale?: number;
}
export interface BlendWindowRequest { folder: string; source: string; base?: string | null; album?: string }
export interface BlendSavedInfo { folder: string; source: string; relativePath: string; album?: string; /** The picture the blend was made on. */ from?: string | null }
/** Several people: `sourceRels` = the original photo(s); `count` = people the user says are there (0 = find them). */
export interface FaceLayersRequest {
  sourceFolder: string;
  sourceRels: string[];
  targetRel: string;
  count?: number;
  /** Only the ONE face inside this box (fractions of the photo below) — "Restore a face in an area". */
  region?: { x: number; y: number; width: number; height: number };
  /** "Change photo": the person may look very different — when nobody is recognised, use the
   *  most similar face in the photo(s) (the only face, for a portrait) instead of failing. */
  anyFace?: boolean;
  feather?: number; toneMatch?: number; expand?: number; maskTop?: number; pad?: number;
}
export interface FaceLayersResult {
  ok: boolean;
  error?: string;
  targetWidth?: number;
  targetHeight?: number;
  /** One face layer per matched person (box in the target photo's pixels). */
  layers?: Array<{
    record: import('./pebble.types').ImageRecord;
    box: { x: number; y: number; width: number; height: number };
    maskDataUrl: string;
    residualPx: number;
    sourceRel: string;
    /** 'face' = recognised by identity, 'position' = by place in the photo (AI changed the face too much),
     *  'closest' = not recognised, the most similar face of the chosen photo (anyFace). */
    matchedBy: 'face' | 'position' | 'closest';
    distance: number;
  }>;
  facesBelow?: number;
  facesInSources?: number[];
  unmatched?: number;
}
/** "Match lighting" for a face layer: region = the layer's box as fractions of the AI image below. */
export interface FaceRelightRequest {
  sourceFolder: string;
  faceRel: string;
  maskRel?: string | null;
  targetRel: string;
  region: { x: number; y: number; width: number; height: number };
  /** 0..1 (1 = the AI's light fully). */
  strength?: number;
}
export interface FaceRelightResult { ok: boolean; error?: string; record?: import('./pebble.types').ImageRecord; shift?: { L: number; a: number; b: number } }
export interface AiEditRequest { sourceFolder: string; rel: string; prompt: string }
export interface AiEditResult { ok: boolean; error?: string; record?: import('./pebble.types').ImageRecord; elapsedMs?: number; note?: string }

export interface EnhanceJobRequest {
  folder: string;
  /** Photos (relative paths) with the prompt for each. */
  items: { filename: string; prompt: string }[];
  /** Results per photo (1–8). */
  variations: number;
  /** Appended to every prompt when non-empty (the "keep identity" paragraph). */
  identityText?: string;
  /** The album (meta.name) the versions are made for: only that album shows them automatically. */
  album?: string;
  /** Merge: ALL items (in order — "photo 1", "photo 2"…) go into ONE request with items[0].prompt;
   *  the result is an AI version of items[0]. */
  merge?: boolean;
}
export type EnhanceJobTaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped';
export interface EnhanceJobTask { filename: string; prompt: string; status: EnhanceJobTaskStatus; outputs: string[]; errors: string[]; startedAt?: string; endedAt?: string;
  /** Merge task: every photo sent together (filename = sources[0]). */
  sources?: string[] }
export interface EnhanceJobState {
  id: string;
  folder: string;
  state: 'running' | 'paused' | 'stopping' | 'done' | 'stopped' | 'failed';
  variations: number;
  identityText: string;
  /** Generations planned / finished / failed. */
  total: number;
  done: number;
  failed: number;
  provider: string;
  current: { filename: string; variation: number; message: string; startedAt: string } | null;
  error: string | null;
  tasks: EnhanceJobTask[];
  startedAt: string;
  endedAt: string | null;
}

/** music:stretch result: FLAC bytes whose time t' is source time `from` + t' × `speed`. */
export interface MusicStretchResult {
  ok: boolean;
  data?: Uint8Array;
  from?: number;
  to?: number;
  speed?: number;
  error?: string;
}

/** A slideshow music track (bundled default or user library). */
export interface MusicTrack {
  path: string; name: string; source: 'bundled' | 'library';
  /** Library tracks fetched from a YouTube link (music-sources.json sidecar). */
  origin?: 'youtube'; sourceUrl?: string;
}

/** Is the user's yt-dlp installed? (Pebble never installs or downloads it.) */
export interface YtDlpStatus {
  found: boolean;
  path?: string;
  version?: string;
  /** Version is old enough that YouTube downloads may fail. */
  outdated?: boolean;
  installCommand: string;
  upgradeCommand: string;
}
export interface YouTubeAudioProgress {
  phase: 'starting' | 'download' | 'convert' | 'saving';
  /** 0–100 while downloading; null when unknown. */
  percent: number | null;
  title?: string;
}
export type YouTubeAudioErrorCode =
  | 'invalid-url' | 'not-installed' | 'busy' | 'unavailable' | 'private' | 'age-restricted'
  | 'network' | 'too-long' | 'too-big' | 'outdated' | 'timeout' | 'cancelled' | 'failed';
export type YouTubeAudioResult =
  | { ok: true; track: MusicTrack; title: string }
  | { ok: false; code: YouTubeAudioErrorCode; error: string };

// ---- Duplicate Folder Finder (quick tool) ----------------------------------

/** How two files are considered "the same" (metadata only — never content). */
export type DupMatchBy = 'name' | 'name_date' | 'name_size' | 'name_date_size';

export interface DupScanOptions { matchBy: DupMatchBy; skipSystemDirs: boolean }

export interface DupProgress {
  phase: 'scan' | 'analyze' | 'done';
  dirs: number;
  files: number;
  /** Dirs reused from the previous snapshot without re-statting (sync). */
  reusedDirs: number;
  currentPath?: string;
}

/** Compact folder-table row sent once per report; rows reference it by id. */
export interface DupFolderInfo {
  id: number;
  /** Parent folder id, −1 for a selected root itself. */
  parent: number;
  /** Index into report.roots. */
  root: number;
  path: string;
  /** Direct (non-junk) file count. */
  files: number;
  /** Recursive file count (whole subtree). */
  recFiles: number;
}

export interface DupFolderPair {
  a: number;
  b: number;
  /** Directly shared file keys between the two folders. */
  shared: number;
  /** Rolled-up shared count incl. matched subtrees (folder-of-folder). */
  recShared: number;
  /** recShared / min(recFilesA, recFilesB), 0..1 — the slider filters this. */
  sim: number;
  scope: 'within' | 'across';
}

export interface DupFileGroup {
  name: string;
  size: number;
  mtime: number;
  /** Folder ids containing this file (capped — see total). */
  locs: number[];
  total: number;
  scope: 'within' | 'across';
}

export interface DupReport {
  roots: string[];
  folders: DupFolderInfo[];
  /** Every candidate pair with sim ≥ 0.3 (sorted by sim desc, capped). */
  pairs: DupFolderPair[];
  fileGroups: DupFileGroup[];
  stats: {
    dirs: number; files: number;
    scanMs: number; analyzeMs: number;
    reusedDirs: number; cacheHit: boolean;
    pairsTotal: number; fileGroupsTotal: number;
  };
}

/** A saved cutout PNG inside the album's source folder (cutouts/…). */
export interface CutoutSaveResult { absolutePath: string; relativePath: string; width: number; height: number }

/** A user-made corner / frame SVG from the art library (ids user_corner_<stem> / user_frame_<stem>). */
export interface UserOverlay { id: string; kind: 'corner' | 'frame'; label: string; svg: string; goldArt: boolean }

/** A PNG in the user's global "My Stickers" library (~/PebbleAlbum/stickers). */
export interface CustomSticker { path: string; name: string; width: number; height: number }
