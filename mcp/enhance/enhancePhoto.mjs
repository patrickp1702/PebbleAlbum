/**
 * enhancePhoto.mjs — AI Enhance as two ordinary MCP tools (the album agent's way in).
 * -----------------------------------------------------------------------------
 *   enhance_photo   photo + prompt → ONE call: generate with the user's image provider,
 *                   put every person's ORIGINAL face back, save, return preview + numbers.
 *   enhance_decide  accept / reject a version, or go back to the original.
 *
 * The older enhance_* tools (tools.mjs) are the step-by-step queue loop of the Enhance
 * studio's external agent; they are unchanged.
 *
 * The picture is made in a SEPARATE chat of the image provider (mcpGenerate starts a new
 * one unless told otherwise), so the agent's own chat is never mixed with it. The chat id
 * is kept in the sidecar: `refine` continues it when the provider can.
 *
 * Nothing shows in an album before THAT album accepts it: files are written with sidecar
 * `review: true` — and the sidecar is written BEFORE the image, so no scan can ever see the
 * picture without its mark (aiFiles.mjs → reviewOf / autoFor).
 *
 * The .pebble is saved once, after success: a stopped or failed call leaves the album as
 * it was. Files: ai-generated/<stem>__aiNN.png (as generated) and, when faces were
 * restored, ai-edited/<stem>__editNN.jpg made from it.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { generateImage, providerSupportsMask } from './providers.mjs';
import { detectFaces, compareMetrics } from './face.mjs';
import { matchFaces, buildFaceLayers, flattenFaceLayers } from './faceLayers.mjs';
import { keepFaceMaskPng } from './composite.mjs';
import {
  GEN_DIR, EDIT_DIR, listResults, versionsByPhoto, readSidecar, updateSidecar, writeResultFile,
  setVersionStates, autoFor, isMergedName, parseResultName, versionId, findVersion,
} from './aiFiles.mjs';

const MIN_DPI = 150; // = runPrintChecklist (src/engine/exportEngine.ts)
/** Face sheets: people per picture, and how many pictures at most. */
const SHEET_PEOPLE = 8;
const MAX_SHEETS = 3;

/** The AI versions of one photo of this project, with their review state. */
export async function photoVersions(proj, rel) {
  const folder = proj.meta?.sourceFolder;
  return versionsByPhoto(proj, await listResults(folder)).by.get(rel) || [];
}

/** A version named by id ("edit01"), label ("Edit 01"), file name or relative path — or a clear error. */
export function requireVersion(list, name, rel) {
  const f = findVersion(list, name);
  if (!f) throw new Error(`"${rel}" has no AI version "${name}" (it has: ${list.map(versionId).join(', ') || 'none'}).`);
  return f;
}

/** The album photo a filename argument means (never a version file). */
export function requirePhoto(ctx, proj, filename) {
  const f = String(filename || '').trim();
  if (!f) throw new Error('Missing "filename" (a photo of this album — see list_images).');
  const rec = ctx.imgRecord(proj, f);
  if (rec) return rec.relativePath || rec.filename;
  if (parseResultName(f) && !isMergedName(f)) throw new Error(`"${f}" is an AI version, not a photo. Pass the ORIGINAL photo's filename and name the version in "refine" / "version".`);
  throw new Error(`"${f}" is not a photo of this album (use list_images).`);
}

/**
 * Print DPI per placement, the formula of runPrintChecklist: picture pixels across ÷
 * printed inches across (zoom / crop inside the frame is not counted there either).
 * → [{ page (as the user counts), dpi: [for each width] }]
 */
export function printDpi(proj, rel, widths) {
  const albumDpi = Number(proj.meta?.dpi) || 300;
  const out = [];
  (proj.pages || []).forEach((pg, i) => (pg.images || []).forEach((im) => {
    if (im.filename !== rel || im.visible === false) return;
    const inches = (Number(im.position?.width) || 0) / albumDpi;
    if (inches > 0) out.push({ page: i + 1, frameInches: Math.round(inches * 10) / 10, dpi: widths.map((w) => Math.round(w / inches)) });
  }));
  return out;
}

/** Upright pixel size of a file. */
async function sizeOf(file) {
  const m = await sharp(file).metadata();
  return (m.orientation || 1) >= 5 ? { width: m.height, height: m.width } : { width: m.width, height: m.height };
}

