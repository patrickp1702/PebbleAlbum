#!/usr/bin/env node
/**
 * make-samples.mjs — (re)builds the bundled offline sample PNGs used by "Try sample"
 * and the mock provider:
 *   resources/sample-line.png   Pebble's gold rose corner (assets/overlays/ai_rose_corner.svg)
 *                               recoloured to dark ink on white, ~1200 px — "AI line art".
 *   resources/sample-color.png  a flat multi-colour sticker (assets/sticker/balloon_cluster.svg)
 *                               on white, ~1200 px — "AI flat colours".
 * Run from the repo root: node tools/svg-studio/test/make-samples.mjs
 */
import sharp from 'sharp';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const out = path.resolve(here, '../resources');
await mkdir(out, { recursive: true });

async function onWhite(svgText, longSide, margin, file) {
  const m = /viewBox="([\d.\s-]+)"/.exec(svgText);
  const [, , vw, vh] = m[1].trim().split(/\s+/).map(Number);
  const inner = longSide - 2 * margin;
  const scale = inner / Math.max(vw, vh);
  const density = 72 * scale;
  const art = await sharp(Buffer.from(svgText), { density }).resize({ width: Math.round(vw * scale), height: Math.round(vh * scale), fit: 'fill' }).png().toBuffer();
  const meta = await sharp(art).metadata();
  const W = meta.width + 2 * margin; const H = meta.height + 2 * margin;
  await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
    .composite([{ input: art, left: margin, top: margin }])
    .flatten({ background: '#ffffff' })
    .png({ compressionLevel: 9, palette: false })
    .toFile(path.join(out, file));
  console.log(file, W, 'x', H);
}

// Rose corner → dark ink (every gradient stop + fill becomes #1e1e1e).
let rose = await readFile(path.join(repo, 'assets/overlays/ai_rose_corner.svg'), 'utf8');
rose = rose.replace(/stop-color="#[0-9a-f]{6}"/gi, 'stop-color="#1e1e1e"');
await onWhite(rose, 1200, 60, 'sample-line.png');

const balloons = await readFile(path.join(repo, 'assets/sticker/balloon_cluster.svg'), 'utf8');
await onWhite(balloons, 1200, 90, 'sample-color.png');
