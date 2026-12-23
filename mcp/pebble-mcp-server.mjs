#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * pebble-mcp-server.mjs
 * =============================================================================
 * PebbleAlbum MCP server — lets an AI agent design albums by operating directly
 * on the `.pebble` project files (the single source of truth the desktop app
 * reads/writes). It speaks the Model Context Protocol over stdio (newline-
 * delimited JSON-RPC 2.0) and depends only on Node built-ins + `sharp`.
 *
 * It exposes tools for EVERYTHING a user can do in the app — pages, image
 * placement/transform/effects/borders (incl. gradient + decorative SVG frames),
 * decorations, stickers, text & proverbs, theme — plus low-cost VISION tools
 * (`render_page`, `view_image`) that return small JPEGs so the model can see a
 * page/photo without huge token cost, and SKILL tools that teach the agent how
 * to use the app.
 *
 * It is launched by the agent's MCP client; the desktop app provides the exact
 * launch config + a starter prompt via its "Connect AI" panel.
 *
 * IMPORTANT: stdout is reserved for protocol messages. All logging → stderr.
 */
import { promises as fs } from 'node:fs';
import fss from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
// ⚠ render-fidelity.mjs sets FONTCONFIG_FILE as a side effect, so it MUST stay imported before `sharp`.
import * as RF from './render-fidelity.mjs';
import sharp from 'sharp';
import { registerEnhanceTools } from './enhance/tools.mjs';
import { closeAllMcpClients } from './enhance/mcpClient.mjs';
import { listResults, syncVersions } from './enhance/aiFiles.mjs';
import * as UO from './user-overlays.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = process.env.PEBBLE_APP_ROOT || path.join(HERE, '..');
// Dirs are overridable via env so the app can point a packaged build at its
// resources (a plain Node process can't read inside an Electron asar archive).
const CONFIG_DIR = process.env.PEBBLE_CONFIG_DIR || path.join(APP_ROOT, 'src', 'config');
const ASSETS_DIR = process.env.PEBBLE_ASSETS_DIR || path.join(APP_ROOT, 'assets');
const SKILLS_DIR = process.env.PEBBLE_SKILLS_DIR || path.join(HERE, 'skills');
const PEBBLE_HOME = process.env.PEBBLE_HOME || path.join(os.homedir(), 'Documents', 'Pebble');
const SERVER_NAME = 'pebble-album';
const SERVER_VERSION = '1.0.0';

const log = (...a) => console.error('[pebble-mcp]', ...a);

// ---------------------------------------------------------------------------
// Catalogs (read from the app's config so ids always match what the app knows).
// ---------------------------------------------------------------------------
function readJsonSync(p, fallback) {
  try { return JSON.parse(fss.readFileSync(p, 'utf-8')); } catch { return fallback; }
}
const LAYOUTS = readJsonSync(path.join(CONFIG_DIR, 'layouts.json'), []);
const THEMES = readJsonSync(path.join(CONFIG_DIR, 'themes.json'), []);
const PATTERNS = (readJsonSync(path.join(CONFIG_DIR, 'patterns.json'), { patterns: [] }).patterns) || [];
UO.refreshUserOverlays(PATTERNS); // user corners/frames (SVG Studio) — re-scanned on catalog/render calls
const FONTS = (readJsonSync(path.join(CONFIG_DIR, 'fonts.json'), { fonts: [] }).fonts) || [];
// Decoration art colour (tintable line-art stickers, frames & corners) — shared with the app.
const ART = readJsonSync(path.join(CONFIG_DIR, 'artColors.json'), { gold: '#B8934F', goldFamily: [], tintableStickers: [], palette: [] });
const TINTABLE_STICKERS = new Set(ART.tintableStickers || []);
/** Art colour override from a decoration's params: { color: hex|null, finish }. */
function artOverride(params) {
  return { color: RF.normHex(params?.color), finish: params?.finish === 'flat' ? 'flat' : 'foil' };
}
/** Parse a `color` tool arg: "theme" / null / "" → null (follow theme); hex → hex; else throws. */
function parseArtColorArg(v) {
  if (v === null || v === '' || v === 'theme') return null;
  if (!RF.normHex(v)) throw new Error(`color must be "theme" or a hex colour like "#b76e79", got "${v}".`);
  return RF.normHex(v); // stored as canonical #rrggbb lower-case, like the app
}
/** Write color/finish args onto a decoration's params (undefined = keep). */
function applyArtArgs(params, a) {
  if (a.color !== undefined) { const c = parseArtColorArg(a.color); if (c) params.color = c; else delete params.color; }
  if (a.finish !== undefined && a.finish !== null) {
    if (a.finish !== 'foil' && a.finish !== 'flat') throw new Error('finish must be "foil" or "flat".');
    if (a.finish === 'flat') params.finish = 'flat'; else delete params.finish;
  }
  return params;
}
const FILTERS = ['none', 'auto_enhance', 'bw', 'noir', 'silver', 'sepia', 'vivid', 'muted', 'warm', 'warm_skin', 'cool', 'faded', 'dramatic', 'portrait_glow', 'lomo', 'chrome', 'fade', 'matte_film', 'cinematic', 'kodachrome', 'technicolor', 'polaroid', 'vintage', 'brownie'];
/** Shape masks a photo can be clipped to — parsed from src/engine/maskShapes.ts (fallback: the known ten). */
const MASK_IDS = RF.loadMaskIds();
/** Per-image adjust sliders (mirrors ImageEffects) with their valid ranges. */
const ADJUST_KEYS = ['brightness', 'contrast', 'saturation', 'vignette', 'blur', 'exposure', 'temperature', 'tint', 'hue', 'highlights', 'shadows', 'whites', 'blacks', 'vibrance', 'clarity', 'noise', 'filterStrength'];
// Decorative border frames: derived at runtime from src/engine/borderFrames.ts (the app's own
// generator is transpiled and used for previews when possible; else ids are parsed + a JS port is used).
const FRAMES = await RF.loadBorderFrames();
const BORDER_FRAMES = FRAMES.defs.map((d) => d.id);
const FRAME_THICKNESS = new Map(FRAMES.defs.map((d) => [d.id, d.thicknessFactor ?? 1]));

function listStickerIds() {
  // SVG and PNG (raster) stickers share one id space; an SVG wins an id clash.
  try { return [...new Set(fss.readdirSync(path.join(ASSETS_DIR, 'sticker')).filter((f) => /\.(svg|png)$/i.test(f)).sort((a, b) => a.localeCompare(b)).map((f) => f.replace(/\.(svg|png)$/i, '')))]; } catch { return []; }
}
/** Catalog sticker id → its file + mime (SVG preferred, else PNG), or null. */
function stickerFile(id) {
  const sid = safeAssetId(id); if (!sid) return null;
  for (const [ext, mime] of [['svg', 'image/svg+xml'], ['png', 'image/png']]) {
    const f = path.join(ASSETS_DIR, 'sticker', `${sid}.${ext}`);
    if (fss.existsSync(f)) return { file: f, mime };
  }
  return null;
}
function layoutById(id) { return LAYOUTS.find((l) => l.id === id); }
function themeById(id) { return THEMES.find((t) => t.id === id) || THEMES[0]; }

// ---------------------------------------------------------------------------
// SECURITY SANDBOX. The agent may ONLY:
//   • read/write the .pebble project file, inside PEBBLE_HOME (+ its .bak),
//   • read image files INSIDE the project's album source folder, and
//   • write new files ONLY into <sourceFolder>/cutouts/ (remove_background),
//     <sourceFolder>/.pebble_masks/ (erase_image_region, mask_image_filter_region)
//     and <sourceFolder>/enhanced/<stem>/ (AI Enhance: attempt-<n>.png from
//     enhance_generate, final.jpg from enhance_composite — the only files this
//     server ever overwrites, and only its own outputs), all album-confined.
//   • read <PEBBLE_HOME>/ai-provider.json (AI Enhance provider + key). The key is
//     sent only to the configured provider; no tool returns or logs it.
// Forbidden: writes/deletes anywhere else, reads outside the album folder,
// absolute paths, "../" traversal, and symlink escapes. (This server deletes no
// files at all.) Every file-touching path goes through the helpers below.
// ---------------------------------------------------------------------------
const PROJECT_ROOT = path.resolve(PEBBLE_HOME);
function isInside(baseResolved, targetResolved) {
  return targetResolved === baseResolved || targetResolved.startsWith(baseResolved + path.sep);
}
/** Reject empty / NUL / absolute / "../" relative paths. */
function assertSafeRelative(rel, label) {
  if (typeof rel !== 'string' || rel.length === 0) throw new Error(`${label}: a relative path is required.`);
  if (rel.includes('\0')) throw new Error(`${label}: illegal NUL byte.`);
  if (path.isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(rel)) throw new Error(`${label}: absolute paths are not allowed — use a path relative to the album folder.`);
  if (rel.split(/[\\/]+/).some((s) => s === '..')) throw new Error(`${label}: parent-directory ("..") segments are not allowed.`);
  return rel;
}
/** Resolve a relative image path strictly INSIDE the project's album folder. */
function safeImagePath(proj, rel) {
  const base = proj?.meta?.sourceFolder;
  if (!base) throw new Error('Project has no source folder.');
  assertSafeRelative(rel, 'image path');
  const baseResolved = path.resolve(base);
  const full = path.resolve(baseResolved, rel);
  if (!isInside(baseResolved, full)) throw new Error(`Refused: "${rel}" is outside the album folder.`);
  // Defeat symlink escapes when base + target exist (best effort).
  try {
    const rb = fss.realpathSync(baseResolved); const rf = fss.realpathSync(full);
    if (!isInside(rb, rf)) throw new Error(`Refused: "${rel}" resolves outside the album folder (symlink).`);
  } catch (e) { if (e && typeof e.message === 'string' && e.message.startsWith('Refused')) throw e; /* ENOENT → normalized check stands */ }
  return full;
}
/** Sanitise a sticker/overlay id to a BARE name (never a path). */
function safeAssetId(id) { return String(id || '').replace(/[^a-z0-9_\-]/gi, ''); }

// ---------------------------------------------------------------------------
// Project file IO — restricted to PEBBLE_HOME/*.pebble (+ .bak). Ground truth.
// ---------------------------------------------------------------------------
function sanitize(name) { return String(name).replace(/[^a-z0-9_\- ]/gi, '').trim() || 'album'; }

async function resolveProjectPath(project) {
  if (!project || typeof project !== 'string') throw new Error('Missing "project" (the project name).');
  if (project.includes('\0')) throw new Error('Invalid project name.');
  // Absolute path: allowed ONLY if it is a .pebble file inside PEBBLE_HOME.
  if (path.isAbsolute(project)) {
    const full = path.resolve(project);
    if (isInside(PROJECT_ROOT, full) && full.endsWith('.pebble') && fss.existsSync(full)) return full;
    throw new Error(`Refused: a project must be a .pebble file inside ${PEBBLE_HOME}.`);
  }
  // Otherwise a bare name only — no separators, no traversal.
  if (/[\\/]/.test(project)) throw new Error('Project name must not contain path separators.');
  const base = project.endsWith('.pebble') ? project : `${project}.pebble`;
  assertSafeRelative(base, 'project');
  const direct = path.join(PROJECT_ROOT, base);
  if (isInside(PROJECT_ROOT, path.resolve(direct)) && fss.existsSync(direct)) return direct;
  // Match by meta.name (scan stays within PEBBLE_HOME).
  let files = [];
  try { files = (await fs.readdir(PROJECT_ROOT)).filter((f) => f.endsWith('.pebble')); } catch { /* none */ }
  for (const f of files) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const proj = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, f), 'utf-8'));
      if ((proj?.meta?.name || '').toLowerCase() === project.toLowerCase()) return path.join(PROJECT_ROOT, f);
    } catch { /* skip */ }
  }
  throw new Error(`Project "${project}" not found in ${PEBBLE_HOME}. Use list_projects to see available projects.`);
}

async function loadProject(project) {
  const filePath = await resolveProjectPath(project);
  const proj = JSON.parse(await fs.readFile(filePath, 'utf-8'));
  await syncAiVersionsOf(proj);
  await primeOrientedDims(proj);
  return { filePath, proj };
}

/**
 * AI Enhance versions (ai-generated / ai-edited) are never album photos: every load and
 * save merges them into their original photo (shown in place via `version`), the same
 * rules the app applies (mcp/enhance/aiFiles.mjs syncVersions = src/engine/aiVersions.ts).
 * An unreadable folder changes nothing.
 */
async function syncAiVersionsOf(proj) {
  const folder = proj?.meta?.sourceFolder;
  if (!folder || !Array.isArray(proj.pages) || !Array.isArray(proj.imageRegistry)) return 0;
  try { return syncVersions(proj, await listResults(folder)); } catch { return 0; }
}

async function saveProject(filePath, proj) {
  // Hard guard (defence in depth): only ever write a .pebble (+ .bak) in PEBBLE_HOME.
  const full = path.resolve(filePath);
  if (!isInside(PROJECT_ROOT, full) || !full.endsWith('.pebble')) {
    throw new Error('Refused: project writes are restricted to the Pebble projects folder.');
  }
  await syncAiVersionsOf(proj); // photos placed by this call show their AI version too
  if (proj.meta) { proj.meta.updatedAt = new Date().toISOString(); proj.meta.pageCount = (proj.pages || []).length; }
  const json = JSON.stringify(proj, null, 2);
  // Atomic temp-file + rename: the app (or another reader) must never see a
  // truncated, half-written project — that made "open album" fail mid-edit.
  for (const target of [full, `${full}.bak`]) {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, json, 'utf-8');
    await fs.rename(tmp, target);
  }
}

// ---------------------------------------------------------------------------
// Small geometry helpers (mirror the app's pageRenderer / collageComposer).
// ---------------------------------------------------------------------------
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/**
 * Photo size AS DISPLAYED (after EXIF orientation 5–8). The registry is inconsistent — some albums store the
 * raw sensor size, some the oriented one — so for photos flagged with a rotated EXIF orientation we read the
 * file header once (cached) and trust that. In-memory only: the project file is never rewritten with it.
 */
const ORIENTED_DIMS = new Map();
async function primeOrientedDims(proj) {
  const base = proj?.meta?.sourceFolder; if (!base) return;
  for (const r of (proj.imageRegistry || [])) {
    if (!(Number(r.exif?.orientation) >= 5)) continue;
    const key = `${base}|${r.relativePath}`;
    if (ORIENTED_DIMS.has(key)) continue;
    try {
      const m = await sharp(safeImagePath(proj, r.relativePath)).metadata();
      const swap = (m.orientation || 1) >= 5;
      ORIENTED_DIMS.set(key, { width: (swap ? m.height : m.width) || r.width, height: (swap ? m.width : m.height) || r.height });
    } catch { ORIENTED_DIMS.set(key, null); }
  }
}
/** Registry record for a photo (width/height as displayed — see primeOrientedDims). Treat as read-only. */
/**
 * AI Enhance: the file a placed photo is DRAWN from — its chosen version
 * (`pi.version`, inside ai-generated/ or ai-edited/), else the original. The original
 * stays the photo's identity (`pi.filename`). = displayFile() in src/engine/aiVersions.ts.
 */
function displayFileOf(pi) {
  const v = pi && pi.version;
  return typeof v === 'string' && /(^|[\\/])(ai-generated|ai-edited)[\\/]/.test(v) && !v.split(/[\\/]+/).includes('..') ? v : pi.filename;
}
/** Size of what is drawn: the registry record for the original, else the version file's own size. */
async function drawnDims(proj, pi) {
  const f = displayFileOf(pi);
  if (f === pi.filename) return imgRecord(proj, pi.filename);
  try { return await orientedSize(safeImagePath(proj, f)); } catch { return imgRecord(proj, pi.filename); }
}
function imgRecord(proj, filename) {
  const r = (proj.imageRegistry || []).find((x) => x.relativePath === filename || x.filename === filename);
  const d = r && ORIENTED_DIMS.get(`${proj.meta?.sourceFolder}|${r.relativePath}`);
  return d ? { ...r, width: d.width, height: d.height } : r;
}
function slotRectFromSlot(slot, meta) {
  return { x: slot.x * meta.albumWidth, y: slot.y * meta.albumHeight, width: slot.w * meta.albumWidth, height: slot.h * meta.albumHeight };
}
function coverBox(frame, iw, ih) {
  const s = Math.max(frame.width / (iw || 1), frame.height / (ih || 1));
  const w = (iw || 1) * s; const h = (ih || 1) * s;
  return { x: frame.x + (frame.width - w) / 2, y: frame.y + (frame.height - h) / 2, width: w, height: h };
}
function defaultEffects() {
  return { filter: 'none', brightness: 0, contrast: 0, saturation: 0, sharpness: 0, vignette: 0, blur: 0, noise: 0, tintOpacity: 0 };
}
function newPageImage(proj, filename, slot, meta) {
  const rec = imgRecord(proj, filename);
  const iw = rec?.width || (slot ? slotRectFromSlot(slot, meta).width : meta.albumWidth);
  const ih = rec?.height || (slot ? slotRectFromSlot(slot, meta).height : meta.albumHeight);
  if (slot) {
    const frame = slotRectFromSlot(slot, meta);
    const box = coverBox(frame, iw, ih);
    return {
      id: randomUUID(), filename, slotId: slot.id, slotRect: frame, free: false, fit: 'auto', manual: false,
      position: { x: box.x, y: box.y, width: box.width, height: box.height, rotation: slot.rotation || 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false },
      crop: { x: 0, y: 0, width: 1, height: 1 }, parsedLabels: rec?.parsedLabels || {}, overrides: {},
      effects: defaultEffects(), border: null, shadow: null, opacity: 1, zIndex: 1, visible: true,
    };
  }
  const w = meta.albumWidth * 0.3; const ar = ih ? iw / ih : 1.5; const h = w / ar;
  return {
    id: randomUUID(), filename, slotId: 'free', free: true, fit: 'auto', manual: false,
    position: { x: meta.albumWidth / 2 - w / 2, y: meta.albumHeight / 2 - h / 2, width: w, height: h, rotation: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false },
    crop: { x: 0, y: 0, width: 1, height: 1 }, parsedLabels: rec?.parsedLabels || {}, overrides: {},
    effects: defaultEffects(), border: null, shadow: null, opacity: 1, zIndex: 500, visible: true,
  };
}
function getPage(proj, page) {
  const pages = proj.pages || [];
  // Accept a numeric index OR a numeric string ("1") — some MCP clients pass
  // numbers as strings, which used to fall through to the id lookup and error.
  const idx = typeof page === 'number' ? page : (/^-?\d+$/.test(String(page).trim()) ? Number(page) : null);
  if (idx !== null) { const p = pages[idx]; if (!p) throw new Error(`No page at index ${idx} (album has ${pages.length} pages).`); return p; }
  const byId = pages.find((p) => p.id === page);
  if (!byId) throw new Error(`Page "${page}" not found.`);
  return byId;
}
/**
 * VIDEO PAGES are an app-only add-on (one video + texts, made by right-clicking a page
 * in the app). For MCP they are simply "not editable": every tool that changes a page
 * (photos, decorations, layout, text, delete / duplicate / move) refuses one; reads list
 * it as { index, id, type: 'video', note }. The album's audio timeline (meta.audioClips,
 * app-only) is never shown and is kept as-is by every save (whole-file round trip).
 */
const VIDEO_NOTE = 'Video page — not editable';
function photoPage(proj, page) {
  const p = getPage(proj, page);
  if (p.type === 'video') throw new Error(`Page ${proj.pages.indexOf(p)} is a video page — not editable. Leave it alone.`);
  return p;
}
function refuseVideoType(type) {
  if (String(type ?? '').trim().toLowerCase() === 'video') throw new Error('Video pages are made in the app (right-click a page → Convert to video page), not with MCP tools.');
}
/** Coerce a value to an integer or undefined (tolerates numeric strings). */
function toInt(v) { if (v === undefined || v === null || v === '') return undefined; const n = Number(v); return Number.isFinite(n) ? Math.round(n) : undefined; }
function getImage(page, imageId) {
  const im = (page.images || []).find((i) => i.id === imageId);
  if (!im) throw new Error(`Image "${imageId}" not found on this page.`);
  return im;
}

// ---- config validation + normalisers (border/shadow) -----------------------
/** Accept an object or null; coerce a JSON string; otherwise throw loudly. */
function asConfigOrNull(v, name) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '' || s.toLowerCase() === 'null') return null;
    try { const o = JSON.parse(s); if (o && typeof o === 'object') return o; } catch { /* not json */ }
    throw new Error(`${name} must be a JSON object or null — got a string. Example: {"style":"solid","width":6,"color":"#ffffff"}.`);
  }
  if (typeof v !== 'object') throw new Error(`${name} must be an object or null.`);
  return v;
}
const VALID_BORDER_STYLES = ['solid', 'dashed', 'dotted', 'double', 'pattern'];
function normalizeBorder(b) {
  const style = b.style || 'solid';
  if (!VALID_BORDER_STYLES.includes(style)) throw new Error(`Invalid border.style "${style}". Valid: ${VALID_BORDER_STYLES.join(', ')}`);
  if (style === 'pattern' && !BORDER_FRAMES.includes(b.frameId)) throw new Error(`A "pattern" border needs a valid frameId. Valid: ${BORDER_FRAMES.join(', ')}`);
  return { style, width: b.width ?? 6, color: b.color || '#ffffff', radius: b.radius ?? 0, padding: b.padding ?? 0, gradient: b.gradient || null, frameId: b.frameId };
}
function normalizeShadow(s) {
  return { offsetX: s.offsetX ?? 0, offsetY: s.offsetY ?? 8, blur: s.blur ?? 24, spread: s.spread ?? 0, color: s.color || '#000000', opacity: s.opacity ?? 0.35 };
}
/** Named style presets → {border, shadow}, sized relative to the album (DPI-safe). */
function expandPreset(name, meta) {
  const u = Math.max(2, Math.round((meta.albumHeight || 1200) * 0.006));
  switch (name) {
    case 'matte_white': return { border: { style: 'solid', width: u * 2, color: '#ffffff', radius: u, padding: 0, gradient: null }, shadow: { offsetX: 0, offsetY: u * 2, blur: u * 5, spread: 0, color: '#000000', opacity: 0.25 } };
    case 'thin_gold': return { border: { style: 'solid', width: Math.max(2, Math.round(u * 0.8)), color: '#c9a227', radius: 0, padding: 0, gradient: null }, shadow: null };
    case 'soft_shadow': return { border: null, shadow: { offsetX: 0, offsetY: u * 2, blur: u * 6, spread: 0, color: '#000000', opacity: 0.3 } };
    case 'polaroid': return { border: { style: 'solid', width: u * 3, color: '#ffffff', radius: 0, padding: 0, gradient: null }, shadow: { offsetX: 0, offsetY: u * 2, blur: u * 4, spread: 0, color: '#000000', opacity: 0.3 } };
    case 'scallop_frame': return { border: { style: 'pattern', frameId: 'scallop_fan', width: Math.round((meta.albumHeight || 1200) * 0.022), color: '#ffffff', radius: 0, padding: 0, gradient: null }, shadow: null };
    case 'none': return { border: null, shadow: null };
    default: return null;
  }
}
const STYLE_PRESETS = ['matte_white', 'thin_gold', 'soft_shadow', 'polaroid', 'scallop_frame', 'none'];

/** Per-slot orientation/aspect for a layout, given album dimensions. */
function layoutSlotMeta(layout, albW, albH) {
  const orient = (a) => (a > 1.15 ? 'landscape' : a < 0.87 ? 'portrait' : 'square');
  const slots = (layout.slots || []).map((s) => {
    const aw = (s.w || 0) * albW; const ah = (s.h || 0) * albH;
    const aspect = ah ? +(aw / ah).toFixed(2) : 0;
    return { id: s.id, aspect, orientation: orient(aspect), areaPct: +(((s.w || 0) * (s.h || 0)) * 100).toFixed(0) };
  });
  const counts = slots.reduce((m, s) => { m[s.orientation] = (m[s.orientation] || 0) + 1; return m; }, {});
  const dominant = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'mixed';
  return { slots, bestForOrientation: dominant };
}

// ---------------------------------------------------------------------------
// Culling: near-duplicate detection + quality (mirrors src/engine/similarity.ts).
// ---------------------------------------------------------------------------
function dHashFromGray(g) {
  let bits = '';
  for (let r = 0; r < 8; r += 1) for (let c = 0; c < 8; c += 1) bits += (g[r * 9 + c] ?? 0) < (g[r * 9 + c + 1] ?? 0) ? '1' : '0';
  let hex = ''; for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}
function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) { let x = (parseInt(a[i], 16) ^ parseInt(b[i], 16)) & 0xf; while (x) { d += x & 1; x >>= 1; } }
  return d;
}
function qualityFromGray(g, w, h) {
  let grad = 0; let sum = 0; let over = 0; let under = 0; let n = 0;
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    const i = y * w + x; const v = g[i] ?? 0; sum += v; if (v > 239) over += 1; if (v < 16) under += 1;
    if (x + 1 < w) { const dx = v - (g[i + 1] ?? 0); grad += dx * dx; }
    if (y + 1 < h) { const dy = v - (g[i + w] ?? 0); grad += dy * dy; }
    n += 1;
  }
  n = n || 1; const sharpness = grad / n; const mean = sum / n; const clipOver = over / n; const clipUnder = under / n;
  const exposure = Math.max(0, 1 - (clipOver + clipUnder) * 2.5 - (Math.abs(mean - 125) / 125) * 0.6);
  return { sharpness: +sharpness.toFixed(2), exposure: +exposure.toFixed(3), score: +(sharpness * exposure).toFixed(2), clipOver: +clipOver.toFixed(3), clipUnder: +clipUnder.toFixed(3) };
}
async function analyzeImage(absPath) {
  const hashBuf = await sharp(absPath).rotate().greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  const { data, info } = await sharp(absPath).rotate().greyscale().resize(256, 256, { fit: 'inside' }).raw().toBuffer({ resolveWithObject: true });
  return { phash: dHashFromGray(hashBuf), quality: qualityFromGray(data, info.width, info.height) };
}
/** Ensure every registry image has phash+quality; (re)build proj.duplicateGroups. Mutates proj. */
async function ensureAnalysis(proj, threshold = 10) {
  const recs = proj.imageRegistry || [];
  for (const r of recs) {
    if (r.phash && r.quality) continue;
    try { const a = await analyzeImage(safeImagePath(proj, r.relativePath)); r.phash = a.phash; r.quality = a.quality; } catch { /* unreadable / outside album */ }
  }
  // union-find clustering
  const parent = recs.map((_, i) => i);
  const find = (i) => { let x = i; while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let i = 0; i < recs.length; i += 1) for (let j = i + 1; j < recs.length; j += 1) {
    const A = recs[i]; const B = recs[j]; if (!A.phash || !B.phash) continue;
    const aspA = A.height ? A.width / A.height : 1; const aspB = B.height ? B.width / B.height : 1;
    if (Math.abs(aspA - aspB) > 0.25) continue;
    if (hammingHex(A.phash, B.phash) <= threshold) { const ra = find(i); const rb = find(j); if (ra !== rb) parent[ra] = rb; }
  }
  const map = new Map();
  recs.forEach((r, i) => { const root = find(i); const arr = map.get(root) ?? []; arr.push(r.relativePath); map.set(root, arr); });
  const qOf = (rp) => recs.find((r) => r.relativePath === rp)?.quality?.score ?? 0;
  const groups = [...map.values()].filter((m) => m.length >= 2).map((members, idx) => {
    const sorted = members.slice().sort((a, b) => qOf(b) - qOf(a));
    return { id: `grp_${idx + 1}`, members: sorted, suggested: sorted[0] };
  });
  proj.duplicateGroups = groups;
  return groups;
}
/** Park (hide) any placed PageImages whose filename is now skipped. */
function parkSkipped(proj) {
  const skip = new Set((proj.imageRegistry || []).filter((r) => r.skipped).map((r) => r.relativePath));
  for (const pg of (proj.pages || [])) for (const im of (pg.images || [])) if (skip.has(im.filename) && im.visible !== false) im.visible = false;
}

// ---------------------------------------------------------------------------
// Vision: render a page or image to a small JPEG (base64) using sharp.
// ---------------------------------------------------------------------------
const esc = RF.esc;
const fontCategory = (family) => FONTS.find((x) => x.family === family)?.category;
const fileB64Cache = new Map();
/** Base64 of an asset file (cached); null when missing. */
function assetB64(file) {
  if (fileB64Cache.has(file)) return fileB64Cache.get(file);
  let v = null; try { v = fss.readFileSync(file).toString('base64'); } catch { /* missing */ }
  fileB64Cache.set(file, v); return v;
}
const imageEl = (b64, mime, x, y, w, h, par, extra = '') => `<image x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="${par}" ${extra} xlink:href="data:${mime};base64,${b64}"/>`;

