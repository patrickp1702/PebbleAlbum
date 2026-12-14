/**
 * pebble.ts — "Add to Pebble": writes finished art into Pebble's user libraries.
 *
 *   root = $PEBBLE_LIBRARY_DIR || ~/PebbleAlbum   (os.homedir(): app.getPath('home') ignores $HOME on macOS)
 *   sticker → <root>/stickers/<stem>.png      trimmed transparent PNG, long side ~1200 px — the album's
 *             "My Stickers" (same naming as Pebble's electron/ipc/cutout.ipc.ts: sanitize + _1, _2 …)
 *             + <root>/stickers/.svg-src/<stem>.svg (the vector source)
 *   corner  → <root>/corners/<stem>.svg + <stem>.json { label, goldArt }; viewBox tightened to the art
 *             (authored for the TOP-LEFT corner; the album rotates it for the others) → id user_corner_<stem>
 *   frame   → <root>/frames/<stem>.svg  + <stem>.json; full-page viewBox kept → id user_frame_<stem>
 * Every SVG is sanitised first.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddToPebbleRequest, AddToPebbleResult, PebbleLibraryItem, PebbleTarget } from '../shared/ipc';
import { sanitizeSvg } from './sanitize';
import { tightenViewBox, trimmedPng } from './svgRender';

export function pebbleLibraryRoot(): string {
  return process.env.PEBBLE_LIBRARY_DIR ? path.resolve(process.env.PEBBLE_LIBRARY_DIR) : path.join(os.homedir(), 'PebbleAlbum');
}

const DIRS: Record<PebbleTarget, string> = { sticker: 'stickers', corner: 'corners', frame: 'frames' };

/** Same as Pebble's cutout.ipc.ts sanitize(): [a-z0-9_- ] only, spaces → _. */
export function sanitizeName(name: string, fallback = 'art'): string {
  return name.replace(/[^a-z0-9_\- ]/gi, '').trim().replace(/\s+/g, '_') || fallback;
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

/** Same scheme as cutout.ipc.ts freePath(): <stem>.<ext>, <stem>_1.<ext>, … */
async function freePath(dir: string, stem: string, ext: string): Promise<string> {
  let p = path.join(dir, `${stem}.${ext}`);
  let i = 1;
  // eslint-disable-next-line no-await-in-loop
  while (await exists(p)) { p = path.join(dir, `${stem}_${i}.${ext}`); i += 1; }
  return p;
}

export async function addToPebble(req: AddToPebbleRequest): Promise<AddToPebbleResult> {
  const target = req.target;
  if (typeof target !== 'string' || !Object.hasOwn(DIRS, target)) throw new Error(`Unknown target "${String(target)}".`);
  const clean = sanitizeSvg(req.svg);
  const dir = path.join(pebbleLibraryRoot(), DIRS[target]);
  await fs.mkdir(dir, { recursive: true });
  const label = String(req.name || '').trim().slice(0, 120) || (target === 'sticker' ? 'Sticker' : target === 'corner' ? 'Corner' : 'Frame');

  if (target === 'sticker') {
    const { png } = await trimmedPng(clean, 1200);
    const out = await freePath(dir, sanitizeName(label, 'sticker'), 'png');
    const stem = path.basename(out, '.png');
    await fs.writeFile(out, png);
    const srcDir = path.join(dir, '.svg-src');
    await fs.mkdir(srcDir, { recursive: true });
    const srcFile = path.join(srcDir, `${stem}.svg`);
    await fs.writeFile(srcFile, sanitizeSvg(clean, { pretty: true }));
    return { path: out, extra: [srcFile], id: stem, target };
  }

  const svg = target === 'corner' ? (await tightenViewBox(clean)).svg : clean;
  const out = await freePath(dir, sanitizeName(label, target), 'svg');
  const stem = path.basename(out, '.svg');
  await fs.writeFile(out, sanitizeSvg(svg, { pretty: true }));
  const side = path.join(dir, `${stem}.json`);
  await fs.writeFile(side, `${JSON.stringify({ label, goldArt: !!req.goldArt }, null, 2)}\n`);
  return { path: out, extra: [side], id: `user_${target}_${stem}`, target };
}

export async function listPebble(target: PebbleTarget): Promise<PebbleLibraryItem[]> {
  if (typeof target !== 'string' || !Object.hasOwn(DIRS, target)) return [];
  const dir = path.join(pebbleLibraryRoot(), DIRS[target]);
  let files: string[] = [];
  try { files = await fs.readdir(dir); } catch { return []; }
  const ext = target === 'sticker' ? '.png' : '.svg';
  const out: PebbleLibraryItem[] = [];
  for (const f of files.filter((x) => x.toLowerCase().endsWith(ext) && !x.startsWith('.')).sort()) {
    const stem = f.slice(0, -ext.length);
    let name = stem;
    if (target !== 'sticker') {
      try {
        // eslint-disable-next-line no-await-in-loop
        const j = JSON.parse(await fs.readFile(path.join(dir, `${stem}.json`), 'utf8'));
        if (typeof j?.label === 'string' && j.label.trim()) name = j.label.trim();
      } catch { /* no sidecar */ }
    }
    out.push({ name, path: path.join(dir, f), target });
  }
  return out;
}
