/**
 * blend.ipc.ts — heavy helpers for the Image Editor's Blend tab (PropertiesPanel).
 * -----------------------------------------------------------------------------
 *  • editor:faceLayer — "Face restore": the selected photo's face, aligned (5-point
 *    similarity) and skin-tone matched onto the photo below it, as a NEW layer file
 *    `<sourceFolder>/.pebble_work/<stem>__face_<ts>.png` + a feathered face mask
 *    (alpha = keep) that the editor uses as that layer's erase mask. Runs
 *    mcp/enhance/faceLayerCli.mjs in a child process (Electron as Node) because
 *    face detection is CPU-heavy and must not stall the UI.
 *  • editor:aiEdit — send one photo + a prompt to the saved Image API / MCP tool
 *    (same provider as AI Enhance) and get the result back as a new layer file
 *    `<sourceFolder>/.pebble_work/<stem>__aiedit_<ts>.<ext>`.
 * `.pebble_work/` is skipped by album folder scans (folder.ipc.ts).
 */
import { ipcMain, app, dialog, BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { buildImageRecord } from './folder.ipc';
import { pebbleRoot } from './project.ipc';
import { readProviderConfig } from '../../mcp/enhance/providerConfig';
import { generateImage } from '../../mcp/enhance/providers';
import { stemOf } from '../../mcp/enhance/aiFiles';
import { relightPatch } from '../../mcp/enhance/relight';
import type { FaceLayerRequest, FaceLayerResult, FaceLayersRequest, FaceLayersResult, FaceRelightRequest, FaceRelightResult, AiEditRequest, AiEditResult } from '../../src/types/ipc.types';

const WORK_DIR = '.pebble_work';

function cliPath(name = 'faceLayerCli.mjs'): string {
  const candidates = [
    path.join(app.getAppPath(), 'mcp', 'enhance', name),
    path.join(process.resourcesPath || '', 'mcp', 'enhance', name),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

/** Resolve a project-relative path strictly inside the folder. */
function inside(folder: string, rel: string): string {
  const root = path.resolve(folder);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Refused: path outside the photo folder.');
  return abs;
}

function runCli(args: Record<string, unknown>, timeoutMs = 120_000, cli = 'faceLayerCli.mjs'): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath(cli), JSON.stringify(args)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PEBBLE_APP_ROOT: app.getAppPath() },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = ''; let err = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Face restore took too long (timed out).')); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', () => {
      clearTimeout(timer);
      const line = out.split('\n').reverse().find((l) => l.startsWith('@@RESULT '));
      if (!line) { reject(new Error(`Face restore failed${err ? `: ${err.trim().split('\n').slice(-2).join(' ')}` : '.'}`)); return; }
      try { resolve(JSON.parse(line.slice(9))); } catch { reject(new Error('Face restore returned an unreadable result.')); }
    });
  });
}