/** FRONT layer: stickers (emoji / SVG / custom PNG) then text, as the app stacks them. */
function buildOverlaySvg(proj, page, scale, W, H) {
  const parts = [];
  const theme = themeById(proj.meta.theme);
  for (const d of (page.decorations || [])) {
    if (d.type !== 'sticker' || d.visible === false) continue;
    const x = d.position.x * scale; const y = d.position.y * scale;
    const sw = (d.position.width || 80) * scale; const sh = (d.position.height || d.position.width || 80) * scale;
    const rot = d.position.rotation ? ` transform="rotate(${d.position.rotation} ${x} ${y})"` : '';
    const op = d.opacity ?? 1;
    let el = '';
    try {
      if (d.params && typeof d.params.file === 'string') {
        const full = path.resolve(d.params.file);
        const lib = path.resolve(customStickersDir());
        const b64 = full.startsWith(lib + path.sep) ? assetB64(full) : null; // custom stickers only from the library
        if (b64) el = imageEl(b64, 'image/png', x, y, sw, sh, 'xMinYMin meet');
      } else if (d.params && d.params.svg) {
        const sf = stickerFile(d.params.svg);
        let b64 = sf ? assetB64(sf.file) : null;
        // Tintable line art: override > theme art colour (colors.decor) > native gold (as the app).
        if (b64 && sf.mime === 'image/svg+xml' && TINTABLE_STICKERS.has(d.params.svg)) {
          const o = artOverride(d.params);
          const color = o.color ?? RF.themeArtColor(theme) ?? (o.finish === 'flat' ? ART.gold : null);
          if (color) b64 = Buffer.from(RF.recolorGoldSvg(Buffer.from(b64, 'base64').toString('utf-8'), color, o.finish, ART)).toString('base64');
        }
        if (b64) el = imageEl(b64, sf.mime, x, y, sw, sh, 'xMinYMin meet');
      } else if (d.params && (d.params.emoji || d.params.glyph)) {
        el = `<text x="${x}" y="${y + sw * 0.9}" font-size="${sw}" fill="#000">${esc(d.params.emoji || d.params.glyph)}</text>`;
      }
    } catch { /* missing sticker */ }
    if (el) parts.push(`<g opacity="${op}"${rot}>${el}</g>`);
  }
  const texts = (page.textBlocks || []).filter((t) => t.visible !== false).slice();
  if (page.proverb && !texts.some((t) => t.type === 'proverb')) {
    texts.push({ content: page.proverb, type: 'proverb', position: { x: proj.meta.albumWidth * 0.1, y: proj.meta.albumHeight * 0.86, width: proj.meta.albumWidth * 0.8, rotation: 0 }, style: { fontFamily: themeById(proj.meta.theme)?.fonts?.display || 'serif', fontSize: Math.round(proj.meta.albumHeight * 0.03), fontStyle: 'italic', fontWeight: 'normal', color: themeById(proj.meta.theme)?.colors?.text || '#333', align: 'center', opacity: 0.9, lineHeight: 1.3 } });
  }
  for (const tb of texts) { try { parts.push(RF.textBlockSvg(tb, scale, fontCategory(tb.style?.fontFamily))); } catch (e) { log('text skipped:', e.message); } }
  if (!parts.length) return null;
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${parts.join('')}</svg>`;
}

// ---- background layers: page/theme bg, procedural patterns, SVG overlays ----------
const overlayCache = new Map();
function overlaySource(def) {
  if (def.user && UO.USER_OVERLAY_SVGS.has(def.id)) return UO.USER_OVERLAY_SVGS.get(def.id);
  const id = safeAssetId(path.basename(String(def.asset || def.id), '.svg'));
  if (!overlayCache.has(id)) { let v = null; try { v = fss.readFileSync(path.join(ASSETS_DIR, 'overlays', `${id}.svg`), 'utf-8'); } catch { /* missing */ } overlayCache.set(id, v); }
  return overlayCache.get(id);
}
/** PNG for an `image_overlay` pattern (assets/<def.asset>): base64 + true pixel size, or null. */
const overlayImgCache = new Map();
function overlayImage(def) {
  const name = safeAssetId(path.basename(String(def.asset || ''), '.png'));
  if (!name) return null;
  if (!overlayImgCache.has(name)) {
    let v = null;
    try {
      const buf = fss.readFileSync(path.join(ASSETS_DIR, 'overlays', `${name}.png`));
      v = { b64: buf.toString('base64'), w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    } catch { /* missing */ }
    overlayImgCache.set(name, v);
  }
  return overlayImgCache.get(name);
}
/** Deterministic film-grain layer at preview resolution (same density/alpha law as the app). */
async function grainLayer(W, H, intensity, seed) {
  const rng = RF.mulberry32(seed); const buf = Buffer.alloc(W * H * 4);
  const n = Math.floor(W * H * 0.05);
  for (let i = 0; i < n; i += 1) {
    const a = rng() * intensity; const white = rng() > 0.5; const px = Math.floor(rng() * W); const py = Math.floor(rng() * H);
    const o = (py * W + px) * 4; const v = white ? 255 : 0; buf[o] = v; buf[o + 1] = v; buf[o + 2] = v; buf[o + 3] = Math.round(a * 255);
  }
  return { input: await sharp(buf, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer(), left: 0, top: 0 };
}
/**
 * Page background art below the photos, in the app's order: the page's gradient /
 * backgroundPattern (or the theme's gradient / pattern when the page has no solid
 * colour), the canvas_draw pattern decorations, then SVG overlays (washes, corners,
 * frames, bands) tinted with the theme accent (or the decoration's params.color).
 */
async function backgroundArtLayers(proj, page, theme, W, H) {
  UO.refreshUserOverlays(PATTERNS);
  const meta = proj.meta; const layers = [];
  const cs = RF.patternCanvasSize(meta);
  const baseColor = page.backgroundColor || theme?.colors?.background || '#ffffff';
  let doc = [];
  const flush = async () => { if (doc.length) { layers.push({ input: await sharp(Buffer.from(RF.patternDocument(doc, cs.w, cs.h, W, H))).png().toBuffer(), left: 0, top: 0 }); doc = []; } };
  const patternBody = (id, over, seed) => {
    const def = PATTERNS.find((x) => x.id === id);
    if (!def || def.type !== 'canvas_draw' || !def.renderer) return null;
    return RF.canvasPatternBody(def.renderer, RF.mergePatternParams(def.params, over), { w: cs.w, h: cs.h, theme, seed });
  };
  const pushBody = async (body, seed) => {
    if (body === null || body === '') return;
    if (typeof body === 'object') { await flush(); layers.push(await grainLayer(W, H, body.grain, seed)); } else doc.push(body);
  };
  const gradRect = (g, bg) => {
    const a = ((g.angle ?? 135) * Math.PI) / 180;
    return `<defs><linearGradient id="pgr" x1="${50 - Math.cos(a) * 50}%" y1="${50 - Math.sin(a) * 50}%" x2="${50 + Math.cos(a) * 50}%" y2="${50 + Math.sin(a) * 50}%"><stop offset="0" stop-color="${esc(g.from ?? bg)}"/><stop offset="1" stop-color="${esc(g.to ?? bg)}"/></linearGradient></defs><rect width="${cs.w}" height="${cs.h}" fill="url(#pgr)"/>`;
  };
  // Backgrounds (gradient angle: 0 = left→right, 90 = top→bottom, 135 = top-left→bottom-right — as in the app).
  if (page.backgroundGradient || page.backgroundPattern) {
    if (page.backgroundGradient) doc.push(gradRect(page.backgroundGradient, baseColor));
    if (page.backgroundPattern) await pushBody(patternBody(page.backgroundPattern, null, 2), 2);
  } else if (!page.backgroundColor && theme?.background && theme.background.type !== 'solid') {
    const bg = theme.background; const base = bg.base ?? theme.colors.background;
    if (bg.type === 'gradient') doc.push(gradRect({ angle: bg.angle, from: bg.from ?? base, to: bg.to ?? theme.colors.surface }, base));
    else { doc.push(`<rect width="${cs.w}" height="${cs.h}" fill="${esc(base)}"/>`); if (bg.pattern) await pushBody(patternBody(bg.pattern, null, 1), 1); }
  }
  // canvas_draw decorations (one shared seed per page, like the app).
  const seed = RF.hashId(String(page.id || ''));
  const decos = (page.decorations || []).filter((d) => d.visible !== false && d.renderer);
  for (const d of decos) {
    const def = PATTERNS.find((x) => x.id === d.renderer);
    if (def?.type === 'canvas_draw') await pushBody(patternBody(d.renderer, d.params, seed), seed);
  }
  await flush();
  // SVG overlays: washes first, then edge/frame art (all BEHIND the photos).
  const accent = theme?.colors?.accent || '#888888';
  const els = { wash: [], edge: [] };
  for (const d of decos) {
    const def = PATTERNS.find((x) => x.id === d.renderer);
    if (def?.type === 'image_overlay') {
      const img = overlayImage(def); if (!img) continue;
      const pl = RF.imageOverlayPlacements(def, d.params, meta.albumWidth, meta.albumHeight, img.w, img.h);
      for (const it of pl.items) {
        const x = it.left * (W / meta.albumWidth); const y = it.top * (H / meta.albumHeight);
        const w = it.w * (W / meta.albumWidth); const h = it.h * (H / meta.albumHeight);
        const g = `<g opacity="${it.opacity}" transform="translate(${x} ${y}) rotate(${it.angle})">${imageEl(img.b64, 'image/png', -it.ox * (W / meta.albumWidth), -it.oy * (H / meta.albumHeight), w, h, 'none')}</g>`;
        (pl.wash ? els.wash : els.edge).push(g);
      }
      continue;
    }
    if (def?.type !== 'svg_overlay') continue;
    const raw = overlaySource(def); if (!raw) continue;
    // Colour: decoration override (hex / theme.*) > theme art colour (colors.decor) > catalog colour > theme accent;
    // tint:false keeps the art's own colours, except recolor:"gold" art (gold foil recoloured like the stickers).
    let oc = typeof d.params?.color === 'string' ? d.params.color.trim() : '';
    if (oc.startsWith('theme.')) oc = RF.resolveColor(oc, theme);
    const over = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(oc) ? oc : null;
    const decor = RF.themeArtColor(theme);
    const color = over ?? decor ?? (def.color || accent);
    const finish = d.params?.finish === 'flat' ? 'flat' : 'foil';
    const gold = def.tint === false && def.recolor === 'gold' && (over || decor || finish === 'flat') ? (over ?? decor ?? ART.gold) : undefined;
    const pl = RF.overlayPlacements(def, d.params, meta.albumWidth, meta.albumHeight);
    for (const it of pl.items) {
      const b64 = Buffer.from(RF.overlaySvg(raw, color, { raw: def.tint === false, box: def.fit ? { w: it.w, h: it.h } : undefined, finish, gold, art: ART })).toString('base64');
      const x = it.left * (W / meta.albumWidth); const y = it.top * (H / meta.albumHeight);
      const w = it.w * (W / meta.albumWidth); const h = it.h * (H / meta.albumHeight);
      const g = `<g opacity="${it.opacity}" transform="translate(${x} ${y}) rotate(${it.angle})">${imageEl(b64, 'image/svg+xml', -it.ox * (W / meta.albumWidth), -it.oy * (H / meta.albumHeight), w, h, 'none')}</g>`;
      (pl.wash ? els.wash : els.edge).push(g);
    }
  }
  const ov = [...els.wash, ...els.edge];
  if (ov.length) layers.push({ input: await sharp(Buffer.from(`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${ov.join('')}</svg>`)).png().toBuffer(), left: 0, top: 0 });
  return layers;
}

/**
 * Render one photo into its frame cell (preview px fw×fh), mirroring the app's
 * computeImagePlacement: auto slot photos honour focus{x,y} + coverZoom by
 * resizing to the cover size and EXTRACTING the focal window (so faces survive).
 * Manual / free / contain photos use a plain cover/contain resize.
 */
// ---------------------------------------------------------------------------
// Photo effects for the previews — a port of src/engine/fabricFilters.ts onto
// Fabric v6's own Canvas2D filter maths (Uint8Clamped after every filter, like
// Fabric's 2D backend), so render_page shows the same filter/adjust look as the
// app. Vignette is an overlay object in the app, not part of this pipeline (and
// not drawn here).
// ---------------------------------------------------------------------------
const fxMix = (n, f, s) => n + (f - n) * s;
const fxWarm = (s) => [fxMix(1, 1.1, s), 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, fxMix(1, 0.85, s), 0, 0, 0, 0, 0, 1, 0];
const fxCool = (s) => [fxMix(1, 0.9, s), 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, fxMix(1, 1.15, s), 0, 0, 0, 0, 0, 1, 0];
const FX_MATRICES = {
  sepia: [0.393, 0.769, 0.189, 0, 0, 0.349, 0.686, 0.168, 0, 0, 0.272, 0.534, 0.131, 0, 0, 0, 0, 0, 1, 0],
  kodachrome: [1.12855, -0.39673, -0.03992, 0, 0.24991, -0.16404, 1.08352, -0.05498, 0, 0.09698, -0.16786, -0.56034, 1.60148, 0, 0.13972, 0, 0, 0, 1, 0],
  technicolor: [1.91252, -0.85453, -0.09155, 0, 0.04624, -0.30878, 1.76589, -0.10601, 0, -0.27589, -0.2311, -0.75018, 1.84759, 0, 0.12137, 0, 0, 0, 1, 0],
  polaroid: [1.438, -0.062, -0.062, 0, 0, -0.122, 1.378, -0.122, 0, 0, -0.016, -0.016, 1.483, 0, 0, 0, 0, 0, 1, 0],
  vintage: [0.62793, 0.32021, -0.03965, 0, 0.03784, 0.02578, 0.64411, 0.03259, 0, 0.02926, 0.0466, -0.08512, 0.52416, 0, 0.02023, 0, 0, 0, 1, 0],
  brownie: [0.5997, 0.34553, -0.27082, 0, 0.186, -0.0377, 0.86095, 0.15059, 0, -0.1449, 0.24113, -0.07441, 0.44972, 0, -0.02965, 0, 0, 0, 1, 0],
};
const fxGrayOrSat = (s) => (s >= 1 ? [{ t: 'gray' }] : [{ t: 'sat', v: -s }]);
/** Named preset → op list (mirrors buildFilterStack). */
function presetOps(id, strength = 1) {
  const s = clamp(Number(strength), 0, 1);
  if (!(s > 0)) return [];
  const sat = (v) => ({ t: 'sat', v }); const bri = (v) => ({ t: 'bri', v }); const con = (v) => ({ t: 'con', v }); const mat = (m) => ({ t: 'mat', m });
  switch (id) {
    case 'bw': return fxGrayOrSat(s);
    case 'noir': return [...fxGrayOrSat(s), con(0.35 * s), bri(-0.06 * s)];
    case 'silver': return [...fxGrayOrSat(s), bri(0.12 * s), con(-0.08 * s)];
    case 'sepia': return s >= 1 ? [mat(FX_MATRICES.sepia)] : [sat(-0.6 * s), mat(fxWarm(s))];
    case 'vivid': return [sat(0.6 * s), con(0.2 * s)];
    case 'muted': return [sat(-0.4 * s)];
    case 'warm': return [mat(fxWarm(s))];
    case 'cool': return [mat(fxCool(s))];
    case 'faded': return [bri(0.15 * s), sat(-0.3 * s), con(-0.1 * s)];
    case 'dramatic': return [con(0.4 * s), bri(-0.05 * s)];
    case 'lomo': return [sat(0.4 * s), con(0.3 * s), bri(-0.05 * s)];
    case 'chrome': return [con(0.3 * s), bri(0.1 * s), sat(-0.2 * s)];
    case 'fade': return [bri(0.25 * s), sat(-0.5 * s), con(-0.2 * s)];
    case 'auto_enhance': return [bri(0.06 * s), con(0.12 * s), sat(0.15 * s)];
    case 'portrait_glow': return [bri(0.1 * s), con(-0.05 * s), sat(0.05 * s)];
    case 'warm_skin': return [mat(fxWarm(s)), sat(0.08 * s), bri(0.03 * s)];
    case 'matte_film': return [con(-0.15 * s), bri(0.06 * s), sat(-0.18 * s)];
    case 'cinematic': return [con(0.18 * s), mat([fxMix(1, 1.06, s), 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, fxMix(1, 1.08, s), 0, fxMix(0, -0.02, s), 0, 0, 0, 1, 0]), sat(0.12 * s)];
    case 'kodachrome': case 'technicolor': case 'polaroid': case 'vintage': case 'brownie': return [mat(FX_MATRICES[id])];
    default: return [];
  }
}
/** Adjust sliders → op list (mirrors buildAdjustmentFilters, same order). */
function adjustOps(e) {
  const out = [];
  const n = (v) => Number(v) || 0;
  const exposure = n(e.exposure);
  if (exposure) { const g = 1 + clamp(exposure, -0.9, 1); out.push({ t: 'mat', m: [g, 0, 0, 0, 0, 0, g, 0, 0, 0, 0, 0, g, 0, 0, 0, 0, 0, 1, 0] }); }
  if (n(e.brightness)) out.push({ t: 'bri', v: clamp(n(e.brightness), -1, 1) });
  if (n(e.contrast)) out.push({ t: 'con', v: clamp(n(e.contrast), -1, 1) });
  const hl = n(e.highlights);
  if (hl) { const k = 0.35 * clamp(hl, -1, 1); out.push({ t: 'mat', m: [1 + k, 0, 0, 0, -k * 0.25, 0, 1 + k, 0, 0, -k * 0.25, 0, 0, 1 + k, 0, -k * 0.25, 0, 0, 0, 1, 0] }); }
  const sh = n(e.shadows);
  if (sh) out.push({ t: 'gamma', v: 1 + 0.6 * clamp(sh, -1, 1) });
  const whites = clamp(n(e.whites), -1, 1); const blacks = clamp(n(e.blacks), -1, 1);
  if (whites || blacks) out.push({ t: 'tone', whites, blacks });
  if (n(e.saturation)) out.push({ t: 'sat', v: clamp(n(e.saturation), -1, 1) });
  const temp = n(e.temperature);
  if (temp) out.push({ t: 'mat', m: temp > 0 ? fxWarm(temp) : fxCool(-temp) });
  const tint = n(e.tint);
  if (tint) { const t = 0.25 * clamp(tint, -1, 1); out.push({ t: 'mat', m: [1 + t * 0.6, 0, 0, 0, 0, 0, 1 - t, 0, 0, 0, 0, 0, 1 + t * 0.6, 0, 0, 0, 0, 0, 1, 0] }); }
  // The app hands Fabric's HueRotation radians, which Fabric multiplies by π again — mirrored as-is.
  const hue = n(e.hue);
  if (hue) out.push({ t: 'hue', v: (clamp(hue, -180, 180) * Math.PI) / 180 });
  const vibrance = clamp(n(e.vibrance), -1, 1);
  if (vibrance) out.push({ t: 'vibrance', v: vibrance });
  const clarity = clamp(n(e.clarity), -1, 1);
  if (clarity) out.push({ t: 'clarity', v: clarity });
  const sharpen = clamp((e.sharpness ?? 1) - 1, 0, 1);
  if (sharpen > 0.01) out.push({ t: 'sharpen', v: sharpen });
  if (n(e.blur)) out.push({ t: 'blur', v: clamp(n(e.blur) / 25, 0, 1) });
  if (n(e.noise)) out.push({ t: 'noise', v: Math.round(clamp(n(e.noise), 0, 1) * 180) });
  if (e.tintColor && n(e.tintOpacity)) out.push({ t: 'blend', mode: 'tint', color: e.tintColor, alpha: clamp(n(e.tintOpacity), 0, 1) });
  if (e.duotoneHighlight && e.duotoneShadow) {
    out.push({ t: 'gray' });
    out.push({ t: 'blend', mode: 'lighten', color: e.duotoneHighlight, alpha: 0.5 });
    out.push({ t: 'blend', mode: 'darken', color: e.duotoneShadow, alpha: 0.5 });
  }
  return out;
}
/** The whole per-pixel effects pipeline of an image (what a filterMask masks). */
function effectOps(e) {
  if (!e) return [];
  return [...(e.filter && e.filter !== 'none' ? presetOps(e.filter, e.filterStrength ?? 1) : []), ...adjustOps(e)];
}
/** CSS colour → [r,g,b]: #rgb, #rrggbb (#rgba/#rrggbbaa: alpha ignored), rgb()/rgba(). Null when unparseable. */
function cssRgb(c) {
  const str = String(c || '').trim();
  const hx = str.match(/^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hx) {
    const h = hx[1].length <= 4 ? hx[1].slice(0, 3).split('').map((x) => x + x).join('') : hx[1].slice(0, 6);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const fn = str.match(/^rgba?\(\s*([^)]*)\)$/i);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3);
    if (parts.length < 3) return null;
    const v = parts.map((p) => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p)));
    if (v.some((x) => !Number.isFinite(x))) return null;
    return v.map((x) => clamp(Math.round(x), 0, 255));
  }
  return null;
}
/** Deterministic grain (stable previews), same amplitude as Fabric's Noise. */
function fxRng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; }; }
/** Fabric's 2D Blur: two triangular 29-tap passes over blur·0.12 of the short side. */
function fxBlur(d, w, h, blur) {
  const aspect = w / h; const samples = 15; const row = 4 * w;
  const pass = (src, dst, horizontal) => {
    const scale = horizontal ? (aspect > 1 ? 1 / aspect : 1) : (aspect < 1 ? aspect : 1);
    const bv = scale * blur * 0.12 * (horizontal ? w : h);
    for (let i = 0; i < src.length; i += 4) {
      let r = 0; let g = 0; let b = 0; let a = 0; let tot = 0;
      const lo = horizontal ? i - (i % row) : i % row;
      const hi = horizontal ? lo + row : src.length - row + lo;
      for (let j = -samples + 1; j < samples; j += 1) {
        const pct = j / samples; const wt = 1 - Math.abs(pct);
        let sp = i + Math.floor(bv * pct) * (horizontal ? 4 : row);
        if (sp < lo) sp = lo; else if (sp > hi) sp = hi;
        const la = src[sp + 3] * wt;
        r += src[sp] * la; g += src[sp + 1] * la; b += src[sp + 2] * la; a += la; tot += wt;
      }
      dst[i] = r / a; dst[i + 1] = g / a; dst[i + 2] = b / a; dst[i + 3] = a / tot;
    }
  };
  const tmp = new Uint8ClampedArray(d);
  pass(d, tmp, true);
  pass(tmp, d, false);
}

// ---- Pro adjusts (whites/blacks, vibrance, clarity) — SAME maths as src/engine/proFilters.ts ----
const fxSmooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function fxVibrance(d, v) {
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255; const g = d[i + 1] / 255; const b = d[i + 2] / 255;
    const mx = Math.max(r, g, b); const mn = Math.min(r, g, b); const dd = mx - mn;
    if (dd < 1e-5) continue;
    const s = dd / mx; let h;
    if (mx === r) { h = (g - b) / dd; if (h < 0) h += 6; } else if (mx === g) h = (b - r) / dd + 2; else h = (r - g) / dd + 4;
    h *= 60; let dh = Math.abs(h - 30); if (dh > 180) dh = 360 - dh;
    const skin = 1 - fxSmooth(20, 38, dh);
    const wt = v > 0 ? Math.pow(1 - s, 1.5) : 0.25 + 0.75 * s;
    const f = 1 + v * wt * (1 - 0.75 * skin);
    const L = 0.299 * r + 0.587 * g + 0.114 * b;
    d[i] = Math.round(clamp(L + (r - L) * f, 0, 1) * 255); d[i + 1] = Math.round(clamp(L + (g - L) * f, 0, 1) * 255); d[i + 2] = Math.round(clamp(L + (b - L) * f, 0, 1) * 255);
  }
}
const FX_CLARITY_TAPS = (() => {
  const t = [[0, 0, 1]];
  [0.33, 0.66, 1.0].forEach((r, ri) => {
    const w = Math.exp(-(r * r) / (2 * 0.45 * 0.45));
    for (let i = 0; i < 12; i += 1) { const a = ((i + (ri % 2) * 0.5) / 12) * Math.PI * 2; t.push([Math.cos(a) * r, Math.sin(a) * r, w]); }
  });
  return t;
})();
function fxClarity(d, w, h, clarity) {
  const sc = Math.min(1, 800 / Math.max(w, h));
  const sw = Math.max(1, Math.round(w * sc)); const sh = Math.max(1, Math.round(h * sc));
  const small = new Float32Array(sw * sh); const cnt = new Float32Array(sw * sh);
  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / h));
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4; const k = sy * sw + Math.min(sw - 1, Math.floor((x * sw) / w));
      small[k] += (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255; cnt[k] += 1;
    }
  }
  for (let k = 0; k < small.length; k += 1) small[k] = cnt[k] ? small[k] / cnt[k] : 0;
  const R = 0.04 * Math.max(sw, sh);
  const bil = (arr, fx, fy) => {
    const x = clamp(fx, 0, sw - 1); const y = clamp(fy, 0, sh - 1);
    const x0 = Math.floor(x); const y0 = Math.floor(y); const x1 = Math.min(sw - 1, x0 + 1); const y1 = Math.min(sh - 1, y0 + 1); const tx = x - x0; const ty = y - y0;
    return (arr[y0 * sw + x0] * (1 - tx) + arr[y0 * sw + x1] * tx) * (1 - ty) + (arr[y1 * sw + x0] * (1 - tx) + arr[y1 * sw + x1] * tx) * ty;
  };
  let wsum = 0; for (const t of FX_CLARITY_TAPS) wsum += t[2];
  const blurred = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y += 1) for (let x = 0; x < sw; x += 1) {
    let a = 0; for (const t of FX_CLARITY_TAPS) a += bil(small, x + t[0] * R, y + t[1] * R) * t[2];
    blurred[y * sw + x] = a / wsum;
  }
  const amt = 1.1 * clarity;
  for (let y = 0; y < h; y += 1) {
    const fy = ((y + 0.5) * sh) / h - 0.5;
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4; const L = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
      const B = bil(blurred, ((x + 0.5) * sw) / w - 0.5, fy);
      const dd = L - B; const dl = amt * (dd / (1 + 2.5 * Math.abs(dd))) * 4 * L * (1 - L) * 255;
      d[i] += dl; d[i + 1] += dl; d[i + 2] += dl;
    }
  }
}
/** Run an op list over straight-alpha RGBA pixels (Uint8ClampedArray, in place). */
function applyOps(d, w, h, ops) {
  for (const op of ops) {
    switch (op.t) {
      case 'gray': for (let i = 0; i < d.length; i += 4) { const v = (d[i] + d[i + 1] + d[i + 2]) / 3; d[i] = d[i + 1] = d[i + 2] = v; } break;
      case 'bri': { const b = Math.round(op.v * 255); for (let i = 0; i < d.length; i += 4) { d[i] += b; d[i + 1] += b; d[i + 2] += b; } break; }
      case 'con': {
        const c = Math.floor(op.v * 255); const f = (259 * (c + 255)) / (255 * (259 - c));
        for (let i = 0; i < d.length; i += 4) { d[i] = f * (d[i] - 128) + 128; d[i + 1] = f * (d[i + 1] - 128) + 128; d[i + 2] = f * (d[i + 2] - 128) + 128; }
        break;
      }
      case 'sat': {
        const adj = -op.v;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i]; const g = d[i + 1]; const b = d[i + 2]; const mx = Math.max(r, g, b);
          d[i] += mx !== r ? (mx - r) * adj : 0; d[i + 1] += mx !== g ? (mx - g) * adj : 0; d[i + 2] += mx !== b ? (mx - b) * adj : 0;
        }
        break;
      }
      case 'tone': {
        const lut = new Uint8Array(256);
        for (let k = 0; k < 256; k += 1) { const c = k / 255; let v = c + 0.25 * op.blacks * Math.pow(1 - c, 3); v *= 1 + 0.3 * op.whites * v * v; lut[k] = Math.round(clamp(v, 0, 1) * 255); }
        for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
        break;
      }
      case 'vibrance': fxVibrance(d, op.v); break;
      case 'clarity': fxClarity(d, w, h, op.v); break;
      case 'gamma': {
        const inv = 1 / op.v; const lut = new Uint8Array(256);
        for (let k = 0; k < 256; k += 1) lut[k] = Math.pow(k / 255, inv) * 255;
        for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
        break;
      }
      case 'hue': case 'mat': {
        let m = op.m;
        if (op.t === 'hue') {
          const rad = op.v * Math.PI; const co = Math.cos(rad); const si = Math.sin(rad); const t3 = 1 / 3; const ss = Math.sqrt(t3) * si; const omc = 1 - co;
          m = [co + omc / 3, t3 * omc - ss, t3 * omc + ss, 0, 0, t3 * omc + ss, co + t3 * omc, t3 * omc - ss, 0, 0, t3 * omc - ss, t3 * omc + ss, co + t3 * omc, 0, 0, 0, 0, 0, 1, 0];
        }
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i]; const g = d[i + 1]; const b = d[i + 2];
          d[i] = r * m[0] + g * m[1] + b * m[2] + m[4] * 255;
          d[i + 1] = r * m[5] + g * m[6] + b * m[7] + m[9] * 255;
          d[i + 2] = r * m[10] + g * m[11] + b * m[12] + m[14] * 255;
        }
        break;
      }
      case 'sharpen': {
        const a = op.v; const src = new Uint8ClampedArray(d); const k = [0, -a, 0, -a, 1 + 4 * a, -a, 0, -a, 0];
        for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
          let r = 0; let g = 0; let b = 0; let al = 0;
          for (let cy = 0; cy < 3; cy += 1) for (let cx = 0; cx < 3; cx += 1) {
            const sy = y + cy - 1; const sx = x + cx - 1;
            if (sy < 0 || sy >= h || sx < 0 || sx >= w) continue;
            const o = (sy * w + sx) * 4; const wt = k[cy * 3 + cx];
            r += src[o] * wt; g += src[o + 1] * wt; b += src[o + 2] * wt; al += src[o + 3] * wt;
          }
          const o = (y * w + x) * 4; d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = al;
        }
        break;
      }
      case 'blur': fxBlur(d, w, h, op.v); break;
      case 'noise': { const rnd = fxRng(w * 73856093 ^ h * 19349663); for (let i = 0; i < d.length; i += 4) { const r = (0.5 - rnd()) * op.v; d[i] += r; d[i + 1] += r; d[i + 2] += r; } break; }
      case 'blend': {
        const rgb = cssRgb(op.color);
        if (!rgb) { log(`colour "${op.color}" not understood — ${op.mode} skipped in the preview`); break; }
        const [cr, cg, cb] = rgb; const al = op.alpha; const tr = cr * al; const tg = cg * al; const tb = cb * al; const a1 = 1 - al;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i]; const g = d[i + 1]; const b = d[i + 2];
          if (op.mode === 'tint') { d[i] = tr + r * a1; d[i + 1] = tg + g * a1; d[i + 2] = tb + b * a1; }
          else if (op.mode === 'lighten') { d[i] = Math.max(r, tr); d[i + 1] = Math.max(g, tg); d[i + 2] = Math.max(b, tb); }
          else if (op.mode === 'darken') { d[i] = Math.min(r, tr); d[i + 1] = Math.min(g, tg); d[i + 2] = Math.min(b, tb); }
        }
        break;
      }
      default: break;
    }
  }
}

/** A mask PNG's alpha resized (fill) to w×h, or null when absent/unreadable (logged). */
async function maskAlphaAt(proj, rel, w, h, what) {
  try {
    const file = safeImagePath(proj, rel);
    return await sharp(file).toColourspace('srgb').ensureAlpha().resize(w, h, { fit: 'fill' }).extractChannel(3).raw().toBuffer();
  } catch (e) { log(`${what} ignored:`, e.message); return null; }
}

/**
 * The photo as the app shows it BEFORE crop/fit/flip/rotate, at a working size:
 * the WHOLE EXIF-rotated source → effects pipeline → Filter-brush blend
 * (original·(1−m) + filtered·m through `filterMask`) → erase mask (alpha).
 * Null when there is nothing to do (no effects, no erase mask) — the caller then
 * uses the file directly. `alpha` is true when an erase mask applied.
 */
async function loadPhotoSource(proj, pi, work) {
  const ops = effectOps(pi.effects);
  if (!ops.length && !pi.eraseMask) return null;
  try {
    const src = safeImagePath(proj, displayFileOf(pi));
    const { data, info } = await sharp(src).rotate().resize(work, work, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const w = info.width; const h = info.height;
    const px = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
    if (ops.length) {
      const orig = pi.filterMask ? new Uint8ClampedArray(px) : null;
      applyOps(px, w, h, ops);
      const fm = orig ? await maskAlphaAt(proj, pi.filterMask, w, h, 'filterMask') : null;
      if (orig && fm) {
        for (let i = 0, j = 0; j < fm.length; i += 4, j += 1) {
          const m = fm[j] / 255;
          if (m >= 1) continue;
          px[i] = orig[i] + (px[i] - orig[i]) * m; px[i + 1] = orig[i + 1] + (px[i + 1] - orig[i + 1]) * m;
          px[i + 2] = orig[i + 2] + (px[i + 2] - orig[i + 2]) * m; px[i + 3] = orig[i + 3] + (px[i + 3] - orig[i + 3]) * m;
        }
      }
    }
    let alpha = false;
    if (pi.eraseMask) {
      const em = await maskAlphaAt(proj, pi.eraseMask, w, h, 'eraseMask');
      if (em) { alpha = true; for (let i = 3, j = 0; j < em.length; i += 4, j += 1) px[i] = (px[i] * em[j]) / 255; }
    }
    if (!ops.length && !alpha) return null;
    const input = await sharp(Buffer.from(px.buffer, px.byteOffset, px.length), { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    return { input, w, h, alpha };
  } catch (e) { log('photo effects/masks ignored:', e.message); return null; }
}

async function renderImageCell(proj, pi, fw, fh, bg) {
  const src = safeImagePath(proj, displayFileOf(pi));
  const rec = await drawnDims(proj, pi);
  let iw = rec?.width || fw; let ih = rec?.height || fh;
  // Effects (+ Filter-brush blend) and the non-destructive erase mask apply to
  // the WHOLE source first, then crop/fit as usual. A missing/unreadable mask →
  // rendered without it.
  let input = src; let masked = false;
  const ms = await loadPhotoSource(proj, pi, clamp(Math.max(fw, fh) * 2, 64, 2048));
  if (ms) { input = ms.input; iw = ms.w; ih = ms.h; masked = ms.alpha; }
  const finish = (pipe) => (masked ? pipe.png().toBuffer() : pipe.jpeg({ quality: 55 }).toBuffer());
  const clear = { r: 0, g: 0, b: 0, alpha: 0 };
  const auto = !!pi.slotRect && !pi.manual;
  const fCover = Math.max(fw / iw, fh / ih);
  const fContain = Math.min(fw / iw, fh / ih);
  const useContain = pi.fit === 'contain' || (auto && pi.fit !== 'cover' && fCover / fContain > 1.7);
  if (!auto || useContain) {
    return finish(sharp(input).rotate().resize(fw, fh, { fit: useContain ? 'contain' : 'cover', position: 'centre', background: masked ? clear : bg }));
  }
  const zoom = pi.coverZoom && pi.coverZoom > 0 ? pi.coverZoom : 1;
  const s = fCover * zoom;
  const dispW = Math.max(fw, Math.round(iw * s));
  const dispH = Math.max(fh, Math.round(ih * s));
  const fx = pi.focus ? clamp(pi.focus.x, 0, 1) : 0.5;
  const fy = pi.focus ? clamp(pi.focus.y, 0, 1) : 0.5;
  const offX = Math.round(clamp(fx * dispW - fw / 2, 0, dispW - fw));
  const offY = Math.round(clamp(fy * dispH - fh / 2, 0, dispH - fh));
  return finish(sharp(input).rotate().resize(dispW, dispH).extract({ left: offX, top: offY, width: fw, height: fh }));
}

/**
 * The photo's VISIBLE bounds in album px — port of the app's displayRectOf /
 * computeImagePlacement: the true display box intersected with the slot frame.
 * Borders, frames, masks and the vignette all hug THIS rect.
 */
function displayRectFor(proj, pi) {
  const rec = imgRecord(proj, pi.filename); const pos = pi.position;
  const iw = rec?.width || pos.width || 1; const ih = rec?.height || pos.height || 1;
  let disp;
  if (pi.slotRect && !pi.manual) {
    const f = pi.slotRect;
    const fCover = Math.max(f.width / iw, f.height / ih); const fContain = Math.min(f.width / iw, f.height / ih);
    const baseFit = pi.fit === 'cover' ? fCover : pi.fit === 'contain' ? fContain : (fCover / fContain > 1.7 ? fContain : fCover);
    const sc = baseFit * (pi.coverZoom > 0 ? pi.coverZoom : 1); const dw = iw * sc; const dh = ih * sc;
    const fx = pi.focus ? clamp(pi.focus.x, 0, 1) : 0.5; const fy = pi.focus ? clamp(pi.focus.y, 0, 1) : 0.5;
    let left = f.x + f.width / 2 - fx * dw; let top = f.y + f.height / 2 - fy * dh;
    left = dw >= f.width ? Math.min(f.x, Math.max(f.x + f.width - dw, left)) : f.x + (f.width - dw) / 2;
    top = dh >= f.height ? Math.min(f.y, Math.max(f.y + f.height - dh, top)) : f.y + (f.height - dh) / 2;
    disp = { x: left, y: top, width: dw, height: dh };
  } else {
    const rw = pos.width / iw; const rh = pos.height / ih; const sc = pi.fit === 'contain' ? Math.min(rw, rh) : Math.max(rw, rh);
    disp = { x: pos.x, y: pos.y, width: iw * sc, height: ih * sc };
  }
  const f = pi.slotRect; if (!f) return disp;
  const x1 = Math.max(f.x, disp.x); const y1 = Math.max(f.y, disp.y); const x2 = Math.min(f.x + f.width, disp.x + disp.width); const y2 = Math.min(f.y + f.height, disp.y + disp.height);
  if (x2 <= x1 || y2 <= y1) return { x: f.x, y: f.y, width: f.width, height: f.height };
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}
/** Clip path for a photo in PREVIEW px: polygon slot cut, shape mask, or rounded corners (null = none). */
function clipSpecFor(pi, rect, scale) {
  if (Array.isArray(pi.clipPolygon) && pi.clipPolygon.length >= 3) {
    return { d: `M${pi.clipPolygon.map((q) => `${q.x * scale},${q.y * scale}`).join('L')}Z`, tx: 0, ty: 0 };
  }
  if (pi.maskId && MASK_IDS.includes(pi.maskId)) return { d: RF.maskPathData(pi.maskId, rect.width * scale, rect.height * scale, pi.maskSkew), tx: rect.x * scale, ty: rect.y * scale };
  const r = Number(pi.border?.radius) || 0;
  if (r > 0) return { d: RF.roundRectPath(rect.width * scale, rect.height * scale, r * scale), tx: rect.x * scale, ty: rect.y * scale };
  return null;
}
/** Clip an RGBA layer (bw×bh, whose top-left sits at page px offX,offY) to a clip spec. */
async function applyClip(buf, bw, bh, spec, offX, offY) {
  const svg = `<svg width="${bw}" height="${bh}" xmlns="http://www.w3.org/2000/svg"><path d="${spec.d}" transform="translate(${spec.tx - offX} ${spec.ty - offY})" fill="#fff"/></svg>`;
  const m = await sharp(Buffer.from(svg)).png().toBuffer();
  return sharp(buf).ensureAlpha().composite([{ input: m, blend: 'dest-in' }]).png().toBuffer();
}
/**
 * Edge fade (effects.fade) on an RGBA layer: multiply its alpha by the app's
 * smoothstep gradient over `box` (the photo's visible box, in LAYER px).
 */
async function applyFade(buf, bw, bh, fade, box) {
  const fm = RF.fadeMaskDefs(fade, box);
  const svg = `<svg width="${bw}" height="${bh}" xmlns="http://www.w3.org/2000/svg"><defs>${fm.defs}</defs><rect width="${bw}" height="${bh}" fill="#fff" mask="url(#${fm.id})"/></svg>`;
  const m = await sharp(Buffer.from(svg)).png().toBuffer();
  return sharp(buf).ensureAlpha().composite([{ input: m, blend: 'dest-in' }]).png().toBuffer();
}
/** Lines & shapes of one layer (behind / in front of the photos) as a page-size PNG layer, or null. */
async function shapesLayer(page, behind, scale, W, H) {
  const ds = (page.decorations || []).filter((d) => d.type === 'shape' && d.visible !== false && !!d.params?.behind === behind);
  if (!ds.length) return null;
  const svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">${ds.map((d) => RF.shapeSvg(d, scale)).join('')}</svg>`;
  return { input: await sharp(Buffer.from(svg)).png().toBuffer(), left: 0, top: 0 };
}
/** Drop shadow following the layer's alpha silhouette (Fabric: blur px → σ = blur/2). */
async function shadowLayerFor(layer, sh, scale, W, H) {
  const { data, info } = await sharp(layer.input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const rgb = cssRgb(sh.color) || [0, 0, 0]; const op = clamp(sh.opacity ?? 1, 0, 1);
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 4) { out[i] = rgb[0]; out[i + 1] = rgb[1]; out[i + 2] = rgb[2]; out[i + 3] = Math.round(data[i + 3] * op); }
  const sigma = Math.max(0.3, (Number(sh.blur) || 0) * scale / 2); const pad = Math.ceil(sigma * 3);
  const png = await sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: rgb[0], g: rgb[1], b: rgb[2], alpha: 0 } }).blur(sigma).png().toBuffer();
  const lay = { input: png, left: Math.round(layer.left + (Number(sh.offsetX) || 0) * scale - pad), top: Math.round(layer.top + (Number(sh.offsetY) || 0) * scale - pad), w: info.width + pad * 2, h: info.height + pad * 2 };
  return cropLayer(lay, W, H);
}
/** Line border / vignette / decorative frame drawn over a photo, as one page-size PNG layer (or null). */
async function chromeLayerFor(proj, pi, rect, clip, scale, W, H) {
  const b = pi.border && pi.border.style && pi.border.style !== 'none' ? pi.border : null;
  const vignette = Number(pi.effects?.vignette) || 0;
  if (!b && !vignette) return null;
  const pr = { x: rect.x * scale, y: rect.y * scale, w: rect.width * scale, h: rect.height * scale };
  const rotation = pi.slotRect ? 0 : (pi.position?.rotation || 0);
  // Borders trace a shape mask OR a diagonal/angled cell (clipPolygon).
  const maskClip = (pi.maskId && MASK_IDS.includes(pi.maskId)) || (Array.isArray(pi.clipPolygon) && pi.clipPolygon.length >= 3) ? clip : null;
  let border = b; let frameImage = '';
  if (b && b.style === 'pattern') {
    border = null;
    if (b.frameId && BORDER_FRAMES.includes(b.frameId)) {
      const t = Math.max(8, (b.width || 18) * (FRAME_THICKNESS.get(b.frameId) ?? 1));
      const maskId = pi.maskId && MASK_IDS.includes(pi.maskId) ? pi.maskId : null;
      // The app's own frame art: outset/offset frames, mask-tracing frames (hairline, foil, pearl…).
      const art = FRAMES.art(b.frameId, rect.width, rect.height, b.color || '#ffffff', t, {
        gap: (b.padding ?? 0) > 0 ? b.padding : (b.width || 18),
        maskPath: maskId ? (w, h) => RF.maskPathData(maskId, w, h, pi.maskSkew) : undefined,
      });
      if (art) {
        const o = art.outset || 0;
        const m = art.svg.match(/<svg[^>]*\swidth="([\d.]+)"[^>]*\sheight="([\d.]+)"/);
        const aw = m ? Number(m[1]) : rect.width; const ah = m ? Number(m[2]) : rect.height;
        frameImage = imageEl(Buffer.from(art.svg).toString('base64'), 'image/svg+xml', pr.x - o * scale, pr.y - o * scale, aw * scale, ah * scale, 'none');
      } else if (maskClip) {
        // No mask-tracing art: the app draws a dotted outline tracing the mask.
        border = { style: 'dotted', width: Math.max(4, Math.round(t * 0.45)), color: b.color, radius: 0, gradient: null };
      }
    }
  }
  const fade = RF.normalizeFade(pi.effects?.fade);
  const fadeMask = fade && vignette ? RF.fadeMaskDefs(fade, { x: pr.x, y: pr.y, w: pr.w, h: pr.h }) : null;
  const inner = RF.photoChromeSvg({ border, rect: pr, rotation, scale, mask: maskClip, vignette, frameImage, fadeMask });
  if (!inner) return null;
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${inner}</svg>`;
  return { input: await sharp(Buffer.from(svg)).png().toBuffer(), left: 0, top: 0 };
}

/** Does this photo need the flip / rotate / opacity compositor path? */
function hasTransform(pi) {
  const pos = pi.position || {};
  return !!(pos.flipX || pos.flipY || (Number(pos.rotation) || 0) % 360 !== 0);
}

/**
 * Photo with flip + rotation, mirroring the app (pageRenderer.buildImageObject):
 * the displayed photo box is mirrored about its own centre (flipX/flipY, in the
 * photo's own space), then rotated CLOCKWISE by position.rotation about its
 * TOP-LEFT corner (Fabric originX/Y = left/top). Slotted photos are additionally
 * clipped to the (unrotated) slotRect, as in the app. Returns a PNG layer with
 * its page offset (may be negative / exceed the page; cropped later).
 */
async function renderTransformedPhoto(proj, pi, scale) {
  const src = safeImagePath(proj, displayFileOf(pi));
  const rec = await drawnDims(proj, pi);
  const pos = pi.position;
  // Display box in album px (port of computeImagePlacement).
  let dx; let dy; let dw; let dh; let clip = null;
  const iw = rec?.width || pos.width; const ih = rec?.height || pos.height;
  if (pi.slotRect && !pi.manual) {
    const f = pi.slotRect;
    const fCover = Math.max(f.width / iw, f.height / ih); const fContain = Math.min(f.width / iw, f.height / ih);
    const baseFit = pi.fit === 'cover' ? fCover : pi.fit === 'contain' ? fContain : (fCover / fContain > 1.7 ? fContain : fCover);
    const sc = baseFit * (pi.coverZoom > 0 ? pi.coverZoom : 1);
    dw = iw * sc; dh = ih * sc;
    const fx = pi.focus ? clamp(pi.focus.x, 0, 1) : 0.5; const fy = pi.focus ? clamp(pi.focus.y, 0, 1) : 0.5;
    dx = f.x + f.width / 2 - fx * dw; dy = f.y + f.height / 2 - fy * dh;
    dx = dw >= f.width ? Math.min(f.x, Math.max(f.x + f.width - dw, dx)) : f.x + (f.width - dw) / 2;
    dy = dh >= f.height ? Math.min(f.y, Math.max(f.y + f.height - dh, dy)) : f.y + (f.height - dh) / 2;
    clip = { x: f.x * scale, y: f.y * scale, w: f.width * scale, h: f.height * scale };
  } else {
    const rw = pos.width / iw; const rh = pos.height / ih;
    const sc = pi.fit === 'contain' ? Math.min(rw, rh) : Math.max(rw, rh);
    dw = iw * sc; dh = ih * sc; dx = pos.x; dy = pos.y;
    if (pi.slotRect) { const f = pi.slotRect; clip = { x: f.x * scale, y: f.y * scale, w: f.width * scale, h: f.height * scale }; }
  }
  const pw = Math.max(1, Math.round(dw * scale)); const ph = Math.max(1, Math.round(dh * scale));
  const ms = await loadPhotoSource(proj, pi, clamp(Math.max(pw, ph) * 2, 64, 2048));
  let buf = await sharp(ms ? ms.input : src).rotate().resize(pw, ph, { fit: 'fill' }).ensureAlpha().png().toBuffer();
  if (pos.flipX) buf = await sharp(buf).flop().png().toBuffer();
  if (pos.flipY) buf = await sharp(buf).flip().png().toBuffer();
  const visRect = displayRectFor(proj, pi);
  const clipSpec = clipSpecFor(pi, visRect, scale);
  if (clipSpec) buf = await applyClip(buf, pw, ph, clipSpec, dx * scale, dy * scale); // mask is in the photo's own space (rotates with it)
  const fade = RF.normalizeFade(pi.effects?.fade);
  if (fade) {
    // Slot photos fade over the visible box; free photos over their own box (rotates with them).
    const fb = pi.slotRect ? { x: (visRect.x - dx) * scale, y: (visRect.y - dy) * scale, w: visRect.width * scale, h: visRect.height * scale } : { x: 0, y: 0, w: pw, h: ph };
    buf = await applyFade(buf, pw, ph, fade, fb);
  }
  let ox = 0; let oy = 0; let lw = pw; let lh = ph;
  const deg = (((Number(pos.rotation) || 0) % 360) + 360) % 360;
  if (deg !== 0) {
    const t = (deg * Math.PI) / 180; const c = Math.cos(t); const sn = Math.sin(t);
    const xs = [0, pw * c, -ph * sn, pw * c - ph * sn]; const ys = [0, pw * sn, ph * c, pw * sn + ph * c];
    ox = Math.min(...xs); oy = Math.min(...ys);
    const r = await sharp(buf).rotate(deg, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer({ resolveWithObject: true });
    buf = r.data; lw = r.info.width; lh = r.info.height;
  }
  return { input: buf, left: Math.round(dx * scale + ox), top: Math.round(dy * scale + oy), w: lw, h: lh, clip };
}

/** Multiply a layer's alpha by `op` (0..1). */
async function applyOpacity(input, op) {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 3; i < data.length; i += 4) data[i] = Math.round(data[i] * op);
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
}

/** Crop a layer to the page (and optional clip rect) — never shift it. Null when fully outside. */
async function cropLayer(layer, W, H) {
  const c = layer.clip || { x: 0, y: 0, w: W, h: H };
  const x0 = Math.max(layer.left, 0, Math.round(c.x)); const y0 = Math.max(layer.top, 0, Math.round(c.y));
  const x1 = Math.min(layer.left + layer.w, W, Math.round(c.x + c.w)); const y1 = Math.min(layer.top + layer.h, H, Math.round(c.y + c.h));
  if (x1 <= x0 || y1 <= y0) return null;
  if (x0 === layer.left && y0 === layer.top && x1 - x0 === layer.w && y1 - y0 === layer.h) return { input: layer.input, left: x0, top: y0 };
  const input = await sharp(layer.input).extract({ left: x0 - layer.left, top: y0 - layer.top, width: x1 - x0, height: y1 - y0 }).png().toBuffer();
  return { input, left: x0, top: y0 };
}

async function renderPageBuffer(proj, page, maxWidth = 640, quality = 62) {
  const meta = proj.meta;
  const theme = themeById(meta.theme);
  const scale = clamp(maxWidth, 240, 1100) / meta.albumWidth;
  const W = Math.max(1, Math.round(meta.albumWidth * scale));
  const H = Math.max(1, Math.round(meta.albumHeight * scale));
  if (page.type === 'video') return renderVideoPageBuffer(proj, page, scale, W, H, quality); // app add-on
  const bg = page.backgroundColor || theme?.colors?.background || '#ffffff';
  const layers = [];
  // Page / theme background, procedural patterns and SVG overlays — all BEHIND the photos.
  try { layers.push(...await backgroundArtLayers(proj, page, theme, W, H)); } catch (e) { log('background art skipped:', e.message); }
  // Lines & shapes flagged `behind` sit on the page art, under the photos (as the app).
  try { const sl = await shapesLayer(page, true, scale, W, H); if (sl) layers.push(sl); } catch (e) { log('shapes (behind) skipped:', e.message); }
  const imgs = (page.images || []).filter((i) => i.visible !== false).sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  for (const pi of imgs) {
    const fr = pi.slotRect || pi.position;
    // Unclamped frame: a photo partly off the page is CROPPED, never shifted.
    const left = Math.round(fr.x * scale); const top = Math.round(fr.y * scale);
    const fw = Math.max(1, Math.min(Math.round(fr.width * scale), 8192)); const fh = Math.max(1, Math.min(Math.round(fr.height * scale), 8192));
    try {
      let layer;
      const rect = displayRectFor(proj, pi);
      const clip = clipSpecFor(pi, rect, scale);
      // eslint-disable-next-line no-await-in-loop
      // Free / manual photos are drawn at their true display box (uniform scale, may overflow the stored box like the app); only auto slot photos use the focus/zoom cell crop.
      if (hasTransform(pi) || !(pi.slotRect && !pi.manual)) layer = await renderTransformedPhoto(proj, pi, scale);
      else {
        // eslint-disable-next-line no-await-in-loop
        layer = { input: await renderImageCell(proj, pi, fw, fh, bg), left, top, w: fw, h: fh };
        // eslint-disable-next-line no-await-in-loop
        if (clip) layer.input = await applyClip(layer.input, fw, fh, clip, left, top);
        const fade = RF.normalizeFade(pi.effects?.fade);
        // eslint-disable-next-line no-await-in-loop
        if (fade) layer.input = await applyFade(layer.input, fw, fh, fade, { x: rect.x * scale - left, y: rect.y * scale - top, w: rect.width * scale, h: rect.height * scale });
      }
      const op = pi.opacity === undefined || pi.opacity === null ? 1 : clamp(Number(pi.opacity), 0, 1);
      // eslint-disable-next-line no-await-in-loop
      if (op < 1) layer.input = await applyOpacity(layer.input, op);
      // eslint-disable-next-line no-await-in-loop
      const cropped = await cropLayer(layer, W, H);
      if (cropped) {
        if (pi.shadow) {
          // eslint-disable-next-line no-await-in-loop
          try { const sl = await shadowLayerFor(cropped, pi.shadow, scale, W, H); if (sl) layers.push(sl); } catch (e) { log('shadow skipped:', e.message); }
        }
        layers.push(cropped);
      }
      // eslint-disable-next-line no-await-in-loop
      try { const ch = await chromeLayerFor(proj, pi, rect, clip, scale, W, H); if (ch) layers.push(ch); } catch (e) { log('border skipped:', e.message); }
    } catch {
      const gl = clamp(left, 0, W - 1); const gt = clamp(top, 0, H - 1);
      // eslint-disable-next-line no-await-in-loop
      const gray = await sharp({ create: { width: Math.max(1, Math.min(fw, W - gl)), height: Math.max(1, Math.min(fh, H - gt)), channels: 3, background: '#cfcfcf' } }).jpeg().toBuffer();
      layers.push({ input: gray, left: gl, top: gt });
    }
  }
  // Lines & shapes (default layer): in front of the photos, under stickers/text.
  try { const sl = await shapesLayer(page, false, scale, W, H); if (sl) layers.push(sl); } catch (e) { log('shapes skipped:', e.message); }
  try {
    const ov = buildOverlaySvg(proj, page, scale, W, H);
    if (ov) { const ob = await sharp(Buffer.from(ov)).png().toBuffer(); layers.push({ input: ob, left: 0, top: 0 }); }
  } catch (e) { log('overlay raster skipped:', e.message); }
  const out = await sharp({ create: { width: W, height: H, channels: 4, background: bg } })
    .composite(layers).jpeg({ quality: clamp(quality, 30, 85) }).toBuffer();
  return { data: out.toString('base64'), W, H, bytes: out.length };
}

/**
 * A VIDEO page (app add-on) as the app draws it: its background colour (video.background,
 * default black), the poster placed with the page look (Fit = contain / Fill = cover, rotate
 * 0/90/180/270, mirror), then the texts — or a labelled placeholder when there is no video /
 * poster yet. (Read-only: MCP never edits video pages; saves keep every video field as-is.)
 */
function videoLookOf(v) {
  const r = Math.round(Number(v?.rotate ?? 0) / 90) * 90;
  return {
    background: typeof v?.background === 'string' && /^#[0-9a-f]{6}$/i.test(v.background) ? v.background : '#000000',
    fit: v?.fit === 'fill' ? 'fill' : 'fit', rotate: ((r % 360) + 360) % 360, flip: v?.flip === true,
  };
}
async function renderVideoPageBuffer(proj, page, scale, W, H, quality) {
  const layers = []; const v = page.video;
  const look = videoLookOf(v);
  let poster = false;
  if (v?.poster && v.width > 0 && v.height > 0) {
    try {
      let img = sharp(safeImagePath(proj, v.poster));
      if (look.rotate) img = sharp(await img.rotate(look.rotate).toBuffer());
      if (look.flip) img = img.flop();
      if (look.fit === 'fill') {
        const buf = await img.resize(W, H, { fit: 'cover' }).png().toBuffer();
        layers.push({ input: buf, left: 0, top: 0 });
      } else {
        const buf = await img.resize(W, H, { fit: 'inside' }).png().toBuffer();
        const m = await sharp(buf).metadata();
        layers.push({ input: buf, left: Math.round((W - (m.width || W)) / 2), top: Math.round((H - (m.height || H)) / 2) });
      }
      poster = true;
    } catch (e) { log('video poster skipped:', e.message); }
  }
  if (!poster) {
    const fs1 = Math.max(10, Math.round(H * 0.06)); const fs2 = Math.max(8, Math.round(H * 0.035));
    const label = v?.file ? String(v.file).split('/').pop().replace(/[<>&"']/g, '') : 'no video yet';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><text x="${W / 2}" y="${H / 2}" fill="#bbbbbb" font-family="Helvetica, Arial, sans-serif" font-size="${fs1}" text-anchor="middle">Video page</text><text x="${W / 2}" y="${H / 2 + fs1}" fill="#888888" font-family="Helvetica, Arial, sans-serif" font-size="${fs2}" text-anchor="middle">${label}</text></svg>`;
    layers.push({ input: await sharp(Buffer.from(svg)).png().toBuffer(), left: 0, top: 0 });
  }
  try {
    const ov = buildOverlaySvg(proj, { ...page, images: [], decorations: [] }, scale, W, H); // texts only
    if (ov) { const ob = await sharp(Buffer.from(ov)).png().toBuffer(); layers.push({ input: ob, left: 0, top: 0 }); }
  } catch (e) { log('overlay raster skipped:', e.message); }
  const out = await sharp({ create: { width: W, height: H, channels: 4, background: look.background } })
    .composite(layers).jpeg({ quality: clamp(quality, 30, 85) }).toBuffer();
  return { data: out.toString('base64'), W, H, bytes: out.length };
}

