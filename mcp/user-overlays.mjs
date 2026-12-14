/**
 * user-overlays.mjs — the MCP server's side of "My corners & frames" (SVG Studio output).
 * Same contract as electron/ipc/overlays.ipc.ts: <lib>/corners/<stem>.svg and <lib>/frames/<stem>.svg
 * (+ optional <stem>.json sidecar { label?, goldArt? }) become patterns user_corner_<stem> /
 * user_frame_<stem>. <lib> = PEBBLE_LIBRARY_DIR or ~/PebbleAlbum. SVGs are sanitised; unsafe files skipped.
 */
import fss from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const MAX_BYTES = 3 * 1024 * 1024;

export function libraryDir() {
  const o = process.env.PEBBLE_LIBRARY_DIR;
  return o && o.trim() ? path.resolve(o.trim()) : path.join(os.homedir(), 'PebbleAlbum');
}

/** Cleaned SVG markup, or null when the file must be rejected. */
export function sanitizeUserSvg(src) {
  let s = String(src).replace(/^﻿/, '');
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
  if (/[\s"'/]on[a-z]+\s*=/i.test(s)) return null;
  if (/javascript\s*:/i.test(s)) return null;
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

function scanDir(kind, sub) {
  const dir = path.join(libraryDir(), sub);
  let files = [];
  try { files = fss.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.svg')).sort(); } catch { return []; }
  const out = [];
  for (const f of files) {
    const stem = f.replace(/\.svg$/i, '');
    try {
      const full = path.join(dir, f);
      const st = fss.statSync(full);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      const svg = sanitizeUserSvg(fss.readFileSync(full, 'utf-8'));
      if (!svg) continue;
      let label = stem.replace(/[_-]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
      let goldArt = false;
      try {
        const side = JSON.parse(fss.readFileSync(path.join(dir, `${stem}.json`), 'utf-8'));
        if (typeof side.label === 'string' && side.label.trim()) label = side.label.trim().slice(0, 80);
        goldArt = side.goldArt === true;
      } catch { /* no / bad sidecar */ }
      out.push({ id: `user_${kind}_${stem}`, kind, label, svg, goldArt });
    } catch { /* skip unreadable */ }
  }
  return out;
}

/** Cheap change signature: file names + mtimes + sizes of both dirs (svg and json). */
function signature() {
  const parts = [libraryDir()];
  for (const sub of ['corners', 'frames']) {
    const dir = path.join(libraryDir(), sub);
    try {
      for (const f of fss.readdirSync(dir).sort()) {
        if (!/\.(svg|json)$/i.test(f)) continue;
        try { const st = fss.statSync(path.join(dir, f)); parts.push(`${sub}/${f}:${st.mtimeMs}:${st.size}`); } catch { /* gone */ }
      }
    } catch { /* no dir */ }
  }
  return parts.join('|');
}

/** id -> raw SVG for the currently registered user overlays. */
export const USER_OVERLAY_SVGS = new Map();
let lastSig = null;

/**
 * Re-scan (only when the library changed) and sync `patterns` (the server's PATTERNS array, mutated
 * in place) + USER_OVERLAY_SVGS. Safe to call before every catalog / render call.
 */
export function refreshUserOverlays(patterns) {
  const sig = signature();
  if (sig === lastSig) return;
  lastSig = sig;
  const list = [...scanDir('corner', 'corners'), ...scanDir('frame', 'frames')];
  for (let i = patterns.length - 1; i >= 0; i -= 1) if (patterns[i].user) patterns.splice(i, 1);
  USER_OVERLAY_SVGS.clear();
  for (const it of list) {
    if (patterns.some((p) => p.id === it.id)) continue;
    USER_OVERLAY_SVGS.set(it.id, it.svg);
    const base = { id: it.id, label: it.label, type: 'svg_overlay', group: 'My corners & frames', tint: false, opacity: 1, user: true };
    if (it.goldArt) base.recolor = 'gold';
    patterns.push(it.kind === 'corner'
      ? { ...base, positions: ['top-left', 'top-right', 'bottom-left', 'bottom-right'], scaleFactor: 0.24 }
      : { ...base, mode: 'full_frame' });
  }
}