export function registerBlendIpc(): void {
  ipcMain.handle('editor:faceLayer', async (_e, req: FaceLayerRequest): Promise<FaceLayerResult> => {
    const folder = path.resolve(req.sourceFolder);
    const sourcePath = inside(folder, req.sourceRel);
    const targetPath = inside(folder, req.targetRel);
    const rel = `${WORK_DIR}/${stemOf(req.sourceRel)}__face_${Date.now()}.png`;
    const outPath = inside(folder, rel);
    const r = await runCli({ sourcePath, targetPath, outPath, feather: req.feather, toneMatch: req.toneMatch, expand: req.expand, maskTop: req.maskTop, pad: req.pad });
    if (!r.ok) return { ok: false, error: String(r.error || 'Face restore failed.') };
    const record = await buildImageRecord(folder, outPath);
    record.relativePath = rel;
    return {
      ok: true, record, box: r.box as FaceLayerResult['box'], targetWidth: Number(r.targetWidth), targetHeight: Number(r.targetHeight),
      maskDataUrl: `data:image/png;base64,${r.maskPng as string}`, residualPx: Number(r.residualPx), rotationDeg: Number(r.rotationDeg), scale: Number(r.scale),
    };
  });

  /** Several people: every face in the photo below gets its own matched, aligned face layer. */
  ipcMain.handle('editor:faceLayers', async (_e, req: FaceLayersRequest): Promise<FaceLayersResult> => {
    const folder = path.resolve(req.sourceFolder);
    const sources = req.sourceRels.map((r) => inside(folder, r));
    const targetPath = inside(folder, req.targetRel);
    const base = `${WORK_DIR}/${stemOf(req.sourceRels[0])}__face_${Date.now()}`;
    const r = await runCli({
      sources, targetPath, outBase: inside(folder, base), count: req.count, region: req.region, anyFace: !!req.anyFace,
      feather: req.feather, toneMatch: req.toneMatch, expand: req.expand, maskTop: req.maskTop, pad: req.pad,
    }, 300_000, 'faceLayersCli.mjs');
    if (!r.ok) return { ok: false, error: String(r.error || 'Face restore failed.') };
    const layers: NonNullable<FaceLayersResult['layers']> = [];
    for (const l of r.layers as Array<{ file: string; box: { x: number; y: number; width: number; height: number }; maskPng: string; residualPx: number; source: number; matchedBy: 'face' | 'position' | 'closest'; distance: number }>) {
      const abs = inside(folder, path.relative(folder, l.file));
      const record = await buildImageRecord(folder, abs);
      record.relativePath = path.relative(folder, abs).split(path.sep).join('/');
      layers.push({ record, box: l.box, maskDataUrl: `data:image/png;base64,${l.maskPng}`, residualPx: l.residualPx, sourceRel: req.sourceRels[l.source], matchedBy: l.matchedBy, distance: l.distance });
    }
    const det = r.detected as { target: number; sources: number[] };
    return { ok: true, targetWidth: Number(r.targetWidth), targetHeight: Number(r.targetHeight), layers, facesBelow: det.target, facesInSources: det.sources, unmatched: Number(r.unmatched) };
  });

  /**
   * Face photos (photo editor → Faces tab, Blend → Change photo): pick image files. One inside
   * the photo folder is used in place; anything else is copied to `.pebble_work/uploads/`
   * (hidden from the album). Returns relative paths ([] = cancelled).
   */
  ipcMain.handle('editor:pickFacePhotos', async (e, sourceFolder: string): Promise<string[]> => {
    const folder = path.resolve(sourceFolder);
    const win = BrowserWindow.fromWebContents(e.sender);
    const opts: Electron.OpenDialogOptions = {
      title: 'Face photos — pick photos to take faces from', defaultPath: folder, properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff'] }],
    };
    // Automated tests only (like PEBBLE_DEBUG_PORT): PEBBLE_TEST_PICK_FILES='["/abs/a.jpg"]' answers the dialog.
    const testPick = process.env.PEBBLE_TEST_PICK_FILES ? JSON.parse(process.env.PEBBLE_TEST_PICK_FILES) as string[] : null;
    const res = testPick ? { canceled: false, filePaths: testPick } : win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled) return [];
    const out: string[] = [];
    for (const f of res.filePaths) {
      const abs = path.resolve(f);
      if (abs.startsWith(folder + path.sep)) { out.push(path.relative(folder, abs).split(path.sep).join('/')); continue; }
      const dir = path.join(folder, WORK_DIR, 'uploads');
      await fs.mkdir(dir, { recursive: true });
      const ext = path.extname(abs).toLowerCase();
      const name = `${path.basename(abs, path.extname(abs)).replace(/[^A-Za-z0-9._\- ]+/g, '_').slice(0, 80) || 'photo'}_${Date.now()}${ext}`;
      await fs.copyFile(abs, path.join(dir, name));
      out.push(`${WORK_DIR}/uploads/${name}`);
    }
    return out;
  });

  /**
   * "Match lighting" on a face layer: re-tone the UN-LIT patch to the AI face under it
   * (global Lab match + low-frequency light direction) → a NEW file
   * `<patch>_lit_<ts>.png`, so the layer can switch to it undoably and a re-run never stacks.
   */
  ipcMain.handle('editor:faceRelight', async (_e, req: FaceRelightRequest): Promise<FaceRelightResult> => {
    try {
      const folder = path.resolve(req.sourceFolder);
      const baseRel = req.faceRel.replace(/_lit_\d+(\.png)$/i, '$1');
      const basePath = existsSync(inside(folder, baseRel)) ? inside(folder, baseRel) : inside(folder, req.faceRel);
      const maskPath = req.maskRel && existsSync(inside(folder, req.maskRel)) ? inside(folder, req.maskRel) : null;
      const r = await relightPatch({ patchPath: basePath, maskPath, targetPath: inside(folder, req.targetRel), region: req.region, strength: req.strength ?? 1 });
      const rel = `${baseRel.replace(/\.png$/i, '')}_lit_${Date.now()}.png`;
      const abs = inside(folder, rel);
      await fs.writeFile(abs, r.buffer);
      const record = await buildImageRecord(folder, abs);
      record.relativePath = rel;
      return { ok: true, record, shift: r.shift };
    } catch (e) {
      return { ok: false, error: (e as Error).message || String(e) };
    }
  });

  ipcMain.handle('editor:aiEdit', async (_e, req: AiEditRequest): Promise<AiEditResult> => {
    const t0 = Date.now();
    try {
      if (!String(req.prompt || '').trim()) return { ok: false, error: 'Describe the change first.' };
      const cfg = await readProviderConfig(pebbleRoot());
      if (!cfg) return { ok: false, error: 'No Image API saved — set one up in AI Enhance (Image API card).' };
      const folder = path.resolve(req.sourceFolder);
      const src = inside(folder, req.rel);
      const mime = cfg.provider === 'gemini' || cfg.provider === 'mcp' ? 'image/jpeg' : 'image/png';
      let pipe = sharp(src).rotate().resize(2048, 2048, { fit: 'inside', withoutEnlargement: true }).removeAlpha();
      pipe = mime === 'image/jpeg' ? pipe.jpeg({ quality: 92 }) : pipe.png();
      const gen = await generateImage(cfg, { image: await pipe.toBuffer(), mime, prompt: req.prompt.trim() }, { home: pebbleRoot() });
      const ext = /jpe?g/i.test(gen.mime) ? 'jpg' : /webp/i.test(gen.mime) ? 'webp' : 'png';
      const rel = `${WORK_DIR}/${stemOf(req.rel)}__aiedit_${Date.now()}.${ext}`;
      const abs = inside(folder, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, gen.buffer);
      const record = await buildImageRecord(folder, abs);
      record.relativePath = rel;
      return { ok: true, record, elapsedMs: Date.now() - t0, note: gen.note };
    } catch (e) {
      return { ok: false, error: (e as Error).message || String(e), elapsedMs: Date.now() - t0 };
    }
  });
}