async function viewImageBuffer(proj, filename, maxWidth = 560, quality = 65) {
  const rec = imgRecord(proj, filename);
  const src = safeImagePath(proj, rec?.relativePath || filename);
  const out = await sharp(src).rotate().resize(clamp(maxWidth, 160, 1000), null, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: clamp(quality, 30, 85) }).toBuffer();
  return { data: out.toString('base64'), bytes: out.length };
}

// ---------------------------------------------------------------------------
// Content helpers for tool results.
// ---------------------------------------------------------------------------
const txt = (s) => ({ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 2) });
const imageContent = (b64, mime = 'image/jpeg') => ({ type: 'image', data: b64, mimeType: mime });

function pageSummary(p, i) {
  if (p.type === 'video') return { index: i, id: p.id, type: 'video', note: VIDEO_NOTE }; // app add-on
  return {
    index: i, id: p.id, type: p.type, layoutId: p.layoutId,
    images: (p.images || []).filter((im) => im.visible !== false).length,
    notPlaced: (p.images || []).filter((im) => im.visible === false).length,
    decorations: (p.decorations || []).length,
    textBlocks: (p.textBlocks || []).length,
    proverb: p.proverb || ((p.textBlocks || []).find((t) => t.type === 'proverb')?.content) || null,
    backgroundColor: p.backgroundColor || null, locked: !!p.locked,
  };
}
// ---------------------------------------------------------------------------
// TOOLS
// ---------------------------------------------------------------------------
const S = {
  str: { type: 'string' }, num: { type: 'number' }, int: { type: 'integer' }, integer: { type: 'integer' }, bool: { type: 'boolean' },
};
function schema(props, required = []) { return { type: 'object', properties: props, required, additionalProperties: false }; }
const projProp = { project: { type: 'string', description: 'Project name (meta.name) or absolute .pebble path.' } };
const pageProp = { page: { type: 'integer', description: 'Zero-based page index.' } };

const TOOLS = [];
function tool(name, description, inputSchema, handler) { TOOLS.push({ name, description, inputSchema, handler }); }

// ---- Discovery / skills -------------------------------------------------
// pebble-root is the ROOT SKILL: a map from the kind of request to the skill(s) to read.
tool('pebble_guide', 'START HERE — the ROOT SKILL. Tells you which skill document to read for which kind of request (design a page, redesign the album, improve a photo with AI, check for problems…), the working loop and the rules that always apply. Call it first, and again when the kind of task changes.',
  schema({}), async () => {
    let guide = '';
    try { guide = await readSkillFile('pebble-root'); } catch { guide = 'PebbleAlbum MCP server.'; }
    const skills = await listSkills();
    return [txt(`${guide}\n\n## All skills (read_skill {name})\n${skills.map((k) => `- ${k.name}: ${k.useWhen || k.title}`).join('\n')}\n\nProjects folder: ${PEBBLE_HOME}`)];
  });

/** A skill longer than this is served as its first part + a list of sections. */
const SKILL_PAGE_CHARS = 9000;
const readSkillFile = (name) => fs.readFile(path.join(SKILLS_DIR, `${name}.md`), 'utf-8');
async function listSkillNames() {
  try { return (await fs.readdir(SKILLS_DIR)).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort((x, y) => (y === 'pebble-root') - (x === 'pebble-root') || x.localeCompare(y)); } catch { return []; }
}
/** [{ name, title, useWhen }] from each document's "# Title" and "> Use when: …" lines. */
async function listSkills() {
  return Promise.all((await listSkillNames()).map(async (name) => {
    const s = await readSkillFile(name).catch(() => '');
    return { name, title: (/^#\s+(.+)$/m.exec(s)?.[1] || name).trim(), useWhen: (/^>\s*Use when:\s*(.+)$/m.exec(s)?.[1] || '').trim() };
  }));
}
/** Split a document at its "## " headings (code fences respected): [{ heading, text }], [0] = the intro. */
function skillSections(md) {
  const out = [{ heading: '', text: '' }]; let fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    const h = !fence && /^##\s+(.+)$/.exec(line);
    if (h) out.push({ heading: h[1].trim(), text: '' });
    out[out.length - 1].text += `${line}\n`;
  }
  return out;
}
tool('list_skills', 'List the skill documents with when to use each one. pebble_guide (the root skill) says which to read for a given task.', schema({}), async () => [txt(await listSkills())]);
tool('read_skill', 'Read a skill document (markdown) by name — see pebble_guide / list_skills. A long document returns its beginning plus the list of its sections; pass `section` (a heading, or part of one) to read one of them.', schema({ name: S.str, section: { ...S.str, description: 'Optional heading (or part of it) to read only that section.' } }, ['name']),
  async ({ name, section }) => {
    const safe = String(name).replace(/\.md$/i, '').replace(/[^a-z0-9_\-]/gi, '');
    let md;
    try { md = await readSkillFile(safe); }
    catch { throw new Error(`Skill "${name}" not found. Available: ${(await listSkillNames()).join(', ')}`); }
    const parts = skillSections(md);
    const heads = parts.slice(1).map((x) => x.heading);
    const want = String(section || '').replace(/^#+\s*/, '').trim().toLowerCase();
    if (want) {
      const hit = parts.slice(1).filter((x) => x.heading.toLowerCase().includes(want));
      if (!hit.length) throw new Error(`"${safe}" has no section "${section}". Sections: ${heads.join(' | ')}`);
      return [txt(hit.map((x) => x.text.trim()).join('\n\n'))];
    }
    if (md.length <= SKILL_PAGE_CHARS) return [txt(md)];
    let head = parts[0].text; const rest = parts.slice(1);
    while (rest.length && head.length + rest[0].text.length <= SKILL_PAGE_CHARS) head += rest.shift().text;
    return [txt(`${head.trim()}\n\n---\nThis document is long. Read the rest with read_skill { name: "${safe}", section: "<heading>" }:\n${rest.map((x) => `- ${x.heading}`).join('\n')}`)];
  });

tool('list_projects', 'List all saved PebbleAlbum projects (name, pages, images, path).', schema({}), async () => {
  let files = [];
  try { files = (await fs.readdir(PEBBLE_HOME)).filter((f) => f.endsWith('.pebble')); } catch { /* none */ }
  const out = [];
  for (const f of files) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const proj = JSON.parse(await fs.readFile(path.join(PEBBLE_HOME, f), 'utf-8'));
      out.push({ name: proj?.meta?.name || f.replace(/\.pebble$/, ''), pages: (proj.pages || []).length, images: (proj.imageRegistry || []).length, theme: proj?.meta?.theme, path: path.join(PEBBLE_HOME, f) });
    } catch { /* skip */ }
  }
  return [txt(out.length ? out : `No projects found in ${PEBBLE_HOME}. Create + save one in the PebbleAlbum app first.`)];
});

tool('get_project', 'Get a project overview: album metadata + a summary of every page. Call this to understand the album before editing.', schema({ ...projProp }, ['project']),
  async ({ project }) => {
    const { proj } = await loadProject(project);
    const m = proj.meta;
    return [txt({
      meta: { name: m.name, theme: m.theme, coverTitle: m.coverTitle, coverSubtitle: m.coverSubtitle, coverDate: m.coverDate, albumWidth: m.albumWidth, albumHeight: m.albumHeight, dpi: m.dpi, orientation: m.orientation, sourceFolder: m.sourceFolder, proverbs: m.proverbs },
      pageCount: (proj.pages || []).length,
      imageCount: (proj.imageRegistry || []).length,
      pages: (proj.pages || []).map(pageSummary),
    })];
  });

tool('get_page', 'Get full detail for one page: every image (id, filename, frame, fit, effects, border, shadow, z-index), text blocks, decorations and proverb. Use the ids returned here with the edit tools.', schema({ ...projProp, ...pageProp }, ['project', 'page']),
  async ({ project, page }) => {
    const { proj } = await loadProject(project);
    const p = getPage(proj, page);
    if (p.type === 'video') return [txt({ index: proj.pages.indexOf(p), id: p.id, type: 'video', note: VIDEO_NOTE })]; // app add-on
    return [txt({
      index: typeof page === 'number' ? page : proj.pages.indexOf(p), id: p.id, type: p.type, layoutId: p.layoutId, backgroundColor: p.backgroundColor || null, locked: !!p.locked,
      images: (p.images || []).map((im) => ({ id: im.id, filename: im.filename, slotId: im.slotId, visible: im.visible !== false, free: !!im.free, fit: im.fit || 'auto', zIndex: im.zIndex, opacity: im.opacity, rotation: im.position?.rotation, frame: im.slotRect || im.position, effects: im.effects, border: im.border, shadow: im.shadow, caption: im.caption, eraseMask: im.eraseMask || null, filterMask: im.filterMask || null, version: im.version || null,
        ...(im.maskId ? { mask: im.maskId } : {}), ...(im.maskSkew !== undefined ? { maskSkew: im.maskSkew } : {}), ...(im.clipPolygon ? { clipPolygon: im.clipPolygon } : {}),
        ...(im.background ? { background: true } : {}), ...(im.locked ? { locked: true } : {}), ...(im.spanId ? { spanId: im.spanId } : {}) })),
      textBlocks: (p.textBlocks || []).map((t) => ({ id: t.id, type: t.type, content: t.content, position: t.position, style: t.style })),
      decorations: (p.decorations || []).map((d) => ({ id: d.id, type: d.type, renderer: d.renderer, params: d.params, position: d.position, ...(d.type === 'shape' ? { opacity: d.opacity, ...(d.params?.kind === 'line' ? { ends: lineEnds(d.position) } : {}) } : {}), ...(d.visible === false ? { visible: false } : {}) })),
      proverb: p.proverb || null,
    })];
  });

