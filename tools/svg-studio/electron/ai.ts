/**
 * ai.ts — AI generation for SVG Studio, through the SAME provider setup as Pebble's
 * AI Enhance (PEBBLE_HOME/ai-provider.json + mcp-servers.json, read-only). Reuses
 * Pebble's modules by import: providerConfig.mjs (settings), providers.mjs (adapters).
 *
 * Image models here are "edit" models: they take an input image. We send a blank white
 * 1024×1024 canvas and ask the model to draw on it. Offline/mock: a bundled sample PNG
 * goes through Pebble's mock provider instead (so the whole pipeline is exercised).
 *
 * Results are PNGs in <userData>/svg-studio/work/<id>.png — never inside an album.
 * Secrets: no key / MCP env value is ever logged, returned or shown (labels are built
 * from provider kind + model/tool names; errors are scrubbed).
 */
import { app, dialog } from 'electron';
import { promises as fs, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { readProviderConfig, normalizeProviderConfig, PROVIDER_DEFAULTS, providerConfigPath } from '../../../mcp/enhance/providerConfig';
import { generateImage } from '../../../mcp/enhance/providers';
import { presetForTool } from '../../../mcp/enhance/mcpClient';
import type { AiProviderConfig } from '../../../src/types/ipc.types';
import type { ArtKind, ArtStyle, GenerateArtRequest, SourceImage, StudioProviderInfo } from '../shared/ipc';
import { mainWindow } from './state';

const here = path.dirname(fileURLToPath(import.meta.url));

export function pebbleHome(): string {
  return process.env.PEBBLE_HOME || path.join(os.homedir(), 'Documents', 'Pebble');
}
export function studioDir(...parts: string[]): string {
  return path.join(app.getPath('userData'), 'svg-studio', ...parts);
}
export function workDir(): string { return studioDir('work'); }

/** Bundled resources: out/main → ../../resources (built and dev), or the source tree. */
export function resourcePath(name: string): string {
  const candidates = [
    path.resolve(here, '../../resources', name),
    path.resolve(here, '../resources', name),
    path.resolve(process.cwd(), 'tools/svg-studio/resources', name),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

export function sendStatus(msg: string): void {
  mainWindow()?.webContents.send('studio:status', msg);
}

// ── Secrets hygiene ──────────────────────────────────────────────────────────
let knownSecrets: string[] = [];
function rememberSecrets(cfg: AiProviderConfig | null): void {
  knownSecrets = [];
  if (cfg?.apiKey && cfg.apiKey.length >= 4) knownSecrets.push(cfg.apiKey);
}
export function scrub(msg: unknown): string {
  let s = String((msg as Error)?.message ?? msg ?? '');
  for (const k of knownSecrets) s = s.split(k).join('[key]');
  return s
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[key]')
    .replace(/\b(sk-|AIza)[A-Za-z0-9*._\-]{4,}/g, '$1[key]')
    .replace(/([?&](key|api_key|token)=)[^&\s]+/gi, '$1[key]')
    .slice(0, 600);
}

// ── Provider info ────────────────────────────────────────────────────────────
function labelOf(cfg: AiProviderConfig): string {
  if (cfg.provider === 'mcp') {
    const server = cfg.mcp?.server || 'MCP';
    const tool = cfg.mcp?.tool || '?';
    const srv = presetForTool(tool)?.label || `MCP ${server}`;
    return `${srv} · ${tool}`;
  }
  if (cfg.provider === 'mock') return 'Mock (offline test)';
  const d = PROVIDER_DEFAULTS[cfg.provider];
  return `${d?.label || cfg.provider}${cfg.model ? ` · ${cfg.model}` : ''}`;
}

/** The API-key provider kept alongside an active MCP provider, if it is complete. */
function apiFallback(cfg: AiProviderConfig): AiProviderConfig | null {
  if (cfg.provider !== 'mcp' || !cfg.apiProvider || cfg.apiProvider === 'mock') return null;
  try {
    return normalizeProviderConfig({ provider: cfg.apiProvider, apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl, size: cfg.size, quality: cfg.quality });
  } catch { return null; }
}

async function loadConfig(): Promise<AiProviderConfig | null> {
  const cfg = await readProviderConfig(pebbleHome());
  rememberSecrets(cfg);
  return cfg;
}

export async function providerInfo(): Promise<StudioProviderInfo> {
  const home = pebbleHome();
  const file = providerConfigPath(home);
  let cfg: AiProviderConfig | null = null;
  try { cfg = await loadConfig(); } catch (e) {
    return { configured: false, provider: null, label: `Settings unreadable: ${scrub(e)}`, model: null, fallbacks: [], file };
  }
  if (!cfg) return { configured: false, provider: null, label: 'No AI provider set up (Pebble → AI Enhance → Image API)', model: null, fallbacks: [], file };
  if (cfg.provider === 'mock') return { configured: true, provider: 'mock', label: labelOf(cfg), model: 'mock', fallbacks: [], file };
  const chain = providerChain(cfg);
  const first = chain[0] ?? cfg;
  return {
    configured: chain.length > 0,
    provider: first.provider,
    label: chain.length ? labelOf(first) : 'The AI settings are incomplete (Pebble → AI Enhance → Image API)',
    model: first.provider === 'mcp' ? first.mcp?.tool || null : first.model || null,
    mcpServer: first.provider === 'mcp' ? first.mcp?.server || null : null,
    mcpTool: first.provider === 'mcp' ? first.mcp?.tool || null : null,
    fallbacks: chain.slice(1).map(labelOf),
    file,
  };
}

/**
 * The order generation tries providers in: the MCP image tool (TabBridge) whenever its
 * settings are complete — even if an API provider is the active one — then the active
 * provider, then any other complete provider kept in the file. Deduplicated. The offline
 * mock is never mixed in (choosing it is an explicit test mode, handled by the caller).
 */
export function providerChain(cfg: AiProviderConfig): AiProviderConfig[] {
  const out: AiProviderConfig[] = [];
  const keyOf = (c: AiProviderConfig) => (c.provider === 'mcp' ? `mcp:${c.mcp?.server}:${c.mcp?.tool}` : `${c.provider}:${c.model}:${c.baseUrl}`);
  const add = (c: AiProviderConfig | null) => {
    if (!c || c.provider === 'mock') return;
    if (!out.some((o) => keyOf(o) === keyOf(c))) out.push(c);
  };
  // 1. MCP tool whenever configured.
  if (cfg.mcp) {
    try { add(cfg.provider === 'mcp' ? cfg : normalizeProviderConfig({ ...cfg, provider: 'mcp', apiProvider: cfg.provider as AiProviderConfig['apiProvider'] })); } catch { /* incomplete MCP settings */ }
  }
  // 2. The active provider.
  if (cfg.provider !== 'mcp') add(cfg);
  // 3. The API provider kept alongside an active MCP provider.
  add(apiFallback(cfg));
  return out;
}

// ── Prompts ──────────────────────────────────────────────────────────────────
const KIND_TEXT: Record<ArtKind, string> = {
  sticker: 'a single decorative symbol / sticker motif, centred, as one compact shape with a clear silhouette',
  corner: 'a decorative corner ornament for the TOP-LEFT corner of a page: the ornament hugs the top edge and the left edge and grows out of the top-left corner, sweeping right along the top and down along the left side; the rest of the canvas (centre, right and bottom) stays completely empty',
  // We assemble the frame ourselves (vectorize: frameSource 'corner'): ask for ONE corner piece.
  frame: 'ONE ornamental corner piece for the TOP-LEFT corner of a photo frame, designed to be mirrored into the four corners of the frame: the ornament hugs the top edge and the left edge and grows out of the top-left corner, sweeping right along the top and down along the left side, with ends that taper off gracefully so a thin border line can continue from them; the rest of the canvas (centre, right and bottom) stays completely empty',
  sketch: 'a hand-drawn line-art sketch illustration, centred',
  icon: 'a single simple, bold, centred app / UI-style icon on a square canvas: clean geometric shapes, very few details, no text, one clear idea that reads at small sizes',
};
const STYLE_TEXT: Record<ArtStyle, string> = {
  gold: 'single-colour dark ink line art on pure white, elegant fine lines of even weight, no shading, no fills, no gradients, no text (it will be turned into gold foil later)',
  line: 'clean single-colour black line art on pure white, smooth confident strokes of even weight, no shading, no hatching, no text',
  filled: 'a solid filled silhouette in ONE solid colour (black) on pure white: bold filled shapes only, no outlines-only drawing, no gradients, no shading, no texture, no text',
  flat: 'flat vector illustration, a few solid colours, no gradients, no shadows, no texture, clean outlines, pure white background',
};

const STYLE_SHORT: Record<ArtStyle, string> = {
  gold: 'single-colour fine line art',
  line: 'single-colour line art',
  filled: 'solid filled single-colour shapes',
  flat: 'flat colours',
};

export function buildPrompt(userPrompt: string, kind: ArtKind, style: ArtStyle): string {
  const subject = String(userPrompt || '').trim().slice(0, 1500);
  return [
    `Draw on this blank white canvas: ${KIND_TEXT[kind]}.`,
    subject ? `Subject: ${subject}.` : '',
    `Style: ${STYLE_TEXT[style]}.`,
    'Requirements: pure white background (#FFFFFF) everywhere outside the art, no text, no letters, no watermark, no signature, no border unless asked,',
    kind === 'icon' ? 'Plain white background, square composition, bold crisp shapes,' : '',
    `${kind === 'corner' || kind === 'frame' ? 'anchored in the top-left corner' : 'centred'} with a generous empty margin, crisp sharp edges, high contrast, suitable for vector tracing.`,
  ].filter(Boolean).join(' ');
}

/** A follow-up message in an existing chat: the model still has its last image, so just refine it. */
export function buildFollowUpPrompt(userPrompt: string, kind: ArtKind, style: ArtStyle): string {
  const change = String(userPrompt || '').trim().slice(0, 1500);
  return [
    `Edit your previous image: ${change}.`,
    `Keep it ${kind === 'corner' || kind === 'frame' ? 'anchored in the top-left corner' : 'centred'} on a pure white background, ${STYLE_SHORT[style]}, no text, crisp edges.`,
  ].join(' ');
}

// ── Work images ──────────────────────────────────────────────────────────────
export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i;
function newId(prefix: string): string {
  return `${prefix}-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
}
/** Absolute path of a work image by id (ids are validated: no path tricks). */
export function sourcePathOf(id: string): string {
  if (!ID_RE.test(id)) throw new Error('Bad image id.');
  return path.join(workDir(), `${id}.png`);
}

export async function preview(buf: Buffer): Promise<string> {
  const png = await sharp(buf).resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

async function storeWorkImage(buf: Buffer, id: string, meta: Omit<SourceImage, 'id' | 'path' | 'dataUrl' | 'width' | 'height'>): Promise<SourceImage> {
  await fs.mkdir(workDir(), { recursive: true });
  const png = await sharp(buf).rotate().resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  const file = sourcePathOf(id);
  await fs.writeFile(file, png);
  const m = await sharp(png).metadata();
  return { id, path: file, dataUrl: await preview(png), width: m.width || 0, height: m.height || 0, ...meta };
}

let blankCanvas: Buffer | null = null;
async function blank(): Promise<Buffer> {
  if (!blankCanvas) blankCanvas = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#ffffff' } }).png().toBuffer();
  return blankCanvas;
}

const MOCK_CFG = { provider: 'mock', apiKey: '', model: 'mock' } as AiProviderConfig;

export async function generate(req: GenerateArtRequest): Promise<SourceImage> {
  const kind: ArtKind = (['sticker', 'corner', 'frame', 'sketch', 'icon'] as const).includes(req.kind) ? req.kind : 'sticker';
  const style: ArtStyle = (['gold', 'line', 'filled', 'flat'] as const).includes(req.style) ? req.style : 'line';
  const prompt = buildPrompt(req.prompt, kind, style);
  const followPrompt = buildFollowUpPrompt(req.prompt, kind, style);
  const chatId = typeof req.chatId === 'string' && /^[\w.:-]{1,200}$/.test(req.chatId) ? req.chatId : undefined;
  const home = pebbleHome();
  let cfg: AiProviderConfig | null = null;
  if (!req.mock) {
    try { cfg = await loadConfig(); } catch (e) { throw new Error(scrub(e)); }
  }
  const useMock = req.mock || cfg?.provider === 'mock';
  if (useMock) {
    const sample = resourcePath(style === 'flat' && kind !== 'sketch' ? 'sample-color.png' : 'sample-line.png');
    sendStatus('Mock provider (offline): using the bundled sample image…');
    const r = await generateImage(MOCK_CFG, { image: await fs.readFile(sample), mime: 'image/png', prompt: chatId ? followPrompt : prompt }, { home });
    sendStatus('Done (mock).');
    return storeWorkImage(r.buffer, newId('mock'), { model: 'mock', prompt: chatId ? followPrompt : prompt, note: r.note, kind, style, chatId: chatId || `mock-chat-${Math.random().toString(36).slice(2, 8)}` });
  }
  if (!cfg) throw new Error('No AI provider is set up. In Pebble open AI Enhance → Image API (or use "Try sample").');

  const chain = providerChain(cfg);
  if (!chain.length) throw new Error('The AI settings are incomplete. In Pebble open AI Enhance → Image API (or use "Try sample").');
  const errors: string[] = [];
  const image = await blank();
  // A follow-up that cannot continue its chat (expired chat, an API fallback without chats)
  // is sent as a fresh request that carries the earlier request too, never "make it thinner" alone.
  const previous = typeof req.previous === 'string' ? req.previous.trim().slice(0, 1500) : '';
  const freshPrompt = chatId && previous ? buildPrompt(`${previous}. Then this change: ${req.prompt}`, kind, style) : prompt;
  for (let i = 0; i < chain.length; i++) {
    const c = chain[i];
    const label = labelOf(c);
    const isMcp = c.provider === 'mcp';
    // Only the MCP tool keeps a chat: continue it first, then (once) start a new one.
    const attempts: { prompt: string; followUpId?: string; noImage?: boolean }[] = isMcp && chatId
      ? [{ prompt: followPrompt, followUpId: chatId, noImage: true }, { prompt: freshPrompt }]
      : [{ prompt: freshPrompt }];
    for (let k = 0; k < attempts.length; k++) {
      const a = attempts[k];
      sendStatus(k > 0 ? `${label}: could not continue the chat — starting a new one…` : i === 0 ? `Generating with ${label}…` : `Trying the fallback: ${label}…`);
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await generateImage(c, { image, mime: 'image/png', ...a }, { home, onStatus: (m) => sendStatus(scrub(m)) });
        sendStatus('Done.');
        const note = [r.note, k > 0 ? 'started a new chat (the previous one could not be continued)' : '', i > 0 ? `fallback after: ${errors.join(' | ')}` : ''].filter(Boolean).join(' · ') || undefined;
        // eslint-disable-next-line no-await-in-loop
        return await storeWorkImage(r.buffer, newId('gen'), { model: label, prompt: a.prompt, note: note ? scrub(note) : undefined, kind, style, chatId: isMcp && r.followUpId ? String(r.followUpId) : undefined });
      } catch (e) {
        const msg = scrub(e);
        errors.push(`${label}: ${msg}`);
        sendStatus(`${label} failed: ${msg}`);
      }
    }
  }
  throw new Error(errors.join('\n'));
}

export async function importImage(): Promise<SourceImage | null> {
  const w = mainWindow();
  const opts: Electron.OpenDialogOptions = {
    title: 'Import an image to vectorise',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  };
  const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
  if (r.canceled || !r.filePaths[0]) return null;
  const file = r.filePaths[0];
  const buf = await fs.readFile(file);
  return storeWorkImage(buf, newId('import'), { model: 'imported', note: path.basename(file) });
}

export async function sampleImage(which: 'line' | 'color'): Promise<SourceImage> {
  const w = which === 'color' ? 'color' : 'line';
  const buf = await fs.readFile(resourcePath(`sample-${w}.png`));
  return storeWorkImage(buf, `sample-${w}`, {
    model: 'sample',
    note: w === 'line' ? 'Bundled sample: rose corner line art' : 'Bundled sample: flat-colour balloons',
    kind: w === 'line' ? 'corner' : 'sticker',
    style: w === 'line' ? 'gold' : 'flat',
  });
}
