/**
 * faceLayers.mjs — put SEVERAL people's original faces back (group photos).
 * -----------------------------------------------------------------------------
 * The single-person flow (faceLayerCli.mjs) aligns the ONE largest face with one
 * similarity transform. With a group, the AI rarely keeps the exact distances between
 * people, so here every person is handled on their own:
 *
 *  1. Find every face in the photo below (the AI version) and in each original photo.
 *     `count` (how many people the user says there are) makes detection try harder
 *     until it finds that many, and keeps only the N largest.
 *  2. Match each AI face to a person in the originals by identity (128-d face
 *     descriptor, closest first, each original face used once). Faces the AI changed
 *     too much to recognise fall back to position (same left→right order when the
 *     counts agree, else the nearest unused face at a similar spot).
 *  3. For each match: its own 5-point alignment, mask and skin-tone match
 *     (composite.mjs faceLayer) → one patch + mask per person.
 *
 * Used by faceLayersCli.mjs (Image Editor → Blend: one editable layer per person) and by
 * the MCP tool `enhance_photo` (mcp/enhance/enhancePhoto.mjs: flattened into one picture).
 */
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import { detectFaces, detectFacesInRect, descriptorDistance } from './face.mjs';
import { faceLayer, loadRgba } from './composite.mjs';

const SAME_PERSON = 0.62; // face-api: < 0.6 ≈ same person; a little slack for AI drift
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

/**
 * Disk cache of detections (the CLI is a fresh process per run): `<cacheDir>/<hash>.json`,
 * keyed by file path + mtime + size + options — "Restore again" and "Restore a face in an
 * area" on the same photos skip the slow search.
 */
async function cached(cacheDir, kind, file, opts, run) {
  let f = null;
  try {
    const st = await fs.stat(file);
    const key = createHash('sha1').update(JSON.stringify([kind, path.resolve(file), st.mtimeMs, st.size, opts])).digest('hex');
    f = cacheDir ? path.join(cacheDir, `${key}.json`) : null;
    if (f) {
      const j = JSON.parse(await fs.readFile(f, 'utf8'));
      j.faces = j.faces.map((x) => ({ ...x, descriptor: Float32Array.from(x.descriptor) }));
      return j;
    }
  } catch { /* not cached yet */ }
  const res = await run();
  if (f) {
    const plain = { ...res, faces: res.faces.map((x) => ({ ...x, descriptor: Array.from(x.descriptor) })) };
    await fs.mkdir(cacheDir, { recursive: true }).then(() => fs.writeFile(f, JSON.stringify(plain))).catch(() => {});
  }
  return res;
}

/**
 * One patch + mask per recognised person.
 * @param {{sources:string[], targetPath:string, count?:number, region?:object, anyFace?:boolean, feather?:number, toneMatch?:number, expand?:number, maskTop?:number, pad?:number}} a
 *   (see faceLayersCli.mjs for `region` and `anyFace`)
 * @param {{cacheDir?:string|null}} [o]  folder for the detection cache (null = memory only)
 * @returns {Promise<{targetWidth, targetHeight, target, sources, layers: Array<{patch:Buffer, mask:Buffer, box, residualPx, source, matchedBy, distance, targetFace, sourceFace}>, unmatched:number}>}
 * Throws when there is no face in either picture or nobody could be matched.
 */
export async function buildFaceLayers(a, { cacheDir = null } = {}) {
  const facesOf = (file, opts) => cached(cacheDir, 'all', file, opts, () => detectFaces(file, opts));
  const count = Math.max(0, Math.min(40, Math.round(Number(a.count) || 0)));
  // `region` (fractions of the photo below): restore just the ONE face inside that box.
  const rg = a.region && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(Number(a.region[k]))) ? a.region : null;
  let target;
  if (rg) {
    const inRect = await cached(cacheDir, 'rect', a.targetPath, rg, () => detectFacesInRect(a.targetPath, rg));
    if (!inRect.faces.length) throw new Error('No face found in that box — draw it a little larger, around the whole head.');
    target = { width: inRect.width, height: inRect.height, faces: [inRect.faces[0]] };
  } else {
    target = await facesOf(a.targetPath, { expect: count });
  }
  if (!target.faces.length) throw new Error('No faces found in the photo below.');
  let sources = [];
  // Originals: with ONE original and a people count, it must hold everyone → search as hard
  // as for the AI photo. Never force a count found by auto-detection (it invents faces).
  // One face in an area: a quick whole-photo search first; the thorough one only if that
  // person isn't recognised.
  const loadSources = async (quick) => {
    const out = [];
    for (const p of a.sources) out.push(await facesOf(p, quick ? { expect: 0, noTiles: true } : { expect: a.sources.length === 1 && !rg ? count : 0 })); // eslint-disable-line no-await-in-loop
    return out;
  };
  sources = await loadSources(!!rg);
  let matches = sources.some((s) => s.faces.length) ? matchFaces(target, sources) : [];
  if (rg && !matches.some((m) => m.matchedBy === 'face')) { sources = await loadSources(false); matches = matchFaces(target, sources); }
  if (!sources.some((s) => s.faces.length)) throw new Error(a.anyFace ? 'No face found in that photo — pick one where the face is clear.' : 'No faces found in the original photo(s).');
  if (a.anyFace && !matches.some((m) => m.matchedBy === 'face')) {
    // "Change photo": the user chose this photo for this person — the most similar face wins
    // (for a portrait, its only face), not a guess by position.
    let best = null;
    sources.forEach((src, s) => src.faces.forEach((sf, j) => {
      const d = descriptorDistance(target.faces[0].descriptor, sf.descriptor);
      if (!best || d < best.d) best = { s, j, d };
    }));
    if (best) matches = [{ t: 0, s: best.s, j: best.j, matchedBy: 'closest', distance: Math.round(best.d * 1000) / 1000 }];
  }
  if (!matches.length) throw new Error('Could not match any person in the photo below to the original photo(s).');

  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const opts = { feather: num(a.feather, 0, 0.5, 0.14), toneMatch: num(a.toneMatch, 0, 1, 0.85), expand: num(a.expand, 0.8, 1.6, 1.08), maskTop: num(a.maskTop, 0, 0.9, 0.4), pad: num(a.pad, 0.2, 2, 0.9) };
  const targetRaw = await loadRgba(a.targetPath);
  const srcRaw = new Map();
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
    layers.push({ patch: r.patch, mask: r.mask, box: r.box, targetFace: target.faces[m.t], sourceFace: sf, residualPx: r.residualPx, source: m.s, matchedBy: m.matchedBy, distance: m.distance });
  }
  return {
    targetWidth: target.width, targetHeight: target.height, target, sources, layers, unmatched: target.faces.length - matches.length,
  };
}

/** Bake the layers into the photo below → one JPEG (its own size, upright). */
export async function flattenFaceLayers(targetPath, layers, quality = 92) {
  const input = [];
  for (const l of layers) {
    // The patch's opacity = the feathered face mask.
    const face = await sharp(l.patch).composite([{ input: l.mask, blend: 'dest-in' }]).png().toBuffer(); // eslint-disable-line no-await-in-loop
    input.push({ input: face, left: l.box.x, top: l.box.y });
  }
  return sharp(targetPath).rotate().removeAlpha().composite(input).jpeg({ quality, chromaSubsampling: '4:4:4' }).toBuffer();
}
