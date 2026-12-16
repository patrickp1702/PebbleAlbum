/**
 * enhanceJobs.ts — the AI Enhance studio's in-app batch generator (no agent needed).
 * -----------------------------------------------------------------------------
 * "Generate" in the studio sends the selected photos (each with its own prompt or
 * the shared one) and a variation count. ONE job runs at a time, in the main
 * process, one generation after another — so it keeps going while the user
 * leaves the studio, and the studio re-attaches to it (`enhance:jobState`) when
 * it comes back. Progress is broadcast to every window as `enhance:job`.
 *
 * "Merge" sends 2–6 selected photos together with one prompt (one task, one request) and
 * writes `<folder>/ai-generated/merged-<photo1>+<photo2>+…__aiNN.<ext>` — in AI Enhance a
 * version of photo 1; in the album a photo of its own (Unused).
 *
 * Each result is written straight into `<folder>/ai-generated/<stem>__aiNN.<ext>`
 * (mcp/enhance/aiFiles.mjs) with a sidecar entry (source photo, prompt, provider).
 * The job never touches the .pebble: the folder is the record of results, so a
 * crash or a closed app loses at most the generation that was in flight.
 *
 * Also here: listing results, moving a result to the Trash, saving an Image Editor
 * output into `ai-edited/`, and ImageRecords for arbitrary files of a folder.
 */
import { ipcMain, BrowserWindow, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { pebbleRoot } from './project.ipc';
import { buildImageRecord } from './folder.ipc';
import { readProviderConfig } from '../../mcp/enhance/providerConfig';
import { generateImage } from '../../mcp/enhance/providers';
import { runOnServer } from '../../mcp/agent/runner';
import { GEN_DIR, EDIT_DIR, stemOf, mergeStem, isMergedName, parseResultName, readSidecar, reserveName, updateSidecar, listResults, writeResultFile } from '../../mcp/enhance/aiFiles';
import type { AiProviderConfig, EnhanceJobRequest, EnhanceJobState, EnhanceResultFile, ImageRecordLite } from '../../src/types/ipc.types';
import type { ImageRecord } from '../../src/types/pebble.types';

const SEND_MAX = 2048;
let job: EnhanceJobState | null = null;
/** MCP server the running job generates through (null = an HTTP API or no job). */
let jobMcpServer: string | null = null;

/** The MCP server an active Enhance job is using (one browser tab: the Album agent refuses it meanwhile). */
export function activeEnhanceMcpServer(): string | null {
  return job && (job.state === 'running' || job.state === 'paused' || job.state === 'stopping') ? jobMcpServer : null;
}
/** The album the running job's versions are for (sidecar `album`). */
let jobAlbum: string | undefined;
const control = { pause: false, stop: false };

function broadcast(): void {
  if (!job) return;
  const snapshot = JSON.parse(JSON.stringify(job)) as EnhanceJobState;
  for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('enhance:job', snapshot); } catch { /* closing */ } }
}

function providerLabel(cfg: AiProviderConfig): string {
  if (cfg.provider === 'mcp') return `${cfg.mcp?.server ?? 'MCP'} · ${cfg.mcp?.tool ?? ''}`;
  return `${cfg.provider} · ${cfg.model}`;
}

