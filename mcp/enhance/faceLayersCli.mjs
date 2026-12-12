/**
 * faceLayersCli.mjs — "Face restore" for SEVERAL people (Image Editor → Blend).
 * -----------------------------------------------------------------------------
 * The single-person flow (faceLayerCli.mjs) aligns the ONE largest face with one
 * similarity transform. With a group, the AI rarely keeps the exact distances between
 * people, so here every person is handled on their own:
 *
 *  1. Find every face in the photo below (the AI version) and in each original photo
 *     (`sources` — the selected photo plus other originals stacked in the frame).
 *     `count` (how many people the user says there are) makes detection try harder
 *     until it finds that many, and keeps only the N largest.
 *  2. Match each AI face to a person in the originals by identity (128-d face
 *     descriptor, closest first, each original face used once). Faces the AI changed
 *     too much to recognise fall back to position (same left→right order when the
 *     counts agree, else the nearest unused face at a similar spot).
 *  3. For each match: its own 5-point alignment, mask and skin-tone match
 *     (composite.mjs faceLayer) → one patch PNG per person.
 *
 *   faceLayersCli.mjs '<json>'  json = { sources: string[], targetPath, outBase, count?, feather?, toneMatch?, expand?, maskTop?, pad? }
 *
 * Writes `<outBase>_<n>.png` per person and prints ONE line `@@RESULT {json}`:
 *   { ok, targetWidth, targetHeight, detected: { target, sources: number[] },
 *     layers: [{ file, box, maskPng, residualPx, source, matchedBy, distance }], unmatched }
 *   or { ok:false, error }.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectFaces, descriptorDistance } from './face.mjs';
import { faceLayer, loadRgba } from './composite.mjs';

const SAME_PERSON = 0.62; // face-api: < 0.6 ≈ same person; a little slack for AI drift

// Resolve once flushed: the result (several masks) is large and process.exit() would cut a piped write short.
const out = (o) => new Promise((r) => { process.stdout.write(`\n@@RESULT ${JSON.stringify(o)}\n`, r); });
const centre = (f, W, H) => [(f.box.x + f.box.width / 2) / W, (f.box.y + f.box.height / 2) / H];

/**
 * @returns {Array<{t:number, s:number, j:number, matchedBy:'face'|'position', distance:number}>}
 */
export function matchFaces(target, sources) {
  const pairs = [];
  target.faces.forEach((tf, t) => sources.forEach((src, s) => src.faces.forEach((sf, j) => {
    const d = descriptorDistance(tf.descriptor, sf.descriptor);
    if (d < SAME_PERSON) pairs.push({ t, s, j, d });
  })));
  pairs.sort((a, b) => a.d - b.d);
  const takenT = new Set(); const takenS = new Set(); const res = [];
  for (const p of pairs) {
    if (takenT.has(p.t) || takenS.has(`${p.s}:${p.j}`)) continue;
    takenT.add(p.t); takenS.add(`${p.s}:${p.j}`);
    res.push({ t: p.t, s: p.s, j: p.j, matchedBy: 'face', distance: Math.round(p.d * 1000) / 1000 });
  }
  const left = target.faces.map((_, t) => t).filter((t) => !takenT.has(t));
  if (!left.length) return res.sort((a, b) => a.t - b.t);
  // Position fallback. Same number of people in the first original as in the AI photo →
  // the k-th face from the left is the same person (faces are sorted left → right).
  const first = sources[0];
  if (first && first.faces.length === target.faces.length) {
    for (const t of left) {
      if (takenS.has(`0:${t}`)) continue;
      takenT.add(t); takenS.add(`0:${t}`);
      res.push({ t, s: 0, j: t, matchedBy: 'position', distance: Math.round(descriptorDistance(target.faces[t].descriptor, first.faces[t].descriptor) * 1000) / 1000 });
    }
  }
  // Else: nearest unused original face at a similar spot in the frame (≤ 20 % of the photo away).
  for (const t of left) {
    if (takenT.has(t)) continue;
    const [tx, ty] = centre(target.faces[t], target.width, target.height);
    let best = null;
    sources.forEach((src, s) => src.faces.forEach((sf, j) => {
      if (takenS.has(`${s}:${j}`)) return;
      const [sx, sy] = centre(sf, src.width, src.height);
      const d = Math.hypot(sx - tx, sy - ty);
      if (d <= 0.2 && (!best || d < best.d)) best = { s, j, d };
    }));
    if (!best) continue;
    takenT.add(t); takenS.add(`${best.s}:${best.j}`);
    res.push({ t, s: best.s, j: best.j, matchedBy: 'position', distance: Math.round(descriptorDistance(target.faces[t].descriptor, sources[best.s].faces[best.j].descriptor) * 1000) / 1000 });
  }
  return res.sort((a, b) => a.t - b.t);
}

async function main() {
  const a = JSON.parse(process.argv[2] || '{}');
  if (!Array.isArray(a.sources) || !a.sources.length || !a.targetPath || !a.outBase) throw new Error('sources, targetPath and outBase are required.');
  const count = Math.max(0, Math.min(40, Math.round(Number(a.count) || 0)));
  const target = await detectFaces(a.targetPath, { expect: count });
  if (!target.faces.length) throw new Error('No faces found in the photo below.');
  const sources = [];
  // Originals: with ONE original and a people count, it must hold everyone → search as hard
  // as for the AI photo. Never force a count found by auto-detection (it invents faces).
  for (const p of a.sources) sources.push(await detectFaces(p, { expect: a.sources.length === 1 ? count : 0 })); // eslint-disable-line no-await-in-loop
  if (!sources.some((s) => s.faces.length)) throw new Error('No faces found in the original photo(s).');

  const matches = matchFaces(target, sources);
  if (!matches.length) throw new Error('Could not match any person in the photo below to the original photo(s).');

  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const opts = { feather: num(a.feather, 0, 0.5, 0.14), toneMatch: num(a.toneMatch, 0, 1, 0.85), expand: num(a.expand, 0.8, 1.6, 1.08), maskTop: num(a.maskTop, 0, 0.9, 0.4), pad: num(a.pad, 0.2, 2, 0.9) };
  const targetRaw = await loadRgba(a.targetPath);
  const srcRaw = new Map();
  await fs.mkdir(path.dirname(a.outBase), { recursive: true });
  const layers = [];
  for (const m of matches) {
    const src = sources[m.s];
    if (!srcRaw.has(m.s)) srcRaw.set(m.s, await loadRgba(a.sources[m.s], src.width, src.height)); // eslint-disable-line no-await-in-loop
    const sf = src.faces[m.j];
    // eslint-disable-next-line no-await-in-loop
    const r = await faceLayer({
      sourcePath: a.sources[m.s], sourceFace: { landmarks: sf.landmarks, width: src.width, height: src.height }, sourceRaw: srcRaw.get(m.s),
      targetPath: a.targetPath, targetFace: { landmarks: target.faces[m.t].landmarks }, targetRaw,
      ...opts,
    });
    const file = `${a.outBase}_${layers.length + 1}.png`;
    await fs.writeFile(file, r.patch); // eslint-disable-line no-await-in-loop
    layers.push({ file, box: r.box, maskPng: r.mask.toString('base64'), residualPx: r.residualPx, source: m.s, matchedBy: m.matchedBy, distance: m.distance });
  }
  return {
    ok: true, targetWidth: target.width, targetHeight: target.height,
    detected: { target: target.faces.length, sources: sources.map((s) => s.faces.length) },
    layers, unmatched: target.faces.length - matches.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try { await out(await main()); } catch (e) { await out({ ok: false, error: String(e?.message || e) }); }
  process.exit(0);
}
