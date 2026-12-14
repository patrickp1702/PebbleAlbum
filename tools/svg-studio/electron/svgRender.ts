/**
 * svgRender.ts — rasterising SVG with sharp (librsvg) + small root-attribute edits.
 * Used by export, Add to Pebble (sticker PNG, corner bounds) and the library.
 */
import sharp from 'sharp';
import { optimize } from 'svgo';

export interface Box { x: number; y: number; width: number; height: number }

/** The SVG's intrinsic size at 72 dpi (= user units for px width/height or a bare viewBox). */
export async function intrinsicSize(svg: string): Promise<{ width: number; height: number }> {
  const m = await sharp(Buffer.from(svg), { density: 72 }).metadata();
  if (!m.width || !m.height) throw new Error('Could not measure the SVG.');
  return { width: m.width, height: m.height };
}

/** Render so the long side is `longSide` px. Returns raw RGBA. */
export async function renderRaw(svg: string, longSide: number): Promise<{ data: Buffer; width: number; height: number }> {
  const s = await intrinsicSize(svg);
  const density = Math.max(1, Math.min(60000, (72 * longSide) / Math.max(s.width, s.height)));
  const { data, info } = await sharp(Buffer.from(svg), { density }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** Render so the output width is exactly `width` px (height follows the aspect). */
export function renderToWidth(svg: string, width: number, intrinsic: { width: number; height: number }): sharp.Sharp {
  const density = Math.max(1, Math.min(60000, (72 * width) / intrinsic.width));
  return sharp(Buffer.from(svg), { density }).resize({ width: Math.round(width) });
}

/** Bounding box (px) of pixels with alpha > threshold, or null when nothing is visible. */
export function alphaBounds(raw: { data: Buffer; width: number; height: number }, threshold = 8): Box | null {
  const { data, width: w, height: h } = raw;
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (data[row + x * 4 + 3] > threshold) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** The root's viewBox (falls back to width/height). */
export function viewBoxOf(svg: string, fallback: { width: number; height: number }): Box {
  const tag = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? '';
  const vb = /\sviewBox\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
  if (vb) {
    const n = vb.trim().split(/[\s,]+/).map(Number);
    if (n.length === 4 && n.every(Number.isFinite) && n[2] > 0 && n[3] > 0) return { x: n[0], y: n[1], width: n[2], height: n[3] };
  }
  return { x: 0, y: 0, width: fallback.width, height: fallback.height };
}

/** Set / remove attributes on the root <svg> element (svgo AST; values are plain strings). */
export function setRootAttrs(svg: string, attrs: Record<string, string | null>): string {
  const plugin = {
    name: 'studioRootAttrs',
    fn: () => ({
      root: {
        enter: (root: { children: Array<{ type: string; name?: string; attributes?: Record<string, string> }> }) => {
          const el = root.children.find((c) => c.type === 'element');
          if (!el?.attributes) return;
          for (const [k, v] of Object.entries(attrs)) {
            if (v === null) delete el.attributes[k]; else el.attributes[k] = v;
          }
        },
      },
    }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return optimize(svg, { multipass: false, plugins: [plugin as any] }).data;
}

const r2 = (n: number) => String(Math.round(n * 100) / 100);

/**
 * Tighten the viewBox to the visible art (corners: the album anchors the art's box at
 * the page's top-left). `pad` = fraction of the art size kept around it.
 */
export async function tightenViewBox(svg: string, pad = 0.01): Promise<{ svg: string; box: Box }> {
  const size = await intrinsicSize(svg);
  const vb = viewBoxOf(svg, size);
  const raw = await renderRaw(svg, 1600);
  const b = alphaBounds(raw);
  if (!b) throw new Error('The drawing is empty — nothing to add.');
  const sx = vb.width / raw.width; const sy = vb.height / raw.height;
  const p = Math.max(b.width * sx, b.height * sy) * pad;
  const box = {
    x: Math.max(vb.x, vb.x + b.x * sx - p),
    y: Math.max(vb.y, vb.y + b.y * sy - p),
    width: 0, height: 0,
  };
  box.width = Math.min(vb.x + vb.width, vb.x + (b.x + b.width) * sx + p) - box.x;
  box.height = Math.min(vb.y + vb.height, vb.y + (b.y + b.height) * sy + p) - box.y;
  const out = setRootAttrs(svg, {
    viewBox: `${r2(box.x)} ${r2(box.y)} ${r2(box.width)} ${r2(box.height)}`,
    width: r2(box.width),
    height: r2(box.height),
    preserveAspectRatio: null,
  });
  return { svg: out, box };
}

/** Trimmed transparent PNG of the art, long side ≈ `longSide` px. */
export async function trimmedPng(svg: string, longSide = 1200): Promise<{ png: Buffer; width: number; height: number }> {
  const probe = await renderRaw(svg, 600);
  const pb = alphaBounds(probe);
  if (!pb) throw new Error('The drawing is empty — nothing to add.');
  const frac = Math.max(pb.width / probe.width, pb.height / probe.height);
  const full = Math.min(8000, Math.max(longSide, Math.round(longSide / Math.max(0.05, frac))));
  const raw = await renderRaw(svg, full);
  const b = alphaBounds(raw);
  if (!b) throw new Error('The drawing is empty — nothing to add.');
  const pad = 2;
  const left = Math.max(0, b.x - pad); const top = Math.max(0, b.y - pad);
  const width = Math.min(raw.width - left, b.width + 2 * pad); const height = Math.min(raw.height - top, b.height + 2 * pad);
  const png = await sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 4 } })
    .extract({ left, top, width, height })
    .resize({ width: longSide, height: longSide, fit: 'inside', withoutEnlargement: true })
    .png({ compressionLevel: 9 })
    .toBuffer({ resolveWithObject: true });
  return { png: png.data, width: png.info.width, height: png.info.height };
}
