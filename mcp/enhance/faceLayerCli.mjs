/**
 * faceLayerCli.mjs — run the Image Editor's "Face restore" OUTSIDE the app's main process.
 * -----------------------------------------------------------------------------
 * Face detection (tfjs) is CPU-heavy, so electron/ipc/blend.ipc.ts runs this file with
 * Electron-as-Node (ELECTRON_RUN_AS_NODE=1) per request:
 *
 *   faceLayerCli.mjs '<json>'   json = { sourcePath, targetPath, outPath, feather?, toneMatch?, expand?, maskTop?, pad? }
 *
 * Writes the warped, tone-matched face patch PNG to outPath and prints ONE line
 * `@@RESULT {json}` on stdout: { ok, box, targetWidth, targetHeight, maskPng (base64),
 * residualPx, scale, rotationDeg } or { ok:false, error }.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { detectFace } from './face.mjs';
import { faceLayer } from './composite.mjs';

const out = (o) => process.stdout.write(`\n@@RESULT ${JSON.stringify(o)}\n`);
try {
  const a = JSON.parse(process.argv[2] || '{}');
  if (!a.sourcePath || !a.targetPath || !a.outPath) throw new Error('sourcePath, targetPath and outPath are required.');
  const [sd, td] = [await detectFace(a.sourcePath), await detectFace(a.targetPath)];
  if (!sd.face) throw new Error('No face found in the original photo.');
  if (!td.face) throw new Error('No face found in the photo below — face restore needs a face in both.');
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const r = await faceLayer({
    sourcePath: a.sourcePath, sourceFace: { landmarks: sd.face.landmarks, width: sd.width, height: sd.height },
    targetPath: a.targetPath, targetFace: { landmarks: td.face.landmarks },
    feather: num(a.feather, 0, 0.5, 0.14), toneMatch: num(a.toneMatch, 0, 1, 0.85), expand: num(a.expand, 0.8, 1.6, 1.08),
    maskTop: num(a.maskTop, 0, 0.9, 0.4), pad: num(a.pad, 0.2, 2, 0.9),
  });
  await fs.mkdir(path.dirname(a.outPath), { recursive: true });
  await fs.writeFile(a.outPath, r.patch);
  out({ ok: true, box: r.box, targetWidth: r.targetWidth, targetHeight: r.targetHeight, maskPng: r.mask.toString('base64'), residualPx: r.residualPx, scale: r.scale, rotationDeg: r.rotationDeg, faces: { source: sd.faces ?? 1, target: td.faces ?? 1 } });
  process.exit(0);
} catch (e) {
  out({ ok: false, error: String(e?.message || e) });
  process.exit(0);
}
