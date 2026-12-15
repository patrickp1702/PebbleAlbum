/**
 * shared/ipc.ts — THE contract between SVG Studio's main process, preload and
 * renderer. Types only (plus channel names). Change it deliberately: every
 * side codes against it.
 *
 * Renderer access: `window.studio` (see electron/preload.ts, typed by StudioApi).
 */

// ── AI generation ────────────────────────────────────────────────────────────

/** What the user is making. Decides the prompt template, trace defaults and the Add-to-Pebble target. */
export type ArtKind = 'sticker' | 'corner' | 'frame' | 'sketch' | 'icon';
/** Style hint for the prompt and the default recolour. */
export type ArtStyle = 'gold' | 'line' | 'filled' | 'flat';

/** Key-free summary of the AI Enhance provider setup (never contains a key). */
export interface StudioProviderInfo {
  configured: boolean;
  /** 'mcp' | 'gemini' | 'openai' | 'openai_compatible' | 'mock' | null */
  provider: string | null;
  /** Human label, e.g. "Gemini (TabBridge) · Gemini__image" or "OpenAI Images · gpt-image…" */
  label: string;
  model: string | null;
  mcpServer?: string | null;
  mcpTool?: string | null;
  /** Labels of the fallback providers that will be tried, in order, if the first fails. */
  fallbacks: string[];
  /** Where the settings file lives (PEBBLE_HOME/ai-provider.json). */
  file: string;
}

export interface GenerateArtRequest {
  /** The user's own words. */
  prompt: string;
  kind: ArtKind;
  style: ArtStyle;
  /** Force the offline mock (bundled sample PNG through the mock provider). */
  mock?: boolean;
  /** Continue this chat (MCP provider only; returned as SourceImage.chatId by the previous generation). Absent = start a new chat. */
  chatId?: string;
  /** The earlier request of this chat (used when the chat cannot be continued, so the change has context). */
  previous?: string;
}

/** A raster source image held by the main process (generated, imported, or a sample). */
export interface SourceImage {
  id: string;
  /** Absolute path of the PNG in the tool's work folder (never inside an album). */
  path: string;
  /** Small preview (long side ≤ 1024) as a data URL. */
  dataUrl: string;
  width: number;
  height: number;
  /** "Gemini (TabBridge) · Gemini__image", "mock", "imported", … */
  model: string;
  /** The full prompt that was sent (generation only). */
  prompt?: string;
  note?: string;
  kind?: ArtKind;
  style?: ArtStyle;
  /** The AI chat this image came from (MCP provider only); pass back in GenerateArtRequest.chatId to refine it. */
  chatId?: string;
}

// ── Vectorising ──────────────────────────────────────────────────────────────

/** 'line' = potrace one-colour; 'color' = quantise to N colours, trace each layer, stack. */
export type TraceMode = 'line' | 'color';
export type BackgroundRemoval = 'none' | 'auto' | 'ai';
export type Recolor = 'none' | 'gold' | 'solid';

export interface TraceOptions {
  mode: TraceMode;
  /** 0..255 luminance threshold for line mode; -1 = automatic (Otsu). */
  threshold: number;
  /** potrace turdSize: drop specks smaller than this many px². */
  turdSize: number;
  /** 0..1.33 corner smoothing (potrace alphaMax). */
  smoothing: number;
  /** 0..1 extra path simplification (curve optimisation tolerance). */
  simplify: number;
  /** Colour count for 'color' mode, 2..16. */
  colors: number;
  /** 'auto' = flood the near-uniform border background; 'ai' = @imgly/background-removal-node. */
  background: BackgroundRemoval;
  recolor: Recolor;
  /** Used when recolor = 'solid'. Hex. */
  solidColor: string;
  /** Frames: keep this fraction (0..0.9) of the centre transparent (a clean window). 0 = off. */
  frameWindow: number;
  /** Frames, frameSource 'quarter': rebuild all four corners by mirroring the top-left quarter. */
  mirrorCorners: boolean;
  /**
   * One <path> per shape (outline + its holes) instead of one compound path per colour.
   * Default true; false = one compound path per layer. Absent = true.
   */
  separateShapes?: boolean;
  /** Trace dark-on-light (false) or light-on-dark (true) in line mode. */
  invert: boolean;
  /** Long side in px used for tracing (source resolution capped here). 512..4096. */
  maxSize: number;
  /**
   * Background 'auto' only: also clear enclosed background-coloured areas the border
   * flood cannot reach (gaps between strings, inside rings). Optional; default true.
   * Turn off for art with large white fills.
   */
  clearHoles?: boolean;
  /**
   * Frames (kind 'frame') only. 'corner' = the image is ONE top-left corner ornament: it is
   * trimmed and placed, with mirrored copies, at the four corners of a transparent canvas of
   * `frameAspect` (symmetric by construction). 'quarter' = the image is a whole frame: mirror
   * its top-left quarter (`mirrorCorners`) and clear `frameWindow`. Optional; absent = 'quarter'.
   */
  frameSource?: 'corner' | 'quarter';
  /** Frames, 'corner': canvas width / height (1.5 = 3:2 landscape). Default 1.5. */
  frameAspect?: number;
  /** Frames, 'corner': corner art size as a fraction of the frame's SHORT side (0.15..0.5). Default 0.42. */
  frameCornerSize?: number;
  /** Frames, 'corner': a thin inner hairline rectangle linking the four corners. */
  frameBorder?: boolean;
}