/** Pose check of every matched person; `worst` = the one furthest off. */
export function posesOf(src, gen, matches, limits) {
  const people = matches.map((m) => {
    const c = compareMetrics(
      { face: src.faces[m.j], width: src.width, height: src.height, faces: src.faces.length },
      { face: gen.faces[m.t], width: gen.width, height: gen.height, faces: gen.faces.length },
    );
    const off = Math.max(c.yawDiff / limits.yaw, c.pitchDiff / limits.pitch, c.rollDiff / limits.roll);
    return { matchedBy: m.matchedBy, yawDiff: c.yawDiff, pitchDiff: c.pitchDiff, rollDiff: c.rollDiff, similarity: c.similarity, poseOk: off <= 1, off, full: c };
  });
  const worst = [...people].sort((a, b) => b.off - a.off)[0];
  return { people: people.map(({ off, full, ...p }, i) => ({ person: i + 1, ...p })), metrics: worst?.full };
}

/** Contact sheet: per matched person, original | result (numbered left → right). */
async function faceSheet(h, srcFile, resFile, src, gen, matches, first) {
  const CW = 150; const CH = 188; const HEAD = 20; const GAP = 8;
  const list = matches;
  const cols = list.length > 1 ? 2 : 1; const rows = Math.ceil(list.length / cols);
  const pairW = CW * 2 + 4;
  const W = cols * pairW + (cols + 1) * GAP; const H = rows * (CH + HEAD + GAP) + GAP;
  const parts = []; let labels = '';
  for (let i = 0; i < list.length; i += 1) {
    const x = GAP + (i % cols) * (pairW + GAP); const y = GAP + Math.floor(i / cols) * (CH + HEAD + GAP);
    labels += `<text x="${x}" y="${y + 14}">${first + i} original</text><text x="${x + CW + 4}" y="${y + 14}">${first + i} result</text>`;
    const pair = [[srcFile, src, src.faces[list[i].j]], [resFile, gen, gen.faces[list[i].t]]];
    for (let k = 0; k < 2; k += 1) {
      const [file, det, face] = pair[k];
      const crop = await h.faceCrop(file, { width: det.width, height: det.height, face }, CW); // eslint-disable-line no-await-in-loop
      parts.push({ input: await sharp(crop).resize(CW, CH, { fit: 'contain', background: '#ffffff' }).toBuffer(), left: x + k * (CW + 4), top: y + HEAD }); // eslint-disable-line no-await-in-loop
    }
  }
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><style>text{font:600 13px sans-serif;fill:#333}</style>${labels}</svg>`);
  return sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } }).composite([{ input: svg, left: 0, top: 0 }, ...parts]).jpeg({ quality: 74 }).toBuffer();
}

/** Everyone, 8 people per sheet, at most 3 sheets. → { sheets: Buffer[], note } (note: who is where / not shown). */
export async function faceSheets(h, srcFile, resFile, src, gen, matches) {
  const sheets = []; const says = [];
  for (let i = 0; i < matches.length && sheets.length < MAX_SHEETS; i += SHEET_PEOPLE) {
    const part = matches.slice(i, i + SHEET_PEOPLE);
    sheets.push(await faceSheet(h, srcFile, resFile, src, gen, part, i + 1)); // eslint-disable-line no-await-in-loop
    says.push(part.length > 1 ? `people ${i + 1}–${i + part.length}` : `person ${i + 1}`);
  }
  const left = matches.length - sheets.length * SHEET_PEOPLE;
  return { sheets, note: `${sheets.length} face sheet${sheets.length === 1 ? '' : 's'}: ${says.join(', ')} (numbered from the left)${left > 0 ? `; ${left} more people are NOT on the sheets — check them in the preview` : ''}.` };
}

/** One keep-face mask for everyone in the photo (providers with a mask input). */
async function groupMask(src, W, H) {
  const k = W / src.width;
  const masks = [];
  for (const f of src.faces) masks.push(await keepFaceMaskPng(f.landmarks.map((p) => [p[0] * k, p[1] * k]), W, H)); // eslint-disable-line no-await-in-loop
  return masks.length > 1 ? sharp(masks[0]).composite(masks.slice(1).map((input) => ({ input }))).png().toBuffer() : masks[0];
}

/** Identifies the provider chat a followUpId belongs to. */
const chatKeyOf = (cfg) => (cfg.provider === 'mcp' && cfg.mcp?.followUpArg ? `mcp:${cfg.mcp.server}:${cfg.mcp.tool}` : '');

