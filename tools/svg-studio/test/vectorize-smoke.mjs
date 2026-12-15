#!/usr/bin/env node
/**
 * vectorize-smoke.mjs — runs SVG Studio's vectoriser (electron/vectorize/trace.ts, bundled
 * on the fly with esbuild; no Electron) on the bundled samples and writes each SVG plus a
 * sharp-rendered PNG preview (on a checkerboard, so transparency shows) into <outDir>.
 *
 *   node tools/svg-studio/test/vectorize-smoke.mjs <outDir>
 *
 * Prints paths / layers / bytes / ms per case; exits 1 when a case produces no paths.
 */
import { build } from 'esbuild';
import sharp from 'sharp';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const studio = path.resolve(here, '..');
const out = path.resolve(process.argv[2] || path.join(studio, 'test-out/vec'));
await mkdir(out, { recursive: true });

// Bundles live under node_modules/.cache so their bare imports (sharp, potrace…) resolve.
const cacheDir = path.resolve(studio, '../../node_modules/.cache/svg-studio-test');
await mkdir(cacheDir, { recursive: true });
const bundle = path.join(cacheDir, 'trace.bundle.mjs');
await build({
  entryPoints: [path.join(studio, 'electron/vectorize/trace.ts')],
  bundle: true, platform: 'node', format: 'esm', outfile: bundle, packages: 'external', logLevel: 'error',
  absWorkingDir: path.resolve(studio, '../..'),
});
const { vectorize } = await import(pathToFileURL(bundle).href);
const { defaultTraceOptions } = await import(pathToFileURL(await (async () => {
  const f = path.join(cacheDir, 'ipc.bundle.mjs');
  await build({ entryPoints: [path.join(studio, 'shared/ipc.ts')], bundle: true, platform: 'node', format: 'esm', outfile: f, logLevel: 'error' });
  return f;
})()).href);

const line = path.join(studio, 'resources/sample-line.png');
const color = path.join(studio, 'resources/sample-color.png');

// A frame-like input: the rose corner in the top-left quarter of a white page (what the AI
// returns for "frame" is similar: ornate corners, empty centre).
const frameSrc = path.join(out, '_frame-input.png');
{
  const corner = await sharp(line).resize({ width: 640 }).png().toBuffer();
  await sharp({ create: { width: 1200, height: 1500, channels: 3, background: '#ffffff' } })
    .composite([{ input: corner, left: 10, top: 10 }]).png().toFile(frameSrc);
}

const cases = [
  { name: 'line-ink', src: line, kind: 'corner', style: 'line', o: {} },
  { name: 'line-gold', src: line, kind: 'corner', style: 'gold', o: {} },
  { name: 'line-gold-repeat', src: line, kind: 'corner', style: 'gold', o: { smoothing: 1.2 } },
  { name: 'color-6', src: color, kind: 'sticker', style: 'flat', o: { colors: 6 } },
  { name: 'color-6-gold', src: color, kind: 'sticker', style: 'flat', o: { colors: 6, recolor: 'gold' } },
  { name: 'color-line-mode', src: color, kind: 'sticker', style: 'line', o: {} },
  { name: 'frame-corner-3x2', src: line, kind: 'frame', style: 'gold', o: {} },
  { name: 'frame-corner-1x1', src: line, kind: 'frame', style: 'gold', o: { frameAspect: 1 } },
  { name: 'frame-corner-2x3-noborder', src: line, kind: 'frame', style: 'line', o: { frameAspect: 2 / 3, frameBorder: false, frameCornerSize: 0.35 } },
  { name: 'frame-corner-color', src: color, kind: 'frame', style: 'flat', o: { colors: 4 } },
  { name: 'frame-quarter-window', src: line, kind: 'frame', style: 'gold', o: { frameSource: 'quarter', frameWindow: 0.62 } },
  { name: 'frame-quarter-fullpage', src: frameSrc, kind: 'frame', style: 'gold', o: { frameSource: 'quarter', frameWindow: 0.62 } },
  { name: 'line-one-path', src: line, kind: 'corner', style: 'line', o: { separateShapes: false } },
  { name: 'icon-filled', src: line, kind: 'icon', style: 'filled', o: {} },
  { name: 'color-12', src: color, kind: 'sticker', style: 'flat', o: { colors: 12 } },
  { name: 'color-6-keep-holes', src: color, kind: 'sticker', style: 'flat', o: { colors: 6, clearHoles: false } },
];

async function checker(w, h, cell = 24) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><pattern id="c" width="${cell * 2}" height="${cell * 2}" patternUnits="userSpaceOnUse"><rect width="${cell * 2}" height="${cell * 2}" fill="#fff"/><rect width="${cell}" height="${cell}" fill="#e6e6e6"/><rect x="${cell}" y="${cell}" width="${cell}" height="${cell}" fill="#e6e6e6"/></pattern></defs><rect width="100%" height="100%" fill="url(#c)"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

let failed = false;
const paths = {};
for (const c of cases) {
  const options = { ...defaultTraceOptions(c.kind, c.style), ...c.o };
  const r = await vectorize({ sourcePath: c.src, kind: c.kind, options });
  await writeFile(path.join(out, `${c.name}.svg`), r.svg);
  const W = 900; const scale = W / r.width;
  const art = await sharp(Buffer.from(r.svg), { density: 72 * scale }).resize({ width: W }).png().toBuffer();
  const meta = await sharp(art).metadata();
  await sharp(await checker(meta.width, meta.height)).composite([{ input: art }]).png().toFile(path.join(out, `${c.name}.png`));
  console.log(`${c.name.padEnd(22)} ${String(r.width).padStart(5)}×${String(r.height).padEnd(5)} paths=${String(r.paths).padStart(3)} layers=${String(r.layers).padStart(2)} bytes=${String(r.bytes).padStart(7)} ms=${r.ms}`);
  if (!r.paths) failed = true;
  paths[c.name] = r.paths;
}
// One <path> per shape: the sample must give several paths, and the opt-out exactly one (line mode).
// The line sample is ONE connected outline with many holes → one shape (holes must stay holes, not become filled paths).
if (paths['line-ink'] !== 1) { console.error(`FAIL: line-ink is one connected shape, expected 1 <path>, got ${paths['line-ink']}`); failed = true; }
if (paths['line-one-path'] !== 1) { console.error(`FAIL: separateShapes=false should give 1 <path>, got ${paths['line-one-path']}`); failed = true; }
if (!(paths['color-6'] > 6)) { console.error(`FAIL: color-6 should have more paths than layers, got ${paths['color-6']}`); failed = true; }
if (!(paths['icon-filled'] >= 1)) failed = true;
process.exit(failed ? 1 : 0);