export interface TraceRequest {
  sourceId: string;
  kind: ArtKind;
  options: TraceOptions;
}

export interface TraceResult {
  /** Sanitised, standalone SVG markup (paths only; gold gradient in <defs> when recoloured). */
  svg: string;
  width: number;
  height: number;
  /** Number of <path> elements. */
  paths: number;
  /** Colour layers (1 in line mode). */
  layers: number;
  bytes: number;
  ms: number;
  /** The cleaned (background-removed) PNG that was traced, as a data URL (≤1024 px) — the reference layer. */
  cleanedDataUrl?: string;
}

// ── Files, export, Pebble ────────────────────────────────────────────────────

export type PebbleTarget = 'sticker' | 'corner' | 'frame';

export interface AddToPebbleRequest {
  svg: string;
  target: PebbleTarget;
  /** Display name; sanitised into the file name. */
  name: string;
  /** Corner/frame art in the fixed gold palette → the album may recolour it to the theme (patterns.json `recolor: "gold"`). */
  goldArt?: boolean;
}

export interface AddToPebbleResult {
  /** Absolute path written (sticker = the PNG the album reads; corner/frame = the SVG). */
  path: string;
  /** Extra files written (sticker SVG source, sidecar JSON). */
  extra: string[];
  /** The id the album will list it under (corner/frame: `user_corner_<name>` / `user_frame_<name>`). */
  id: string;
  target: PebbleTarget;
}

export interface PebbleLibraryItem { name: string; path: string; target: PebbleTarget }

export interface SavedFile { path: string; name: string }
export interface OpenedSvg {
  path: string; name: string; svg: string;
  /** What the safety pass removed that the user may notice (e.g. embedded images in unsupported formats). Optional. */
  note?: string;
}

// ── Tabs, session, projects ──────────────────────────────────────────────────

/** One undo/redo step as stored in a session (document XML + selected index paths). */
export interface HistoryStep { label: string; xml: string; selection: number[][] }

/**
 * Everything one editor tab holds: the drawing (+ its history in a session), the view,
 * the reference layer and the tab's own AI chat. Chat entries are the renderer's
 * ChatEntry objects with the source images' preview data stripped (re-read by id).
 */
export interface TabSnapshot {
  id: string;
  xml: string;
  fileName: string;
  /** The .svg this tab was opened from (null = none). */
  filePath: string | null;
  /** The .svgstudio project this tab is saved as (null = not saved as a project). */
  projectPath: string | null;
  dirty: boolean;
  history?: { undo: HistoryStep[]; redo: HistoryStep[]; base: HistoryStep } | null;
  view?: { zoom: number; panX: number; panY: number } | null;
  reference?: { dataUrl: string; x: number; y: number; width: number; height: number; visible: boolean; opacity: number } | null;
  chat: { entries: unknown[]; chatId: string | null; lastKind: ArtKind; lastPrompt: string };
}

/** The open tabs, restored on the next start (<userData>/svg-studio/session.json). */
export interface StudioSession {
  version: 1; active: string | null; tabs: TabSnapshot[];
  /** Set by sessionLoad when the previous file could not be read (it is kept aside, not overwritten). */
  note?: string;
}

/**
 * Result of Upload image (dialog, drop or pasted file): a raster to vectorise in the chat
 * (the same trace card as an AI image), or an SVG to use as is (sanitised).
 */
export type UploadedImage =
  | { kind: 'image'; name: string; source: SourceImage }
  | { kind: 'svg'; name: string; svg: string; note?: string };

/** Result of File › Open: an SVG, or a saved project (.svgstudio). */
export type OpenedFile =
  | ({ kind: 'svg' } & OpenedSvg)
  | { kind: 'project'; path: string; name: string; tab: TabSnapshot; note?: string };

export interface ExportRasterRequest {
  svg: string;
  format: 'png' | 'jpeg';
  /** Output width in px (height follows the aspect). */
  width: number;
  /** JPEG background / optional PNG background. Hex, or null = transparent (PNG only). */
  background: string | null;
  suggestedName: string;
}

/** The tool's own symbol library (userData/svg-studio/library). */
export interface LibraryItem { id: string; name: string; svg: string; savedAt: string }

/** Commands sent from the native menu to the renderer (`studio:menu`). */
export type MenuCommand =
  | 'new' | 'open' | 'upload' | 'save' | 'saveAs' | 'closeTab' | 'reopenTab' | 'nextTab' | 'prevTab' | 'exportSvg' | 'exportPng' | 'exportJpeg' | 'addToPebble'
  | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'duplicate' | 'delete' | 'selectAll'
  | 'group' | 'ungroup' | 'zoomIn' | 'zoomOut' | 'zoomFit' | 'zoom100' | 'toggleXml' | 'toggleChat';

