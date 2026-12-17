/**
 * youtubeAudio.ipc.ts
 * -----------------------------------------------------------------------------
 * "From YouTube link…" in the slideshow music picker: fetch ONE video's audio
 * into the music library (~/PebbleAlbum/music) with the user's own yt-dlp.
 *
 *  • youtube:status   — is yt-dlp installed? Looked up on PATH plus
 *                       /opt/homebrew/bin, /usr/local/bin, ~/.local/bin (an app
 *                       started from Finder has a bare PATH). Pebble NEVER
 *                       downloads, installs or bundles yt-dlp: the user runs
 *                       `brew install yt-dlp`.
 *  • youtube:download — validate the link HERE (src/engine/youtubeUrl.ts; the
 *                       renderer's check is only a convenience), then spawn yt-dlp
 *                       without a shell, with an argument array, the canonical
 *                       url after `--`, its config files ignored, no --exec, a
 *                       30-minute duration filter, a 200 MB size cap and a 10-minute
 *                       timeout. Output goes to a hidden temp folder inside the
 *                       music folder; the finished file is renamed after the video
 *                       title and recorded in music-sources.json.
 *  • youtube:cancel   — kill the process tree and remove the partial files.
 *  • youtube:progress — event: yt-dlp's percent, streamed to the renderer.
 *
 * Tests: PEBBLE_YTDLP_PATH points at a fake yt-dlp (only that path is tried).
 */
import { ipcMain, app, type WebContents } from 'electron';
import { promises as fs, constants as fsConst } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { checkYouTubeUrl } from '../../src/engine/youtubeUrl';
import { ffmpegPath, userMusicDir, writeMusicSource } from './music.ipc';
import type { YtDlpStatus, YouTubeAudioProgress, YouTubeAudioResult, YouTubeAudioErrorCode } from '../../src/types/ipc.types';

const INSTALL_CMD = 'brew install yt-dlp';
const UPGRADE_CMD = 'brew upgrade yt-dlp';
const MAX_DURATION_SEC = 30 * 60;
const MAX_FILESIZE = '200M';
const TIMEOUT_MS = 10 * 60 * 1000;
const TMP_PREFIX = '.yt-';
const AUDIO_EXT = ['.m4a', '.mp3', '.aac', '.ogg', '.opus', '.wav', '.flac'];
/** Extensions the music list shows (music.ipc.ts AUDIO_EXT); others are refused. */
const LIBRARY_EXT = new Set(['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.flac']);

// ---- finding yt-dlp ----------------------------------------------------------

function extraDirs(): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
}

function searchDirs(): string[] {
  const fromPath = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  // Absolute directories only: a relative PATH entry would resolve against the cwd.
  return [...new Set([...fromPath, ...extraDirs()])].filter((d) => path.isAbsolute(d));
}

async function isExecutableFile(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') await fs.access(p, fsConst.X_OK);
    return true;
  } catch { return false; }
}

export async function findYtDlp(): Promise<string | null> {
  const override = process.env.PEBBLE_YTDLP_PATH?.trim();
  if (override) return (await isExecutableFile(override)) ? path.resolve(override) : null;
  const names = process.platform === 'win32' ? ['yt-dlp.exe'] : ['yt-dlp'];
  for (const dir of searchDirs()) {
    for (const n of names) {
      const p = path.join(dir, n);
      // eslint-disable-next-line no-await-in-loop
      if (await isExecutableFile(p)) return p;
    }
  }
  return null;
}

/** PATH for the child: its own folder + the Homebrew folders first, so yt-dlp finds
 *  its helpers (e.g. the JS runtime it uses for YouTube) even from a Finder launch. */
function childEnv(bin: string): NodeJS.ProcessEnv {
  const dirs = [path.dirname(bin), ...extraDirs(), ...(process.env.PATH ?? '').split(path.delimiter)].filter(Boolean);
  return { ...process.env, PATH: [...new Set(dirs)].join(path.delimiter), PYTHONIOENCODING: 'utf-8' };
}