/**
 * `refine`: continue that version's chat. The tool edits ITS last picture, so the photo is
 * left out — unless a newer picture came out of the same chat; then the wanted one is sent along.
 * `chat: null` = it can't be continued (an API provider, a picture from the Image Editor…):
 * the chosen version's own picture is then the input of a new one.
 */
async function refineRequest(proj, cfg, version) {
  const folder = proj.meta.sourceFolder;
  const metaOf = async (rel) => (await readSidecar(path.join(folder, path.dirname(rel)))).files[path.basename(rel)] || {};
  const meta = await metaOf(version.relativePath);
  const raw = version.kind === 'edit' && typeof meta.from === 'string' && meta.from.startsWith(`${GEN_DIR}/`) ? meta.from : version.relativePath;
  const prompt = typeof meta.prompt === 'string' ? meta.prompt : '';
  if (!meta.followUpId || !chatKeyOf(cfg) || meta.chatKey !== chatKeyOf(cfg)) return { prompt, chat: null };
  const side = await readSidecar(path.join(folder, GEN_DIR));
  const last = Object.entries(side.files).filter(([, m]) => m.followUpId === meta.followUpId && m.chatKey === meta.chatKey)
    .sort((a, b) => Date.parse(b[1].createdAt || 0) - Date.parse(a[1].createdAt || 0))[0]?.[0];
  return { prompt, chat: { id: String(meta.followUpId), image: last && `${GEN_DIR}/${last}` !== raw ? raw : null } };
}