/** What `window.studio` offers the renderer. All calls are async IPC. */
export interface StudioApi {
  // AI
  providerInfo(): Promise<StudioProviderInfo>;
  generate(req: GenerateArtRequest): Promise<SourceImage>;
  /** Progress lines while generating/tracing. Returns an unsubscribe function. */
  onStatus(cb: (msg: string) => void): () => void;
  /** Upload dialog: PNG/JPEG/WebP/GIF/TIFF/AVIF (→ traced in the chat) or SVG (→ used as is). */
  uploadImage(): Promise<UploadedImage | null>;
  /** The same for a file dropped on the window or pasted (its bytes; ≤ 50 MB). */
  uploadImageData(name: string, data: Uint8Array): Promise<UploadedImage>;
  /** The bundled sample PNG ('line' = gold rose corner line art, 'color' = a flat multi-colour sticker). */
  sampleImage(which: 'line' | 'color'): Promise<SourceImage>;
  trace(req: TraceRequest): Promise<TraceResult>;
  // Files
  sanitize(svg: string): Promise<string>;
  openSvg(): Promise<OpenedSvg | null>;
  /** Open dialog for an .svg or a project (.svgstudio). */
  openFile(): Promise<OpenedFile | null>;
  /** Save a tab as a project (.svgstudio, the drawing + its chat + source images). Overwrites only a dialog-approved path. */
  saveProject(tab: TabSnapshot, suggestedName: string, path?: string | null): Promise<SavedFile | null>;
  /** Preview data URL of a work image (chat cards restored from a session/project), or null if it is gone. */
  sourcePreview(id: string): Promise<string | null>;
  sessionLoad(): Promise<StudioSession | null>;
  sessionSave(session: StudioSession): Promise<void>;
  /** Synchronous save (window closing). */
  sessionSaveSync(session: StudioSession): void;
  saveSvg(svg: string, suggestedName: string, path?: string | null): Promise<SavedFile | null>;
  exportRaster(req: ExportRasterRequest): Promise<SavedFile | null>;
  // Pebble
  addToPebble(req: AddToPebbleRequest): Promise<AddToPebbleResult>;
  listPebble(target: PebbleTarget): Promise<PebbleLibraryItem[]>;
  revealPath(p: string): Promise<void>;
  // Library (the tool's own saved symbols)
  libraryList(): Promise<LibraryItem[]>;
  librarySave(name: string, svg: string): Promise<LibraryItem>;
  libraryDelete(id: string): Promise<void>;
  // Native menu → renderer
  onMenu(cb: (cmd: MenuCommand) => void): () => void;
  /** Tell main whether the doc has unsaved edits (close-guard + window title). */
  setDirty(dirty: boolean, title: string): void;
}

export const CH = {
  providerInfo: 'studio:providerInfo',
  generate: 'studio:generate',
  status: 'studio:status',
  uploadImage: 'studio:uploadImage',
  uploadImageData: 'studio:uploadImageData',
  sampleImage: 'studio:sampleImage',
  trace: 'studio:trace',
  sanitize: 'studio:sanitize',
  openSvg: 'studio:openSvg',
  openFile: 'studio:openFile',
  saveProject: 'studio:saveProject',
  sourcePreview: 'studio:sourcePreview',
  sessionLoad: 'studio:sessionLoad',
  sessionSave: 'studio:sessionSave',
  sessionSaveSync: 'studio:sessionSaveSync',
  saveSvg: 'studio:saveSvg',
  exportRaster: 'studio:exportRaster',
  addToPebble: 'studio:addToPebble',
  listPebble: 'studio:listPebble',
  revealPath: 'studio:revealPath',
  libraryList: 'studio:libraryList',
  librarySave: 'studio:librarySave',
  libraryDelete: 'studio:libraryDelete',
  menu: 'studio:menu',
  setDirty: 'studio:setDirty',
} as const;

/** Defaults per kind (the renderer starts from these; the user tunes with sliders). */
export function defaultTraceOptions(kind: ArtKind, style: ArtStyle): TraceOptions {
  const colorMode = style === 'flat' && kind !== 'sketch' && kind !== 'icon';
  const filled = style === 'filled';
  return {
    mode: colorMode ? 'color' : 'line',
    threshold: -1,
    turdSize: kind === 'sketch' ? 4 : 8,
    smoothing: kind === 'icon' ? 0.8 : 1.0,
    simplify: kind === 'icon' ? 0.3 : 0.2,
    colors: 6,
    background: 'auto',
    recolor: style === 'gold' ? 'gold' : filled ? 'solid' : 'none',
    solidColor: '#2b2b2b',
    separateShapes: true,
    frameWindow: 0,
    mirrorCorners: kind === 'frame',
    invert: false,
    maxSize: 2048,
    ...(kind === 'frame' ? { frameSource: 'corner' as const, frameAspect: 1.5, frameCornerSize: 0.42, frameBorder: style !== 'flat' } : {}),
  };
}