function versionOf(bin: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 15_000, env: childEnv(bin), windowsHide: true }, (err, stdout) => {
      resolve(err ? undefined : String(stdout).trim().split(/\r?\n/)[0]?.slice(0, 40) || undefined);
    });
  });
}

/** yt-dlp versions are dates (2025.10.22). Older than ~6 months often fails on YouTube. */
function isOutdated(version?: string): boolean {
  const m = version?.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})/);
  if (!m) return false;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Date.now() - t > 180 * 24 * 3600 * 1000;
}

export async function ytDlpStatus(): Promise<YtDlpStatus> {
  const bin = await findYtDlp();
  if (!bin) return { found: false, installCommand: INSTALL_CMD, upgradeCommand: UPGRADE_CMD };
  const version = await versionOf(bin);
  return { found: true, path: bin, version, outdated: isOutdated(version), installCommand: INSTALL_CMD, upgradeCommand: UPGRADE_CMD };
}

// ---- errors in plain words -----------------------------------------------------

function fail(code: YouTubeAudioErrorCode, error: string): YouTubeAudioResult {
  return { ok: false, code, error };
}

function explain(output: string): YouTubeAudioResult {
  const t = output.toLowerCase();
  const has = (...k: string[]) => k.some((x) => t.includes(x));
  if (has('private video', 'video is private')) return fail('private', 'This video is private, so its audio can’t be fetched.');
  if (has('confirm your age', 'age-restricted', 'age restricted', 'inappropriate for some users')) {
    return fail('age-restricted', 'This video is age-restricted, so its audio can’t be fetched without signing in.');
  }
  if (has('members-only', 'join this channel', 'premieres in', 'this live event will begin')) {
    return fail('unavailable', 'This video isn’t available to watch right now (members-only or not started yet).');
  }
  if (has('video unavailable', 'this video is not available', 'has been removed', 'not available in your country', 'no longer available', 'account associated with this video has been terminated')) {
    return fail('unavailable', 'This video is unavailable (removed, blocked in your country, or the link is wrong).');
  }
  if (has('no such option', 'unrecognized arguments', 'nsig extraction failed', 'unable to extract', 'please report this issue', 'requested format is not available', 'http error 403', 'not a bot', 'signature extraction failed', 'only images are available')) {
    return fail('outdated', `YouTube refused the download; your yt-dlp is probably too old. Run “${UPGRADE_CMD}” in Terminal, then try again.`);
  }
  if (has('unable to download webpage', 'getaddrinfo', 'nodename nor servname', 'name or service not known', 'temporary failure in name resolution', 'network is unreachable', 'connection refused', 'connection reset', 'timed out', 'urlopen error', 'failed to resolve', 'no route to host')) {
    return fail('network', 'Couldn’t reach YouTube. Check your internet connection and try again.');
  }
  const last = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^error:/i.test(l)).pop();
  return fail('failed', last ? `yt-dlp failed: ${last.replace(/^error:\s*/i, '').slice(0, 240)}` : 'yt-dlp failed to fetch the audio.');
}

// ---- file naming -------------------------------------------------------------

/** A title → a safe file stem (no separators/control chars/reserved chars, no leading dot). */
export function sanitizeTitle(title: string): string {
  const s = title
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\-\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, 80)
    .trim();
  return s || 'YouTube audio';
}

async function uniqueDest(dir: string, stem: string, ext: string): Promise<string> {
  let dest = path.join(dir, `${stem}${ext}`);
  let i = 1;
  // eslint-disable-next-line no-await-in-loop
  while (await fs.access(dest).then(() => true, () => false)) { dest = path.join(dir, `${stem}_${i}${ext}`); i += 1; }
  return dest;
}

/** yt-dlp output templates treat `%` as a field marker: escape it in literal paths. */
const tmpl = (p: string) => p.replace(/%/g, '%%');

// ---- the one running job -----------------------------------------------------

interface Job { child: ChildProcess; tmpDir: string; cancelled: boolean; timedOut: boolean }
let current: Job | null = null;

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    return;
  }
  // Spawned detached → it leads its own process group; signal the whole group (yt-dlp + ffmpeg).
  try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
  }, 2500).unref();
}