tool('import_images', 'Register NEW photos that were added to the album\'s source folder after the album was created, so they can be placed (place_images / fill_page). Pass filenames (relative to the source folder), or omit to import every image file in the folder (top level) that is not yet in the album. Existing photos are never changed. Returns what was imported with pixel size and orientation.',
  schema({ ...projProp, filenames: { type: 'array', items: S.str, description: 'Files relative to the source folder; omit = all new images in the folder.' } }, ['project']),
  async ({ project, filenames }) => {
    const { proj } = await loadProject(project);
    const root = path.resolve(proj.meta.sourceFolder);
    const have = new Set((proj.imageRegistry || []).map((r) => r.relativePath));
    const IMG = /\.(jpe?g|png|webp|tiff?|heic)$/i;
    let cands = filenames && filenames.length ? filenames : (await fs.readdir(root)).filter((f) => IMG.test(f));
    cands = cands.filter((f) => !have.has(f));
    const recs = [];
    for (const rel of cands) {
      assertSafeRelative(rel, 'filename');
      const abs = path.join(root, rel);
      if (!isInside(root, path.resolve(abs)) || !IMG.test(rel)) continue;
      // eslint-disable-next-line no-await-in-loop
      const st = await fs.stat(abs).catch(() => null); if (!st || !st.isFile()) continue;
      // eslint-disable-next-line no-await-in-loop
      const m = await sharp(abs).metadata();
      const swap = (m.orientation || 1) >= 5; // EXIF 5–8 = rotated 90°
      const width = swap ? m.height : m.width; const height = swap ? m.width : m.height;
      recs.push({ filename: rel, relativePath: rel, absolutePath: abs, width: width || 0, height: height || 0, fileSize: st.size, mimeType: `image/${(m.format || 'jpeg').replace('jpg', 'jpeg')}`, thumbnailPath: '', parsedLabels: {}, usedOnPages: [], skipped: false });
    }
    if (!recs.length) return [txt('No new images to import (everything in the folder is already in the album).')];
    return edit(project, (p2) => {
      p2.imageRegistry = p2.imageRegistry || [];
      const now = new Set(p2.imageRegistry.map((r) => r.relativePath));
      const added = recs.filter((r) => !now.has(r.relativePath));
      p2.imageRegistry.push(...added);
      return [txt({ imported: added.map((r) => ({ filename: r.relativePath, width: r.width, height: r.height, aspect: +(r.width / r.height).toFixed(2), orientation: r.width > r.height * 1.15 ? 'landscape' : r.height > r.width * 1.15 ? 'portrait' : 'square' })) })];
    });
  });

tool('list_images','List the album\'s source photos: filename, pixel size, aspect, parsed filename labels, and which pages use each. Use these filenames with place_image / view_image.', schema({ ...projProp, unusedOnly: { ...S.bool, description: 'Only list photos not placed on any page.' } }, ['project']),
  async ({ project, unusedOnly }) => {
    const { proj } = await loadProject(project);
    const used = new Set();
    for (const p of (proj.pages || [])) for (const im of (p.images || [])) if (im.visible !== false) used.add(im.filename);
    let recs = (proj.imageRegistry || []).map((r0) => { const r = imgRecord(proj, r0.relativePath) || r0; return ({ filename: r.relativePath, width: r.width, height: r.height, aspect: r.width && r.height ? +(r.width / r.height).toFixed(2) : null, labels: r.parsedLabels || {}, used: used.has(r.relativePath) }); });
    if (unusedOnly) recs = recs.filter((r) => !r.used);
    return [txt({ count: recs.length, images: recs })];
  });

// ---- Culling: duplicates + quality ------------------------------------------
tool('find_duplicates', 'Detect near-duplicate / burst photos and score quality. Returns groups (members best-first) with a suggested keeper and per-photo flags (blurry / overexposed / underexposed). Then view_group to SEE a group, and cull_duplicates or select_photos to keep the best. Caches the analysis into the project.',
  schema({ ...projProp, threshold: { ...S.integer, description: 'Hamming distance 0–20 (default 10; lower = stricter grouping).' } }, ['project']),
  async ({ project, threshold }) => edit(project, async (proj) => {
    const groups = await ensureAnalysis(proj, clamp(toInt(threshold) ?? 10, 0, 20));
    const rec = new Map((proj.imageRegistry || []).map((r) => [r.relativePath, r]));
    const out = groups.map((g) => {
      const maxSharp = Math.max(0, ...g.members.map((m) => rec.get(m)?.quality?.sharpness ?? 0));
      return {
        id: g.id, suggested: g.suggested,
        members: g.members.map((m) => {
          const q = rec.get(m)?.quality; const flags = [];
          if (q) { if (maxSharp > 0 && q.sharpness < maxSharp * 0.6) flags.push('blurry'); if (q.clipOver > 0.08) flags.push('overexposed'); if (q.clipUnder > 0.12) flags.push('underexposed'); }
          return { filename: m, score: q?.score ?? 0, skipped: !!rec.get(m)?.skipped, flags };
        }),
      };
    });
    const dup = groups.reduce((s, g) => s + g.members.length - 1, 0);
    return [txt({ groupCount: groups.length, photosCulledIfBestOnly: dup, groups: out, hint: 'cull_duplicates keeps the suggested frame in each group; or view_group + select_photos to choose manually.' })];
  }));

tool('view_group', 'Show a near-duplicate group as ONE low-res montage so you can compare frames with your vision and pick the best. Pass groupId (from find_duplicates) or an explicit members[] of filenames.',
  schema({ ...projProp, groupId: S.str, members: { type: 'array', items: S.str }, thumbWidth: S.integer }, ['project']),
  async ({ project, groupId, members, thumbWidth }) => {
    const { proj } = await loadProject(project);
    let mem = members && members.length ? members : null;
    if (!mem) { const groups = (proj.duplicateGroups && proj.duplicateGroups.length) ? proj.duplicateGroups : await ensureAnalysis(proj); const g = groups.find((x) => x.id === groupId) || groups[0]; if (!g) throw new Error('No duplicate groups — run find_duplicates first.'); mem = g.members; }
    mem.forEach((m) => assertSafeRelative(m, 'member')); // reject any traversal/absolute member up front
    const tw = clamp(toInt(thumbWidth) || 240, 120, 400); const cellH = Math.round(tw * 0.75); const cols = Math.min(Math.max(mem.length, 1), 4); const pad = 8; const labelH = 16;
    const rec = new Map((proj.imageRegistry || []).map((r) => [r.relativePath, r]));
    const thumbs = [];
    for (const m of mem) {
      const src = safeImagePath(proj, m);
      // eslint-disable-next-line no-await-in-loop
      try { thumbs.push({ m, buf: await sharp(src).rotate().resize(tw, cellH, { fit: 'contain', background: '#222222' }).jpeg({ quality: 55 }).toBuffer() }); }
      // eslint-disable-next-line no-await-in-loop
      catch { thumbs.push({ m, buf: await sharp({ create: { width: tw, height: cellH, channels: 3, background: '#444444' } }).jpeg().toBuffer() }); }
    }
    const rows = Math.ceil(thumbs.length / cols); const W = cols * tw + (cols + 1) * pad; const H = rows * (cellH + labelH + pad) + pad;
    const layers = []; const labels = [];
    thumbs.forEach((t, idx) => {
      const c = idx % cols; const r = Math.floor(idx / cols); const x = pad + c * (tw + pad); const y = pad + r * (cellH + labelH + pad);
      layers.push({ input: t.buf, left: x, top: y + labelH });
      const q = rec.get(t.m)?.quality; const tag = `${t.m.split('/').pop()}${q ? ` q${q.score}` : ''}`;
      labels.push(`<text x="${x + 2}" y="${y + 12}" style="font-family:sans-serif;font-size:11px;fill:#333">${esc(tag.slice(0, 34))}</text>`);
    });
    try { const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${labels.join('')}</svg>`; layers.push({ input: await sharp(Buffer.from(svg)).png().toBuffer(), left: 0, top: 0 }); } catch (e) { log('view_group labels skipped:', e.message); }
    const out = await sharp({ create: { width: W, height: H, channels: 4, background: '#ffffff' } }).composite(layers).jpeg({ quality: 58 }).toBuffer();
    return [txt(`Group of ${mem.length}: ${mem.map((m) => m.split('/').pop()).join(', ')}`), imageContent(out.toString('base64'))];
  });

tool('cull_duplicates', 'Keep only the best frame in EVERY near-duplicate group (others are skipped → excluded from the album, and parked if already placed). Runs find_duplicates first if needed. `keep` (filenames) force-keeps specific frames over the auto-suggested one.',
  schema({ ...projProp, keep: { type: 'array', items: S.str, description: 'filenames to force-keep (their group-mates get skipped)' } }, ['project']),
  async ({ project, keep }) => edit(project, async (proj) => {
    const groups = (proj.duplicateGroups && proj.duplicateGroups.length) ? proj.duplicateGroups : await ensureAnalysis(proj);
    const keepSet = new Set(keep || []);
    const rec = new Map((proj.imageRegistry || []).map((r) => [r.relativePath, r]));
    let kept = 0; let skipped = 0;
    for (const g of groups) {
      const winner = g.members.find((m) => keepSet.has(m)) || g.suggested;
      for (const m of g.members) { const r = rec.get(m); if (!r) continue; if (m === winner) { r.skipped = false; kept += 1; } else { r.skipped = true; skipped += 1; } }
    }
    parkSkipped(proj);
    return [txt(`Culled ${groups.length} group(s): kept ${kept}, skipped ${skipped} duplicate(s). Skipped photos are excluded from the album.`)];
  }));

tool('select_photos', 'Manually keep/skip photos by filename. keep[] → included; skip[] → excluded from the album (and parked if already placed).',
  schema({ ...projProp, keep: { type: 'array', items: S.str }, skip: { type: 'array', items: S.str } }, ['project']),
  async ({ project, keep, skip }) => edit(project, (proj) => {
    const rec = new Map((proj.imageRegistry || []).map((r) => [r.relativePath, r]));
    let k = 0; let s = 0;
    for (const f of (keep || [])) { const r = rec.get(f); if (r) { r.skipped = false; k += 1; } }
    for (const f of (skip || [])) { const r = rec.get(f); if (r) { r.skipped = true; s += 1; } }
    parkSkipped(proj);
    return [txt(`Selected: kept ${k}, skipped ${s}.`)];
  }));

tool('list_catalog', 'List valid ids for a catalog. kind: layouts | themes | patterns | stickers | borderFrames | filters | masks | fonts. For layouts, PASS `project` to get each slot\'s true orientation/aspect (portrait vs landscape) + capacity + whether it reserves a caption zone — match each photo to a SAME-orientation slot so faces are never cropped, and vary layouts across spreads.',
  schema({ kind: { type: 'string', enum: ['layouts', 'themes', 'patterns', 'stickers', 'borderFrames', 'filters', 'masks', 'fonts'] }, project: { ...S.str, description: 'For layouts: compute slot orientation against this album\'s dimensions.' } }, ['kind']),
  async ({ kind, project }) => {
    switch (kind) {
      case 'layouts': {
        let albW = 3600; let albH = 2400; let basis = 'assumed 3:2 landscape — pass "project" for this album\'s exact slot orientation';
        if (project) { try { const { proj } = await loadProject(project); albW = proj.meta.albumWidth; albH = proj.meta.albumHeight; basis = `${albW}×${albH} (${proj.meta.name})`; } catch { /* keep default */ } }
        const layouts = LAYOUTS.map((l) => {
          const meta = layoutSlotMeta(l, albW, albH);
          return { id: l.id, name: l.name, category: l.category, minImages: l.minImages, maxImages: l.maxImages, hasTextZone: !!l.textZone, bestForOrientation: meta.bestForOrientation, slots: meta.slots };
        });
        return [txt({ basis, hint: 'Put portrait photos in portrait slots and landscape in landscape slots. Use varied layouts — avoid repeating one layout more than twice in the album.', layouts })];
      }
      case 'themes': return [txt(THEMES.map((t) => ({ id: t.id, name: t.name, accent: t.colors?.accent, artColor: t.colors?.decor ?? null, fonts: t.fonts, proverbCategory: t.proverbCategory })))];
      case 'patterns': UO.refreshUserOverlays(PATTERNS); return [txt(PATTERNS.map((p) => ({ id: p.id, label: p.label, type: p.type })))];
      case 'stickers': return [txt({ stickers: listStickerIds(), tintable: listStickerIds().filter((id) => TINTABLE_STICKERS.has(id)), artPalette: ART.palette, note: 'tintable stickers (gold line art) take color: "theme" | hex (add_sticker / update_decoration); others keep their own colours.' })];
      case 'borderFrames': return [txt(BORDER_FRAMES)];
      case 'filters': return [txt(FILTERS)];
      case 'masks': return [txt(MASK_IDS)];
      case 'fonts': return [txt(FONTS.map((f) => f.family))];
      default: throw new Error('Unknown catalog kind.');
    }
  });

// ---- Vision -------------------------------------------------------------
tool('render_page', 'Render a page to a small JPEG so you can SEE it (low resolution to keep token cost down). Mirrors the app: page background colour/gradient/pattern, theme background, pattern + SVG-overlay decorations (tinted, per-decoration params), photos with crop/focus/filters/erase/Filter brush, shape masks, line borders (solid/dashed/dotted/double/gradient/radius), decorative frames, drop shadows, vignette, stickers, and text (font, weight, italic, letterSpacing, lineHeight, align, rotation, opacity, plate, outline, shadow, curve; real fonts when bundled — fonts are approximated otherwise). Use after edits to verify the result. maxWidth defaults to 640; lower it (e.g. 420) for cheaper checks.',
  schema({ ...projProp, ...pageProp, maxWidth: { ...S.integer, description: 'Max width px (240–1100, default 640).' }, quality: { ...S.integer, description: 'JPEG quality 30–85, default 62.' } }, ['project', 'page']),
  async ({ project, page, maxWidth, quality }) => {
    const { proj } = await loadProject(project);
    const p = getPage(proj, page);
    const r = await renderPageBuffer(proj, p, maxWidth || 640, quality || 62);
    return [txt(`Page ${typeof page === 'number' ? page : ''} rendered at ${r.W}×${r.H} (${Math.round(r.bytes / 1024)} KB).`), imageContent(r.data)];
  });

tool('view_image', 'View a source photo as a small JPEG (downscaled to keep cost low). Use to decide placement/cropping. maxWidth default 560.',
  schema({ ...projProp, filename: { ...S.str, description: 'Source filename (from list_images).' }, maxWidth: S.integer, quality: S.integer }, ['project', 'filename']),
  async ({ project, filename, maxWidth, quality }) => {
    const { proj } = await loadProject(project);
    const r = await viewImageBuffer(proj, filename, maxWidth || 560, quality || 65);
    return [txt(`${filename} (${Math.round(r.bytes / 1024)} KB preview).`), imageContent(r.data)];
  });

tool('view_images', 'A labelled thumbnail grid of the album\'s SOURCE photos (or a range / only-unused) in ONE call — learn the content fast instead of many view_image calls. columns default 4, thumbWidth default 220.',
  schema({ ...projProp, from: S.integer, to: S.integer, columns: S.integer, thumbWidth: S.integer, unusedOnly: S.bool }, ['project']),
  async ({ project, from, to, columns, thumbWidth, unusedOnly }) => {
    const { proj } = await loadProject(project);
    let recs = proj.imageRegistry || [];
    if (unusedOnly) {
      const used = new Set();
      for (const p of (proj.pages || [])) for (const im of (p.images || [])) if (im.visible !== false) used.add(im.filename);
      recs = recs.filter((r) => !used.has(r.relativePath));
    }
    if (!recs.length) throw new Error('No source images to show.');
    const start = clamp(toInt(from) ?? 0, 0, recs.length - 1);
    const end = clamp(toInt(to) ?? recs.length - 1, start, recs.length - 1);
    const sel = recs.slice(start, end + 1);
    const tw = clamp(toInt(thumbWidth) || 220, 100, 400);
    const cellH = Math.round(tw * 0.72); const cols = clamp(toInt(columns) || 4, 1, 8);
    const pad = 8; const labelH = 16;
    const thumbs = [];
    for (const r of sel) {
      try {
        const src = safeImagePath(proj, r.relativePath);
        // eslint-disable-next-line no-await-in-loop
        thumbs.push({ name: r.relativePath, buf: await sharp(src).rotate().resize(tw, cellH, { fit: 'contain', background: '#222222' }).jpeg({ quality: 55 }).toBuffer() });
      } catch {
        // eslint-disable-next-line no-await-in-loop
        thumbs.push({ name: r.relativePath, buf: await sharp({ create: { width: tw, height: cellH, channels: 3, background: '#444444' } }).jpeg().toBuffer() });
      }
    }
    const rows = Math.ceil(thumbs.length / cols);
    const W = cols * tw + (cols + 1) * pad; const H = rows * (cellH + labelH + pad) + pad;
    const layers = []; const labels = [];
    thumbs.forEach((t, idx) => {
      const c = idx % cols; const rw = Math.floor(idx / cols);
      const x = pad + c * (tw + pad); const y = pad + rw * (cellH + labelH + pad);
      layers.push({ input: t.buf, left: x, top: y + labelH });
      const short = t.name.length > 30 ? `…${t.name.slice(-29)}` : t.name;
      labels.push(`<text x="${x + 2}" y="${y + 12}" style="font-family:sans-serif;font-size:11px;fill:#333">${esc(short)}</text>`);
    });
    try { const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${labels.join('')}</svg>`; layers.push({ input: await sharp(Buffer.from(svg)).png().toBuffer(), left: 0, top: 0 }); } catch (e) { log('view_images labels skipped:', e.message); }
    const out = await sharp({ create: { width: W, height: H, channels: 4, background: '#ffffff' } }).composite(layers).jpeg({ quality: 60 }).toBuffer();
    return [txt(`Source photos ${start}–${end} of ${recs.length} (${thumbs.length} shown, ${Math.round(out.length / 1024)} KB).`), imageContent(out.toString('base64'))];
  });

tool('render_album', 'Render ALL pages (or a range from..to) as ONE labelled thumbnail-grid JPEG — verify the whole album in a single call instead of one render_page per page (big token + call saving). thumbWidth default 300, columns default 3. spreads:true lays out FACING PAGES side by side as the printed book (cover alone, then (1,2), (3,4)…, back cover alone) with no gap at the gutter — use it to check photos placed with place_across_spread and designs that span both pages.',
  schema({ ...projProp, from: S.integer, to: S.integer, columns: S.integer, thumbWidth: S.integer, quality: S.integer, spreads: S.bool }, ['project']),
  async ({ project, from, to, columns, thumbWidth, quality, spreads }) => {
    const { proj } = await loadProject(project);
    const pages = proj.pages || [];
    if (!pages.length) throw new Error('Album has no pages.');
    const start = clamp(from ?? 0, 0, pages.length - 1);
    const end = clamp(to ?? pages.length - 1, start, pages.length - 1);
    if (spreads) return renderSpreadSheet(proj, start, end, columns, thumbWidth, quality);
    const tw = clamp(thumbWidth || 300, 120, 480);
    const cols = clamp(columns || (end - start + 1 <= 4 ? 2 : 3), 1, 6);
    const cellH = Math.max(1, Math.round(tw * proj.meta.albumHeight / proj.meta.albumWidth));
    const pad = 10; const labelH = 22;
    const thumbs = [];
    for (let i = start; i <= end; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await renderPageBuffer(proj, pages[i], tw, 56);
      thumbs.push({ i, data: r.data });
    }
    const rows = Math.ceil(thumbs.length / cols);
    const W = cols * tw + (cols + 1) * pad;
    const H = rows * (cellH + labelH + pad) + pad;
    const layers = []; const labels = [];
    thumbs.forEach((t, idx) => {
      const c = idx % cols; const r = Math.floor(idx / cols);
      const x = pad + c * (tw + pad); const y = pad + r * (cellH + labelH + pad);
      layers.push({ input: Buffer.from(t.data, 'base64'), left: x, top: y + labelH });
      const tag = pages[t.i].type === 'spread' ? '' : ` (${pages[t.i].type})`;
      labels.push(`<text x="${x + 2}" y="${y + 15}" style="font-family:sans-serif;font-size:14px;fill:#333">Page ${t.i}${tag}</text>`);
    });
    try {
      const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${labels.join('')}</svg>`;
      layers.push({ input: await sharp(Buffer.from(svg)).png().toBuffer(), left: 0, top: 0 });
    } catch (e) { log('contact-sheet labels skipped:', e.message); }
    const out = await sharp({ create: { width: W, height: H, channels: 4, background: '#ffffff' } })
      .composite(layers).jpeg({ quality: clamp(quality || 60, 30, 85) }).toBuffer();
    return [txt(`Contact sheet: pages ${start}–${end} (${thumbs.length} pages, ${cols} cols, ${Math.round(out.length / 1024)} KB).`), imageContent(out.toString('base64'))];
  });

/** render_album spreads:true — facing pages side by side (book order), one labelled cell per spread. */
async function renderSpreadSheet(proj, start, end, columns, thumbWidth, quality) {
  const pages = proj.pages;
  const tw = clamp(thumbWidth || 260, 120, 400);
  const groups = [];
  for (let i = start; i <= end; i += 1) {
    const fp = facingPageIndex(pages, i, proj.meta?.videoPagesInPrint === 'frame');
    if (fp === i + 1 && i + 1 <= end) { groups.push([i, i + 1]); i += 1; } else groups.push([i]);
  }
  const cols = clamp(Math.min(columns || 2, groups.length), 1, 4);
  const cellW = tw * 2; const cellH = Math.max(1, Math.round(tw * proj.meta.albumHeight / proj.meta.albumWidth));
  const pad = 12; const labelH = 22;
  const rows = Math.ceil(groups.length / cols);
  const W = cols * cellW + (cols + 1) * pad; const H = rows * (cellH + labelH + pad) + pad;
  const layers = []; const labels = [];
  for (let gi = 0; gi < groups.length; gi += 1) {
    const g = groups[gi]; const c = gi % cols; const r = Math.floor(gi / cols);
    const x = pad + c * (cellW + pad); const y = pad + r * (cellH + labelH + pad);
    for (let k = 0; k < g.length; k += 1) {
      // eslint-disable-next-line no-await-in-loop
      const rr = await renderPageBuffer(proj, pages[g[k]], tw, 56);
      // A lone page sits where it falls in the book: the cover on the right, others on the left.
      const off = g.length === 2 ? k * tw : (pages[g[k]].type === 'cover' || g[k] === 0 ? tw : 0);
      layers.push({ input: Buffer.from(rr.data, 'base64'), left: x + off, top: y + labelH });
    }
    if (g.length === 2) labels.push(`<line x1="${x + tw}" y1="${y + labelH}" x2="${x + tw}" y2="${y + labelH + cellH}" stroke="#000" stroke-opacity="0.18" stroke-width="1"/>`);
    const name = g.length === 2 ? `Spread ${g[0]}–${g[1]}` : `Page ${g[0]} (${pages[g[0]].type.replace('_', ' ')}, alone)`;
    labels.push(`<text x="${x + 2}" y="${y + 15}" style="font-family:sans-serif;font-size:14px;fill:#333">${esc(name)}</text>`);
  }
  try {
    const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${labels.join('')}</svg>`;
    layers.push({ input: await sharp(Buffer.from(svg)).png().toBuffer(), left: 0, top: 0 });
  } catch (e) { log('spread labels skipped:', e.message); }
  const out = await sharp({ create: { width: W, height: H, channels: 4, background: '#e9e9e9' } })
    .composite(layers).jpeg({ quality: clamp(quality || 60, 30, 85) }).toBuffer();
  return [txt(`Spread sheet: pages ${start}–${end} as ${groups.length} spread(s) (${Math.round(out.length / 1024)} KB). Facing rule: cover alone, then (1,2), (3,4)…; covers never pair.`), imageContent(out.toString('base64'))];
}

// ---- helper to load+mutate+save in one go ------------------------------
async function edit(project, fn) {
  const { filePath, proj } = await loadProject(project);
  const result = await fn(proj);
  await saveProject(filePath, proj);
  return result;
}

// ---- Pages --------------------------------------------------------------
tool('add_page', 'Add a new page. type: spread|single|divider|cover|back_cover (default spread). Optional layoutId and atIndex (insert position).',
  schema({ ...projProp, type: S.str, layoutId: S.str, atIndex: S.integer }, ['project']),
  async ({ project, type, layoutId, atIndex }) => edit(project, (proj) => {
    refuseVideoType(type);
    const id = randomUUID();
    const lid = layoutId && layoutById(layoutId) ? layoutId : (type === 'single' ? 'single_full' : type === 'divider' ? 'divider_page' : 'two_equal');
    const pageObj = { id, index: 0, type: type || 'spread', layoutId: lid, images: [], decorations: [], textBlocks: [], locked: false };
    const ai = toInt(atIndex);
    const at = ai !== undefined ? clamp(ai, 0, proj.pages.length) : proj.pages.length;
    proj.pages.splice(at, 0, pageObj);
    proj.pages.forEach((p, i) => { p.index = i; });
    return [txt(`Added ${pageObj.type} page at index ${at} (id ${id}, layout ${lid}). Album now has ${proj.pages.length} pages.`)];
  }));

tool('delete_page', 'Delete the page at the given index.', schema({ ...projProp, ...pageProp }, ['project', 'page']),
  async ({ project, page }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const i = proj.pages.indexOf(p); // video pages: app only
    proj.pages.splice(i, 1); proj.pages.forEach((pp, idx) => { pp.index = idx; });
    return [txt(`Deleted page ${i}. ${proj.pages.length} pages remain.`)];
  }));

tool('duplicate_page', 'Duplicate the page at the given index (inserted right after it).', schema({ ...projProp, ...pageProp }, ['project', 'page']),
  async ({ project, page }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const i = proj.pages.indexOf(p); // video pages: app only
    const copy = JSON.parse(JSON.stringify(p)); copy.id = randomUUID();
    copy.images.forEach((im) => { im.id = randomUUID(); }); copy.decorations.forEach((d) => { d.id = randomUUID(); }); copy.textBlocks.forEach((t) => { t.id = randomUUID(); });
    proj.pages.splice(i + 1, 0, copy); proj.pages.forEach((pp, idx) => { pp.index = idx; });
    return [txt(`Duplicated page ${i} → new page at ${i + 1} (id ${copy.id}).`)];
  }));

tool('move_page', 'Reorder a page from one index to another.', schema({ ...projProp, from: S.integer, to: S.integer }, ['project', 'from', 'to']),
  async ({ project, from, to }) => edit(project, (proj) => {
    const n = proj.pages.length;
    const f = clamp(toInt(from) ?? 0, 0, n - 1); const t = clamp(toInt(to) ?? 0, 0, n - 1);
    photoPage(proj, f); // a video page is moved in the app only (other pages may move around it)
    const [m] = proj.pages.splice(f, 1); proj.pages.splice(t, 0, m); proj.pages.forEach((pp, idx) => { pp.index = idx; });
    return [txt(`Moved page ${f} → ${t}.`)];
  }));

tool('add_pages', 'Add SEVERAL pages in one call. `pages`: [{ type?, layoutId? }]. Inserted at `atIndex` (default: appended), in order.',
  schema({ ...projProp, pages: { type: 'array', items: { type: 'object' }, description: '[{type?, layoutId?}]' }, atIndex: S.integer }, ['project', 'pages']),
  async ({ project, pages, atIndex }) => edit(project, (proj) => {
    const ai = toInt(atIndex);
    let at = ai !== undefined ? clamp(ai, 0, proj.pages.length) : proj.pages.length;
    let added = 0;
    for (const spec of (pages || [])) refuseVideoType(spec?.type);
    for (const spec of (pages || [])) {
      const type = spec?.type || 'spread';
      const lid = spec?.layoutId && layoutById(spec.layoutId) ? spec.layoutId : (type === 'single' ? 'single_full' : type === 'divider' ? 'divider_page' : 'two_equal');
      proj.pages.splice(at, 0, { id: randomUUID(), index: 0, type, layoutId: lid, images: [], decorations: [], textBlocks: [], locked: false });
      at += 1; added += 1;
    }
    proj.pages.forEach((p, i) => { p.index = i; });
    return [txt(`Added ${added} page(s). Album now has ${proj.pages.length} pages.`)];
  }));

tool('fill_page', 'Compose a whole page in ONE call: set its layout and place a list of photos into the slots (cover-fit, never stretched), with optional per-photo focus/zoom, plus an optional style preset. Existing photos on the page are parked first. `photos`: [{ filename, slotId?, focusX?, focusY?, zoom?, fit? }] in slot order. This replaces a layout-set + N×place_image + N×focus calls.',
  schema({ ...projProp, ...pageProp, layoutId: S.str, photos: { type: 'array', items: { type: 'object' }, description: '[{filename, slotId?, focusX?, focusY?, zoom?, fit?}]' }, stylePreset: { ...S.str, description: STYLE_PRESETS.join(' | ') } }, ['project', 'page', 'photos']),
  async ({ project, page, layoutId, photos, stylePreset }) => edit(project, (proj) => {
    const p = photoPage(proj, page);
    if (layoutId) { if (!layoutById(layoutId)) throw new Error(`Unknown layoutId "${layoutId}".`); p.layoutId = layoutId; }
    const layout = layoutById(p.layoutId); if (!layout) throw new Error(`Page layout "${p.layoutId}" is unknown.`);
    // Park all current images so we fill cleanly (no leftovers / duplicates).
    (p.images || []).forEach((im) => { im.visible = false; im.slotId = 'unplaced'; im.slotRect = undefined; im.clipPolygon = undefined; im.free = false; });
    const used = new Set(); const revived = new Set(); let placed = 0; const created = [];
    for (const ph of (photos || [])) {
      if (!ph || !ph.filename) continue;
      if (!imgRecord(proj, ph.filename)) throw new Error(`"${ph.filename}" is not in this album's images.`);
      const slot = ph.slotId ? layout.slots.find((s) => s.id === ph.slotId) : layout.slots.find((s) => !used.has(s.id));
      if (!slot) break; // out of slots
      used.add(slot.id);
      const fresh = newPageImage(proj, ph.filename, slot, proj.meta);
      let im = (p.images || []).find((x) => x.filename === ph.filename && x.visible === false && !revived.has(x.id));
      if (im) { Object.assign(im, { slotId: fresh.slotId, slotRect: fresh.slotRect, clipPolygon: undefined, free: false, manual: false, position: fresh.position, visible: true }); revived.add(im.id); }
      else { fresh.zIndex = (p.images || []).length + 1; p.images.push(fresh); im = fresh; }
      im.fit = ph.fit || 'auto';
      if (ph.focusX !== undefined || ph.focusY !== undefined) im.focus = { x: clamp(ph.focusX ?? 0.5, 0, 1), y: clamp(ph.focusY ?? 0.5, 0, 1) };
      if (ph.zoom !== undefined) im.coverZoom = Math.max(0.1, ph.zoom);
      placed += 1; created.push({ slotId: slot.id, filename: ph.filename, imageId: im.id });
    }
    if (stylePreset) {
      const pr = expandPreset(stylePreset, proj.meta); if (!pr) throw new Error(`Unknown preset "${stylePreset}".`);
      for (const im of (p.images || []).filter((i) => i.visible !== false)) { im.border = pr.border ? normalizeBorder(pr.border) : null; im.shadow = pr.shadow ? normalizeShadow(pr.shadow) : null; }
    }
    return [txt(`Filled page ${proj.pages.indexOf(p)} (${p.layoutId}): placed ${placed} photo(s)${stylePreset ? ` + preset ${stylePreset}` : ''}.\nimages (slot order): ${JSON.stringify(created)}`)];
  }));

tool('update_images', 'Apply per-image changes to MANY photos on a page in ONE call — style a whole custom page in one go. `items`: [{ imageId, detach? (free the photo from its slot so x/y/width/height/rotation apply, like update_image detach), focusX?, focusY?, zoom?, fit?, filter?, filterStrength?, rotation?, opacity?, zIndex?, flipX?, flipY?, x?,y?,width?,height?, visible?, caption?, mask? (shape id or null), maskSkew? (0.05..0.45), clipPolygon? ([{x,y}…] page px or null — diagonal cut, frame = its bounding box), fade? ({side,size} or null — edge fade), locked?, border? (object or null, as set_image_border), shadow? (object or null, as set_image_shadow), and any ADJUST slider (exposure/brightness/contrast/highlights/shadows/whites/blacks/saturation/vibrance/clarity/temperature/tint/hue/vignette/noise/blur/sharpness) }]. Photos that run across a spread (spanId) are mirrored to their twin.',
  schema({ ...projProp, ...pageProp, items: { type: 'array', items: { type: 'object' } } }, ['project', 'page', 'items']),
  async ({ project, page, items }) => edit(project, (proj) => {
    const p = photoPage(proj, page); let n = 0;
    for (const it of (items || [])) {
      if (!it || !it.imageId) continue;
      const im = (p.images || []).find((i) => i.id === it.imageId); if (!im) continue;
      if (it.detach) { im.free = true; im.slotId = 'free'; im.slotRect = undefined; im.clipPolygon = undefined; im.manual = true; }
      const pos = im.position;
      if (it.x !== undefined) { pos.x = it.x; im.manual = true; }
      if (it.y !== undefined) { pos.y = it.y; im.manual = true; }
      if (it.width !== undefined) { pos.width = it.width; im.manual = true; }
      if (it.height !== undefined) { pos.height = it.height; im.manual = true; }
      if (it.rotation !== undefined) pos.rotation = it.rotation;
      if (it.flipX !== undefined) pos.flipX = !!it.flipX;
      if (it.flipY !== undefined) pos.flipY = !!it.flipY;
      if (it.zIndex !== undefined) im.zIndex = it.zIndex;
      if (it.opacity !== undefined) im.opacity = clamp(it.opacity, 0, 1);
      if (it.border !== undefined) { const b = asConfigOrNull(it.border, 'border'); im.border = b === null ? null : normalizeBorder(b); }
      if (it.shadow !== undefined) { const sh = asConfigOrNull(it.shadow, 'shadow'); im.shadow = sh === null ? null : normalizeShadow(sh); }
      if (it.visible !== undefined) im.visible = !!it.visible;
      if (it.fit !== undefined) { im.fit = it.fit; im.manual = false; }
      if (it.focusX !== undefined || it.focusY !== undefined) { im.focus = { x: clamp(it.focusX ?? im.focus?.x ?? 0.5, 0, 1), y: clamp(it.focusY ?? im.focus?.y ?? 0.5, 0, 1) }; im.manual = false; }
      if (it.zoom !== undefined) { im.coverZoom = Math.max(0.1, it.zoom); im.manual = false; }
      if (it.caption !== undefined) im.caption = it.caption;
      if (it.mask !== undefined) {
        if (it.mask === null || it.mask === 'none' || it.mask === '') delete im.maskId;
        else if (MASK_IDS.includes(it.mask)) im.maskId = it.mask;
        else throw new Error(`Unknown mask "${it.mask}". Valid: ${MASK_IDS.join(', ')}.`);
      }
      im.effects = im.effects || defaultEffects();
      for (const k of ['filter', 'sharpness', ...ADJUST_KEYS]) if (it[k] !== undefined) im.effects[k] = it[k];
      // `frame: true` — give a free photo its own frame (= its current box) so the
      // app's Cover-zoom slider and double-click pan-inside-frame work on it.
      if (it.frame) frameImage(im);
      applyStudioFields(proj, im, it);
      n += 1;
    }
    for (const it of (items || [])) { const im = (p.images || []).find((i) => i.id === it?.imageId); if (im?.spanId) mirrorSpanMcp(proj, p, im); }
    return [txt(`Updated ${n} image(s) on page ${proj.pages.indexOf(p)}.`)];
  }));

