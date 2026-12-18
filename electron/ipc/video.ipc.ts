/**
 * video.ipc.ts — VIDEO PAGES (an opt-in add-on; contract: src/types/video.types.ts).
 * -----------------------------------------------------------------------------
 * Kept apart from the photo pipeline on purpose: folder scanning (folder.ipc.ts)
 * never lists videos, and nothing here touches photos.
 *  • video:pick — file dialog (mp4/mov/m4v/webm). A file inside the album's photo
 *    folder is used in place; anything else is COPIED to `<sourceFolder>/videos/`.
 *    Then the file is read with the bundled ffmpeg (size, rotation, length, audio)
 *    and a poster frame is written to `.pebble_cache/video-posters/`.
 *  • video:convert — re-encode to H.264/AAC MP4 (+faststart) next to the album's
 *    videos, for codecs Chromium can't play (ProRes, some HEVC…). Progress events.
 *  • video:url — a `pebble-media://` URL for <video>: streamed from disk with HTTP
 *    Range support (seeking), never a data URL. Only video files (and posters)
 *    inside the photo folder of an album this app opened or saved are served.
 *  • video:poster — the poster JPEG as a data URL.
 *  • video:stabilize (+ Cancel, progress events) — a gentle stabilized COPY of a video in
 *    `.pebble_cache/video-stab/` (vid.stab, 2 passes); the page's parts that use it play from it.
 *  • video:frame — a still at a source time (cached JPEG in `.pebble_cache/video-frames/`):
 *    the first frame of a page's first part (thumbnails, the printed page).
 * Tests: PEBBLE_TEST_PICK_VIDEO_FROM=<text file> answers the dialog with the
 * absolute path written in that file (empty = cancel), re-read on every pick.
 */
import { ipcMain, dialog, BrowserWindow, protocol } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, createReadStream, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ffmpegPath } from './music.ipc';
import type { PageVideo, VideoImportResult, VideoStabilizeResult } from '../../src/types/video.types';

export const MEDIA_SCHEME = 'pebble-media';
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm']);
const VIDEO_MIME: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
const VIDEOS_DIR = 'videos';
const POSTER_DIR = '.pebble_cache/video-posters';
/** Codecs Chromium (Electron) plays; anything else is offered "Convert to MP4". */
const PLAYABLE_VIDEO = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const PLAYABLE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);

// ── Album photo folders this session may stream from ────────────────────────────
/** Photo folders (meta.sourceFolder) of albums loaded / saved in this session. */
const albumFolders = new Set<string>();
/** project.ipc.ts calls this for every album it loads or saves. */
export function rememberAlbumFolder(folder: unknown): void {
  if (typeof folder === 'string' && folder.trim() && path.isAbsolute(folder)) albumFolders.add(path.resolve(folder));
}
function knownFolder(folder: string): string {
  if (typeof folder !== 'string' || !folder) throw new Error('No album photo folder.');
  const root = path.resolve(folder);
  if (!albumFolders.has(root)) throw new Error('Refused: not the photo folder of an open album.');
  return root;
}
/** Resolve a folder-relative path strictly inside the folder (same rule as blend.ipc.ts). */
function inside(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  if (abs === root || !abs.startsWith(root + path.sep)) throw new Error('Refused: path outside the photo folder.');
  return abs;
}
/** After symlinks: `abs` (which must exist) really lies inside `root`. Else throws. */
async function realInside(root: string, abs: string): Promise<string> {
  const [rr, ra] = await Promise.all([fs.realpath(root), fs.realpath(abs)]);
  if (!ra.startsWith(rr + path.sep)) throw new Error('Refused: the file resolves outside the photo folder.');
  return ra;
}
const toRel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join('/');

// ── ffmpeg ─────────────────────────────────────────────────────────────────────
function ff(): string {
  const p = ffmpegPath();
  if (!p || !existsSync(p)) throw new Error('The bundled ffmpeg is missing.');
  return p;
}

/** `ffmpeg -i file` prints the stream info to stderr (and exits 1: no output given). */
function ffmpegInfo(file: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(ff(), ['-hide_banner', '-i', file], { timeout: 30_000, maxBuffer: 1 << 22 }, (_err, _out, stderr) => resolve(String(stderr ?? '')));
  });
}

