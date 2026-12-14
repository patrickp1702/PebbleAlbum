/**
 * overlays.ipc.ts — user-made corner / frame art (written by SVG Studio) in the library:
 *   <lib>/corners/<stem>.svg (+ <stem>.json)  -> id user_corner_<stem> (authored for the TOP-LEFT corner)
 *   <lib>/frames/<stem>.svg  (+ <stem>.json)  -> id user_frame_<stem>  (full-page frame, transparent centre)
 * Sidecar: { "label"?: string, "goldArt"?: boolean }.
 * Every SVG is sanitised defensively (see sanitizeUserSvg) — unsafe files are skipped, never executed.
 */
import { ipcMain } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { libraryDir } from '../libraryDir';
import type { UserOverlay } from '../../src/types/ipc.types';

const MAX_BYTES = 3 * 1024 * 1024;

/** Returns the cleaned SVG markup, or null when the file must be rejected. */
export function sanitizeUserSvg(src: string): string | null {
  let s = src.replace(/^﻿/, '');
  if (!/<svg[\s>]/i.test(s)) return null;
  if (/<script/i.test(s) || /<foreignObject/i.test(s) || /<iframe/i.test(s) || /<embed/i.test(s) || /<object/i.test(s)) return null;
  if (/<!ENTITY/i.test(s)) return null;
  // Prefixed script / foreignObject (e.g. <x:script xmlns:x=svg>).
  if (/<(?:[\w.-]+:)?(?:script|foreignObject)/i.test(s)) return null;
  // SMIL that retargets href / xml:base (<set attributeName="href" to="https://...">, <animate ...>).
  for (const m of s.matchAll(/<(?:[\w.-]+:)?(?:set|animate\w*)\b[^>]*>/gi)) {
    if (/attributeName\s*=\s*["']?\s*(?:xlink:|xml:)?(?:href|base)\b/i.test(m[0])) return null;
  }
  // CSS escapes (@imp\ort, u\rl(...)) inside <style> or style="" attributes; image-set().
  for (const m of s.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) if (m[1].includes('\\')) return null;
  for (const m of s.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) if ((m[1] ?? m[2] ?? '').includes('\\')) return null;
  if (/image-set\s*\(/i.test(s)) return null;
  // Event-handler attributes (onload=, onclick=, ...).
  if (/[\s"'/]on[a-z]+\s*=/i.test(s)) return null;
  if (/javascript\s*:/i.test(s)) return null;
  // External references: only same-document (#id) and data:image base64 hrefs are allowed.
  for (const m of s.matchAll(/(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const v = (m[1] ?? m[2] ?? '').trim();
    if (v && !v.startsWith('#') && !/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(v)) return null;
  }
  if (/@import/i.test(s)) return null;
  for (const m of s.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)) {
    const v = m[2].trim();
    if (v && !v.startsWith('#') && !/^data:image\//i.test(v)) return null;
  }
  s = s.replace(/<\?xml[^>]*\?>/gi, '').replace(/<!DOCTYPE[^>]*>/gi, '');
  return s.trim();
}

async function scanDir(kind: 'corner' | 'frame', sub: string): Promise<UserOverlay[]> {
  const dir = path.join(libraryDir(), sub);
  let files: string[] = [];
  try { files = (await fs.readdir(dir)).filter((f) => f.toLowerCase().endsWith('.svg')).sort(); } catch { return []; }
  const out: UserOverlay[] = [];
  for (const f of files) {
    const full = path.join(dir, f);
    const stem = f.replace(/\.svg$/i, '');
    try {
      // eslint-disable-next-line no-await-in-loop
      const st = await fs.stat(full);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      // eslint-disable-next-line no-await-in-loop
      const svg = sanitizeUserSvg(await fs.readFile(full, 'utf-8'));
      if (!svg) continue;
      let label = stem.replace(/[_-]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
      let goldArt = false;
      try {
        // eslint-disable-next-line no-await-in-loop
        const side = JSON.parse(await fs.readFile(path.join(dir, `${stem}.json`), 'utf-8')) as { label?: unknown; goldArt?: unknown };
        if (typeof side.label === 'string' && side.label.trim()) label = side.label.trim().slice(0, 80);
        goldArt = side.goldArt === true;
      } catch { /* no / bad sidecar */ }
      out.push({ id: `user_${kind}_${stem}`, kind, label, svg, goldArt });
    } catch { /* skip unreadable */ }
  }
  return out;
}

export async function listUserOverlays(): Promise<UserOverlay[]> {
  return [...(await scanDir('corner', 'corners')), ...(await scanDir('frame', 'frames'))];
}

export function registerOverlaysIpc(): void {
  ipcMain.handle('overlays:listUser', () => listUserOverlays());
}