/**
 * Turn a FREE photo into a FRAMED one: its current display box becomes its own
 * frame (slotRect), cover-fit with centred focus and zoom 1, so it looks the same
 * (free photos already have the photo's aspect) but the app's in-frame tools
 * (Cover zoom slider, double-click to pan/zoom inside the frame) become available.
 * The custom slot id never collides with layout slots, so re-layouts still work.
 */
function frameImage(im) {
  const pos = im.position || {};
  if (!(pos.width > 0 && pos.height > 0)) return false;
  im.slotRect = { x: Math.round(pos.x), y: Math.round(pos.y), width: Math.round(pos.width), height: Math.round(pos.height) };
  im.slotId = `frame-${String(im.id).slice(0, 8)}`;
  im.free = false; im.manual = false; im.clipPolygon = undefined;
  im.fit = 'cover';
  im.focus = im.focus || { x: 0.5, y: 0.5 };
  if (!(im.coverZoom > 0)) im.coverZoom = 1;
  pos.rotation = 0;
  return true;
}

// ---- Diagonal cells / fades / backgrounds / spreads (studio-album tools) ----
const FADE_SIDES = RF.FADE_SIDES;
/** Validate a page-px polygon: ≥3 finite {x,y} points (≤64). */
function validatePolygon(v, name = 'clipPolygon') {
  if (!Array.isArray(v) || v.length < 3 || v.length > 64) throw new Error(`${name} must be an array of 3–64 {x,y} points (page px).`);
  return v.map((q, i) => {
    const x = Number(q?.x); const y = Number(q?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${name}[${i}] must be {x, y} numbers (page px).`);
    return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
  });
}
function polyBBox(pts) {
  const xs = pts.map((q) => q.x); const ys = pts.map((q) => q.y);
  const x = Math.min(...xs); const y = Math.min(...ys);
  return { x, y, width: Math.max(1, Math.max(...xs) - x), height: Math.max(1, Math.max(...ys) - y) };
}
/** fade arg → normalized {side,size} | null (null clears); throws on bad input. */
function parseFade(v) {
  if (v === null || v === 'none' || v === '') return null;
  const o = typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return { side: v, size: 0.35 }; } })() : v;
  if (!o || typeof o !== 'object' || !FADE_SIDES.includes(o.side)) throw new Error(`fade must be {side: ${FADE_SIDES.join('|')}, size: 0..1} or null.`);
  const size = o.size === undefined ? 0.35 : Number(o.size);
  if (!Number.isFinite(size) || size < 0 || size > 1) throw new Error('fade.size must be 0..1 (fraction of the photo box that fades).');
  return size > 0 ? { side: o.side, size } : null;
}
/**
 * The studio-album fields shared by update_image / update_images:
 *   clipPolygon [{x,y}…] (page px) | null — diagonal/angled cut. The frame
 *     (slotRect) becomes the polygon's bounding box and the photo re-fits it
 *     (cover), so focus/zoom still work. Free photos are framed first.
 *   fade {side,size} | null · maskSkew 0.05..0.45 | null · locked bool.
 */
function applyStudioFields(proj, im, a) {
  if (a.clipPolygon !== undefined) {
    if (a.clipPolygon === null) { delete im.clipPolygon; }
    else {
      const pts = validatePolygon(typeof a.clipPolygon === 'string' ? JSON.parse(a.clipPolygon) : a.clipPolygon);
      if (!im.slotRect) frameImage(im);
      const bb = polyBBox(pts);
      im.clipPolygon = pts; im.slotRect = bb; im.manual = false; im.free = false;
      if (!im.fit || im.fit === 'fill') im.fit = 'cover';
      const rec = imgRecord(proj, im.filename);
      const box = coverBox(bb, rec?.width || bb.width, rec?.height || bb.height);
      im.position = { ...im.position, x: box.x, y: box.y, width: box.width, height: box.height, rotation: 0 };
      delete im.maskId; // the polygon wins over a shape mask anyway
    }
  }
  if (a.fade !== undefined) { im.effects = im.effects || defaultEffects(); const fd = parseFade(a.fade); if (fd) im.effects.fade = fd; else delete im.effects.fade; }
  if (a.maskSkew !== undefined) { if (a.maskSkew === null) delete im.maskSkew; else im.maskSkew = RF.clampMaskSkew(Number(a.maskSkew)); }
  if (a.locked !== undefined) { if (a.locked) im.locked = true; else delete im.locked; }
}
const STUDIO_PROPS = {
  clipPolygon: { type: ['array', 'null'], items: { type: 'object', properties: { x: S.num, y: S.num } }, description: 'Diagonal/angled cut: [{x,y}…] in PAGE px (≥3 points), or null to clear. The frame becomes the polygon bounding box and the photo re-fits it (cover); focusX/focusY/zoom still apply. Free photos are framed first.' },
  fade: { type: ['object', 'null'], properties: { side: { type: 'string', enum: RF.FADE_SIDES }, size: S.num }, description: 'Edge fade: {side: left|right|top|bottom|radial|all, size: 0..1 (fraction of the photo box that fades)} — the photo dissolves softly into the page. null removes it. Combines with masks / clipPolygon (applied on top of the clip).' },
  maskSkew: { type: ['number', 'null'], description: 'Slant for the skewable masks (slant_left/right, parallelogram_left/right, trapezoid, chevron): 0.05..0.45 of the photo width (default 0.2). null = default.' },
  locked: { ...S.bool, description: 'Lock the photo on the app canvas (not draggable; clicks pass through). Page backgrounds are locked by default.' },
};

/** Which page faces page i (see src/engine/spreads.ts): cover 0 alone, then (1,2), (3,4)…; covers never pair. */
function facingPageIndex(pages, i, videoPrinted = false) {
  // Same rule as the app (src/engine/spreads.ts): VIDEO pages (app add-on, not printed by
  // default) stand alone and the other pages pair over the printed sequence; when the album
  // prints them (meta.videoPagesInPrint === 'frame') they pair like any page.
  const SOLO = ['cover', 'back_cover'];
  const pg = pages[i]; if (!pg || SOLO.includes(pg.type) || (pg.type === 'video' && !videoPrinted)) return null;
  const seq = []; pages.forEach((p, k) => { if (p.type !== 'video' || videoPrinted) seq.push(k); });
  const j = seq.indexOf(i);
  const base = pages[seq[0]]?.type === 'cover' ? 1 : 0;
  const off = j - base; if (off < 0) return null;
  const partner = seq[off % 2 === 0 ? j + 1 : j - 1];
  const other = partner === undefined ? undefined : pages[partner];
  if (!other || SOLO.includes(other.type)) return null;
  return partner;
}
/**
 * Photo across a spread: copy `src`'s geometry + look onto its twin (same
 * spanId) on the FACING page, shifted by one page width (port of the app's
 * projectStore.mirrorSpan). Returns { id, page } of the twin, or null.
 */
function mirrorSpanMcp(proj, srcPage, src) {
  const pages = proj.pages || []; const si = pages.indexOf(srcPage);
  const pi = facingPageIndex(pages, si, proj.meta?.videoPagesInPrint === 'frame'); if (pi === null) return null;
  const twin = (pages[pi].images || []).find((im) => im.spanId === src.spanId && im.id !== src.id);
  if (!twin) return null;
  const dx = Math.sign(si - pi) * proj.meta.albumWidth; // a video page between them doesn't widen the spread
  const c = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  twin.position = { ...c(src.position), x: src.position.x + dx };
  twin.slotRect = src.slotRect ? { ...src.slotRect, x: src.slotRect.x + dx } : undefined;
  twin.clipPolygon = src.clipPolygon ? src.clipPolygon.map((q) => ({ x: q.x + dx, y: q.y })) : undefined;
  for (const k of ['free', 'manual', 'fit', 'coverZoom', 'opacity', 'visible', 'locked', 'maskId', 'maskSkew', 'eraseMask', 'filterMask']) twin[k] = src[k];
  for (const k of ['focus', 'effects', 'border', 'shadow']) twin[k] = c(src[k]);
  return { id: twin.id, page: pages[pi] };
}
/** A line's position box from endpoints (port of shapeDecorations.lineBoxFromPoints). */
function lineBox(x1, y1, x2, y2, sw) {
  const dx = x2 - x1; const dy = y2 - y1; const len = Math.max(1, Math.hypot(dx, dy)); const a = Math.atan2(dy, dx);
  return { x: x1 + (sw / 2) * Math.sin(a), y: y1 - (sw / 2) * Math.cos(a), width: len, height: sw, rotation: (a * 180) / Math.PI };
}
function lineEnds(pos) {
  const a = (pos.rotation * Math.PI) / 180; const h = pos.height;
  const x1 = pos.x - (h / 2) * Math.sin(a); const y1 = pos.y + (h / 2) * Math.cos(a);
  return { x1, y1, x2: x1 + pos.width * Math.cos(a), y2: y1 + pos.width * Math.sin(a) };
}
/** A framed (cover-fit) photo whose frame is `frame` (page px), on top of the page. */
function framedPhoto(proj, p, filename, frame, extra = {}) {
  if (!imgRecord(proj, filename)) throw new Error(`"${filename}" is not in this album's images. Use list_images.`);
  const im = newPageImage(proj, filename, null, proj.meta);
  const rec = imgRecord(proj, filename);
  const box = coverBox(frame, rec?.width || frame.width, rec?.height || frame.height);
  Object.assign(im, {
    slotId: `frame-${String(im.id).slice(0, 8)}`, slotRect: { ...frame }, free: false, manual: false, fit: 'cover', focus: { x: 0.5, y: 0.5 }, coverZoom: 1,
    position: { x: box.x, y: box.y, width: box.width, height: box.height, rotation: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false },
    zIndex: Math.max(0, ...(p.images || []).map((i) => i.zIndex || 0)) + 1,
  }, extra);
  p.images = p.images || [];
  p.images.push(im);
  return im;
}

tool('frame_free_images', 'Give FREE photos their own frame so they can be zoomed/panned INSIDE the frame in the app (Cover zoom slider + double-click a photo). Each photo\'s current box becomes its frame — it looks identical. Use after building custom pages with place_images. Pass page, or allPages:true; optional imageIds limits it.',
  schema({ ...projProp, page: { ...S.integer, description: 'Page index (omit when allPages=true).' }, allPages: S.bool, imageIds: { type: 'array', items: S.str } }, ['project']),
  async ({ project, page, allPages, imageIds }) => edit(project, (proj) => {
    const pages = allPages ? proj.pages.filter((pg) => pg.type !== 'video') : [photoPage(proj, page)];
    const only = imageIds && imageIds.length ? new Set(imageIds) : null;
    let n = 0;
    for (const p of pages) for (const im of (p.images || [])) {
      if (im.visible === false || !im.free) continue;
      if (only && !only.has(im.id)) continue;
      if (frameImage(im)) n += 1;
    }
    return [txt(`Framed ${n} free photo(s)${allPages ? ' across the album' : ` on page ${proj.pages.indexOf(pages[0])}`} — they now support Cover zoom and pan-inside-frame in the app.`)];
  }));

tool('update_page', 'Update page properties. Set backgroundColor (hex), a backgroundGradient {from,to,angle} (or null to clear; ANGLE CONVENTION, same in the app and render_page: 0 = left→right, 90 = top→bottom, 180 = right→left, 270 = bottom→top, default 135 = top-left→bottom-right; `from` is at the start of that direction), a backgroundPattern (pattern id, or null), type, locked, notes, durationSec (how long this page stays on screen in the slideshow/video; null → album default). If layoutId is given, the page\'s photos are re-slotted into that layout (cover-fit, no stretch).',
  schema({ ...projProp, ...pageProp, backgroundColor: S.str, backgroundGradient: { type: ['object', 'null'], description: '{from, to, angle}. angle degrees: 0 = left→right, 90 = top→bottom (default 135 = top-left→bottom-right). null clears.' }, backgroundPattern: { type: ['string', 'null'] }, layoutId: S.str, type: S.str, locked: S.bool, notes: S.str, durationSec: { type: ['number', 'null'], description: 'Slideshow seconds for THIS page (1–60), or null for the album default.' } }, ['project', 'page']),
  async ({ project, page, backgroundColor, backgroundGradient, backgroundPattern, layoutId, type, locked, notes, durationSec }) => edit(project, (proj) => {
    refuseVideoType(type);
    const p = photoPage(proj, page);
    if (durationSec !== undefined) p.durationSec = durationSec === null ? undefined : clamp(durationSec, 1, 60);
    if (backgroundColor !== undefined) p.backgroundColor = backgroundColor;
    // The page's own background (the app's Page tab → All pages leaves it alone unless "Override").
    if (backgroundColor !== undefined || backgroundGradient !== undefined || backgroundPattern !== undefined) p.ownBackground = true;
    if (backgroundGradient !== undefined) {
      const g = asConfigOrNull(backgroundGradient, 'backgroundGradient');
      p.backgroundGradient = g ? { from: g.from || '#ffffff', to: g.to || '#dddddd', angle: g.angle ?? 135 } : undefined;
    }
    if (backgroundPattern !== undefined) {
      if (backgroundPattern && !PATTERNS.find((x) => x.id === backgroundPattern)) throw new Error(`Unknown backgroundPattern "${backgroundPattern}". See list_catalog patterns.`);
      p.backgroundPattern = backgroundPattern || undefined;
    }
    if (type !== undefined) p.type = type;
    if (locked !== undefined) p.locked = !!locked;
    if (notes !== undefined) p.notes = notes;
    if (layoutId !== undefined) {
      const layout = layoutById(layoutId); if (!layout) throw new Error(`Unknown layoutId "${layoutId}".`);
      p.layoutId = layoutId;
      const placed = (p.images || []).filter((im) => im.visible !== false);
      layout.slots.forEach((slot, idx) => {
        const im = placed[idx]; if (!im) return;
        const rec = imgRecord(proj, im.filename); const frame = slotRectFromSlot(slot, proj.meta);
        const box = coverBox(frame, rec?.width || frame.width, rec?.height || frame.height);
        im.slotId = slot.id; im.slotRect = frame; im.free = false; im.manual = false; im.fit = 'auto';
        im.position = { x: box.x, y: box.y, width: box.width, height: box.height, rotation: slot.rotation || 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false };
        im.clipPolygon = undefined;
      });
      // Extra photos beyond the slot count are parked deterministically (hidden,
      // detached from any slot) so they never overlap the new layout.
      placed.slice(layout.slots.length).forEach((im) => {
        im.visible = false; im.slotId = 'unplaced'; im.slotRect = undefined; im.clipPolygon = undefined; im.free = false;
      });
    }
    const parked = (p.images || []).filter((im) => im.visible === false).length;
    return [txt(`Updated page ${proj.pages.indexOf(p)}.${parked ? ` ${parked} photo(s) parked (not placed) — re-place or remove them.` : ''}`)];
  }));

// ---- Images -------------------------------------------------------------
/** Create a free-floating overlay photo on a page (the app's "Add photo"). Returns the new PageImage. */
function addFreeImage(proj, p, a) {
  if (!imgRecord(proj, a.filename)) throw new Error(`"${a.filename}" is not in this album's images. Use list_images.`);
  const fresh = newPageImage(proj, a.filename, null, proj.meta);
  const rec = imgRecord(proj, a.filename);
  const ar = rec?.width && rec?.height ? rec.width / rec.height : fresh.position.width / fresh.position.height;
  const w = a.width !== undefined && Number(a.width) > 0 ? Number(a.width) : fresh.position.width;
  const h = w / ar;
  const pos = fresh.position;
  pos.width = w; pos.height = h;
  pos.x = a.x !== undefined ? Number(a.x) : proj.meta.albumWidth / 2 - w / 2;
  pos.y = a.y !== undefined ? Number(a.y) : proj.meta.albumHeight / 2 - h / 2;
  if (a.rotation !== undefined) pos.rotation = Number(a.rotation) || 0;
  fresh.manual = true; fresh.shadow = null;
  if (a.mask !== undefined && a.mask !== null && a.mask !== 'none' && a.mask !== '') {
    if (!MASK_IDS.includes(a.mask)) throw new Error(`Unknown mask "${a.mask}". Valid: ${MASK_IDS.join(', ')}.`);
    fresh.maskId = a.mask;
  }
  if (a.border !== undefined) { const b = asConfigOrNull(a.border, 'border'); fresh.border = b === null ? null : normalizeBorder(b); }
  if (a.shadow !== undefined) { const sh = asConfigOrNull(a.shadow, 'shadow'); fresh.shadow = sh === null ? null : normalizeShadow(sh); }
  if (a.filter !== undefined) fresh.effects.filter = a.filter;
  if (a.opacity !== undefined) fresh.opacity = clamp(a.opacity, 0, 1);
  fresh.zIndex = Math.max(0, ...(p.images || []).map((i) => i.zIndex || 0)) + 1;
  p.images = p.images || [];
  p.images.push(fresh);
  return fresh;
}
const FREE_ITEM_PROPS = { mask: { type: ['string', 'null'], description: `Shape mask: ${MASK_IDS.join(' | ')}` }, border: { type: ['object', 'null'], description: 'Border config (as set_image_border) or null.' }, shadow: { type: ['object', 'null'], description: 'Shadow config (as set_image_shadow) or null.' }, filter: S.str };

tool('place_image', 'Place a source photo onto a page. If slotId is given the photo fills that layout slot (cover-fit, never stretched); otherwise it auto-fills the next empty slot, or is placed free-floating if the layout is full. If a PARKED (not-placed) copy of the same photo already exists on the page it is reused instead of creating a duplicate. Pass free:true for the app\'s "Add photo" overlay: the photo is ALWAYS added as a new free-floating object (even when the layout has empty slots), on top of every other photo, with no shadow — optionally at x,y (album px, top-left), width (album px; height follows the photo\'s true aspect ratio), rotation (degrees) and mask/border/shadow/filter (free only). Erase parts of an overlay with erase_image_region. For MANY free photos use place_images.',
  schema({ ...projProp, ...pageProp, filename: S.str, slotId: S.str, free: { ...S.bool, description: 'Add as a free-floating overlay on top (the "Add photo" feature).' }, x: { ...S.num, description: 'free only: left edge, album px' }, y: { ...S.num, description: 'free only: top edge, album px' }, width: { ...S.num, description: 'free only: width in album px (height follows the photo aspect)' }, rotation: { ...S.num, description: 'free only: rotation in degrees' }, ...FREE_ITEM_PROPS }, ['project', 'page', 'filename']),
  async ({ project, page, filename, slotId, free, x, y, width, rotation, mask, border, shadow, filter }) => edit(project, (proj) => {
    const p = photoPage(proj, page);
    if (!imgRecord(proj, filename)) throw new Error(`"${filename}" is not in this album's images. Use list_images.`);
    if (free) {
      const fresh = addFreeImage(proj, p, { filename, x, y, width, rotation, mask, border, shadow, filter });
      const pos = fresh.position;
      return [txt(`Added ${filename} as a free overlay on page ${proj.pages.indexOf(p)} (image id ${fresh.id}, ${Math.round(pos.width)}×${Math.round(pos.height)} px at ${Math.round(pos.x)},${Math.round(pos.y)}, zIndex ${fresh.zIndex}). Use update_image to move/resize/rotate it and erase_image_region to erase parts of it.`)];
    }
    const layout = layoutById(p.layoutId);
    let slot = null;
    if (slotId && layout) { slot = layout.slots.find((s) => s.id === slotId); if (!slot) throw new Error(`Slot "${slotId}" not in layout ${p.layoutId}. Slots: ${layout.slots.map((s) => s.id).join(', ')}`); }
    else if (layout) { const usedSlots = new Set((p.images || []).filter((im) => im.visible !== false).map((im) => im.slotId)); slot = layout.slots.find((s) => !usedSlots.has(s.id)); }
    const fresh = newPageImage(proj, filename, slot, proj.meta);
    // Reuse a parked (hidden) copy of the same filename → no duplicate.
    const parked = (p.images || []).find((x2) => x2.filename === filename && x2.visible === false);
    if (parked) {
      Object.assign(parked, { slotId: fresh.slotId, slotRect: fresh.slotRect, clipPolygon: undefined, free: fresh.free, fit: fresh.fit, manual: false, position: fresh.position, visible: true });
      return [txt(`Re-placed parked ${filename} on page ${proj.pages.indexOf(p)}${slot ? ` in slot ${slot.id}` : ' (free)'} (image id ${parked.id}).`)];
    }
    fresh.zIndex = (p.images || []).length + 1;
    p.images.push(fresh);
    return [txt(`Placed ${filename} on page ${proj.pages.indexOf(p)}${slot ? ` in slot ${slot.id}` : ' (free)'} (image id ${fresh.id}).`)];
  }));

tool('place_images', 'BATCH free placement: add MANY free-floating overlay photos to a page in ONE call (each exactly like place_image free:true — on top, no shadow unless given). `items`: [{ filename, x, y (album px, top-left), width (album px; height follows the photo aspect), rotation?, mask?, border?, shadow?, filter?, opacity?, fade?, background? }]. background:true makes that item a FULL-BLEED PAGE BACKGROUND: a page-size framed cover-fit photo at the LOWEST z-index, locked by default (pass locked:false to keep it movable) — then style it with update_image (blur, brightness, fade, tint…). Other items stack in order (later = on top). Items are stacked in order (later = on top). Returns the created image ids in item order. Use with clear_page + a layout with no slots (or update_images detach) to build fully custom collages in 2-3 calls.',
  schema({ ...projProp, ...pageProp, items: { type: 'array', items: { type: 'object', properties: { filename: S.str, x: S.num, y: S.num, width: S.num, rotation: S.num, opacity: S.num, framed: { ...S.bool, description: 'Give the photo its own frame (its box) so it can be zoomed/panned inside the frame in the app. Recommended for album photos.' }, background: { ...S.bool, description: 'Full-bleed page background (page-size frame, lowest z, locked). x/y/width are ignored.' }, locked: S.bool, fade: STUDIO_PROPS.fade, ...FREE_ITEM_PROPS }, required: ['filename'] } } }, ['project', 'page', 'items']),
  async ({ project, page, items }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const created = [];
    for (const it of (items || [])) {
      if (!it || !it.filename) continue;
      if (it.background) {
        const W = proj.meta.albumWidth; const H = proj.meta.albumHeight;
        const minZ = Math.min(0, ...(p.images || []).map((i) => i.zIndex || 0));
        const bgImg = framedPhoto(proj, p, it.filename, { x: 0, y: 0, width: W, height: H }, { slotId: 'background', background: true, locked: it.locked !== false, shadow: null, border: null });
        bgImg.zIndex = minZ - 1;
        if (it.filter !== undefined) bgImg.effects.filter = it.filter;
        if (it.opacity !== undefined) bgImg.opacity = clamp(it.opacity, 0, 1);
        for (const k of ADJUST_KEYS) if (it[k] !== undefined) bgImg.effects[k] = it[k];
        if (it.fade !== undefined) { const fd = parseFade(it.fade); if (fd) bgImg.effects.fade = fd; }
        created.push({ filename: it.filename, imageId: bgImg.id, background: true });
        continue;
      }
      const fresh = addFreeImage(proj, p, it);
      if (it.framed) frameImage(fresh); // own frame → zoom/pan inside it in the app
      if (it.fade !== undefined) { const fd = parseFade(it.fade); if (fd) fresh.effects.fade = fd; }
      created.push({ filename: it.filename, imageId: fresh.id });
    }
    return [txt(`Placed ${created.length} photo(s) on page ${proj.pages.indexOf(p)}.\nimages (item order): ${JSON.stringify(created)}`)];
  }));

/**
 * Split `box` into N slanted strips that share their slanted edges, with an even
 * gap (`gutter`, measured perpendicular to the cut) between neighbours. Outer
 * edges stay straight (the box edges). Returns one polygon per strip (page px).
 *   columns: cuts run top→bottom, tilted `angle`° from vertical (+ = top leans right, "/").
 *   rows:    cuts run left→right, tilted `angle`° from horizontal (+ = rises to the right).
 */
function diagonalStrips(box, n, angleDeg, gutter, direction) {
  const a = (clamp(Number(angleDeg) || 0, -60, 60) * Math.PI) / 180;
  const g = Math.max(0, Number(gutter) || 0) / 2 / Math.cos(a); // half-gap along the strip axis
  const polys = [];
  if (direction === 'rows') {
    const { x, y, width: w, height: h } = box; const t = (w / 2) * Math.tan(a);
    // Cut i (1..n-1) at centre height cy: left end y = cy + t, right end y = cy − t.
    const cut = (i, off) => { const cy = y + (h * i) / n + off; return { l: cy + t, r: cy - t }; };
    for (let i = 0; i < n; i += 1) {
      const top = i === 0 ? { l: y, r: y } : cut(i, g);
      const bot = i === n - 1 ? { l: y + h, r: y + h } : cut(i + 1, -g);
      polys.push([{ x, y: top.l }, { x: x + w, y: top.r }, { x: x + w, y: bot.r }, { x, y: bot.l }]
        .map((q) => ({ x: q.x, y: clamp(q.y, y, y + h) })));
    }
  } else {
    const { x, y, width: w, height: h } = box; const t = (h / 2) * Math.tan(a);
    // Cut i at centre x cx: top end x = cx + t, bottom end x = cx − t.
    const cut = (i, off) => { const cx = x + (w * i) / n + off; return { t: cx + t, b: cx - t }; };
    for (let i = 0; i < n; i += 1) {
      const L = i === 0 ? { t: x, b: x } : cut(i, g);
      const R = i === n - 1 ? { t: x + w, b: x + w } : cut(i + 1, -g);
      polys.push([{ x: L.t, y }, { x: R.t, y }, { x: R.b, y: y + h }, { x: L.b, y: y + h }]
        .map((q) => ({ x: clamp(q.x, x, x + w), y: q.y })));
    }
  }
  return polys.map((pts) => pts.map((q) => ({ x: Math.round(q.x * 100) / 100, y: Math.round(q.y * 100) / 100 })));
}

tool('layout_diagonal', 'STUDIO "CROSS LINES": split a box (default: the whole page) into N SLANTED photo strips that share their slanted edges, with an even gap between strips — the page background shows through as the diagonal cross line (set the page backgroundColor white/grey, or pass gutterColor to draw a coloured bar). Each strip is a FRAMED cover-fit photo with clipPolygon; its frame (slotRect) is the polygon bounding box, so focusX/focusY/zoom (update_images) and the app\'s pan-inside-frame work. Photos are added ON TOP of what is on the page (clear_page first for a fresh page). Returns the image ids + polygons in order. angle: tilt of the cuts in degrees (±, e.g. 12; columns: + leans "/", rows: + rises to the right). gutter: gap width in px (perpendicular to the cut, e.g. 24). direction: columns (default) | rows. Optional border/shadow/filter apply to every strip (borders trace the cut).',
  schema({ ...projProp, ...pageProp, filenames: { type: 'array', items: S.str, description: 'One photo per strip, in order (left→right / top→bottom).' }, box: { type: 'object', properties: { x: S.num, y: S.num, width: S.num, height: S.num }, description: 'Area to split, page px (default the whole page).' }, angle: { ...S.num, description: 'Cut tilt in degrees, −60..60 (default 12).' }, gutter: { ...S.num, description: 'Gap between strips in px, measured perpendicular to the cut (default 24).' }, direction: { type: 'string', enum: ['columns', 'rows'] }, framed: { ...S.bool, description: 'Must be true (diagonal cells are always framed).' }, gutterColor: { ...S.str, description: 'Optional hex colour: draws a solid bar (a `behind` band shape) along each cut instead of showing the page background.' }, border: { type: ['object', 'null'] }, shadow: { type: ['object', 'null'] }, filter: S.str }, ['project', 'page', 'filenames']),
  async (a) => edit(a.project, (proj) => {
    const p = photoPage(proj, a.page); const m = proj.meta;
    const files = (a.filenames || []).filter(Boolean);
    if (!files.length) throw new Error('filenames: give one photo per strip.');
    if (files.length > 12) throw new Error('At most 12 strips.');
    if (a.framed === false) throw new Error('Diagonal cells are always framed (framed must be true).');
    for (const fn of files) if (!imgRecord(proj, fn)) throw new Error(`"${fn}" is not in this album's images. Use list_images.`);
    const box = a.box ? { x: Number(a.box.x) || 0, y: Number(a.box.y) || 0, width: Number(a.box.width) || m.albumWidth, height: Number(a.box.height) || m.albumHeight } : { x: 0, y: 0, width: m.albumWidth, height: m.albumHeight };
    const direction = a.direction === 'rows' ? 'rows' : 'columns';
    const angle = a.angle ?? 12; const gutter = a.gutter ?? 24;
    const polys = diagonalStrips(box, files.length, angle, gutter, direction);
    const border = a.border !== undefined ? asConfigOrNull(a.border, 'border') : undefined;
    const shadow = a.shadow !== undefined ? asConfigOrNull(a.shadow, 'shadow') : undefined;
    const out = [];
    files.forEach((fn, i) => {
      const bb = polyBBox(polys[i]);
      const im = framedPhoto(proj, p, fn, bb, { clipPolygon: polys[i] });
      im.slotId = `diag-${i + 1}-${String(im.id).slice(0, 8)}`;
      if (border !== undefined) im.border = border === null ? null : normalizeBorder(border);
      if (shadow !== undefined) im.shadow = shadow === null ? null : normalizeShadow(shadow);
      if (a.filter !== undefined) im.effects.filter = a.filter;
      out.push({ filename: fn, imageId: im.id, frame: bb, clipPolygon: polys[i] });
    });
    const bars = [];
    if (a.gutterColor && files.length > 1) {
      if (!RF_HEX.test(String(a.gutterColor))) throw new Error('gutterColor must be a hex colour like "#ffffff".');
      const rad = (clamp(Number(angle) || 0, -60, 60) * Math.PI) / 180;
      for (let i = 1; i < files.length; i += 1) {
        let x1; let y1; let x2; let y2;
        if (direction === 'rows') { const t = (box.width / 2) * Math.tan(rad); const cy = box.y + (box.height * i) / files.length; x1 = box.x; y1 = cy + t; x2 = box.x + box.width; y2 = cy - t; }
        else { const t = (box.height / 2) * Math.tan(rad); const cx = box.x + (box.width * i) / files.length; x1 = cx + t; y1 = box.y; x2 = cx - t; y2 = box.y + box.height; }
        const id = randomUUID();
        p.decorations = p.decorations || [];
        p.decorations.push({ id, type: 'shape', params: { kind: 'band', color: String(a.gutterColor), behind: true }, position: lineBox(x1, y1, x2, y2, Math.max(2, gutter + 4)), opacity: 1, blendMode: 'normal', zIndex: 400, visible: true, locked: false });
        bars.push(id);
      }
    }
    return [txt(`Diagonal ${direction}: ${files.length} strip(s) on page ${proj.pages.indexOf(p)} (angle ${angle}°, gutter ${gutter}px${bars.length ? `, ${bars.length} ${a.gutterColor} bar shape(s)` : ''}).\nimages: ${JSON.stringify(out.map((o) => ({ filename: o.filename, imageId: o.imageId, frame: o.frame })))}${bars.length ? `\nbar decoration ids: ${JSON.stringify(bars)}` : ''}`)];
  }));

tool('place_across_spread', 'Place ONE photo so it runs ACROSS the gutter of a facing spread: the photo is put on leftPage and a twin on the facing right page (leftPage+1) offset by −albumWidth, so the picture reads as one continuous image; the halves share a `spanId` and the app mirrors moves/zoom/effects between them (update_image does too). x, y, width, height are in SPREAD coordinates (page px measured from the left page\'s left edge; the spread is 2×albumWidth wide) and the box must cross the gutter (x < albumWidth < x+width). height defaults to the photo\'s aspect. framed (default true) = cover-fit inside that box (focus/zoom work); framed:false keeps the photo\'s aspect as a free photo. PAIRING RULE: the cover (index 0) stands alone, then pages pair (1,2), (3,4)…; covers/back covers never pair — anything else is refused.',
  schema({ ...projProp, leftPage: { ...S.integer, description: 'Index of the LEFT page of the spread (odd when page 0 is the cover).' }, filename: S.str, x: { ...S.num, description: 'Left edge in spread px (0 = left page edge).' }, y: S.num, width: { ...S.num, description: 'Width in px (must reach past albumWidth).' }, height: S.num, framed: S.bool }, ['project', 'leftPage', 'filename', 'x', 'y', 'width']),
  async (a) => edit(a.project, (proj) => {
    const pages = proj.pages || []; const L = toInt(a.leftPage);
    if (L === undefined || !pages[L]) throw new Error(`No page at index ${a.leftPage}.`);
    photoPage(proj, L); if (pages[L + 1]?.type === 'video') photoPage(proj, L + 1);
    const partner = facingPageIndex(pages, L, proj.meta?.videoPagesInPrint === 'frame');
    if (partner !== L + 1) {
      const base = pages[0]?.type === 'cover' ? 1 : 0;
      const why = ['cover', 'back_cover'].includes(pages[L].type) ? `page ${L} is the ${pages[L].type.replace('_', ' ')}, which stands alone`
        : partner === L - 1 ? `page ${L} is the RIGHT page of the spread (${L - 1}, ${L}) — use leftPage ${L - 1}`
          : !pages[L + 1] ? `page ${L} has no facing page` : `pages ${L} and ${L + 1} do not face each other (page ${L + 1} is the ${pages[L + 1].type.replace('_', ' ')})`;
      throw new Error(`Not a facing spread: ${why}. Facing pairs here are (${base}, ${base + 1}), (${base + 2}, ${base + 3}), … — the cover (index 0) and the back cover stand alone.`);
    }
    if (!imgRecord(proj, a.filename)) throw new Error(`"${a.filename}" is not in this album's images. Use list_images.`);
    const W = proj.meta.albumWidth; const rec = imgRecord(proj, a.filename);
    const ar = rec?.width && rec?.height ? rec.width / rec.height : 1.5;
    const x = Number(a.x); const y = Number(a.y); const w = Number(a.width);
    if (!(w > 0)) throw new Error('width must be > 0.');
    const framed = a.framed !== false;
    const h = framed && Number(a.height) > 0 ? Number(a.height) : w / ar;
    if (!(x < W && x + w > W)) throw new Error(`The box must cross the gutter: x (${x}) < albumWidth (${W}) < x+width (${x + w}).`);
    const spanId = randomUUID();
    const box = { x, y, width: w, height: h };
    const mk = (p, dx) => {
      const fr = { ...box, x: box.x + dx };
      if (framed) return framedPhoto(proj, p, a.filename, fr, { spanId });
      const im = addFreeImage(proj, p, { filename: a.filename, x: fr.x, y: fr.y, width: fr.width });
      im.spanId = spanId; return im;
    };
    const left = mk(pages[L], 0); const right = mk(pages[L + 1], -W);
    return [txt(`Placed ${a.filename} across spread (${L}, ${L + 1}) — ${Math.round(w)}×${Math.round(h)} px at spread x ${Math.round(x)}, y ${Math.round(y)} (${Math.round(W - x)} px on the left page, ${Math.round(x + w - W)} px on the right). spanId ${spanId}.\nleft image ${left.id} (page ${L}), right image ${right.id} (page ${L + 1}). Edit either half with update_image — the other follows.`)];
  }));

tool('update_image', 'Update an image\'s geometry/effects. Any field is optional. STUDIO: clipPolygon ([{x,y}…] page px, or null) cuts a framed photo diagonally (frame = polygon bounding box, cover-fit, focus/zoom still work); fade {side:left|right|top|bottom|radial|all, size:0..1} (or null) dissolves the photo into the page; maskSkew 0.05..0.45 sets the slant of slant_*/parallelogram_*/trapezoid/chevron masks; locked. A photo that runs across a spread (spanId) is mirrored to its twin. FACE-SAFE CROP (preferred for slot photos): set focusX/focusY (0..1 of the photo — e.g. 0.5,0.33 to keep an upper face) and/or zoom (1=fill, >1 zooms in); these re-centre the cover-crop without distorting and keep auto-fit. Geometry (manual): x,y,width,height (album px), rotation(°), opacity(0–1), zIndex, visible, flipX, flipY, fit(cover|contain|auto|fill). Effects: filter (see catalog) + filterStrength(0..1), and the ADJUST sliders — exposure/brightness/contrast/highlights/shadows/saturation/temperature/tint (−1..1), hue(−180..180°), vignette/noise=grain (0..1), blur(px 0-20), sharpen via sharpness (1=neutral..2). Also caption.',
  schema({ ...projProp, ...pageProp, imageId: S.str, detach: { ...S.bool, description: 'Free the photo from its slot so x/y/width/height/rotation apply (for custom cover heroes etc.)' }, focusX: { ...S.num, description: '0..1 horizontal focal point' }, focusY: { ...S.num, description: '0..1 vertical focal point' }, zoom: { ...S.num, description: 'cover zoom, 1=fill, >1 zooms in' }, x: S.num, y: S.num, width: S.num, height: S.num, rotation: S.num, opacity: S.num, zIndex: S.num, visible: S.bool, flipX: S.bool, flipY: S.bool, fit: S.str, ...STUDIO_PROPS, filter: S.str, filterStrength: { ...S.num, description: 'Named-filter strength 0..1 (default 1)' }, brightness: S.num, contrast: S.num, saturation: S.num, vignette: S.num, blur: S.num, exposure: { ...S.num, description: '−1..1 multiplicative exposure' }, temperature: { ...S.num, description: '−1 cool .. 1 warm' }, tint: { ...S.num, description: '−1 green .. 1 magenta' }, hue: { ...S.num, description: 'Hue rotation in degrees −180..180' }, highlights: { ...S.num, description: '−1..1 top-end lift/crush' }, shadows: { ...S.num, description: '−1..1 low-end lift/crush' }, whites: { ...S.num, description: '−1..1 white point (+ brighter whites toward clipping, − pulls them down)' }, blacks: { ...S.num, description: '−1..1 black point (− deeper blacks, + lifts them)' }, vibrance: { ...S.num, description: '−1..1 smart saturation: boosts dull colours, protects skin tones (people never turn orange)' }, clarity: { ...S.num, description: '−1..1 mid-tone local contrast (crisp lace/fabric; − softens). Keep ≤0.4 to avoid halos' }, noise: { ...S.num, description: 'Film grain 0..1' }, sharpness: { ...S.num, description: 'Sharpen: 1 = neutral (default), up to 2 = strong' }, caption: S.str }, ['project', 'page', 'imageId']),
  async (a) => edit(a.project, (proj) => {
    const p = photoPage(proj, a.page); const im = getImage(p, a.imageId);
    // Detach from the slot so manual geometry (x/y/width/height/rotation) is honoured.
    if (a.detach) { im.free = true; im.slotId = 'free'; im.slotRect = undefined; im.clipPolygon = undefined; im.manual = true; }
    const pos = im.position;
    if (a.x !== undefined) { pos.x = a.x; im.manual = true; }
    if (a.y !== undefined) { pos.y = a.y; im.manual = true; }
    if (a.width !== undefined) { pos.width = a.width; im.manual = true; }
    if (a.height !== undefined) { pos.height = a.height; im.manual = true; }
    if (a.rotation !== undefined) pos.rotation = a.rotation;
    if (a.flipX !== undefined) pos.flipX = !!a.flipX;
    if (a.flipY !== undefined) pos.flipY = !!a.flipY;
    if (a.opacity !== undefined) im.opacity = clamp(a.opacity, 0, 1);
    if (a.zIndex !== undefined) im.zIndex = a.zIndex;
    if (a.visible !== undefined) im.visible = !!a.visible;
    if (a.fit !== undefined) { im.fit = a.fit; im.manual = false; }
    // Focal point + cover zoom apply to AUTO cover-fit (face-safe crop).
    if (a.focusX !== undefined || a.focusY !== undefined) {
      im.focus = { x: clamp(a.focusX ?? im.focus?.x ?? 0.5, 0, 1), y: clamp(a.focusY ?? im.focus?.y ?? 0.5, 0, 1) };
      im.manual = false;
    }
    if (a.zoom !== undefined) { im.coverZoom = Math.max(0.1, a.zoom); im.manual = false; }
    if (a.caption !== undefined) im.caption = a.caption;
    im.effects = im.effects || defaultEffects();
    for (const k of ['filter', 'sharpness', ...ADJUST_KEYS]) if (a[k] !== undefined) im.effects[k] = a[k];
    applyStudioFields(proj, im, a);
    const twin = im.spanId ? mirrorSpanMcp(proj, p, im) : null;
    return [txt(`Updated image ${a.imageId} on page ${proj.pages.indexOf(p)}.${twin ? ` Mirrored to its spread twin ${twin.id} on page ${proj.pages.indexOf(twin.page)}.` : ''}`)];
  }));

tool('set_image_mask', 'Clip a photo to a SHAPE MASK (PicsArt-style shape crop) fitted to the photo\'s visible bounds: circle, ellipse, squircle, heart, star, hexagon, diamond, arch, blob, scallop. Pass mask=null to return to the normal rectangle. Borders and decorative frames trace the mask outline.',
  schema({ ...projProp, ...pageProp, imageId: S.str, mask: { type: ['string', 'null'], description: `One of ${MASK_IDS.join(' | ')}, or null to clear.` } }, ['project', 'page', 'imageId', 'mask']),
  async ({ project, page, imageId, mask }) => edit(project, (proj) => {
    const im = getImage(photoPage(proj, page), imageId);
    if (mask === null || mask === 'null' || mask === 'none' || mask === '') { delete im.maskId; return [txt('Mask removed.')]; }
    if (!MASK_IDS.includes(mask)) throw new Error(`Unknown mask "${mask}". Valid: ${MASK_IDS.join(', ')}.`);
    im.maskId = mask;
    return [txt(`Clipped image ${imageId} to a ${mask} mask.`)];
  }));

tool('set_image_border', 'Set or clear an image border. Pass border=null to remove. Line border: {style:"solid|dashed|dotted|double", width, color, radius, gradient:{from,to,angle}}. Decorative frame: {style:"pattern", frameId:"scallop_fan|…(see catalog borderFrames)", width, color}.',
  schema({ ...projProp, ...pageProp, imageId: S.str, border: { type: ['object', 'null'], description: 'Border config or null.' } }, ['project', 'page', 'imageId', 'border']),
  async ({ project, page, imageId, border }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const im = getImage(p, imageId);
    const b = asConfigOrNull(border, 'border'); // coerces string, validates type
    if (b === null) { im.border = null; return [txt('Border removed.')]; }
    im.border = normalizeBorder(b); // validates style + frameId, fills defaults
    return [txt(`Set ${im.border.style} border on image ${imageId}.`)];
  }));

tool('set_image_shadow', 'Set or clear an image drop shadow. Pass shadow=null to remove, or {offsetX,offsetY,blur,color,opacity}.',
  schema({ ...projProp, ...pageProp, imageId: S.str, shadow: { type: ['object', 'null'] } }, ['project', 'page', 'imageId', 'shadow']),
  async ({ project, page, imageId, shadow }) => edit(project, (proj) => {
    const im = getImage(photoPage(proj, page), imageId);
    const s = asConfigOrNull(shadow, 'shadow');
    im.shadow = s === null ? null : normalizeShadow(s);
    return [txt(im.shadow ? 'Shadow set.' : 'Shadow removed.')];
  }));

tool('set_page_image_style', 'BATCH-style photos in ONE call (use this instead of many set_image_border/shadow calls). Applies to every visible image on a page — or the whole album with allPages:true — or a subset via imageIds. Quickest: pass a `preset` (matte_white | thin_gold | soft_shadow | polaroid | scallop_frame | none). You can also pass explicit border/shadow (object or null)/fit/filter, which override the preset.',
  schema({ ...projProp, page: { ...S.integer, description: 'Page index (omit when allPages=true).' }, allPages: { ...S.bool, description: 'Apply to every page.' }, imageIds: { type: 'array', items: S.str, description: 'Limit to these image ids (default: all visible).' }, preset: { ...S.str, description: STYLE_PRESETS.join(' | ') }, border: { type: ['object', 'null'] }, shadow: { type: ['object', 'null'] }, fit: S.str, filter: S.str }, ['project']),
  async (a) => edit(a.project, (proj) => {
    const meta = proj.meta;
    if (!a.allPages && a.page === undefined) throw new Error('Provide "page" or "allPages": true.');
    let preset = null;
    if (a.preset) { preset = expandPreset(a.preset, meta); if (!preset) throw new Error(`Unknown preset "${a.preset}". Valid: ${STYLE_PRESETS.join(', ')}`); }
    // Resolve border/shadow: explicit arg wins; else preset; else leave unchanged (undefined).
    const border = a.border !== undefined ? asConfigOrNull(a.border, 'border') : (preset ? preset.border : undefined);
    const shadow = a.shadow !== undefined ? asConfigOrNull(a.shadow, 'shadow') : (preset ? preset.shadow : undefined);
    const normBorder = border === undefined ? undefined : (border === null ? null : normalizeBorder(border));
    const normShadow = shadow === undefined ? undefined : (shadow === null ? null : normalizeShadow(shadow));
    const pages = a.allPages ? proj.pages.filter((pg) => pg.type !== 'video') : [photoPage(proj, a.page)];
    let count = 0;
    for (const p of pages) {
      let imgs = (p.images || []).filter((im) => im.visible !== false);
      if (a.imageIds && a.imageIds.length) imgs = imgs.filter((im) => a.imageIds.includes(im.id));
      for (const im of imgs) {
        if (normBorder !== undefined) im.border = normBorder;
        if (normShadow !== undefined) im.shadow = normShadow;
        if (a.fit !== undefined) { im.fit = a.fit; im.manual = false; }
        if (a.filter !== undefined) { im.effects = im.effects || defaultEffects(); im.effects.filter = a.filter; }
        count += 1;
      }
    }
    return [txt(`Styled ${count} image(s) across ${pages.length} page(s)${a.preset ? ` with preset "${a.preset}"` : ''}.`)];
  }));

// ---- Non-destructive eraser (PicsArt-style) ----------------------------
const MASK_DIR = '.pebble_masks';
const MASK_LONG_SIDE = 1024;
/** Photo size AFTER EXIF rotation (what the app's eraseMask is stretched over). */
async function orientedSize(file) {
  const m = await sharp(file).metadata();
  const swap = (m.orientation || 1) >= 5;
  return { width: (swap ? m.height : m.width) || 1, height: (swap ? m.width : m.height) || 1 };
}
/**
 * Read a mask PNG's alpha channel as a raw 8-bit single-channel buffer.
 * Returns null when there is nothing to continue from (path fails the sandbox
 * check, or the file does not exist). THROWS when the file exists but cannot be
 * decoded — silently restarting would discard the user's earlier erasing.
 */
async function readMaskAlpha(proj, rel, clearTool = 'clear_image_erase') {
  let file;
  try { file = safeImagePath(proj, rel); } catch { return null; }
  if (!fss.existsSync(file)) return null;
  try {
    // toColourspace('srgb') + ensureAlpha makes grey / grey+alpha / palette PNGs 4-channel RGBA.
    const { data, info } = await sharp(file).toColourspace('srgb').ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
    const n = info.width * info.height;
    let out;
    if (data.length === n) out = Buffer.from(data);
    else if (data.length === n * 2) { out = Buffer.alloc(n); for (let i = 0; i < n; i += 1) out[i] = Math.round(data.readUInt16LE(i * 2) / 257); } // 16-bit
    else throw new Error('unexpected pixel layout');
    return { data: out, width: info.width, height: info.height };
  } catch (e) {
    const what = clearTool === 'clear_image_erase' ? 'erase mask' : 'filter mask';
    throw new Error(`The existing ${what} "${rel}" exists but could not be read (${e.message}). Continuing would discard the earlier brushing — call ${clearTool} on this image first, then brush again.`);
  }
}

/**
 * One brush stroke on a mask PNG — shared by the eraser (`eraseMask`, alpha =
 * keep) and the Filter brush (`filterMask`, alpha = filter amount). `lower`
 * true lowers the alpha (erase / remove filter), false raises it (restore).
 * Starts from the image's existing mask (else fully opaque at the photo's
 * aspect ratio), applies the feathered ellipse/rect given in 0..1 fractions of
 * the UN-FLIPPED source, and writes a NEW PNG into <sourceFolder>/.pebble_masks/
 * (`<imageId>_<ts>.png`, or `<imageId>_fx_<ts>.png` for a filter mask).
 * Returns the new relative path, its size and the mean alpha (0..1).
 */
async function strokeImageMask(proj, im, a, { key, lower, clearTool }) {
  const shape = a.shape === undefined ? 'ellipse' : a.shape;
  if (shape !== 'ellipse' && shape !== 'rect') throw new Error('shape must be "ellipse" or "rect".');
  const nums = { x: a.x, y: a.y, width: a.width, height: a.height };
  for (const [k, v] of Object.entries(nums)) if (!Number.isFinite(Number(v)) || v === null || v === '') throw new Error(`${k} must be a number (0..1 fraction of the photo).`);
  const bx = Number(a.x); const by = Number(a.y); const bw = Number(a.width); const bh = Number(a.height);
  if (bw <= 0 || bh <= 0) throw new Error('width and height must be > 0.');
  const opacity = clamp(a.opacity === undefined ? 1 : Number(a.opacity), 0, 1);
  const feather = clamp(a.feather === undefined ? 0.3 : Number(a.feather), 0, 1);

  // 1. Start from the existing mask, else a fully opaque one at the photo's aspect ratio.
  let mask = im[key] ? await readMaskAlpha(proj, im[key], clearTool) : null;
  if (!mask) {
    const sz = await orientedSize(safeImagePath(proj, displayFileOf(im)));
    const k = MASK_LONG_SIDE / Math.max(sz.width, sz.height);
    const width = Math.max(1, Math.round(sz.width * k)); const height = Math.max(1, Math.round(sz.height * k));
    mask = { data: Buffer.alloc(width * height, 255), width, height };
  }
  const { data, width: W, height: H } = mask;

  // 2. Apply the feathered shape (pure JS on the single-channel buffer).
  const cx = (bx + bw / 2) * W; const cy = (by + bh / 2) * H;
  const rx = Math.max(1e-6, (bw * W) / 2); const ry = Math.max(1e-6, (bh * H) / 2);
  const x0 = Math.max(0, Math.floor(cx - rx - 1)); const x1 = Math.min(W - 1, Math.ceil(cx + rx + 1));
  const y0 = Math.max(0, Math.floor(cy - ry - 1)); const y1 = Math.min(H - 1, Math.ceil(cy + ry + 1));
  for (let py = y0; py <= y1; py += 1) {
    const dy = (py + 0.5 - cy) / ry;
    for (let px = x0; px <= x1; px += 1) {
      const dx = (px + 0.5 - cx) / rx;
      const d = shape === 'ellipse' ? Math.sqrt(dx * dx + dy * dy) : Math.max(Math.abs(dx), Math.abs(dy));
      let cov;
      if (d >= 1) cov = 0;
      else if (feather <= 0) cov = 1;
      else cov = clamp((1 - d) / feather, 0, 1);
      if (cov <= 0) continue;
      const i = py * W + px; const al = data[i];
      data[i] = Math.round(lower ? al * (1 - opacity * cov) : al + (255 - al) * opacity * cov);
    }
  }

  // 3. Write a NEW uniquely named PNG (white RGB + alpha) inside <sourceFolder>/.pebble_masks/.
  const base = path.resolve(proj.meta.sourceFolder);
  const dir = path.join(base, MASK_DIR);
  await fs.mkdir(dir, { recursive: true });
  if (!isInside(fss.realpathSync(base), fss.realpathSync(dir))) throw new Error(`Refused: ${MASK_DIR} resolves outside the album folder.`);
  const stem = `${safeAssetId(im.id) || 'image'}${key === 'filterMask' ? '_fx' : ''}`;
  let name = `${stem}_${Date.now()}.png`; let n = 1;
  // eslint-disable-next-line no-await-in-loop
  while (await fs.access(path.join(dir, name)).then(() => true, () => false)) { name = `${stem}_${Date.now()}_${n}.png`; n += 1; }
  const rel = `${MASK_DIR}/${name}`;
  const out = safeImagePath(proj, rel); // validates containment
  const rgba = Buffer.alloc(W * H * 4, 255);
  let sum = 0;
  for (let i = 0; i < W * H; i += 1) { rgba[i * 4 + 3] = data[i]; sum += data[i]; }
  await sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png().toFile(out);
  im[key] = rel;
  return { rel, W, H, mean: sum / (255 * W * H), shape, opacity, feather };
}

const MASK_REGION_PROPS = {
  shape: { type: 'string', enum: ['ellipse', 'rect'], description: 'default ellipse' },
  x: { ...S.num, description: '0..1 left of the box (fraction of photo width)' },
  y: { ...S.num, description: '0..1 top of the box (fraction of photo height)' },
  width: { ...S.num, description: '0..1 box width (fraction of photo width)' },
  height: { ...S.num, description: '0..1 box height (fraction of photo height)' },
  opacity: { ...S.num, description: '0..1, default 1' },
  feather: { ...S.num, description: '0..1 edge softness, default 0.3 (0 = hard)' },
};

tool('erase_image_region', 'NON-DESTRUCTIVE eraser — the agent\'s equivalent of one brush stroke in the app\'s Erase/Restore brush. Erases (makes transparent) or restores part of a photo so the page/photos below show through; the source file is never modified. Region = a shape in a box given as 0..1 FRACTIONS OF THE SOURCE PHOTO (x,y = top-left of the box, width/height = its size). opacity 0..1 (1 = fully, 0.4 = removes 40% per call, like a 40% brush; repeat calls accumulate); feather 0..1 (0 = hard edge, 1 = fully soft — the inverse of brush hardness). mode "restore" brings erased pixels back. Each call writes a NEW mask PNG to <sourceFolder>/.pebble_masks/ and points the image at it (older files stay on disk). Works on any placed photo, typically a free overlay from place_image {free:true}. See the result with render_page. clear_image_erase removes the erasing entirely.',
  schema({ ...projProp, ...pageProp, imageId: S.str, mode: { type: 'string', enum: ['erase', 'restore'], description: 'default erase' }, ...MASK_REGION_PROPS }, ['project', 'page', 'imageId', 'x', 'y', 'width', 'height']),
  async (a) => edit(a.project, async (proj) => {
    const p = photoPage(proj, a.page); const im = getImage(p, a.imageId);
    const mode = a.mode === undefined ? 'erase' : a.mode;
    if (mode !== 'erase' && mode !== 'restore') throw new Error('mode must be "erase" or "restore".');
    const r = await strokeImageMask(proj, im, a, { key: 'eraseMask', lower: mode === 'erase', clearTool: 'clear_image_erase' });
    const erasedPct = Math.round((1 - r.mean) * 100);
    return [txt(`${mode === 'erase' ? 'Erased' : 'Restored'} a ${r.shape} region (opacity ${r.opacity}, feather ${r.feather}) on image ${im.id}. ${erasedPct}% of the photo is now erased. Mask: ${r.rel} (${r.W}×${r.H}). Use render_page to see it.`)];
  }));

tool('clear_image_erase', 'Remove all erasing from a photo (sets its eraseMask to none, so the full photo shows again). The old mask PNG is left on disk — nothing is deleted.',
  schema({ ...projProp, ...pageProp, imageId: S.str }, ['project', 'page', 'imageId']),
  async ({ project, page, imageId }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const im = getImage(p, imageId);
    const had = !!im.eraseMask;
    delete im.eraseMask;
    return [txt(had ? `Cleared erasing on image ${imageId}; the full photo shows again.` : `Image ${imageId} had no erasing.`)];
  }));