/** Inside `<folder>/ai-generated` or `ai-edited` (and nowhere else)? */
function insideResults(folder: string, abs: string): boolean {
  const f = path.resolve(folder); const a = path.resolve(abs);
  return [GEN_DIR, EDIT_DIR].some((d) => a.startsWith(path.join(f, d) + path.sep));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function generateOne(cfg: AiProviderConfig, folder: string, filename: string, prompt: string, identityText: string, album?: string, sources?: string[]): Promise<string> {
  const sendMime = cfg.provider === 'gemini' || cfg.provider === 'mcp' ? 'image/jpeg' : 'image/png';
  const merge = !!sources && sources.length > 1;
  // Merge: several photos in one request — a little smaller each, so the request stays light.
  const side = merge ? 1536 : SEND_MAX;
  const load = async (rel: string) => {
    let pipe = sharp(path.join(folder, rel)).rotate().resize(side, side, { fit: 'inside', withoutEnlargement: true }).removeAlpha();
    pipe = sendMime === 'image/jpeg' ? pipe.jpeg({ quality: 92 }) : pipe.png();
    return pipe.toBuffer();
  };
  const images = merge ? await Promise.all(sources!.map(load)) : [await load(filename)];
  const image = images[0];
  const lead = merge
    ? `You are given ${images.length} photos, in this order: ${images.map((_, k) => `photo ${k + 1}`).join(', ')}. Combine them into ONE new photograph as described:\n\n`
    : '';
  const fullPrompt = `${lead}${identityText.trim() ? `${prompt.trim()}\n\n${identityText.trim()}` : prompt.trim()}`;
  const gen = await generateImage(cfg, { image, ...(merge ? { images } : {}), mime: sendMime, prompt: fullPrompt }, {
    home: pebbleRoot(),
    onStatus: (m) => { if (job?.current) { job.current.message = m; broadcast(); } },
  });
  const ext = /jpe?g/i.test(gen.mime) ? 'jpg' : /webp/i.test(gen.mime) ? 'webp' : 'png';
  // A merge: ai-generated/merged-<photo1>+<photo2>+…__aiNN — every source in the name.
  const dir = GEN_DIR;
  const dirAbs = path.join(folder, dir);
  const { abs, file } = await reserveName(dirAbs, merge ? mergeStem(sources!) : stemOf(filename), 'ai', ext);
  await writeResultFile(abs, gen.buffer); // temp + rename: a scan never sees it half-written
  await updateSidecar(dirAbs, (files: Record<string, unknown>) => {
    files[file] = { source: filename, prompt: prompt.trim(), identity: !!identityText.trim(), provider: providerLabel(cfg), model: gen.model, width: gen.width, height: gen.height, ...(merge ? { merged: sources } : {}), ...(album ? { album } : {}), createdAt: new Date().toISOString() };
  });
  return `${dir}/${file}`;
}

async function run(): Promise<void> {
  const j = job!;
  let cfg: AiProviderConfig | null = null;
  try { cfg = await readProviderConfig(pebbleRoot()); } catch (e) { j.error = (e as Error).message; }
  if (!cfg) {
    j.state = 'failed'; j.error = j.error || 'No Image API saved — set one up in the Image API card first.'; j.endedAt = new Date().toISOString();
    broadcast(); return;
  }
  j.provider = providerLabel(cfg);
  // The Album agent drives the same browser tab through this MCP server: never both at once.
  const agentRun = cfg.provider === 'mcp' && cfg.mcp?.server ? runOnServer(cfg.mcp.server)?.albumName : null;
  if (agentRun) {
    j.state = 'failed'; j.error = `The AI agent is working on ${agentRun} through the same MCP server — wait for it or stop it, then start again.`; j.endedAt = new Date().toISOString();
    broadcast(); return;
  }
  jobMcpServer = cfg.provider === 'mcp' ? cfg.mcp?.server ?? null : null;
  broadcast();
  for (const t of j.tasks) {
    if (control.stop) break;
    t.status = 'running'; t.startedAt = new Date().toISOString();
    for (let v = 0; v < j.variations; v += 1) {
      while (control.pause && !control.stop) {
        if (j.state !== 'paused') { j.state = 'paused'; broadcast(); }
        // eslint-disable-next-line no-await-in-loop
        await sleep(300);
      }
      if (control.stop) break;
      j.state = 'running';
      j.current = { filename: t.filename, variation: v + 1, message: t.sources && t.sources.length > 1 ? `Merging ${t.sources.length} photos…` : 'Preparing the photo…', startedAt: new Date().toISOString() };
      broadcast();
      try {
        // eslint-disable-next-line no-await-in-loop
        const rel = await generateOne(cfg, j.folder, t.filename, t.prompt, j.identityText, jobAlbum, t.sources);
        t.outputs.push(rel); j.done += 1;
      } catch (e) {
        t.errors.push(String((e as Error).message || e).slice(0, 400)); j.failed += 1;
      }
      broadcast();
    }
    t.status = control.stop && t.outputs.length + t.errors.length < j.variations ? 'stopped' : t.outputs.length ? 'done' : 'failed';
    t.endedAt = new Date().toISOString();
  }
  for (const t of j.tasks) if (t.status === 'queued') t.status = 'stopped';
  j.current = null;
  j.state = control.stop ? 'stopped' : 'done';
  j.endedAt = new Date().toISOString();
  broadcast();
}

function lite(r: ImageRecord): ImageRecordLite {
  return { ...r, relativePath: r.relativePath.split(path.sep).join('/') };
}

export function registerEnhanceJobIpc(): void {
  ipcMain.handle('enhance:jobState', (): EnhanceJobState | null => job);

  ipcMain.handle('enhance:jobStart', (_e, req: EnhanceJobRequest): EnhanceJobState => {
    if (job && (job.state === 'running' || job.state === 'paused')) throw new Error('A generation run is already in progress — stop it first or wait for it to finish.');
    const items = (req.items || []).filter((i) => i && i.filename && String(i.prompt || '').trim());
    if (!items.length) throw new Error('Nothing to generate: select photos and write a prompt.');
    const variations = Math.max(1, Math.min(8, Math.round(Number(req.variations) || 1)));
    if (req.merge && (items.length < 2 || items.length > 6)) throw new Error('Merge takes 2 to 6 photos.');
    control.pause = false; control.stop = false;
    jobAlbum = typeof req.album === 'string' && req.album.trim() ? req.album.trim().slice(0, 200) : undefined;
    job = {
      id: `job_${Date.now()}`, folder: path.resolve(req.folder), state: 'running', variations, identityText: String(req.identityText || ''),
      total: (req.merge ? 1 : items.length) * variations, done: 0, failed: 0, provider: '', current: null, error: null,
      tasks: req.merge
        // Merge: ONE task — all photos together, saved as an AI version of the first.
        ? [{ filename: items[0].filename, prompt: String(items[0].prompt), status: 'queued', outputs: [], errors: [], sources: items.map((i) => i.filename) }]
        : items.map((i) => ({ filename: i.filename, prompt: String(i.prompt), status: 'queued', outputs: [], errors: [] })),
      startedAt: new Date().toISOString(), endedAt: null,
    };
    void run().catch((e) => { if (job) { job.state = 'failed'; job.error = (e as Error).message; job.current = null; broadcast(); } });
    return job;
  });

  ipcMain.handle('enhance:jobControl', (_e, action: 'pause' | 'resume' | 'stop'): EnhanceJobState | null => {
    if (!job) return null;
    if (action === 'pause') control.pause = true;
    else if (action === 'resume') { control.pause = false; if (job.state === 'paused') job.state = 'running'; }
    else if (action === 'stop') { control.stop = true; control.pause = false; if (job.state === 'paused' || job.state === 'running') job.state = 'stopping'; }
    broadcast();
    return job;
  });

  ipcMain.handle('enhance:jobDismiss', (): null => {
    if (job && job.state !== 'running' && job.state !== 'paused' && job.state !== 'stopping') job = null;
    return null;
  });

  ipcMain.handle('enhance:results', (_e, folder: string): Promise<EnhanceResultFile[]> => listResults(folder));

  /** Move a generated / edited file to the OS Trash (recoverable). Only result files. */
  ipcMain.handle('enhance:trashResult', async (_e, folder: string, abs: string): Promise<void> => {
    if (!insideResults(folder, abs)) throw new Error('Only files in ai-generated/ or ai-edited/ can be removed here.');
    await shell.trashItem(abs);
    const dir = path.dirname(abs); const file = path.basename(abs);
    await updateSidecar(dir, (files: Record<string, unknown>) => { delete files[file]; }).catch(() => {});
  });

  /** Image Editor → `<folder>/ai-edited/<stem>__editNN.<ext>`. */
  ipcMain.handle('enhance:saveEdited', async (_e, folder: string, sourceRel: string, dataUrl: string, meta?: { from?: string; format?: 'png' | 'jpg'; quality?: number; album?: string }): Promise<EnhanceResultFile> => {
    const m = /^data:image\/[a-z+]+;base64,(.+)$/i.exec(String(dataUrl || ''));
    if (!m) throw new Error('Nothing to save (no image data).');
    let buf: Buffer = Buffer.from(m[1], 'base64');
    const format = meta?.format === 'jpg' ? 'jpg' : 'png';
    buf = format === 'jpg'
      ? await sharp(buf).flatten({ background: '#ffffff' }).jpeg({ quality: Math.max(50, Math.min(100, Math.round(meta?.quality ?? 92))), chromaSubsampling: '4:4:4' }).toBuffer()
      : await sharp(buf).png().toBuffer();
    const dirAbs = path.join(path.resolve(folder), EDIT_DIR);
    // An edit of a MERGED picture keeps its name (merged-<photo1>+<photo2>…__editNN) and sources.
    let stem = stemOf(sourceRel); let merged: string[] | undefined;
    if (meta?.from && isMergedName(meta.from)) {
      stem = parseResultName(meta.from)?.stem ?? stem;
      const side = await readSidecar(path.dirname(path.resolve(folder, meta.from)));
      const m = side.files[path.basename(meta.from)]?.merged;
      if (Array.isArray(m)) merged = m.map(String);
    }
    const { abs, file, n } = await reserveName(dirAbs, stem, 'edit', format);
    await writeResultFile(abs, buf);
    const createdAt = new Date().toISOString();
    const album = typeof meta?.album === 'string' && meta.album.trim() ? meta.album.trim().slice(0, 200) : undefined;
    await updateSidecar(dirAbs, (files: Record<string, unknown>) => { files[file] = { source: sourceRel, from: meta?.from, ...(merged ? { merged } : {}), ...(album ? { album } : {}), createdAt }; });
    return { kind: 'edit', file, relativePath: `${EDIT_DIR}/${file}`, absolutePath: abs, stem, n, source: sourceRel, ...(merged ? { merged } : {}), from: meta?.from, album, createdAt, mtimeMs: Date.now() };
  });

  /** ImageRecords for given files of a folder (paths relative to it). */
  ipcMain.handle('enhance:records', async (_e, folder: string, rels: string[]): Promise<ImageRecordLite[]> => {
    const root = path.resolve(folder);
    const out: ImageRecordLite[] = [];
    for (const rel of rels) {
      const abs = path.resolve(root, rel);
      if (!abs.startsWith(root + path.sep)) continue;
      // eslint-disable-next-line no-await-in-loop
      try { out.push(lite(await buildImageRecord(root, abs))); } catch { /* unreadable */ }
    }
    return out;
  });
}
