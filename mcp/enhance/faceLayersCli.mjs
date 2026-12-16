/**
 * faceLayersCli.mjs — "Face restore" for SEVERAL people (Image Editor → Blend).
 * -----------------------------------------------------------------------------
 * Command-line wrapper (run by electron/ipc/blend.ipc.ts in a child process) around
 * faceLayers.mjs, which does the matching and alignment.
 *
 *   faceLayersCli.mjs '<json>'  json = { sources: string[], targetPath, outBase, count?, region?, anyFace?, feather?, toneMatch?, expand?, maskTop?, pad? }
 *   region = {x,y,width,height} as fractions of the photo below → only the ONE face in that box.
 *   anyFace (with region — "Change photo"): nobody recognised → the most similar face of the
 *   source photo(s) is used anyway (matchedBy 'closest'); the user picked that photo for this person.
 *
 * Writes `<outBase>_<n>.png` per person and prints ONE line `@@RESULT {json}`:
 *   { ok, targetWidth, targetHeight, detected: { target, sources: number[] },
 *     layers: [{ file, box, maskPng, residualPx, source, matchedBy, distance }], unmatched }
 *   or { ok:false, error }.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildFaceLayers } from './faceLayers.mjs';

// Resolve once flushed: the result (several masks) is large and process.exit() would cut a piped write short.
const out = (o) => new Promise((r) => { process.stdout.write(`\n@@RESULT ${JSON.stringify(o)}\n`, r); });

async function main() {
  const a = JSON.parse(process.argv[2] || '{}');
  if (!Array.isArray(a.sources) || !a.sources.length || !a.targetPath || !a.outBase) throw new Error('sources, targetPath and outBase are required.');
  const r = await buildFaceLayers(a, { cacheDir: path.join(path.dirname(a.outBase), '.facecache') });
  await fs.mkdir(path.dirname(a.outBase), { recursive: true });
  const layers = [];
  for (const l of r.layers) {
    const file = `${a.outBase}_${layers.length + 1}.png`;
    await fs.writeFile(file, l.patch); // eslint-disable-line no-await-in-loop
    layers.push({ file, box: l.box, maskPng: l.mask.toString('base64'), residualPx: l.residualPx, source: l.source, matchedBy: l.matchedBy, distance: l.distance });
  }
  return {
    ok: true, targetWidth: r.targetWidth, targetHeight: r.targetHeight,
    detected: { target: r.target.faces.length, sources: r.sources.map((s) => s.faces.length) },
    layers, unmatched: r.unmatched,
  };
}

try { await out(await main()); } catch (e) { await out({ ok: false, error: String(e?.message || e) }); }
process.exit(0);