tool('mask_image_filter_region', 'FILTER BRUSH — the agent\'s equivalent of one stroke of the app\'s Filter brush (PicsArt-style partial filter). Removes the photo\'s filter/adjustments from part of the photo (mode "remove": that area shows the ORIGINAL photo) or paints them back in (mode "restore"). Covers the whole per-pixel effects pipeline (named filter at its strength + every adjust slider incl. blur/sharpen/grain); vignette, border and shadow are separate overlays and are NOT masked. Region = a shape in a box given as 0..1 FRACTIONS OF THE UN-FLIPPED SOURCE PHOTO (x,y = top-left, width/height = size — same space as erase_image_region). opacity 0..1 (0.4 = a 40% brush; repeat calls accumulate); feather 0..1 (0 = hard edge). Each call writes a NEW mask PNG (<imageId>_fx_<ts>.png) to <sourceFolder>/.pebble_masks/ and points the image\'s filterMask at it (mask alpha = how much of the effects apply). Needs effects on the photo to be visible (set them with update_image). The erase mask still applies on top. See the result with render_page; clear_image_filter_mask applies the filter everywhere again.',
  schema({ ...projProp, ...pageProp, imageId: S.str, mode: { type: 'string', enum: ['remove', 'restore'], description: 'default remove' }, ...MASK_REGION_PROPS }, ['project', 'page', 'imageId', 'x', 'y', 'width', 'height']),
  async (a) => edit(a.project, async (proj) => {
    const p = photoPage(proj, a.page); const im = getImage(p, a.imageId);
    const mode = a.mode === undefined ? 'remove' : a.mode;
    if (mode !== 'remove' && mode !== 'restore') throw new Error('mode must be "remove" or "restore".');
    const r = await strokeImageMask(proj, im, a, { key: 'filterMask', lower: mode === 'remove', clearTool: 'clear_image_filter_mask' });
    const unfilteredPct = Math.round((1 - r.mean) * 100);
    const noFx = effectOps(im.effects).length === 0;
    return [txt(`${mode === 'remove' ? 'Removed the filter from' : 'Restored the filter on'} a ${r.shape} region (opacity ${r.opacity}, feather ${r.feather}) of image ${im.id}. ${unfilteredPct}% of the photo now shows the original (unfiltered). Mask: ${r.rel} (${r.W}×${r.H}).${noFx ? ' Note: this photo has no filter/adjustment yet, so nothing changes visually until you add one with update_image.' : ''} Use render_page to see it.`)];
  }));

tool('clear_image_filter_mask', 'Remove the Filter brush mask from a photo (sets its filterMask to none, so its filter/adjustments apply to the WHOLE photo again). The old mask PNG is left on disk — nothing is deleted.',
  schema({ ...projProp, ...pageProp, imageId: S.str }, ['project', 'page', 'imageId']),
  async ({ project, page, imageId }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const im = getImage(p, imageId);
    const had = !!im.filterMask;
    delete im.filterMask;
    return [txt(had ? `Cleared the filter brush on image ${imageId}; its filter applies everywhere again.` : `Image ${imageId} had no filter brush mask.`)];
  }));

tool('remove_image', 'Remove an image from a page. A free image is deleted; a slotted image becomes "not placed" (parked, stays available to re-place) — unless hard:true, which DELETES it outright (slotted or parked too).',
  schema({ ...projProp, ...pageProp, imageId: S.str, hard: { ...S.bool, description: 'Truly delete the image object even if slotted/parked (default: slotted → parked).' } }, ['project', 'page', 'imageId']),
  async ({ project, page, imageId, hard }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const im = getImage(p, imageId);
    if (hard || im.free) { p.images = p.images.filter((i) => i.id !== imageId); return [txt(`Deleted image ${imageId}.`)]; }
    im.visible = false;
    return [txt(`Parked image ${imageId} (not placed). Pass hard:true to delete it.`)];
  }));

tool('clear_page', 'Reset a page\'s content in ONE call, keeping its id/type/layout. images (default true) TRULY DELETES every image object (visible, slotted and parked). Optionally also text:true (all text blocks + the page-level proverb) and decorations:true (stickers + patterns). Background colour/gradient/pattern-background are kept. Pass images:false to clear only text/decorations.',
  schema({ ...projProp, ...pageProp, images: { ...S.bool, description: 'Delete all images (default true).' }, text: { ...S.bool, description: 'Also delete all text blocks and the page proverb (default false).' }, decorations: { ...S.bool, description: 'Also delete all stickers and patterns (default false).' } }, ['project', 'page']),
  async ({ project, page, images, text, decorations }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const out = [];
    if (images !== false) { out.push(`${(p.images || []).length} image(s)`); p.images = []; }
    if (text) { out.push(`${(p.textBlocks || []).length} text block(s)`); p.textBlocks = []; p.proverb = undefined; }
    if (decorations) { out.push(`${(p.decorations || []).length} decoration(s)`); p.decorations = []; }
    return [txt(`Cleared page ${proj.pages.indexOf(p)} (${p.layoutId}): removed ${out.join(', ') || 'nothing'}.`)];
  }));

// ---- Cross-page moves (parity with the app's cross-page drag, the Not-placed
// "Send to Unused" action and the Images-tray drop; app: engine/pageImageMoves.ts)
/** What stays with the FRAME in a cross-page swap (keep in sync with FRAME_KEYS in
 *  src/engine/pageImageMoves.ts): cell geometry + stacking + the cell's dressing.
 *  Everything else (effects incl. fade, erase/filter masks, opacity, flips,
 *  caption, focus, coverZoom) is the PHOTO's look and travels with the photo. */
const CROSS_SWAP_FRAME_KEYS = ['slotId', 'slotRect', 'clipPolygon', 'free', 'zIndex', 'maskId', 'maskSkew', 'border', 'shadow'];
/** Recompute imageRegistry[].usedOnPages (as the app's projectStore.syncUsage). */
function syncUsageMcp(proj) {
  const map = new Map();
  for (const pg of (proj.pages || [])) for (const im of (pg.images || [])) { const a = map.get(im.filename) || []; a.push(pg.id); map.set(im.filename, a); }
  for (const r of (proj.imageRegistry || [])) r.usedOnPages = map.get(r.relativePath) || [];
}
/** Why `im` can't leave page `from` for page `to` (or null) — same rules as the app. */
function moveRefusalMcp(im, from, to, toLabel = 'the target page') {
  if (im.background) return 'This is a page BACKGROUND photo — it stays on its page (unlock it / change it with update_image first).';
  if (im.locked) return 'This photo is locked — unlock it first (update_image locked:false).';
  if (im.spanId) return 'This photo runs across a spread (spanId twin halves) — it can only be moved on its own spread; moving one half would break the twin.';
  if (from?.locked) return 'The source page is locked — unlock it first (update_page locked:false).';
  if (to?.locked) return `${toLabel} is locked — unlock it first (update_page locked:false).`;
  return null;
}
function centreOfMcp(im) {
  if (im.slotRect && !im.free) return { x: im.slotRect.x + im.slotRect.width / 2, y: im.slotRect.y + im.slotRect.height / 2 };
  const p = im.position; const a = ((p.rotation || 0) * Math.PI) / 180;
  return { x: p.x + (p.width / 2) * Math.cos(a) - (p.height / 2) * Math.sin(a), y: p.y + (p.width / 2) * Math.sin(a) + (p.height / 2) * Math.cos(a) };
}
/** Keep a moved photo wholly on the page: scale it down about its centre when it is
 *  larger than the page (minus a 2% margin), then shift it inside (app: fitInsidePage). */