async function readMeta(tmpDir: string): Promise<{ title?: string; duration?: number } | null> {
  try {
    const lines = (await fs.readFile(path.join(tmpDir, 'meta.json'), 'utf8')).split(/\r?\n/).filter(Boolean);
    const j = JSON.parse(lines[lines.length - 1]);
    return { title: typeof j.title === 'string' ? j.title : undefined, duration: typeof j.duration === 'number' ? j.duration : undefined };
  } catch { return null; }
}

async function findAudio(tmpDir: string): Promise<string | null> {
  let files: string[] = [];
  try { files = await fs.readdir(tmpDir); } catch { return null; }
  const audio = files.filter((f) => AUDIO_EXT.includes(path.extname(f).toLowerCase()));
  audio.sort((a, b) => (path.extname(b) === '.m4a' ? 1 : 0) - (path.extname(a) === '.m4a' ? 1 : 0));
  for (const f of audio) {
    const p = path.join(tmpDir, f);
    // eslint-disable-next-line no-await-in-loop
    const st = await fs.stat(p).catch(() => null);
    if (st?.isFile() && st.size > 0) return p;
  }
  return null;
}

export async function downloadYouTubeAudio(sender: WebContents, rawUrl: unknown): Promise<YouTubeAudioResult> {
  const chk = checkYouTubeUrl(rawUrl);
  if (!chk.ok) return fail('invalid-url', chk.error);
  if (current) return fail('busy', 'Another YouTube download is still running.');
  const bin = await findYtDlp();
  if (!bin) return fail('not-installed', `yt-dlp isn’t installed. Install it in Terminal with “${INSTALL_CMD}”, then try again.`);
  const ff = ffmpegPath();
  if (!ff) return fail('failed', 'The audio converter (ffmpeg) is missing from this Pebble build.');

  const musicDir = userMusicDir();
  await fs.mkdir(musicDir, { recursive: true });
  const tmpDir = await fs.mkdtemp(path.join(musicDir, TMP_PREFIX));

  const send = (p: YouTubeAudioProgress) => { if (!sender.isDestroyed()) sender.send('youtube:progress', p); };
  const args = [
    '--ignore-config', '--no-exec', '--no-playlist', '--no-cache-dir',
    '-x', '--audio-format', 'm4a',
    '--ffmpeg-location', ff,
    '--max-filesize', MAX_FILESIZE,
    '--match-filter', `duration < ${MAX_DURATION_SEC} & !is_live`,
    '--restrict-filenames', '--newline', '--no-mtime', '--socket-timeout', '30',
    '--print-to-file', 'before_dl:%(.{id,title,duration})j', tmpl(path.join(tmpDir, 'meta.json')),
    '-o', `${tmpl(tmpDir)}${path.sep}audio.%(ext)s`,
    '--', chk.url,
  ];

  send({ phase: 'starting', percent: null });
  const child = spawn(bin, args, {
    cwd: tmpDir, env: childEnv(bin), shell: false, windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const job: Job = { child, tmpDir, cancelled: false, timedOut: false };
  current = job;

  let out = ''; let err = '';
  let tooLong = false; let tooBig = false;
  let title: string | undefined;
  let lastPct = -1; let phase: YouTubeAudioProgress['phase'] = 'starting';
  const cap = (s: string, add: string) => (s + add).slice(-64 * 1024);
  let pending = '';

  let metaAsked = false;
  const onLine = (line: string) => {
    if (/does not pass filter/i.test(line)) tooLong = true;
    if (/larger than max-filesize/i.test(line)) tooBig = true;
    const m = line.match(/^\[download\]\s+(\d{1,3}(?:\.\d+)?)%/);
    if (m) {
      if (!metaAsked) {
        // The title is written (before_dl) just before the first progress line.
        metaAsked = true;
        void readMeta(tmpDir).then((meta) => { if (meta?.title) { title = meta.title; send({ phase, percent: lastPct >= 0 ? lastPct : null, title }); } });
      }
      const pct = Math.min(100, Number(m[1]));
      if (phase !== 'download' || pct - lastPct >= 1 || pct === 100) {
        phase = 'download'; lastPct = pct;
        send({ phase, percent: pct, title });
      }
    } else if (/^\[(ExtractAudio|Fixup\w*|ffmpeg|Metadata)\]/.test(line) && phase !== 'convert') {
      phase = 'convert';
      send({ phase, percent: null, title });
    }
  };
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (d: string) => {
    out = cap(out, d);
    pending += d;
    const lines = pending.split(/\r?\n|\r/);
    pending = lines.pop() ?? '';
    for (const l of lines) onLine(l.trim());
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (d: string) => { err = cap(err, d); });

  const timer = setTimeout(() => { job.timedOut = true; killTree(child); }, TIMEOUT_MS);
  const exit = await new Promise<{ code: number | null; spawnError?: Error }>((resolve) => {
    child.once('error', (e) => resolve({ code: null, spawnError: e }));
    child.once('close', (code) => resolve({ code }));
  });
  clearTimeout(timer);

  try {
    if (exit.spawnError) return fail('not-installed', `Couldn’t start yt-dlp (${exit.spawnError.message}). Reinstall it with “${INSTALL_CMD}”.`);
    if (job.cancelled) return fail('cancelled', 'Download cancelled.');
    if (job.timedOut) return fail('timeout', 'The download took longer than 10 minutes and was stopped. Try again later.');
    if (tooLong) return fail('too-long', 'This video is longer than 30 minutes (or is a live stream). Pick a shorter video.');
    if (tooBig) return fail('too-big', 'The audio is larger than 200 MB. Pick a shorter video.');
    if (exit.code !== 0) return explain(`${err}\n${out}`);

    const meta = await readMeta(tmpDir);
    if (meta?.duration && meta.duration >= MAX_DURATION_SEC) {
      return fail('too-long', 'This video is longer than 30 minutes. Pick a shorter video.');
    }
    const file = await findAudio(tmpDir);
    if (!file) return fail('failed', 'yt-dlp finished but no audio file came out.');
    const ext = path.extname(file).toLowerCase();
    if (!LIBRARY_EXT.has(ext)) return fail('failed', `yt-dlp produced a ${ext} file, which Pebble can’t play.`);

    send({ phase: 'saving', percent: 100, title: meta?.title });
    const realTitle = (meta?.title ?? title ?? '').trim() || `YouTube ${chk.videoId}`;
    const dest = await uniqueDest(musicDir, sanitizeTitle(realTitle), ext);
    await fs.rename(file, dest);
    await writeMusicSource(path.basename(dest), {
      source: 'youtube', url: chk.url, videoId: chk.videoId, title: realTitle, addedAt: new Date().toISOString(),
    }).catch(() => {});
    return {
      ok: true,
      title: realTitle,
      track: { path: dest, name: realTitle, source: 'library', origin: 'youtube', sourceUrl: chk.url },
    };
  } finally {
    current = null;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function cancelYouTubeAudio(): void {
  if (!current) return;
  current.cancelled = true;
  killTree(current.child);
}

/** Leftover temp folders from a crash / force-quit. */
async function removeStaleTemps(): Promise<void> {
  const dir = userMusicDir();
  let names: string[] = [];
  try { names = await fs.readdir(dir); } catch { return; }
  await Promise.all(names.filter((n) => n.startsWith(TMP_PREFIX))
    .map((n) => fs.rm(path.join(dir, n), { recursive: true, force: true }).catch(() => {})));
}

export function registerYouTubeAudioIpc(): void {
  ipcMain.handle('youtube:status', () => ytDlpStatus());
  ipcMain.handle('youtube:download', (e, url: unknown) => downloadYouTubeAudio(e.sender, url));
  ipcMain.handle('youtube:cancel', () => cancelYouTubeAudio());
  app.on('before-quit', () => cancelYouTubeAudio());
  void removeStaleTemps();
}