export interface ProbeResult {
  width: number; height: number; rotation: number; durationSec: number;
  hasAudio: boolean; videoCodec: string; audioCodec: string;
}

/**
 * Parse `ffmpeg -i` output. Width/height are the DISPLAY size: SAR applied, and
 * swapped for a ±90° rotation (iPhone portrait clips are stored landscape with a
 * `displaymatrix: rotation of -90.00 degrees` side data, or `rotate : 90` tag in
 * older muxes). Only the first video / audio stream counts.
 */
export function parseFfmpegInfo(text: string): ProbeResult | null {
  const lines = text.split(/\r?\n/);
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const durationSec = dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0;
  let vIdx = -1; let videoCodec = ''; let audioCodec = '';
  let w = 0; let h = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    const vm = /Stream #\d+:\d+.*?: Video: ([a-z0-9_]+)/i.exec(l);
    if (vm && vIdx < 0 && !/attached pic/i.test(l)) {
      vIdx = i; videoCodec = vm[1].toLowerCase();
      const size = /,\s*(\d{2,5})x(\d{2,5})(?=[\s,[]|$)/.exec(l);
      if (size) { w = Number(size[1]); h = Number(size[2]); }
      const sar = /SAR (\d+):(\d+)/.exec(l);
      if (sar && w && Number(sar[1]) > 0 && Number(sar[2]) > 0 && sar[1] !== sar[2]) w = Math.round((w * Number(sar[1])) / Number(sar[2]));
    }
    const am = /Stream #\d+:\d+.*?: Audio: ([a-z0-9_]+)/i.exec(l);
    if (am && !audioCodec) audioCodec = am[1].toLowerCase();
  }
  if (vIdx < 0 || !w || !h) return null;
  // Rotation: look in the video stream's own block (until the next "Stream #").
  let rotation = 0;
  for (let i = vIdx + 1; i < lines.length && !/^\s*Stream #/.test(lines[i]); i += 1) {
    const dm = /displaymatrix:\s*rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/i.exec(lines[i]);
    const rt = /^\s*rotate\s*:\s*(-?\d+)/i.exec(lines[i]);
    if (dm) { rotation = Number(dm[1]); break; }
    if (rt) rotation = Number(rt[1]);
  }
  const quarter = Math.round(rotation / 90);
  if (Math.abs(quarter) % 2 === 1) { const t = w; w = h; h = t; }
  return { width: w, height: h, rotation: ((quarter * 90) % 360 + 360) % 360, durationSec, hasAudio: !!audioCodec, videoCodec, audioCodec };
}

function run(args: string[], timeoutMs: number, onStderr?: (chunk: string) => void, opts: { cwd?: string; onChild?: (kill: () => void) => void } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ff(), args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
    opts.onChild?.(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
    let tail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { tail = (tail + d).slice(-3000); onStderr?.(d); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('ffmpeg took too long.')); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(tail.trim().split('\n').slice(-2).join(' ') || `ffmpeg exited with ${code}`));
    });
  });
}