function fitInsidePageMcp(im, W, H) {
  const bounds = () => {
    if (im.slotRect && !im.free) return { ...im.slotRect };
    const p = im.position; const a = ((p.rotation || 0) * Math.PI) / 180;
    const pts = [[0, 0], [p.width, 0], [0, p.height], [p.width, p.height]].map(([u, v]) => [p.x + u * Math.cos(a) - v * Math.sin(a), p.y + u * Math.sin(a) + v * Math.cos(a)]);
    const xs = pts.map((q) => q[0]); const ys = pts.map((q) => q[1]);
    return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  };
  const m = Math.round(Math.min(W, H) * 0.02);
  let b = bounds();
  const k = Math.min(1, (W - 2 * m) / (b.width || 1), (H - 2 * m) / (b.height || 1));
  if (k < 1) {
    const c = centreOfMcp(im);
    const sc = (r) => ({ ...r, x: c.x + (r.x - c.x) * k, y: c.y + (r.y - c.y) * k, width: r.width * k, height: r.height * k });
    im.position = sc(im.position);
    if (im.slotRect) im.slotRect = sc(im.slotRect);
    if (im.clipPolygon) im.clipPolygon = im.clipPolygon.map((q) => ({ x: c.x + (q.x - c.x) * k, y: c.y + (q.y - c.y) * k }));
    b = bounds();
  }
  // Scaled to fit → centre it on the page (even margin); else shift it inside.
  const dx = k < 1 ? (W - b.width) / 2 - b.x : b.x < 0 ? -b.x : b.x + b.width > W ? W - (b.x + b.width) : 0;
  const dy = k < 1 ? (H - b.height) / 2 - b.y : b.y < 0 ? -b.y : b.y + b.height > H ? H - (b.y + b.height) : 0;
  if (dx || dy) {
    im.position = { ...im.position, x: im.position.x + dx, y: im.position.y + dy };
    if (im.slotRect) im.slotRect = { ...im.slotRect, x: im.slotRect.x + dx, y: im.slotRect.y + dy };
    if (im.clipPolygon) im.clipPolygon = im.clipPolygon.map((q) => ({ x: q.x + dx, y: q.y + dy }));
  }
}
function takeFrameMcp(im) {
  const c = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const f = {}; for (const k of CROSS_SWAP_FRAME_KEYS) f[k] = c(im[k]);
  const p = im.position || {}; f.box = { x: p.x, y: p.y, width: p.width, height: p.height, rotation: p.rotation || 0 };
  return f;
}
function giveFrameMcp(proj, im, f) {
  const c = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  for (const k of CROSS_SWAP_FRAME_KEYS) { if (f[k] === undefined) delete im[k]; else im[k] = c(f[k]); }
  im.manual = false;
  if (f.slotRect && !f.free) {
    im.position = { ...im.position, x: f.slotRect.x, y: f.slotRect.y, width: f.slotRect.width, height: f.slotRect.height, rotation: f.box.rotation };
  } else {
    const rec = imgRecord(proj, im.filename);
    const ar = rec?.width && rec?.height ? rec.width / rec.height : (im.position?.width && im.position?.height ? im.position.width / im.position.height : 1.5);
    const b = f.box; let w = b.width; let h = w / ar; if (h > b.height) { h = b.height; w = h * ar; }
    const a = (b.rotation * Math.PI) / 180;
    const cx = b.x + (b.width / 2) * Math.cos(a) - (b.height / 2) * Math.sin(a); const cy = b.y + (b.width / 2) * Math.sin(a) + (b.height / 2) * Math.cos(a);
    im.position = { ...im.position, width: w, height: h, rotation: b.rotation, x: cx - (w / 2) * Math.cos(a) + (h / 2) * Math.sin(a), y: cy - (w / 2) * Math.sin(a) - (h / 2) * Math.cos(a) };
    im.free = true; delete im.slotRect; delete im.clipPolygon;
  }
  im.visible = true;
}

tool('swap_images', 'Swap two photos\' frames. Same page (default): their slots/positions trade places. CROSS-PAGE: pass toPage (page index of imageIdB) — photo A takes B\'s frame on toPage and B moves to page into A\'s old frame (the app\'s drag-a-photo-onto-a-photo-on-another-page). In a cross-page swap the FRAME keeps its cell geometry, z-order, shape mask, border and shadow; each PHOTO keeps its own look (effects/filter/fade, erase + filter-brush masks, opacity, flips, caption, focus, cover zoom) and is re-fitted (auto cover) into its new cell. Refused for locked/background photos, spread (spanId) halves and locked pages.',
  schema({ ...projProp, ...pageProp, imageIdA: S.str, imageIdB: S.str, toPage: { ...S.integer, description: 'Page index of imageIdB for a CROSS-PAGE swap (omit, or = page, for a same-page swap).' } }, ['project', 'page', 'imageIdA', 'imageIdB']),
  async ({ project, page, imageIdA, imageIdB, toPage }) => edit(project, (proj) => {
    const p = photoPage(proj, page);
    const q = toPage === undefined || toPage === null ? p : photoPage(proj, toPage);
    if (q === p) {
      const a = getImage(p, imageIdA); const b = getImage(p, imageIdB);
      const keys = ['slotId', 'slotRect', 'position', 'free', 'fit', 'manual', 'clipPolygon', 'focus', 'coverZoom'];
      for (const k of keys) { const tmp = a[k]; a[k] = b[k]; b[k] = tmp; }
      return [txt(`Swapped ${imageIdA} ↔ ${imageIdB}.`)];
    }
    const pi = proj.pages.indexOf(p); const qi = proj.pages.indexOf(q);
    const ia = (p.images || []).findIndex((i) => i.id === imageIdA); const ib = (q.images || []).findIndex((i) => i.id === imageIdB);
    if (ia < 0) throw new Error(`Image "${imageIdA}" not found on page ${pi}.`);
    if (ib < 0) throw new Error(`Image "${imageIdB}" not found on page ${qi} (toPage).`);
    const A = p.images[ia]; const B = q.images[ib];
    const why = moveRefusalMcp(A, p, q, `Page ${qi}`) || moveRefusalMcp(B, q, p, `Page ${pi}`);
    if (why) throw new Error(`Cross-page swap refused: ${why}`);
    const fa = takeFrameMcp(A); const fb = takeFrameMcp(B);
    giveFrameMcp(proj, A, fb); giveFrameMcp(proj, B, fa);
    p.images[ia] = B; q.images[ib] = A;
    syncUsageMcp(proj);
    return [txt(`Swapped across pages: ${imageIdA} (${A.filename}) is now on page ${qi} in ${imageIdB}'s frame; ${imageIdB} (${B.filename}) is now on page ${pi} in ${imageIdA}'s old frame. Each kept its own look. Use render_page on both pages to check.`)];
  }));

tool('move_image_to_page', 'MOVE a photo from one page to another (the app\'s drag-a-photo-onto-another-page, dropped on empty space). The photo keeps its id and its WHOLE look (effects/filter/fade, border, shadow, shape mask, erase + filter-brush masks, opacity, flips, caption, crop pan/zoom, diagonal cut) and its size, and lands on top of toPage as a FRAMED (cover-fit) photo, centred at x,y (page px; default: page centre) — then kept wholly on the page (shifted inside; scaled down to fit with a small margin if larger than the page). Optional width rescales it proportionally. A free photo gets its own frame (a rotated free photo stays free); a parked (not placed) photo is placed at width (default 30% of the page width). It is removed from the source page. Refused for locked/background photos, spread (spanId) halves and locked pages.',
  schema({ ...projProp, ...pageProp, imageId: S.str, toPage: { ...S.integer, description: 'Target page index.' }, x: { ...S.num, description: 'Centre x on the target page (page px). Default: page centre.' }, y: { ...S.num, description: 'Centre y (page px). Default: page centre.' }, width: { ...S.num, description: 'New frame width (page px), height scales proportionally. Default: keep the size.' } }, ['project', 'page', 'imageId', 'toPage']),
  async ({ project, page, imageId, toPage, x, y, width }) => edit(project, (proj) => {
    const from = photoPage(proj, page); const to = photoPage(proj, toPage);
    const fi = proj.pages.indexOf(from); const ti = proj.pages.indexOf(to);
    if (from === to) throw new Error('toPage is the same page — use update_image to move a photo within its page.');
    const im = getImage(from, imageId);
    const why = moveRefusalMcp(im, from, to, `Page ${ti}`);
    if (why) throw new Error(`Move refused: ${why}`);
    const W = proj.meta.albumWidth; const H = proj.meta.albumHeight;
    if (im.visible === false) {
      // Parked: give it a sensible fresh box (its old position is meaningless).
      const rec = imgRecord(proj, im.filename);
      const ar = rec?.width && rec?.height ? rec.width / rec.height : 1.5;
      const w = width > 0 ? Number(width) : W * 0.3; const h = w / ar;
      im.position = { ...(im.position || {}), x: 0, y: 0, width: w, height: h, rotation: 0, scaleX: 1, scaleY: 1 };
      delete im.slotRect; delete im.clipPolygon; im.free = true; im.manual = false;
    } else if (width > 0) {
      const box = im.slotRect && !im.free ? im.slotRect : im.position;
      const k = Number(width) / (box.width || 1); const ox = box.x; const oy = box.y;
      const sc = (r) => ({ ...r, x: ox + (r.x - ox) * k, y: oy + (r.y - oy) * k, width: r.width * k, height: r.height * k });
      im.position = sc(im.position);
      if (im.slotRect) im.slotRect = sc(im.slotRect);
      if (im.clipPolygon) im.clipPolygon = im.clipPolygon.map((q) => ({ x: ox + (q.x - ox) * k, y: oy + (q.y - oy) * k }));
    }
    const cx = clamp(x === undefined ? W / 2 : Number(x), 0, W); const cy = clamp(y === undefined ? H / 2 : Number(y), 0, H);
    const c0 = centreOfMcp(im); const dx = cx - c0.x; const dy = cy - c0.y;
    im.position = { ...im.position, x: im.position.x + dx, y: im.position.y + dy };
    if (im.slotRect) im.slotRect = { ...im.slotRect, x: im.slotRect.x + dx, y: im.slotRect.y + dy };
    if (im.clipPolygon) im.clipPolygon = im.clipPolygon.map((q) => ({ x: q.x + dx, y: q.y + dy }));
    fitInsidePageMcp(im, W, H); // whole frame on the page (scaled down to fit if larger)
    if ((!im.slotRect || im.free) && Math.abs(im.position.rotation || 0) <= 0.01) frameImage(im); // own frame, looks identical
    else if (im.slotRect && !im.free) im.slotId = `frame-${String(im.id).slice(0, 8)}`;
    im.visible = true;
    im.zIndex = Math.max(0, ...(to.images || []).filter((i) => i.visible !== false).map((i) => i.zIndex || 0)) + 1;
    from.images = from.images.filter((i) => i.id !== imageId);
    to.images = [...(to.images || []), im];
    syncUsageMcp(proj);
    const fr = im.slotRect && !im.free ? im.slotRect : im.position;
    return [txt(`Moved ${imageId} (${im.filename}) from page ${fi} to page ${ti}: ${Math.round(fr.width)}×${Math.round(fr.height)} at (${Math.round(fr.x)}, ${Math.round(fr.y)}) — kept wholly on the page (shifted / scaled down to fit when needed), on top, look kept. Use render_page to check.`)];
  }));

tool('unassign_image', 'Take a photo OFF its page and back to the album\'s "Unused" pool (the app\'s "Send to Unused" on a Not-placed tile / drop on the Images tray / Shift+Delete). Works for placed and parked (not placed) photos: the image object is removed from the page; the source file and the image registry entry are untouched, so the photo can be placed again anywhere (place_image). It only counts as unused if no other page uses the same file. Refused for spread (spanId) halves and locked pages.',
  schema({ ...projProp, ...pageProp, imageId: S.str }, ['project', 'page', 'imageId']),
  async ({ project, page, imageId }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const im = getImage(p, imageId); const pi = proj.pages.indexOf(p);
    if (im.spanId) throw new Error('Refused: this photo runs across a spread (spanId twin halves) — removing one half would break the twin.');
    if (p.locked) throw new Error(`Refused: page ${pi} is locked — unlock it first (update_page locked:false).`);
    p.images = p.images.filter((i) => i.id !== imageId);
    syncUsageMcp(proj);
    const still = proj.pages.map((pg, i) => ((pg.images || []).some((x) => x.filename === im.filename) ? i : -1)).filter((i) => i >= 0);
    return [txt(still.length
      ? `Removed ${imageId} (${im.filename}) from page ${pi}. The file is still used on page(s) ${still.join(', ')}, so it is not "Unused".`
      : `Removed ${imageId} (${im.filename}) from page ${pi} — it is Unused again (list_images unusedOnly:true).`)];
  }));

tool('move_image_to_slot', 'Move an existing image to a specific layout slot (cover-fits it there) without duplicating. If another image already occupies the target slot, the two swap slots. Revives the image if it was parked.',
  schema({ ...projProp, ...pageProp, imageId: S.str, slotId: S.str }, ['project', 'page', 'imageId', 'slotId']),
  async ({ project, page, imageId, slotId }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const im = getImage(p, imageId);
    const layout = layoutById(p.layoutId); if (!layout) throw new Error(`Page layout "${p.layoutId}" is unknown.`);
    const slot = layout.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`Slot "${slotId}" not in layout ${p.layoutId}. Slots: ${layout.slots.map((s) => s.id).join(', ')}`);
    const fitToSlot = (image, sl) => {
      const fr = slotRectFromSlot(sl, proj.meta); const rec = imgRecord(proj, image.filename);
      const box = coverBox(fr, rec?.width || fr.width, rec?.height || fr.height);
      image.slotId = sl.id; image.slotRect = fr; image.clipPolygon = undefined; image.free = false; image.manual = false; image.fit = 'auto'; image.visible = true;
      image.position = { x: box.x, y: box.y, width: box.width, height: box.height, rotation: sl.rotation || 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false };
    };
    const occupant = (p.images || []).find((x) => x.id !== imageId && x.visible !== false && x.slotId === slotId);
    const oldSlot = layout.slots.find((s) => s.id === im.slotId);
    fitToSlot(im, slot);
    if (occupant) {
      if (oldSlot) fitToSlot(occupant, oldSlot);
      else { occupant.visible = false; occupant.slotId = 'unplaced'; occupant.slotRect = undefined; occupant.clipPolygon = undefined; occupant.free = false; }
    }
    return [txt(`Moved ${imageId} to slot ${slotId}${occupant ? ` (swapped with ${occupant.id})` : ''}.`)];
  }));

tool('copy_image_style', 'Copy the visual style (border, shadow, effects/filter, fit, focus + cover zoom) from one image to other images — to give a page or album a consistent look fast. Targets default to all OTHER visible images on the target page. Photo-specific masks are NOT copied: each target keeps its own eraseMask / filterMask (a Filter-brush mask is painted for one photo).',
  schema({ ...projProp, fromPage: S.integer, fromImageId: S.str, toPage: S.integer, toImageIds: { type: 'array', items: S.str } }, ['project', 'fromPage', 'fromImageId']),
  async ({ project, fromPage, fromImageId, toPage, toImageIds }) => edit(project, (proj) => {
    const src = getImage(photoPage(proj, fromPage), fromImageId);
    const tp = photoPage(proj, toPage ?? fromPage);
    let targets = (tp.images || []).filter((im) => im.visible !== false && im.id !== fromImageId);
    if (toImageIds && toImageIds.length) targets = targets.filter((im) => toImageIds.includes(im.id));
    const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
    for (const im of targets) {
      im.border = clone(src.border) ?? null;
      im.shadow = clone(src.shadow) ?? null;
      im.effects = clone(src.effects) || defaultEffects();
      im.fit = src.fit;
      if (src.focus) im.focus = { ...src.focus }; else delete im.focus;
      if (src.coverZoom) im.coverZoom = src.coverZoom; else delete im.coverZoom;
    }
    return [txt(`Copied style from ${fromImageId} to ${targets.length} image(s).`)];
  }));

// ---- Decorations / stickers --------------------------------------------
/** Validate + merge pattern appearance overrides into a decoration's `params` (null clears a key). */
function applyPatternParams(def, params, a) {
  if (a.opacity !== undefined) { if (a.opacity === null) delete params.opacity; else params.opacity = clamp(Number(a.opacity), 0, 1); }
  applyArtArgs(params, { color: a.color, finish: a.finish });
  if (a.scale !== undefined) { if (a.scale === null) delete params.scale; else { const k = Number(a.scale); if (!(k > 0)) throw new Error('scale must be a positive multiplier (1 = catalog size).'); params.scale = k; } }
  if (a.positions !== undefined) {
    if (a.positions === null || (Array.isArray(a.positions) && !a.positions.length)) delete params.positions;
    else {
      const allowed = def.positions || (def.id === 'scallop_border' ? ['top', 'bottom'] : null);
      if (!Array.isArray(a.positions)) throw new Error('positions must be an array.');
      if (!allowed) throw new Error(`Pattern "${def.id}" has no positions to choose.`);
      const bad = a.positions.filter((x) => !allowed.includes(x));
      if (bad.length) throw new Error(`Invalid positions ${bad.join(', ')} for "${def.id}". Valid: ${allowed.join(', ')}.`);
      params.positions = a.positions.slice();
    }
  }
  return params;
}
const RF_HEX = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const PATTERN_PARAM_PROPS = {
  opacity: { type: ['number', 'null'], description: 'Pattern opacity override 0..1 (null clears → catalog default).' },
  color: { type: ['string', 'null'], description: 'Art colour: a hex like "#b76e79", or "theme" / null to follow the album theme\'s art colour (clears the override). Tintable art only (frames & corners, gold line-art stickers); gold-foil shading is kept for any colour. Palette: list_catalog stickers → artPalette.' },
  finish: { type: ['string', 'null'], enum: ['foil', 'flat', null], description: 'Art finish: "foil" (default, shaded metallic) or "flat" (one solid colour).' },
  scale: { type: ['number', 'null'], description: 'Size multiplier on the catalog size/scaleFactor (1 = default, 1.5 = 50% bigger).' },
  positions: { type: ['array', 'null'], items: S.str, description: 'Subset of the pattern\'s positions to draw, e.g. ["top-left","bottom-right"] (corner/band patterns).' },
};
tool('add_pattern', 'Add a decorative page pattern (drawn BEHIND the photos). patternId from list_catalog patterns (e.g. bokeh_circles, confetti, floral_corner, scallop_border, triangles_scatter, linen_texture). Optional appearance overrides stored in the decoration\'s `params`: opacity (0..1), color (hex), scale (multiplier), positions (subset array). Returns the decoration id. Adding a pattern that is already on the page updates its params instead of duplicating. Tune later with update_decoration.',
  schema({ ...projProp, ...pageProp, patternId: S.str, ...PATTERN_PARAM_PROPS }, ['project', 'page', 'patternId']),
  async ({ project, page, patternId, opacity, color, finish, scale, positions }) => edit(project, (proj) => {
    UO.refreshUserOverlays(PATTERNS);
    const def = PATTERNS.find((p) => p.id === patternId);
    if (!def) throw new Error(`Unknown patternId "${patternId}". See list_catalog patterns.`);
    const p = photoPage(proj, page);
    const over = { opacity, color, finish, scale, positions };
    const existing = (p.decorations || []).find((d) => d.renderer === patternId);
    if (existing) {
      existing.params = applyPatternParams(def, existing.params || {}, over);
      return [txt(`Pattern ${patternId} already on the page (decoration id ${existing.id}); params now ${JSON.stringify(existing.params)}.`)];
    }
    const params = applyPatternParams(def, {}, over);
    const id = randomUUID();
    p.decorations.push({ id, type: 'pattern_tile', renderer: patternId, params, position: { x: 0, y: 0, width: 1, height: 1, rotation: 0 }, opacity: 1, blendMode: 'normal', zIndex: -5, visible: true, locked: false });
    return [txt(`Added pattern ${patternId} (decoration id ${id})${Object.keys(params).length ? ` params ${JSON.stringify(params)}` : ''}.`)];
  }));

const SHAPE_KINDS = ['line', 'band', 'rect_outline', 'circle'];
const DASH_PRESETS = ['solid', 'dashed', 'dotted'];
function parseDash(v) {
  if (v === null || v === undefined || v === 'solid' || v === '') return null;
  if (DASH_PRESETS.includes(v)) return v;
  const arr = typeof v === 'string' ? v.split(/[\s,]+/).map(Number) : Array.isArray(v) ? v.map(Number) : null;
  if (!arr || arr.length < 2 || arr.some((n) => !Number.isFinite(n) || n < 0)) throw new Error('dash must be "solid" | "dashed" | "dotted" or an array of ≥2 px lengths, e.g. [24, 12].');
  return arr;
}
/** Apply shape args (add_shape / update_decoration) onto a shape decoration `d` (mutates). */
function applyShapeArgs(d, a) {
  const pr = d.params; const pos = d.position;
  if (a.kind !== undefined) { if (!SHAPE_KINDS.includes(a.kind)) throw new Error(`kind must be ${SHAPE_KINDS.join(' | ')}.`); pr.kind = a.kind; }
  if (a.color !== undefined && a.color !== null) { if (!RF_HEX.test(String(a.color))) throw new Error(`color must be a hex string like "#ffffff", got "${a.color}".`); pr.color = String(a.color); }
  if (a.strokeWidth !== undefined) { const v = Number(a.strokeWidth); if (!(v > 0)) throw new Error('strokeWidth must be > 0 (px).'); pr.strokeWidth = v; }
  if (a.dash !== undefined) { const dv = parseDash(a.dash); if (dv === null) delete pr.dash; else pr.dash = dv; }
  if (a.gradient !== undefined) {
    const g = asConfigOrNull(a.gradient, 'gradient');
    if (g === null) delete pr.gradient;
    else { if (!RF_HEX.test(String(g.from)) || !RF_HEX.test(String(g.to))) throw new Error('gradient needs hex from/to, e.g. {from:"#c9a227", to:"#ffffff", angle:0}.'); pr.gradient = { from: g.from, to: g.to, angle: Number(g.angle) || 0 }; }
  }
  if (a.fill !== undefined) pr.fill = !!a.fill;
  if (a.behind !== undefined) { if (a.behind) pr.behind = true; else delete pr.behind; }
  if (a.opacity !== undefined && a.opacity !== null) d.opacity = clamp(Number(a.opacity), 0, 1);
  if (pr.kind === 'line') {
    const sw = pr.strokeWidth || pos.height || 4;
    const hasEnds = ['x1', 'y1', 'x2', 'y2'].some((k) => a[k] !== undefined);
    if (hasEnds) {
      const cur = pos.width ? lineEnds(pos) : { x1: 0, y1: 0, x2: 100, y2: 0 };
      const e = { x1: a.x1 ?? cur.x1, y1: a.y1 ?? cur.y1, x2: a.x2 ?? cur.x2, y2: a.y2 ?? cur.y2 };
      Object.assign(pos, lineBox(Number(e.x1), Number(e.y1), Number(e.x2), Number(e.y2), sw));
    } else if (pos.height !== sw) {
      // Thickness changed: keep the centre line.
      const ends = lineEnds(pos); Object.assign(pos, lineBox(ends.x1, ends.y1, ends.x2, ends.y2, sw));
    }
    pr.strokeWidth = sw;
  }
  for (const k of ['x', 'y', 'width', 'height', 'rotation']) if (a[k] !== undefined) pos[k] = Number(a[k]);
  if (pr.kind === 'line' && a.height !== undefined) pr.strokeWidth = pos.height;
}
const SHAPE_PROPS = {
  kind: { type: 'string', enum: SHAPE_KINDS, description: 'line | band (filled, rotatable rectangle) | rect_outline (stroke frame drawn inside the box) | circle' },
  x1: S.num, y1: S.num, x2: S.num, y2: S.num,
  x: S.num, y: S.num, width: S.num, height: S.num, rotation: { ...S.num, description: 'Degrees clockwise about the box top-left.' },
  color: { ...S.str, description: 'Hex colour.' },
  strokeWidth: { ...S.num, description: 'line thickness / outline width in px.' },
  dash: { type: ['string', 'array', 'null'], items: S.num, description: '"solid" | "dashed" | "dotted" | [on, off, …] px.' },
  gradient: { type: ['object', 'null'], description: 'band only: {from, to, angle} 2-stop linear gradient (angle 0 = along the band, left→right).' },
  fill: { ...S.bool, description: 'circle only: false = outline (stroke) instead of filled.' },
  opacity: { type: ['number', 'null'], description: '0..1' },
  behind: { ...S.bool, description: 'Draw BEHIND the photos (on the page background). Default: in front of photos, under stickers/text.' },
};
tool('add_shape', 'Add a LINE or SHAPE decoration — studio-album cross lines, dashed dividers, diagonal bands, accent bars, coloured stripe frames. kind: line {x1,y1,x2,y2, strokeWidth, color, dash ("dashed"|"dotted"|[on,off]), opacity} · band {x,y,width,height, rotation, color OR gradient {from,to,angle}, opacity} (a diagonal band: pass x1,y1,x2,y2 + strokeWidth as its thickness instead of a box) · rect_outline {x,y,width,height, strokeWidth, color, dash} (stroke drawn inside the box — e.g. a gold stripe frame 40px inside the page edge, or around a photo frame) · circle {x,y,width,height, color, fill:false+strokeWidth for a ring}. All px are page px; rotation is clockwise about the box top-left. behind:true puts it under the photos. Editable in the app (select / move / resize / rotate / delete / undo) and in update_decoration / remove_decoration. Returns the decoration id.',
  schema({ ...projProp, ...pageProp, ...SHAPE_PROPS }, ['project', 'page', 'kind']),
  async (a) => edit(a.project, (proj) => {
    const p = photoPage(proj, a.page); const m = proj.meta;
    if (!SHAPE_KINDS.includes(a.kind)) throw new Error(`kind must be ${SHAPE_KINDS.join(' | ')}.`);
    const accent = themeById(m.theme)?.colors?.accent || '#B8945A';
    const sw = Number(a.strokeWidth) > 0 ? Number(a.strokeWidth) : (a.kind === 'band' ? Math.round(m.albumWidth * 0.04) : Math.max(3, Math.round(m.albumWidth * 0.003)));
    const d = { id: randomUUID(), type: 'shape', params: { kind: a.kind, color: accent, strokeWidth: sw }, position: { x: m.albumWidth * 0.25, y: m.albumHeight * 0.25, width: m.albumWidth * 0.5, height: m.albumHeight * 0.5, rotation: 0 }, opacity: 1, blendMode: 'normal', zIndex: 400, visible: true, locked: false };
    const ends = ['x1', 'y1', 'x2', 'y2'].every((k) => a[k] !== undefined);
    if (a.kind === 'line') {
      d.position = lineBox(Number(a.x1 ?? m.albumWidth * 0.1), Number(a.y1 ?? m.albumHeight / 2), Number(a.x2 ?? m.albumWidth * 0.9), Number(a.y2 ?? m.albumHeight / 2), sw);
    } else if (ends) {
      d.position = lineBox(Number(a.x1), Number(a.y1), Number(a.x2), Number(a.y2), sw); // band along a line, thickness = strokeWidth
    }
    applyShapeArgs(d, { ...a, x1: undefined, y1: undefined, x2: undefined, y2: undefined, strokeWidth: undefined, kind: undefined });
    if (a.kind === 'band' && ends) d.position.height = sw;
    p.decorations = p.decorations || [];
    p.decorations.push(d);
    const geo = a.kind === 'line' ? (() => { const e = lineEnds(d.position); return `from (${Math.round(e.x1)}, ${Math.round(e.y1)}) to (${Math.round(e.x2)}, ${Math.round(e.y2)}), ${d.params.strokeWidth}px`; })()
      : `${Math.round(d.position.width)}×${Math.round(d.position.height)} at (${Math.round(d.position.x)}, ${Math.round(d.position.y)}), rotation ${Math.round(d.position.rotation)}°`;
    return [txt(`Added ${a.kind} shape ${geo}${d.params.behind ? ' (behind photos)' : ''} (decoration id ${d.id}). Tune with update_decoration.`)];
  }));

tool('update_decoration', 'Update a sticker, pattern or SHAPE decoration by id (from get_page / add_sticker / add_pattern / add_shape). Shapes: any add_shape field (kind, x1..y2 for lines, x,y,width,height,rotation, color, strokeWidth, dash, gradient, fill, opacity, behind), scale (multiplies the size). Patterns: opacity (0..1), color (hex, or "theme" = follow the theme\'s art colour), finish ("foil" | "flat"), scale (multiplier on catalog size), positions (subset) — stored in `params` (null clears an override); x,y,size,rotation do not apply to full-page patterns. Stickers: opacity, x, y (top-left, album px), size (height, album px; width follows aspect), scale (multiplies current size), rotation (degrees clockwise about the top-left), and for tintable gold line art color (hex | "theme") + finish.',
  schema({ ...projProp, ...pageProp, decorationId: S.str, ...PATTERN_PARAM_PROPS, ...SHAPE_PROPS, color: PATTERN_PARAM_PROPS.color, opacity: PATTERN_PARAM_PROPS.opacity, scale: PATTERN_PARAM_PROPS.scale, size: { ...S.num, description: 'sticker: new height in album px (width keeps its aspect)' }, visible: S.bool }, ['project', 'page', 'decorationId']),
  async (a) => edit(a.project, (proj) => {
    const p = photoPage(proj, a.page); const d = (p.decorations || []).find((x) => x.id === a.decorationId);
    if (!d) throw new Error(`Decoration "${a.decorationId}" not found.`);
    if (a.visible !== undefined) d.visible = !!a.visible;
    if (d.type === 'shape') {
      if (a.positions !== undefined || a.size !== undefined) throw new Error('positions/size apply to patterns/stickers; for shapes use x,y,width,height,rotation or x1,y1,x2,y2.');
      d.params = d.params || {};
      if (a.scale !== undefined && a.scale !== null) { const k = Number(a.scale); if (!(k > 0)) throw new Error('scale must be positive.'); d.position.width *= k; if (d.params.kind !== 'line') d.position.height *= k; }
      applyShapeArgs(d, a);
      return [txt(`Updated ${d.params.kind} shape ${a.decorationId}: ${Math.round(d.position.width)}×${Math.round(d.position.height)} at (${Math.round(d.position.x)}, ${Math.round(d.position.y)}), rotation ${Math.round(d.position.rotation)}°, params ${JSON.stringify(d.params)}, opacity ${d.opacity}.`)];
    }
    if (d.type === 'sticker') {
      if (a.positions !== undefined) throw new Error('positions apply to patterns, not stickers.');
      if ((a.color !== undefined || (a.finish !== undefined && a.finish !== null)) && !TINTABLE_STICKERS.has(d.params?.svg)) throw new Error('This sticker keeps its own colours — color/finish only apply to tintable gold line-art stickers (list_catalog stickers → tintable).');
      if (a.color !== undefined || a.finish !== undefined) d.params = applyArtArgs(d.params || {}, a);
      const pos = d.position;
      if (a.opacity !== undefined) d.opacity = clamp(Number(a.opacity ?? 1), 0, 1);
      if (a.size !== undefined) { const k = Number(a.size) / (pos.height || 1); pos.width = Math.round(pos.width * k); pos.height = Math.round(Number(a.size)); }
      if (a.scale !== undefined && a.scale !== null) { const k = Number(a.scale); if (!(k > 0)) throw new Error('scale must be positive.'); pos.width = Math.round(pos.width * k); pos.height = Math.round(pos.height * k); }
      if (a.x !== undefined) pos.x = a.x;
      if (a.y !== undefined) pos.y = a.y;
      if (a.rotation !== undefined) pos.rotation = a.rotation;
      return [txt(`Updated sticker ${a.decorationId}: ${Math.round(pos.width)}×${Math.round(pos.height)} at (${Math.round(pos.x)}, ${Math.round(pos.y)}), rotation ${pos.rotation}, opacity ${d.opacity}${d.params?.color ? `, colour ${d.params.color}` : TINTABLE_STICKERS.has(d.params?.svg) ? ', colour: theme' : ''}${d.params?.finish === 'flat' ? ' (flat)' : ''}.`)];
    }
    UO.refreshUserOverlays(PATTERNS);
    const def = PATTERNS.find((x) => x.id === d.renderer);
    if (!def) throw new Error(`Decoration "${a.decorationId}" is not a pattern or sticker.`);
    d.params = applyPatternParams(def, d.params || {}, a);
    return [txt(`Updated pattern ${d.renderer} (${a.decorationId}); params ${JSON.stringify(d.params)}.`)];
  }));

/** The user's global custom-sticker (cutout) library: ~/PebbleAlbum/stickers. */
function customStickersDir() { return path.join(UO.libraryDir(), 'stickers'); }
async function listCustomStickerFiles() {
  try { return (await fs.readdir(customStickersDir())).filter((f) => f.toLowerCase().endsWith('.png')); } catch { return []; }
}
/** Resolve a custom sticker by library name or absolute path inside the library. */
async function resolveCustomSticker(file) {
  const dir = path.resolve(customStickersDir());
  let full = path.isAbsolute(file) ? path.resolve(file) : path.join(dir, file.endsWith('.png') ? file : `${file}.png`);
  if (!full.startsWith(dir + path.sep)) throw new Error('Custom stickers must live in ~/PebbleAlbum/stickers.');
  await fs.access(full).catch(() => { throw new Error(`Sticker "${file}" not found. See list_custom_stickers.`); });
  return full;
}