export function registerEnhancePhotoTools(ctx, h) {
  const { tool, schema, S, projProp, txt, imageContent, loadProject, saveProject, log, PEBBLE_HOME } = ctx;
  const fileProp = { filename: { ...S.str, description: 'The ORIGINAL album photo (relativePath, from list_images / get_page).' } };

  tool('enhance_photo', 'Improve or restyle ONE album photo with AI (background, light, clothes, mood, clean-up) from a prompt you write. Pebble has the user\'s image provider make the picture, puts every person\'s ORIGINAL face back, saves it as a candidate and returns: the version id, a ≤ 640 px preview, a face sheet (original | result), pose check, and the PRINT DPI for every place the photo is used. The album does NOT change until enhance_decide {decision:"accept"}. Usually 1–3 minutes. For brightness, contrast, warmth or black-and-white use update_image instead.',
    schema({
      ...projProp, ...fileProp,
      prompt: { ...S.str, description: 'What to change, then what must stay (people count, pose, framing). With `refine`: only the correction.' },
      restoreFaces: { ...S.bool, description: 'Put the original faces back (default true).' },
      refine: { ...S.str, description: 'A version id returned earlier (e.g. "edit01"): correct that picture instead of starting from the original photo.' },
    }, ['project', 'filename', 'prompt']),
    async ({ project, filename, prompt, restoreFaces, refine }, call) => {
      const t0 = Date.now();
      const wish = String(prompt || '').trim();
      if (!wish) throw new Error('A prompt is required: say what to change and what must stay.');
      const { cfg, error } = await h.readProvider(PEBBLE_HOME);
      if (!cfg) throw new Error(error || 'No image provider is set up. Tell the user: AI settings → Image generation.');
      const { proj } = await loadProject(project);
      const album = proj.meta?.name;
      const e = h.ensureEnhance(proj);
      const rel = requirePhoto(ctx, proj, filename);
      const src = ctx.safeImagePath(proj, rel);
      const faces = h.toBool(restoreFaces) ?? true;
      const versions = await photoVersions(proj, rel); // (also: a damaged version list fails here, before a picture is made)
      const base = refine ? requireVersion(versions, refine, rel) : null;
      const ref = base ? await refineRequest(proj, cfg, base) : null;
      const chat = ref?.chat || null;

      // Upright ≤ 2048 px copy: the original, or with `refine` the picture to correct (not needed
      // when its chat continues from it: then it is only the size reference, not sent).
      const from = base ? ctx.safeImagePath(proj, chat?.image || base.relativePath) : src;
      const sendMime = cfg.provider === 'gemini' || cfg.provider === 'mcp' ? 'image/jpeg' : 'image/png';
      let pipe = sharp(from).rotate().resize(h.SEND_MAX, h.SEND_MAX, { fit: 'inside', withoutEnlargement: true }).removeAlpha();
      pipe = sendMime === 'image/jpeg' ? pipe.jpeg({ quality: 92 }) : pipe.png();
      const { data: image, info } = await pipe.toBuffer({ resolveWithObject: true });

      call?.progress?.(0, 'looking for faces');
      const srcDet = await detectFaces(src);
      const people = srcDet.faces.length;
      let mask;
      if (faces && people && e.keepFace && providerSupportsMask(cfg)) {
        const inDet = base ? await detectFaces(from) : srcDet; // where the faces are in the picture that is sent
        if (inDet.faces.length) mask = await groupMask(inDet, info.width, info.height);
      }

      // The whole wish so far is kept in the sidecar; the provider gets the correction (the
      // picture it works on already has the rest).
      const full = ref?.prompt ? `${ref.prompt}\n\nCorrection: ${wish}` : wish;
      let text = wish;
      if (!mask && people && !text.includes(e.identityText.trim())) text += `\n\n${e.identityText.trim()}`;
      if (people) text += `\n\n${h.POSE_LOCK}`;

      call?.progress?.(1, 'making the picture');
      let gen;
      try {
        gen = await generateImage(cfg, {
          image, mime: sendMime, mask, prompt: text, size: cfg.size, quality: cfg.quality,
          ...(chat ? { followUpId: chat.id, noImage: !chat.image } : {}),
        }, { home: PEBBLE_HOME, onStatus: (m) => { log?.(`enhance_photo: ${m}`); call?.progress?.(1, m); } });
      } catch (err) {
        throw new Error(`The picture could not be made: ${err.message}${chat ? ' (To start again from the original photo, call enhance_photo without "refine".)' : ''} Nothing was changed.`);
      }
      const genMs = Date.now() - t0;
      const png = /png/i.test(gen.mime || '') ? gen.buffer : await sharp(gen.buffer).png().toBuffer();
      const size = await sizeOf(png);

      /** Save a candidate: its sidecar entry first, then the image. */
      const saveCandidate = async (root, kind, ext, buf, extra) => {
        const out = await h.reserveOut(ctx, proj, root, { filename: rel }, kind, ext);
        const at = new Date().toISOString();
        const mark = updateSidecar(out.dirAbs, (files) => {
          files[out.file] = {
            source: rel, prompt: full, provider: cfg.provider, model: gen.model || cfg.model, agent: true, createdAt: at, width: size.width, height: size.height,
            ...(album ? { album } : {}), review: true,
            ...(gen.followUpId && chatKeyOf(cfg) ? { followUpId: String(gen.followUpId), chatKey: chatKeyOf(cfg) } : {}),
            ...(base ? { refines: base.relativePath } : {}), ...extra,
          };
        });
        try { await mark; } catch (err) { await fs.unlink(out.abs).catch(() => {}); throw err; } // (the reserved, empty file)
        try { await writeResultFile(out.abs, buf); } catch (err) { await updateSidecar(out.dirAbs, (files) => { delete files[out.file]; }).catch(() => {}); throw err; }
        return out;
      };
      const raw = await saveCandidate(GEN_DIR, 'ai', 'png', png, {});

      // ── faces: match everyone, put the originals back, flatten ──
      call?.progress?.(2, 'checking the faces');
      let final = raw; let finalBuf = png; let genDet = null; let matches = []; let restored = 0; let byPosition = 0; let note;
      try {
        if (people) {
          genDet = await detectFaces(raw.abs);
          matches = genDet.faces.length ? matchFaces(genDet, [srcDet]) : [];
        }
        if (!people) note = 'No face in the original photo — nothing to restore.';
        else if (!faces) note = 'Faces were NOT restored (restoreFaces: false).';
        else if (!genDet.faces.length) note = `The original has ${people} face${people === 1 ? '' : 's'} but none was found in the result — NOT restored. Probably not usable.`;
        else if (!matches.length) note = 'Nobody in the result could be matched to the original — faces NOT restored. Probably not usable.';
        else {
          call?.progress?.(2, `putting ${matches.length} original face${matches.length === 1 ? '' : 's'} back`);
          const r = await buildFaceLayers({ sources: [src], targetPath: raw.abs });
          finalBuf = await flattenFaceLayers(raw.abs, r.layers);
          final = await saveCandidate(EDIT_DIR, 'edit', 'jpg', finalBuf, { from: raw.rel, kind: 'face-composite' });
          restored = r.layers.length; byPosition = r.layers.filter((l) => l.matchedBy === 'position').length;
          note = `${restored} of ${people} original face${people === 1 ? '' : 's'} put back.`;
          if (restored < people) note += ` ${people - restored} ${people - restored === 1 ? 'person was' : 'people were'} NOT restored: look at them in the preview.`;
          if (byPosition) note += ` ${byPosition} matched only by position (not recognised): check that it is the right person.`;
        }
      } catch (err) {
        final = raw; finalBuf = png; restored = 0;
        note = `Face restore FAILED (${err.message}) — the picture is kept as generated.`;
      }
      const facesInResult = genDet?.faces.length ?? 0;
      if (people && genDet && facesInResult !== people) note += ` The number of people may have changed (${people} → ${facesInResult}).`;
      const pose = matches.length ? posesOf(srcDet, genDet, matches, h.THRESH) : { people: [], metrics: undefined };
      const off = pose.people.filter((p) => !p.poseOk);
      const verdictHint = !people ? 'No faces: judge the picture by eye.'
        : !matches.length ? 'Reject it, or try again asking to keep all people and the framing.'
          : off.length ? `Head direction changed for person ${off.map((p) => p.person).join(', ')} (limits yaw ${h.THRESH.yaw}°, pitch ${h.THRESH.pitch}°, roll ${h.THRESH.roll}°): the restored face may look wrong — check the face sheet; refine or reject.`
            : 'Head directions match. Check the faces, hands and background in the pictures.';

      // ── print quality where the photo is used ──
      const orig = await sizeOf(src);
      const places = printDpi(proj, rel, [orig.width, size.width]).map((p) => ({ page: p.page, frameWidthInches: p.frameInches, dpiOriginal: p.dpi[0], dpiNew: p.dpi[1] }));
      const low = places.filter((p) => p.dpiNew < MIN_DPI);
      const ratio = (size.width / size.height) / (orig.width / orig.height);

      // ── the project: the queue entry (studio + enhance_view / compare), saved once ──
      const fresh = await loadProject(project);
      const q = h.ensureEnhance(fresh.proj).items;
      let it = q.find((i) => i.filename === rel);
      if (!it) { it = { filename: rel, status: 'pending', attempts: [] }; q.push(it); }
      const n = it.attempts.reduce((mx, a) => Math.max(mx, a.n || 0), 0) + 1;
      it.attempts.push({
        n, path: final.rel, prompt: full, provider: cfg.provider, model: gen.model || cfg.model, createdAt: new Date().toISOString(),
        width: size.width, height: size.height, verdict: 'pending', ...(pose.metrics ? { metrics: pose.metrics } : {}), note,
      });
      if (it.status !== 'done') it.status = 'review';
      it.updatedAt = new Date().toISOString();
      await saveProject(fresh.filePath, fresh.proj);

      const id = versionId({ ...parseResultName(final.file), file: final.file });
      const images = [imageContent((await h.previewJpeg(finalBuf)).toString('base64'))];
      const sheet = matches.length ? await faceSheets(h, src, final.abs, srcDet, genDet, matches) : null;
      for (const b of sheet?.sheets || []) images.push(imageContent(b.toString('base64')));
      log(`enhance_photo ${rel} → ${final.rel} via ${cfg.provider} in ${Date.now() - t0} ms`);
      return [txt({
        version: id, file: final.rel, filename: rel, width: size.width, height: size.height, state: 'candidate',
        ...(base ? { refined: chat ? `${versionId(base)} (same image chat)` : `${versionId(base)} (its picture was sent as the input of a new one)` } : {}),
        faces: { inOriginal: people, inResult: facesInResult, restored, unmatched: Math.max(0, people - matches.length), note },
        ...(restored ? { withoutFaceRestore: versionId({ ...parseResultName(raw.file), file: raw.file }) } : {}),
        pose: pose.people, ...(sheet ? { faceSheets: sheet.note } : {}), verdictHint,
        print: places.length ? places : 'This photo is not on a page yet.',
        ...(low.length ? { printWarning: `Below ${MIN_DPI} DPI on page ${low.map((p) => `${p.page} (${p.dpiNew}, original ${p.dpiOriginal})`).join(', ')}: it will look soft in print at that size.` } : {}),
        ...(Math.abs(ratio - 1) > 0.02 ? { shapeWarning: `The picture has another shape than the photo (${size.width}×${size.height} vs ${orig.width}×${orig.height}): check the crop on the page after accepting.` } : {}),
        seconds: Math.round((Date.now() - t0) / 1000), generationSeconds: Math.round(genMs / 1000), provider: gen.model || cfg.provider,
        next: `Not in the album yet. Look at the pictures, then enhance_decide {filename, version:"${id}", decision:"accept"|"reject"} — or enhance_photo again with refine:"${id}".`,
      }), ...images];
    });

  tool('enhance_decide', 'Accept or reject an AI version of a photo, or go back to the original. "accept" = the album shows this version in place of the photo, "reject" = it is never shown automatically, "original" = the photo goes back to the original. Files are kept. A version the USER chose by hand is respected: the call says so and needs force:true (only if the user agrees).',
    schema({
      ...projProp, ...fileProp,
      version: { ...S.str, description: 'Version id from enhance_photo (e.g. "edit01"). Not needed for "original".' },
      decision: { type: 'string', enum: ['accept', 'reject', 'original'] },
      force: { ...S.bool, description: 'Also replace what the user chose by hand. Ask the user first.' },
    }, ['project', 'filename', 'decision']),
    async ({ project, filename, version, decision, force }) => {
      if (!['accept', 'reject', 'original'].includes(decision)) throw new Error('decision must be "accept", "reject" or "original".');
      const { proj, filePath } = await loadProject(project);
      const album = proj.meta?.name; const folder = proj.meta?.sourceFolder;
      h.ensureEnhance(proj);
      const rel = requirePhoto(ctx, proj, filename);
      const list = await photoVersions(proj, rel);
      if (decision !== 'original' && !String(version || '').trim()) throw new Error(`Say which version (it has: ${list.map(versionId).join(', ') || 'none'}).`);
      const v = decision === 'original' ? null : requireVersion(list, version, rel);
      const must = h.toBool(force) === true;

      // What the user pinned by hand, and which of those pins this decision would go against.
      const placed = [];
      (proj.pages || []).forEach((pg, i) => (pg.images || []).forEach((im) => { if (im.filename === rel) placed.push({ im, page: i + 1 }); }));
      const against = placed.filter(({ im }) => im.versionPinned
        && (decision === 'accept' ? im.version !== v.relativePath : decision === 'reject' ? im.version === v.relativePath : !!im.version));
      const shows = (im) => { const f = im.version && list.find((x) => x.relativePath === im.version); return f ? versionId(f) : 'the original'; };
      const pinText = `The user chose ${[...new Set(against.map(({ im }) => shows(im)))].join(' / ')} by hand on page ${[...new Set(against.map((p) => p.page))].join(', ')}`;
      if (against.length && !must && (decision === 'reject' || against.length === placed.length)) {
        throw new Error(`${pinText}. Nothing was changed. Ask the user; if they agree, call again with force:true.`);
      }

      // Sidecar first, then the album (its save applies the version rules: saveProject → syncVersions).
      if (decision === 'original') {
        const auto = autoFor(list, proj.meta).map((f) => f.relativePath);
        if (auto.length) await setVersionStates(folder, auto, 'rejected', album);
      } else await setVersionStates(folder, [v.relativePath], decision === 'accept' ? 'accepted' : 'rejected', album);
      if (must) for (const { im } of against) { delete im.versionPinned; delete im.version; }

      const it = proj.enhance.items.find((i) => i.filename === rel);
      if (it) {
        for (const a of it.attempts) {
          if (v && a.path === v.relativePath) a.verdict = decision === 'accept' ? 'accepted' : 'rejected';
          else if (decision !== 'reject' && a.verdict === 'accepted') a.verdict = 'rejected';
        }
        if (decision === 'accept') { it.status = 'done'; it.resultPath = v.relativePath; delete it.note; }
        else if (decision === 'original' || it.resultPath === v.relativePath) { delete it.resultPath; it.status = decision === 'original' ? 'skipped' : 'review'; }
        it.updatedAt = new Date().toISOString();
      }
      await saveProject(filePath, proj);

      const now = placed.map(({ im, page }) => ({ page, shows: shows(im), ...(im.versionPinned ? { chosenByUser: true } : {}) }));
      const low = decision === 'accept' && v.width ? printDpi(proj, rel, [v.width]).filter((p) => p.dpi[0] < MIN_DPI) : [];
      return [txt({
        ok: true, filename: rel, decision, ...(v ? { version: versionId(v) } : {}),
        album: now.length ? now : 'This photo is not on a page yet; it will show this choice when placed.',
        ...(against.length && !must ? { kept: `${pinText}: left as it is (force:true replaces it — ask the user first).` } : {}),
        ...(low.length ? { printWarning: `Below ${MIN_DPI} DPI on page ${low.map((p) => `${p.page} (${p.dpi[0]})`).join(', ')}.` } : {}),
      })];
    });
}