/** Poster frame (≤ 1600 px, display orientation — ffmpeg autorotates) at ~1 s, or 0 for short clips. */
async function writePoster(root: string, absVideo: string, durationSec: number): Promise<string> {
  const stat = await fs.stat(absVideo);
  const rel = toRel(root, absVideo);
  // The name carries a hash of the file + its size/date: two clips with the same name in
  // different folders, or a replaced file, never share a (cached) poster.
  const hash = createHash('sha1').update(`${rel}|${stat.size}|${stat.mtimeMs}`).digest('hex').slice(0, 8);
  const stem = path.basename(absVideo, path.extname(absVideo)).replace(/[^A-Za-z0-9._\- ]+/g, '_').slice(0, 60) || 'video';
  const posterRel = `${POSTER_DIR}/${stem}-${hash}.jpg`;
  const out = inside(root, posterRel);
  await fs.mkdir(path.dirname(out), { recursive: true });
  const at = durationSec >= 2 ? 1 : 0;
  const scale = "scale='if(gte(iw,ih),min(1600,iw),-2)':'if(gte(iw,ih),-2,min(1600,ih))'";
  try {
    await run(['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(at), '-i', absVideo, '-frames:v', '1', '-vf', scale, '-q:v', '3', out], 60_000);
  } catch {
    await run(['-hide_banner', '-loglevel', 'error', '-y', '-i', absVideo, '-frames:v', '1', '-vf', scale, '-q:v', '3', out], 60_000);
  }
  return posterRel;
}

/** Read an album video → PageVideo (+ whether the renderer will need a conversion). */
async function importFile(root: string, abs: string): Promise<VideoImportResult> {
  const info = parseFfmpegInfo(await ffmpegInfo(abs));
  if (!info) return { ok: false, error: 'This file has no readable video stream.' };
  if (!(info.durationSec > 0)) return { ok: false, error: 'Could not read the length of this video.' };
  const poster = await writePoster(root, abs, info.durationSec);
  const video: PageVideo = {
    file: toRel(root, abs), width: info.width, height: info.height,
    durationSec: Math.round(info.durationSec * 1000) / 1000,
    poster, volume: 1, hasAudio: info.hasAudio,
  };
  const needsConvert = !PLAYABLE_VIDEO.has(info.videoCodec) || (info.hasAudio && !PLAYABLE_AUDIO.has(info.audioCodec));
  return { ok: true, video, needsConvert };
}

async function uniqueIn(dir: string, stem: string, ext: string): Promise<string> {
  let dest = path.join(dir, `${stem}${ext}`); let i = 1;
  // eslint-disable-next-line no-await-in-loop
  while (await fs.access(dest).then(() => true, () => false)) { dest = path.join(dir, `${stem}_${i}${ext}`); i += 1; }
  return dest;
}
const safeStem = (p: string) => path.basename(p, path.extname(p)).replace(/[^A-Za-z0-9._\- ]+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'video';

function testPick(): { canceled: boolean; filePaths: string[] } | null {
  const f = process.env.PEBBLE_TEST_PICK_VIDEO_FROM;
  if (!f) return null;
  let p = '';
  try { p = readFileSync(f, 'utf8').trim(); } catch { /* none */ }
  return p ? { canceled: false, filePaths: [p] } : { canceled: true, filePaths: [] };
}

async function pickVideo(e: Electron.IpcMainInvokeEvent, sourceFolder: string): Promise<VideoImportResult | null> {
  const root = knownFolder(sourceFolder);
  const opts: Electron.OpenDialogOptions = {
    title: 'Choose a video', defaultPath: root, properties: ['openFile'],
    filters: [{ name: 'Videos', extensions: [...VIDEO_EXT].map((x) => x.slice(1)) }],
  };
  const win = BrowserWindow.fromWebContents(e.sender);
  const res = testPick() ?? (win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts));
  if (res.canceled || !res.filePaths.length) return null;
  let abs = path.resolve(res.filePaths[0]);
  if (!VIDEO_EXT.has(path.extname(abs).toLowerCase())) return { ok: false, error: 'Choose an MP4, MOV, M4V or WebM video.' };
  try {
    if (!abs.startsWith(root + path.sep)) {
      const dir = path.join(root, VIDEOS_DIR);
      await fs.mkdir(dir, { recursive: true });
      const dest = await uniqueIn(dir, safeStem(abs), path.extname(abs).toLowerCase());
      await fs.copyFile(abs, dest);
      abs = dest;
    }
    return await importFile(root, abs);
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Could not import the video.' };
  }
}

async function convertVideo(e: Electron.IpcMainInvokeEvent, sourceFolder: string, file: string): Promise<VideoImportResult> {
  const root = knownFolder(sourceFolder);
  let tmp = '';
  try {
    const src = inside(root, file);
    const info = parseFfmpegInfo(await ffmpegInfo(src));
    if (!info) return { ok: false, error: 'This file has no readable video stream.' };
    const dir = path.join(root, VIDEOS_DIR);
    await fs.mkdir(dir, { recursive: true });
    await realInside(root, src);
    const out = await uniqueIn(dir, safeStem(src), '.mp4');
    tmp = path.join(dir, `.${path.basename(out)}.part.mp4`);
    const progress = (chunk: string) => {
      const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(chunk);
      if (!m || !info.durationSec) return;
      const t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      if (!e.sender.isDestroyed()) e.sender.send('video:convertProgress', { file, pct: Math.max(0, Math.min(99, Math.round((t / info.durationSec) * 100))) });
    };
    const audio = info.hasAudio ? ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'] : ['-an'];
    // Even dimensions for yuv420p; ffmpeg autorotates, so the result is upright with no rotation tag.
    const common = ['-hide_banner', '-y', '-i', src, '-map', '0:v:0', ...(info.hasAudio ? ['-map', '0:a:0'] : []), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-pix_fmt', 'yuv420p'];
    const tail = [...audio, '-movflags', '+faststart', tmp];
    const vt = process.platform === 'darwin'
      ? [...common, '-c:v', 'h264_videotoolbox', '-b:v', `${Math.max(4, Math.round((info.width * info.height) / 250_000))}M`, '-profile:v', 'high', ...tail]
      : null;
    const x264 = [...common, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', ...tail];
    const limit = Math.max(10 * 60_000, info.durationSec * 20_000);
    try {
      if (!vt) throw new Error('no hardware encoder');
      await run(vt, limit, progress); // hardware H.264 (fast)
    } catch {
      await run(x264, limit, progress);
    }
    await fs.rename(tmp, out);
    tmp = '';
    if (!e.sender.isDestroyed()) e.sender.send('video:convertProgress', { file, pct: 100 });
    const r = await importFile(root, out);
    return r.ok ? { ...r, needsConvert: false } : r;
  } catch (err) {
    if (tmp) await fs.rm(tmp, { force: true }).catch(() => {}); // no half-written file left behind
    return { ok: false, error: (err as Error).message || 'Could not convert the video.' };
  }
}

// ── Stabilize (gentle; a cached copy) ─────────────────────────────────────────
const STAB_DIR = '.pebble_cache/video-stab';
/** Bump when the settings below change: a new hash, a new copy. */
const STAB_VERSION = 'v1-s12-z5';
/** Running jobs by `root|file`: their kill switch (Cancel) and a flag. */
const stabJobs = new Map<string, { cancelled: boolean; kill: (() => void) | null }>();

/**
 * vid.stab's binary transform file (what vidstabdetect writes in this ffmpeg build) → the ASCII
 * format. The bundled ffmpeg 6.0's vidstabtransform fails to read its own binary file
 * ("Cannot parse localmotion!"), but reads the ASCII one fine. Layout (vid.stab serialize.c):
 * "TRF" + version byte, accuracy / shakiness / stepsize (int32), mincontrast (double); then per
 * frame: frame number + count (int32) and `count` local motions of v.x v.y f.x f.y f.size
 * (int16) + contrast + match (double). All little-endian. An ASCII file is passed through.
 */
export function trfToAscii(b: Buffer): string {
  if (b.toString('latin1', 0, 8) === 'VID.STAB') return b.toString('latin1');
  if (b.toString('latin1', 0, 3) !== 'TRF') throw new Error('Unknown stabilization data.');
  let o = 4;
  const i32 = () => { const v = b.readInt32LE(o); o += 4; return v; };
  const i16 = () => { const v = b.readInt16LE(o); o += 2; return v; };
  const f64 = () => { const v = b.readDoubleLE(o); o += 8; return v; };
  const acc = i32(); const shk = i32(); const step = i32(); const mc = f64();
  const out = [`VID.STAB 1\n#      accuracy = ${acc}\n#     shakiness = ${shk}\n#      stepsize = ${step}\n#   mincontrast = ${mc.toFixed(6)}\n`];
  while (o + 8 <= b.length) {
    const fn = i32(); const n = i32();
    if (n < 0 || o + n * 26 > b.length) break;
    const lms: string[] = [];
    for (let k = 0; k < n; k += 1) {
      const vx = i16(); const vy = i16(); const fx = i16(); const fy = i16(); const fs2 = i16(); const c = f64(); const m = f64();
      lms.push(`(LM ${vx} ${vy} ${fx} ${fy} ${fs2} ${c.toFixed(6)} ${m.toFixed(6)})`);
    }
    out.push(`Frame ${fn} (List ${n} [${lms.join(',')}])\n`);
  }
  return out.join('');
}

/**
 * Stabilize `file` into `.pebble_cache/video-stab/<stem>-<hash>.mp4` (reused when it exists):
 *  pass 1 vidstabdetect (shakiness 5) → transforms; pass 2 vidstabtransform: smoothing 12 (about
 *  ±0.4 s at 30 fps), a FIXED 5 % zoom (optzoom 0 — never a bigger crop), shift ≤ 2.5 % of the
 *  short side, angle ≤ 0.015 rad, borders kept from the previous frame (crop=keep) in the rare
 *  case a correction is clamped. Same frames and timing (fps_mode passthrough), sound copied
 *  (AAC re-encode when the codec can't go into MP4). Progress 0–50 % detect, 50–100 % transform.
 */
async function stabilizeVideo(e: Electron.IpcMainInvokeEvent, sourceFolder: string, file: string): Promise<VideoStabilizeResult> {
  const root = knownFolder(sourceFolder);
  const key = `${root}|${file}`;
  if (stabJobs.has(key)) return { ok: false, error: 'This video is already being stabilized.' };
  const job = { cancelled: false, kill: null as (() => void) | null };
  stabJobs.set(key, job);
  const work = path.join(root, STAB_DIR);
  let tmp = ''; let trf = ''; let trfA = '';
  const send = (pct: number) => { if (!e.sender.isDestroyed()) e.sender.send('video:stabilizeProgress', { file, pct }); };
  try {
    const src = inside(root, file);
    await realInside(root, src);
    const info = parseFfmpegInfo(await ffmpegInfo(src));
    if (!info) return { ok: false, error: 'This file has no readable video stream.' };
    const stat = await fs.stat(src);
    const hash = createHash('sha1').update(`${toRel(root, src)}|${stat.size}|${stat.mtimeMs}|${STAB_VERSION}`).digest('hex').slice(0, 10);
    const outRel = `${STAB_DIR}/${safeStem(src).slice(0, 60)}-${hash}.mp4`;
    const out = inside(root, outRel);
    if (await fs.stat(out).then((st) => st.size > 0, () => false)) { send(100); return { ok: true, stabFile: outRel }; }
    await fs.mkdir(work, { recursive: true });
    const tag = `${process.pid}-${Date.now()}`;
    trf = path.join(work, `.${tag}.trf`); trfA = path.join(work, `.${tag}.a.trf`);
    tmp = path.join(work, `.${tag}.part.mp4`);
    const timeOf = (chunk: string) => {
      const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(chunk);
      return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : -1;
    };
    const progress = (lo: number) => (chunk: string) => {
      const t = timeOf(chunk);
      if (t >= 0 && info.durationSec > 0) send(Math.max(0, Math.min(99, Math.round(lo + (t / info.durationSec) * 50))));
    };
    const limit = Math.max(10 * 60_000, info.durationSec * 30_000);
    const onChild = (kill: () => void) => { job.kill = kill; if (job.cancelled) kill(); };
    send(0);
    // Pass 1: detect (relative file names — run inside the cache folder: no filter-graph escaping).
    await run(['-hide_banner', '-nostdin', '-y', '-i', src, '-map', '0:v:0', '-vf', `vidstabdetect=shakiness=5:accuracy=9:result=${path.basename(trf)}`, '-f', 'null', '-'],
      limit, progress(0), { cwd: work, onChild });
    if (job.cancelled) throw new Error('cancelled');
    await fs.writeFile(trfA, trfToAscii(await fs.readFile(trf)), 'latin1');
    const shortSide = Math.max(2, Math.min(info.width, info.height));
    const maxshift = Math.max(4, Math.round(shortSide * 0.025));
    const vf = `vidstabtransform=input=${path.basename(trfA)}:smoothing=12:optzoom=0:zoom=5:crop=keep:maxshift=${maxshift}:maxangle=0.015:interpol=bilinear,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`;
    const common = ['-hide_banner', '-nostdin', '-y', '-i', src, '-map', '0:v:0', ...(info.hasAudio ? ['-map', '0:a:0'] : []), '-vf', vf, '-fps_mode', 'passthrough'];
    const bitrate = `${Math.max(4, Math.round((info.width * info.height) / 250_000))}M`;
    const encoders: string[][] = [
      ...(process.platform === 'darwin' ? [['-c:v', 'h264_videotoolbox', '-b:v', bitrate, '-profile:v', 'high']] : []),
      ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19'],
    ];
    const audios: string[][] = info.hasAudio ? [['-c:a', 'copy'], ['-c:a', 'aac', '-b:a', '192k']] : [['-an']];
    let done = false; let lastErr: unknown = null;
    for (const enc of encoders) {
      for (const au of audios) {
        if (job.cancelled) throw new Error('cancelled');
        try {
          // eslint-disable-next-line no-await-in-loop
          await run([...common, ...enc, ...au, '-movflags', '+faststart', tmp], limit, progress(50), { cwd: work, onChild });
          done = true; break;
        } catch (err) { lastErr = err; }
      }
      if (done) break;
    }
    if (!done) throw lastErr ?? new Error('Could not write the stabilized video.');
    if (job.cancelled) throw new Error('cancelled');
    await fs.rename(tmp, out);
    tmp = '';
    send(100);
    return { ok: true, stabFile: outRel };
  } catch (err) {
    if (job.cancelled) return { ok: false, cancelled: true };
    return { ok: false, error: (err as Error).message || 'Could not stabilize the video.' };
  } finally {
    stabJobs.delete(key);
    for (const f of [tmp, trf, trfA]) if (f) await fs.rm(f, { force: true }).catch(() => {});
  }
}

// ── Stills (the first frame of a page, its thumbnails / the printed page) ──────
const FRAME_DIR = '.pebble_cache/video-frames';
const frameJobs = new Map<string, Promise<string>>();
/** A JPEG of `file` at source time `atSec` (upright, ≤ 3840 px), cached; returns its folder-relative path. */
async function videoFrame(sourceFolder: string, file: string, atSec: number): Promise<string> {
  const root = knownFolder(sourceFolder);
  const src = inside(root, file);
  if (!VIDEO_EXT.has(path.extname(src).toLowerCase())) throw new Error('Not a video file.');
  await realInside(root, src);
  const stat = await fs.stat(src);
  const at = Math.max(0, Number.isFinite(atSec) ? atSec : 0);
  const ms = Math.round(at * 1000);
  const hash = createHash('sha1').update(`${toRel(root, src)}|${stat.size}|${stat.mtimeMs}`).digest('hex').slice(0, 8);
  const rel = `${FRAME_DIR}/${safeStem(src).slice(0, 60)}-${hash}-${ms}.jpg`;
  const out = inside(root, rel);
  if (await fs.stat(out).then((st) => st.size > 0, () => false)) return rel;
  const running = frameJobs.get(out);
  if (running) return running;
  const p = (async () => {
    await fs.mkdir(path.dirname(out), { recursive: true });
    const tmp = `${out}.${process.pid}.part.jpg`;
    const scale = "scale='if(gte(iw,ih),min(3840,iw),-2)':'if(gte(iw,ih),-2,min(3840,ih))'";
    try {
      try {
        await run(['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(at), '-i', src, '-frames:v', '1', '-vf', scale, '-q:v', '2', tmp], 60_000);
        if (!(await fs.stat(tmp).then((st) => st.size > 0, () => false))) throw new Error('no frame');
      } catch {
        // At / past the very end: the last decodable frame.
        await run(['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-sseof', '-0.2', '-i', src, '-frames:v', '1', '-vf', scale, '-q:v', '2', tmp], 60_000);
      }
      await fs.rename(tmp, out);
      return rel;
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
      frameJobs.delete(out);
    }
  })();
  frameJobs.set(out, p);
  return p;
}

// ── pebble-media:// (streaming with Range support) ────────────────────────────
/** Must run BEFORE app.ready (main.ts). */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    // corsEnabled: the preview loads videos with crossOrigin='anonymous' (+ the ACAO header below) so
    // its canvas stays untainted (WebGL texture) and WebAudio gets the sound (videoMix.ts) — not silence.
    { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } },
  ]);
}

function mediaUrl(abs: string): string {
  return `${MEDIA_SCHEME}://media/${abs.split(path.sep).filter(Boolean).map(encodeURIComponent).join('/')}`;
}

/** URL → absolute path, served only when it is a video inside a known album folder. */
function servable(url: string): string | null {
  let abs: string;
  try {
    const u = new URL(url);
    if (u.host !== 'media') return null;
    const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    abs = process.platform === 'win32' ? path.resolve(parts.join(path.sep)) : path.resolve(path.sep + parts.join(path.sep));
  } catch { return null; }
  if (!VIDEO_EXT.has(path.extname(abs).toLowerCase())) return null;
  for (const root of albumFolders) if (abs.startsWith(root + path.sep)) return abs;
  return null;
}

async function serveMedia(req: Request): Promise<Response> {
  const asked = servable(req.url);
  if (!asked) return new Response('Forbidden', { status: 403 });
  // Symlinks: serve the REAL file, and only when it is still inside an album folder.
  let abs = '';
  for (const root of albumFolders) {
    if (!asked.startsWith(root + path.sep)) continue;
    try { abs = await realInside(root, asked); break; } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return new Response('Not found', { status: 404 });
    }
  }
  if (!abs) return new Response('Forbidden', { status: 403 });
  let size: number;
  try { size = (await fs.stat(abs)).size; } catch { return new Response('Not found', { status: 404 }); }
  if (size === 0) return new Response(new Uint8Array(0), { status: 200, headers: { 'Content-Length': '0', 'Access-Control-Allow-Origin': '*' } });
  const type = VIDEO_MIME[path.extname(abs).toLowerCase()] ?? 'application/octet-stream';
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') ?? '');
  let start = 0; let end = size - 1; let status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(size - 1, Number(range[2])); } else { start = Math.max(0, size - Number(range[2])); }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}`, 'Access-Control-Allow-Origin': '*' } });
    }
    status = 206;
  }
  const headers: Record<string, string> = {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Cache-Control': 'no-cache',
    // CORS: the renderer (file:// or the dev server) is another origin. With
    // <video crossOrigin="anonymous"> this keeps WebAudio (MediaElementSource) and
    // canvas frame grabs untainted — without it the mixer hears silence.
    'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  if (req.method === 'HEAD') return new Response(null, { status, headers });
  const body = Readable.toWeb(createReadStream(abs, { start, end })) as unknown as ReadableStream;
  return new Response(body, { status, headers });
}

export function registerVideoIpc(): void {
  protocol.handle(MEDIA_SCHEME, (req) => serveMedia(req));
  ipcMain.handle('video:pick', (e, sourceFolder: string) => pickVideo(e, sourceFolder));
  ipcMain.handle('video:convert', (e, sourceFolder: string, file: string) => convertVideo(e, sourceFolder, file));
  ipcMain.handle('video:url', (_e, sourceFolder: string, file: string) => {
    const root = knownFolder(sourceFolder);
    const abs = inside(root, file);
    if (!VIDEO_EXT.has(path.extname(abs).toLowerCase())) throw new Error('Not a video file.');
    return mediaUrl(abs);
  });
  ipcMain.handle('video:stabilize', (e, sourceFolder: string, file: string) => stabilizeVideo(e, sourceFolder, file));
  ipcMain.handle('video:stabilizeCancel', (_e, sourceFolder: string, file: string) => {
    const job = stabJobs.get(`${knownFolder(sourceFolder)}|${file}`);
    if (job) { job.cancelled = true; job.kill?.(); }
  });
  ipcMain.handle('video:frame', (_e, sourceFolder: string, file: string, atSec: number) => videoFrame(sourceFolder, file, atSec));
  ipcMain.handle('video:poster', async (_e, sourceFolder: string, poster: string) => {
    const root = knownFolder(sourceFolder);
    const abs = inside(root, poster);
    if (path.extname(abs).toLowerCase() !== '.jpg') throw new Error('Not a poster.');
    const real = await realInside(root, abs); // symlinks never lead out of the folder
    return `data:image/jpeg;base64,${(await fs.readFile(real)).toString('base64')}`;
  });
}