tool('add_sticker', 'Add a sticker (in FRONT of the photos). Provide svg (an SVG sticker id from list_catalog stickers — placed at its true aspect ratio), OR emoji (a unicode glyph), OR file (a CUSTOM cutout sticker from list_custom_stickers, by name or path). x,y are album px (default centre); size is the height in album px. Tintable gold line-art stickers (list_catalog stickers → tintable) follow the theme\'s art colour by default; pass color (hex, or "theme") and/or finish ("foil" | "flat") to set it.',
  schema({ ...projProp, ...pageProp, svg: S.str, emoji: S.str, file: { ...S.str, description: 'Custom sticker name/path from list_custom_stickers' }, x: S.num, y: S.num, size: S.num, color: PATTERN_PARAM_PROPS.color, finish: PATTERN_PARAM_PROPS.finish }, ['project', 'page']),
  async ({ project, page, svg, emoji, file, x, y, size, color, finish }) => {
    const custom = file ? await resolveCustomSticker(file) : null;
    let cw = 100; let ch = 100;
    if (custom) { const meta = await sharp(custom).metadata(); cw = meta.width || 100; ch = meta.height || 100; }
    return edit(project, (proj) => {
      const p = photoPage(proj, page); const m = proj.meta;
      if (!svg && !emoji && !custom) throw new Error('Provide svg (sticker id), emoji, or file (custom sticker).');
      let w; let h;
      if (custom) { h = size || Math.round(m.albumHeight * 0.22); w = Math.round(h * (cw / ch)); }
      else if (svg) {
        if (!listStickerIds().includes(svg)) throw new Error(`Unknown sticker "${svg}". See list_catalog stickers.`);
        const dims = stickerDims(svg); h = size || Math.round(m.albumHeight * 0.16); w = Math.round(h * (dims.w / dims.h));
      } else { w = size || Math.round(m.albumHeight * 0.12); h = w; }
      const px = x ?? (m.albumWidth / 2 - w / 2); const py = y ?? (m.albumHeight / 2 - h / 2);
      const params = custom ? { file: custom } : svg ? { svg } : { emoji };
      if (color !== undefined || (finish !== undefined && finish !== null)) {
        if (!svg || !TINTABLE_STICKERS.has(svg)) throw new Error('color/finish only apply to tintable gold line-art stickers (list_catalog stickers → tintable).');
        applyArtArgs(params, { color, finish });
      }
      const id = randomUUID();
      p.decorations.push({ id, type: 'sticker', params, position: { x: px, y: py, width: w, height: h, rotation: 0 }, opacity: 1, blendMode: 'normal', zIndex: 400, visible: true, locked: false });
      return [txt(`Added ${custom ? `custom sticker ${path.basename(custom)}` : svg ? `sticker ${svg}` : `emoji ${emoji}`} at (${Math.round(px)}, ${Math.round(py)}), ${w}×${h} px (decoration id ${id}). Adjust with update_decoration.`)];
    });
  });

tool('list_custom_stickers', 'List the user\'s custom cutout stickers (~/PebbleAlbum/stickers, made with the app\'s Cutout studio or remove_background). Use a returned name with add_sticker {file}.',
  schema({}),
  async () => {
    const files = await listCustomStickerFiles();
    return [txt(files.map((f) => f.replace(/\.png$/i, '')))];
  });

tool('remove_background', 'AI-remove the background of a source photo (client-side model, no cloud API). Writes a transparent PNG to <sourceFolder>/cutouts/, registers it in the album, and returns its relative path — place it with place_image, or pass saveAsSticker:true to ALSO copy it into the custom sticker library for add_sticker. First run downloads the model (needs network once).',
  schema({ ...projProp, filename: { ...S.str, description: 'Source photo (from list_images).' }, saveAsSticker: S.bool }, ['project', 'filename']),
  async ({ project, filename, saveAsSticker }) => {
    const { proj, filePath } = await loadProject(project);
    const src = safeImagePath(proj, filename);
    let removeBackground;
    try { ({ removeBackground } = await import('@imgly/background-removal-node')); }
    catch { throw new Error('Background removal package not installed (npm i @imgly/background-removal-node in the app folder).'); }
    const blob = await removeBackground(src);
    const buf = Buffer.from(await blob.arrayBuffer());
    const dir = path.join(path.resolve(proj.meta.sourceFolder), 'cutouts');
    await fs.mkdir(dir, { recursive: true });
    const stem = path.basename(filename).replace(/\.[^.]+$/, '');
    let out = path.join(dir, `${stem}_cutout.png`); let i = 1;
    // eslint-disable-next-line no-await-in-loop
    while (await fs.access(out).then(() => true, () => false)) { out = path.join(dir, `${stem}_cutout_${i}.png`); i += 1; }
    await fs.writeFile(out, buf);
    const meta = await sharp(out).metadata();
    const rel = path.relative(path.resolve(proj.meta.sourceFolder), out).split(path.sep).join('/');
    proj.imageRegistry = proj.imageRegistry || [];
    proj.imageRegistry.push({
      filename: rel, relativePath: rel, absolutePath: out,
      width: meta.width || 0, height: meta.height || 0, fileSize: buf.length, mimeType: 'image/png',
      thumbnailPath: '', parsedLabels: {}, usedOnPages: [], skipped: false,
    });
    await saveProject(filePath, proj);
    let stickerNote = '';
    if (saveAsSticker) {
      const sdir = customStickersDir();
      await fs.mkdir(sdir, { recursive: true });
      let sp = path.join(sdir, `${stem}.png`); let j = 1;
      // eslint-disable-next-line no-await-in-loop
      while (await fs.access(sp).then(() => true, () => false)) { sp = path.join(sdir, `${stem}_${j}.png`); j += 1; }
      await fs.copyFile(out, sp);
      stickerNote = ` Also saved to the sticker library as "${path.basename(sp, '.png')}".`;
    }
    return [txt(`Background removed → ${rel} (${meta.width}×${meta.height}). Place it with place_image.${stickerNote}`)];
  });

function stickerDims(id) {
  try {
    const sf = stickerFile(id);
    if (sf && sf.mime === 'image/png') { // PNG: true size from the IHDR chunk
      const hd = fss.readFileSync(sf.file).subarray(0, 24);
      const w = hd.readUInt32BE(16); const h = hd.readUInt32BE(20);
      if (w > 0 && h > 0) return { w, h };
    }
    const raw = fss.readFileSync(path.join(ASSETS_DIR, 'sticker', `${safeAssetId(id)}.svg`), 'utf-8');
    const open = (raw.match(/<svg[^>]*>/i) || [''])[0];
    const w = Number((open.match(/\bwidth\s*=\s*"([\d.]+)"/i) || [])[1]);
    const h = Number((open.match(/\bheight\s*=\s*"([\d.]+)"/i) || [])[1]);
    if (w > 0 && h > 0) return { w, h };
  } catch { /* fallthrough */ }
  return { w: 100, h: 100 };
}

tool('remove_decoration', 'Remove a decoration or sticker by its id (from get_page).', schema({ ...projProp, ...pageProp, decorationId: S.str }, ['project', 'page', 'decorationId']),
  async ({ project, page, decorationId }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const n = p.decorations.length;
    p.decorations = p.decorations.filter((d) => d.id !== decorationId);
    if (p.decorations.length === n) throw new Error(`Decoration "${decorationId}" not found.`);
    return [txt('Removed decoration.')];
  }));

// ---- Text / proverbs ----------------------------------------------------
/** fontWeight arg → the app's FontWeight string: "normal" | "bold" | "100".."900". */
function normFontWeight(v) {
  if (v === 'normal' || v === 'bold') return v;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 100 || n > 900) throw new Error(`fontWeight must be 100–900, "normal" or "bold" — got "${v}".`);
  return String(clamp(Math.round(n / 100) * 100, 100, 900));
}
const TEXT_TRANSFORMS = ['none', 'uppercase', 'lowercase', 'capitalize'];
function normTextTransform(v) {
  if (!TEXT_TRANSFORMS.includes(v)) throw new Error(`textTransform must be one of ${TEXT_TRANSFORMS.join(' | ')}.`);
  return v;
}
/** Recompute a block's box height from fontSize × (wrapped) lines × lineHeight. */
function fitTextHeight(tb) {
  tb.position.height = RF.textBoxHeight(tb.content, tb.style, tb.position.width, fontCategory(tb.style.fontFamily)).height;
}
function makeTextBlock(proj, a) {
  const m = proj.meta; const th = themeById(m.theme);
  const tb = {
    id: randomUUID(), content: a.content || '', type: a.type || 'custom',
    position: { x: a.x ?? m.albumWidth * 0.1, y: a.y ?? m.albumHeight * 0.8, width: a.width ?? m.albumWidth * 0.8, height: Math.round(m.albumHeight * 0.08), rotation: a.rotation ?? 0 },
    style: { fontFamily: a.fontFamily || th?.fonts?.display || 'Playfair Display', fontSize: a.fontSize || Math.round(m.albumHeight * 0.035), fontWeight: a.bold ? 'bold' : 'normal', fontStyle: a.italic ? 'italic' : 'normal', color: a.color || th?.colors?.text || '#222222', align: a.align || 'center', letterSpacing: a.letterSpacing ?? 0, lineHeight: a.lineHeight ?? 1.3, textTransform: 'none', opacity: 1 },
    zIndex: 300, visible: true, locked: false,
  };
  if (a.fontWeight !== undefined) tb.style.fontWeight = normFontWeight(a.fontWeight);
  if (a.textTransform !== undefined) tb.style.textTransform = normTextTransform(a.textTransform);
  applyTextLegibility(tb.style, a);
  fitTextHeight(tb);
  return tb;
}
/** Apply the optional legibility kit (plate / outline / shadow) to a text style. */
function applyTextLegibility(style, a) {
  // captionSafe = a guaranteed-readable combo for text over busy photos.
  if (a.captionSafe) {
    if (!a.color) style.color = '#ffffff';
    style.background = a.background || 'rgba(0,0,0,0.6)';
    style.textStroke = { width: 2, color: '#000000' };
    style.textShadow = { offsetX: 0, offsetY: 2, blur: 6, spread: 0, color: '#000000', opacity: 0.7 };
  }
  if (a.background !== undefined) style.background = a.background || undefined;
  if (a.strokeWidth !== undefined || a.strokeColor !== undefined) {
    style.textStroke = (a.strokeWidth ?? 0) > 0 ? { width: a.strokeWidth ?? 2, color: a.strokeColor || '#000000' } : undefined;
  }
  if (a.shadow !== undefined) style.textShadow = a.shadow ? { offsetX: 0, offsetY: 2, blur: 6, spread: 0, color: '#000000', opacity: 0.6 } : undefined;
}
const TEXT_WEIGHT_PROP = { type: ['number', 'string'], description: 'Font weight 100–900, or "normal" / "bold".' };
const TEXT_TRANSFORM_PROP = { type: 'string', enum: TEXT_TRANSFORMS, description: 'none | uppercase (| lowercase | capitalize)' };
tool('add_text', 'Add a text block. type: custom|title|caption|date|proverb. Style with fontFamily (see catalog fonts), fontSize, color, align, italic, bold, fontWeight (100–900 or "normal"/"bold"; overrides bold), textTransform (none|uppercase|lowercase|capitalize — stored on the block; render_page applies it), letterSpacing (em/100 per unit: 10 ≈ 0.1em), lineHeight, rotation, curve (curved/bent text: −100..100, + arcs up, − arcs down, ±100 ≈ full circle), position x,y,width (album px); the block height is computed from fontSize × wrapped lines × lineHeight. Returns the new text id. Over a photo, set captionSafe:true for a guaranteed-readable look (white text + dark plate + outline + shadow) — or tune background (plate colour), strokeWidth+strokeColor (outline), shadow:true individually.',
  schema({ ...projProp, ...pageProp, content: S.str, type: S.str, x: S.num, y: S.num, width: S.num, fontFamily: S.str, fontSize: S.num, color: S.str, align: S.str, italic: S.bool, bold: S.bool, letterSpacing: S.num, lineHeight: S.num, rotation: S.num, fontWeight: TEXT_WEIGHT_PROP, textTransform: TEXT_TRANSFORM_PROP, curve: { ...S.num, description: 'Curved text bend −100..100 (0 = straight)' }, captionSafe: S.bool, background: S.str, strokeWidth: S.num, strokeColor: S.str, shadow: S.bool }, ['project', 'page', 'content']),
  async (a) => edit(a.project, (proj) => {
    const p = photoPage(proj, a.page); const tb = makeTextBlock(proj, a); p.textBlocks.push(tb);
    if (a.curve !== undefined) tb.style.curve = clamp(a.curve, -100, 100);
    return [txt(`Added ${tb.type} text (id ${tb.id}), box ${Math.round(tb.position.width)}×${tb.position.height} px at (${Math.round(tb.position.x)}, ${Math.round(tb.position.y)}).`)];
  }));

tool('add_proverb', 'Add a movable proverb text block to a page (a styled text block of type "proverb").',
  schema({ ...projProp, ...pageProp, text: S.str }, ['project', 'page', 'text']),
  async ({ project, page, text }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const tb = makeTextBlock(proj, { content: text, type: 'proverb', italic: true });
    p.textBlocks.push(tb);
    return [txt(`Added proverb (id ${tb.id}).`)];
  }));

tool('set_page_proverb', 'Set the page-level proverb text (auto-renders centred near the bottom). It is suppressed if the page has a proverb text block — for a movable/styled quote use add_proverb instead.',
  schema({ ...projProp, ...pageProp, text: S.str }, ['project', 'page', 'text']),
  async ({ project, page, text }) => edit(project, (proj) => { photoPage(proj, page).proverb = text; return [txt('Page proverb set.')]; }));

tool('clear_proverb', 'Clear the page-level proverb field (does not touch proverb text blocks — remove those with remove_text).',
  schema({ ...projProp, ...pageProp }, ['project', 'page']),
  async ({ project, page }) => edit(project, (proj) => { photoPage(proj, page).proverb = undefined; return [txt('Page proverb cleared.')]; }));

tool('update_text', 'Update a text block by id. Any of: content, fontFamily, fontSize, color, align, italic, bold, fontWeight (100–900 | normal | bold), textTransform (none|uppercase|…), letterSpacing, lineHeight, opacity(0–1), rotation, x, y, width, curve (curved/bent text −100..100, 0 = straight). The box height is recomputed from fontSize × lines × lineHeight. Legibility: background (plate colour, "" to clear), strokeWidth+strokeColor (outline; width 0 clears), shadow(true/false).',
  schema({ ...projProp, ...pageProp, textId: S.str, content: S.str, fontFamily: S.str, fontSize: S.num, color: S.str, align: S.str, italic: S.bool, bold: S.bool, letterSpacing: S.num, lineHeight: S.num, opacity: S.num, rotation: S.num, x: S.num, y: S.num, width: S.num, fontWeight: TEXT_WEIGHT_PROP, textTransform: TEXT_TRANSFORM_PROP, curve: { ...S.num, description: 'Curved text bend −100..100 (0 = straight)' }, captionSafe: S.bool, background: S.str, strokeWidth: S.num, strokeColor: S.str, shadow: S.bool }, ['project', 'page', 'textId']),
  async (a) => edit(a.project, (proj) => {
    const p = photoPage(proj, a.page); const tb = (p.textBlocks || []).find((t) => t.id === a.textId);
    if (!tb) throw new Error(`Text "${a.textId}" not found.`);
    if (a.content !== undefined) tb.content = a.content;
    if (a.fontFamily !== undefined) tb.style.fontFamily = a.fontFamily;
    if (a.fontSize !== undefined) tb.style.fontSize = a.fontSize;
    if (a.color !== undefined) tb.style.color = a.color;
    if (a.align !== undefined) tb.style.align = a.align;
    if (a.italic !== undefined) tb.style.fontStyle = a.italic ? 'italic' : 'normal';
    if (a.bold !== undefined) tb.style.fontWeight = a.bold ? 'bold' : 'normal';
    if (a.fontWeight !== undefined) tb.style.fontWeight = normFontWeight(a.fontWeight);
    if (a.textTransform !== undefined) tb.style.textTransform = normTextTransform(a.textTransform);
    if (a.letterSpacing !== undefined) tb.style.letterSpacing = a.letterSpacing;
    if (a.lineHeight !== undefined) tb.style.lineHeight = a.lineHeight;
    if (a.opacity !== undefined) tb.style.opacity = clamp(a.opacity, 0, 1);
    if (a.rotation !== undefined) tb.position.rotation = a.rotation;
    if (a.x !== undefined) tb.position.x = a.x;
    if (a.y !== undefined) tb.position.y = a.y;
    if (a.width !== undefined) tb.position.width = a.width;
    if (a.curve !== undefined) tb.style.curve = a.curve === 0 ? undefined : clamp(a.curve, -100, 100);
    applyTextLegibility(tb.style, a);
    fitTextHeight(tb);
    return [txt(`Updated text ${a.textId} (box ${Math.round(tb.position.width)}×${tb.position.height} px).`)];
  }));

tool('remove_text', 'Remove a text block by id.', schema({ ...projProp, ...pageProp, textId: S.str }, ['project', 'page', 'textId']),
  async ({ project, page, textId }) => edit(project, (proj) => {
    const p = photoPage(proj, page); const n = p.textBlocks.length;
    p.textBlocks = p.textBlocks.filter((t) => t.id !== textId);
    if (p.textBlocks.length === n) throw new Error(`Text "${textId}" not found.`);
    return [txt('Removed text.')];
  }));

// ---- Album / theme ------------------------------------------------------
tool('set_theme', 'Change the album theme (affects default colours, fonts, page backgrounds). themeId from list_catalog themes.',
  schema({ ...projProp, themeId: S.str }, ['project', 'themeId']),
  async ({ project, themeId }) => edit(project, (proj) => {
    if (!themeById(themeId) || THEMES.findIndex((t) => t.id === themeId) < 0) throw new Error(`Unknown themeId "${themeId}". See list_catalog themes.`);
    proj.meta.theme = themeId;
    return [txt(`Theme set to ${themeId}.`)];
  }));

tool('update_album', 'Update album metadata: name, coverTitle, coverSubtitle, coverDate, pageBackgroundColor. Slideshow: slideshowInterval (default seconds per page, 1–60), pageTurnStyle (curl|slide|push|fade|zoom|flip_up|hard), pageTurnSpeed (slow|normal|fast), slideshowMusic (DEPRECATED: an ordered array of music-library paths from list_music; it is no longer played as a playlist — it is converted into Audio-tab clips when the album is next opened in the editor; [] = none).',
  schema({ ...projProp, name: S.str, coverTitle: S.str, coverSubtitle: S.str, coverDate: S.str, pageBackgroundColor: S.str, slideshowInterval: S.num, pageTurnStyle: S.str, pageTurnSpeed: S.str, slideshowMusic: { type: 'array', items: { type: 'string' }, description: 'DEPRECATED. Ordered music-library paths (see list_music); converted into Audio-tab clips when the album is next opened in the editor.' } }, ['project']),
  async (a) => edit(a.project, (proj) => {
    // Renamed: AI versions and decisions are kept by album name — remember the old one (aiFiles.mjs reviewOf).
    if (typeof a.name === 'string' && a.name !== proj.meta.name && proj.meta.name) {
      proj.meta.formerNames = [...(proj.meta.formerNames || []), { name: proj.meta.name, until: new Date().toISOString() }].slice(-20);
    }
    for (const k of ['name', 'coverTitle', 'coverSubtitle', 'coverDate', 'pageBackgroundColor']) if (a[k] !== undefined) proj.meta[k] = a[k];
    if (a.slideshowInterval !== undefined) proj.meta.slideshowInterval = clamp(a.slideshowInterval, 1, 60);
    if (a.pageTurnStyle !== undefined) {
      const styles = ['curl', 'slide', 'push', 'fade', 'zoom', 'flip_up', 'hard'];
      if (!styles.includes(a.pageTurnStyle)) throw new Error(`Unknown pageTurnStyle. Valid: ${styles.join(', ')}.`);
      proj.meta.pageTurnStyle = a.pageTurnStyle;
    }
    if (a.pageTurnSpeed !== undefined) {
      if (!['slow', 'normal', 'fast'].includes(a.pageTurnSpeed)) throw new Error('pageTurnSpeed must be slow|normal|fast.');
      proj.meta.pageTurnSpeed = a.pageTurnSpeed;
    }
    if (a.slideshowMusic !== undefined) proj.meta.slideshowMusic = (a.slideshowMusic || []).filter((p) => typeof p === 'string');
    return [txt('Album metadata updated.')];
  }));

tool('list_music', 'List available slideshow music: the app\'s bundled royalty-free tracks + the user\'s ~/PebbleAlbum/music library. Use the returned paths with update_album {slideshowMusic} (deprecated: converted into Audio-tab clips when the album is next opened in the editor).',
  schema({}),
  async () => {
    const dirs = [
      { dir: path.join(APP_ROOT, 'assets', 'music'), source: 'bundled' },
      { dir: path.join(os.homedir(), 'PebbleAlbum', 'music'), source: 'library' },
    ];
    const out = [];
    for (const { dir, source } of dirs) {
      let files = [];
      // eslint-disable-next-line no-await-in-loop
      try { files = await fs.readdir(dir); } catch { files = []; }
      for (const f of files) {
        if (!/\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(f)) continue;
        out.push({ path: path.join(dir, f), name: path.basename(f).replace(/\.[^.]+$/, '').replace(/_/g, ' '), source });
      }
    }
    return [txt(out)];
  });

// ---- Duplicate Folder Finder --------------------------------------------
// Standalone (Node built-ins only) re-implementation of the app's folder-dup
// engine so an agent has parity with the UI tool. Metadata-only matching,
// inverted-index pair counting + bottom-up roll-up, containment-on-smaller
// similarity, and outermost-only suppression (same semantics as FolderDupView).
const DUP_JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized', 'Icon']);
const DUP_SYSDIRS = new Set(['.git', 'node_modules', '.Trash', '.Trashes', '.Spotlight-V100', '.fseventsd', '$RECYCLE.BIN', 'System Volume Information', '.TemporaryItems', '.DocumentRevisions-V100', '.cache', '.npm']);
const DUP_PACK = 4194304;

async function dupWalk(roots, skipSys) {
  const dirs = [];
  const push = (r) => { const id = dirs.length; dirs.push({ id, ...r }); return id; };
  let frontier = [];
  for (let r = 0; r < roots.length; r += 1) {
    const abs = path.resolve(roots[r]);
    try { await fs.stat(abs); } catch { continue; } // eslint-disable-line no-await-in-loop
    const id = push({ path: abs, parent: -1, root: r, depth: 0, files: [] });
    frontier.push({ id, abs, root: r, depth: 0 });
  }
  while (frontier.length) {
    const next = [];
    for (let i = 0; i < frontier.length; i += 48) {
      const batch = frontier.slice(i, i + 48);
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(batch.map(async (job) => {
        let ents;
        try { ents = await fs.readdir(job.abs, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const cAbs = path.join(job.abs, e.name);
          if (e.isDirectory()) {
            if (skipSys && DUP_SYSDIRS.has(e.name)) continue;
            const cid = push({ path: cAbs, parent: job.id, root: job.root, depth: job.depth + 1, files: [] });
            next.push({ id: cid, abs: cAbs, root: job.root, depth: job.depth + 1 });
          } else if (e.isFile() && !DUP_JUNK.has(e.name)) {
            try { const st = await fs.stat(cAbs); dirs[job.id].files.push({ name: e.name, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* gone */ }
          }
        }
      }));
    }
    frontier = next;
  }
  return dirs;
}

function dupKey(f, by) {
  const n = f.name.toLowerCase(); const d = Math.round(f.mtimeMs / 2000);
  return by === 'name' ? n : by === 'name_size' ? `${n} ${f.size}` : by === 'name_date_size' ? `${n} ${d} ${f.size}` : `${n} ${d}`;
}

tool('find_duplicate_folders', 'Find duplicate FOLDERS and files across one or many root folders (even whole drives), metadata-only (never content). matchBy: name|name_date|name_size|name_date_size (default name_date). A folder pair is a duplicate when sharedFiles / min(recursiveFilesA, recursiveFilesB) ≥ threshold (default 0.7; containment on the smaller/contained folder). Whole duplicated trees roll up into one outermost pair; child pairs and files inside a shown duplicate folder are suppressed. Each pair is tagged within (same root) or across (different roots). Returns the outermost duplicate folder pairs (duplicate side first) + stray duplicate-file groups + stats. Use to spot redundant backup copies to delete.',
  schema({
    roots: { type: 'array', items: { type: 'string' }, description: 'Absolute folder paths to scan/compare.' },
    threshold: { ...S.num, description: 'Similarity 0..1 (default 0.7).' },
    matchBy: { ...S.str, description: 'name | name_date | name_size | name_date_size' },
    skipSystemDirs: { ...S.bool, description: 'Skip .git/node_modules/system dirs + junk files (default true).' },
    maxResults: { ...S.int, description: 'Max folder pairs to return (default 100).' },
  }, ['roots']),
  async ({ roots, threshold = 0.7, matchBy = 'name_date', skipSystemDirs = true, maxResults = 100 }) => {
    if (!Array.isArray(roots) || !roots.length) throw new Error('Provide roots: an array of folder paths.');
    const dirs = await dupWalk(roots, skipSystemDirs !== false);
    const n = dirs.length;
    // Recursive file counts (deepest-first).
    const order = dirs.map((d) => d.id).sort((a, b) => dirs[b].depth - dirs[a].depth);
    const recFiles = new Float64Array(n);
    for (const id of order) recFiles[id] += dirs[id].files.length;
    for (const id of order) { const p = dirs[id].parent; if (p >= 0) recFiles[p] += recFiles[id]; }
    // Inverted index.
    const index = new Map();
    for (const d of dirs) for (const f of d.files) {
      const k = dupKey(f, matchBy); const a = index.get(k);
      if (a) { if (a[a.length - 1] !== d.id) a.push(d.id); } else index.set(k, [d.id]);
    }
    // Direct pair counts (hot-key capped).
    const pack = (a, b) => (a < b ? a * DUP_PACK + b : b * DUP_PACK + a);
    const direct = new Map();
    for (const ids of index.values()) {
      const list = ids.length > 1 ? [...new Set(ids)] : ids;
      if (list.length < 2 || list.length > 256) continue;
      for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) { const k = pack(list[i], list[j]); direct.set(k, (direct.get(k) ?? 0) + 1); }
    }
    // Roll-up (depth-bucketed).
    const rec = new Map(direct);
    const pd = (p) => Math.max(dirs[Math.floor(p / DUP_PACK)].depth, dirs[p % DUP_PACK].depth);
    const buckets = new Map(); let maxD = 0;
    const bAdd = (p) => { const d = pd(p); if (d > maxD) maxD = d; let s = buckets.get(d); if (!s) { s = new Set(); buckets.set(d, s); } s.add(p); };
    for (const p of rec.keys()) bAdd(p);
    for (let d = maxD; d >= 1; d -= 1) { const s = buckets.get(d); if (!s) continue; for (const p of s) { const pa = dirs[Math.floor(p / DUP_PACK)].parent; const pb = dirs[p % DUP_PACK].parent; if (pa < 0 || pb < 0 || pa === pb) continue; const pp = pack(pa, pb); const had = rec.has(pp); rec.set(pp, (rec.get(pp) ?? 0) + (rec.get(p) ?? 0)); if (!had) bAdd(pp); } }
    const isAnc = (anc, node) => { let c = dirs[node].parent; while (c >= 0) { if (c === anc) return true; c = dirs[c].parent; } return false; };
    // Candidate pairs ≥ threshold.
    const cand = [];
    for (const [p, rs] of rec) {
      const a = Math.floor(p / DUP_PACK); const b = p % DUP_PACK;
      if (isAnc(a, b) || isAnc(b, a)) continue;
      const minRec = Math.min(recFiles[a], recFiles[b]); if (minRec <= 0) continue;
      const shared = Math.min(rs, minRec); const sim = shared / minRec;
      if (sim < threshold) continue;
      cand.push({ a, b, sim, shared, dmin: Math.min(dirs[a].depth, dirs[b].depth) });
    }
    // Outermost-only suppression.
    cand.sort((x, y) => x.dmin - y.dmin || y.sim - x.sim);
    const accepted = []; const pairs = [];
    for (const c of cand) {
      if (accepted.some((q) => (isAnc(q.a, c.a) && isAnc(q.b, c.b)) || (isAnc(q.a, c.b) && isAnc(q.b, c.a)))) continue;
      accepted.push({ a: c.a, b: c.b });
      const fa = dirs[c.a]; const fb = dirs[c.b];
      const [small, big] = recFiles[c.a] <= recFiles[c.b] ? [c.a, c.b] : [c.b, c.a];
      pairs.push({
        similarity: Math.round(c.sim * 100), shared: c.shared,
        duplicate: dirs[small].path, duplicateFiles: recFiles[small],
        alsoIn: dirs[big].path, alsoInFiles: recFiles[big],
        scope: fa.root === fb.root ? 'within' : 'across',
      });
    }
    // Stray duplicate files (not inside a shown duplicate folder's smaller side).
    const shownSmall = new Set(accepted.map((q) => (recFiles[q.a] <= recFiles[q.b] ? q.a : q.b)));
    const underShown = (id) => { let c = id; while (c >= 0) { if (shownSmall.has(c)) return true; c = dirs[c].parent; } return false; };
    let strayFiles = 0;
    for (const ids of index.values()) { const list = [...new Set(ids)].filter((id) => !underShown(id)); if (list.length >= 2) strayFiles += 1; }
    return [txt({
      stats: { folders: n, files: dirs.reduce((s, d) => s + d.files.length, 0), duplicateFolderPairs: pairs.length, strayDuplicateFileGroups: strayFiles, threshold, matchBy },
      duplicateFolders: pairs.slice(0, maxResults),
    })];
  });

// ---- AI Enhance (identity-safe re-imagining) — see mcp/enhance/tools.mjs ----
registerEnhanceTools({ tool, schema, S, projProp, txt, imageContent, loadProject, saveProject, safeImagePath, imgRecord, clamp, toInt, PEBBLE_HOME, log });

// ---------------------------------------------------------------------------
// JSON-RPC over stdio (newline-delimited).
// ---------------------------------------------------------------------------
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
function send(msg) { process.stdout.write(`${JSON.stringify(msg)}\n`); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handleMessage(msg) {
  const { id, method, params } = msg;
  if (method === undefined) return; // a response, ignore
  try {
    if (method === 'initialize') {
      reply(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: 'PebbleAlbum album-design tools. Call pebble_guide first, then list_projects / get_project. Use render_page and view_image to SEE results (low-res to save cost).',
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method === 'ping') { reply(id, {}); return; }
    if (method === 'tools/list') { reply(id, { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }); return; }
    if (method === 'tools/call') {
      const t = TOOL_MAP.get(params?.name);
      if (!t) { replyError(id, -32602, `Unknown tool: ${params?.name}`); return; }
      try {
        // Progress only for a client that asked for it (a progressToken).
        const progressToken = params._meta?.progressToken;
        let last = -1; // the spec wants an ever-growing number: repeats of a stage count up in 0.001 steps
        const progress = progressToken === undefined ? () => {} : (stage, message) => {
          last = Math.max(stage, last + 0.001);
          send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: last, message } });
        };
        const content = await t.handler(params.arguments || {}, { progress });
        reply(id, { content, isError: false });
      } catch (err) {
        log(`tool ${params?.name} error:`, err?.message);
        reply(id, { content: [txt(`Error: ${err?.message || String(err)}`)], isError: true });
      }
      return;
    }
    if (id !== undefined) replyError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    log('handler error:', err?.message);
    if (id !== undefined) replyError(id, -32603, `Internal error: ${err?.message || String(err)}`);
  }
}

function main() {
  log(`starting (home=${PEBBLE_HOME}, appRoot=${APP_ROOT}, layouts=${LAYOUTS.length}, themes=${THEMES.length}, tools=${TOOLS.length})`);
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch { log('bad JSON line ignored'); return; }
    if (Array.isArray(msg)) msg.forEach((m) => handleMessage(m)); else handleMessage(msg);
  });
  // Stopped (stdin closed / SIGTERM): an image provider's MCP connector may be running — end it too.
  let ending = false;
  const shutdown = () => { if (ending) return; ending = true; closeAllMcpClients().finally(() => process.exit(0)); };
  rl.on('close', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
main();
