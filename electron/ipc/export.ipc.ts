/**
 * export.ipc.ts
 * -----------------------------------------------------------------------------
 * Receives rendered page PNG data URLs from the renderer and writes:
 *   - a multi-page PDF (PDFKit), optionally with bleed marks + page numbers
 *   - a JPEG sequence (Sharp)
 *   - a PNG sequence (Sharp)
 *
 * ⚠ Pages arrive ONE AT A TIME (begin → addPage… → end). Sending every page in
 * a single IPC message made the renderer hold the whole album as full-size
 * PNGs (gigabytes on a 26-page album) and crash to a blank window.
 */
import { ipcMain, BrowserWindow } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import PDFDocument from 'pdfkit';
import { createWriteStream, type WriteStream } from 'node:fs';
import type { ExportPageData, PDFExportOptions, ImageExportOptions } from '../../src/types/ipc.types';

function dataUrlToBuffer(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(',');
  return Buffer.from(dataUrl.slice(comma + 1), 'base64');
}

function pad(n: number): string { return String(n + 1).padStart(3, '0'); }

type Session =
  | { kind: 'pdf'; opts: PDFExportOptions; out: string; doc: PDFKit.PDFDocument; stream: WriteStream; count: number }
  | { kind: 'image'; opts: ImageExportOptions; paths: string[] };

const sessions = new Map<string, Session>();
let nextId = 1;

async function beginExport(format: 'pdf' | 'jpeg' | 'png', opts: PDFExportOptions | ImageExportOptions): Promise<string> {
  await fs.mkdir(opts.outputDir, { recursive: true });
  const id = `export-${nextId}`; nextId += 1;
  if (format === 'pdf') {
    const out = path.join(opts.outputDir, `${opts.projectName}.pdf`);
    const doc = new PDFDocument({ autoFirstPage: false });
    const stream = createWriteStream(out);
    doc.pipe(stream);
    sessions.set(id, { kind: 'pdf', opts: opts as PDFExportOptions, out, doc, stream, count: 0 });
  } else {
    sessions.set(id, { kind: 'image', opts: { ...(opts as ImageExportOptions), format }, paths: [] });
  }
  return id;
}

async function addExportPage(id: string, page: ExportPageData): Promise<void> {
  const s = sessions.get(id);
  if (!s) throw new Error('Export session not found');
  const buf = dataUrlToBuffer(page.dataUrl);
  if (s.kind === 'pdf') {
    // PDF pages are sized in POINTS (1/72 in): album px ÷ dpi × 72 gives the
    // real print size (3600×2400 px @300 dpi → 12×8 in).
    const dpi = s.opts.dpi > 0 ? s.opts.dpi : 300;
    const w = (s.opts.widthPx / dpi) * 72; const h = (s.opts.heightPx / dpi) * 72;
    // Embed as high-quality JPEG: PDFKit stores it as-is (fast, small), whereas
    // a full-size PNG is re-deflated in JS and blocks the main process.
    const jpeg = await sharp(buf).flatten({ background: '#ffffff' })
      .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
    s.doc.addPage({ size: [w, h], margin: 0 });
    s.doc.image(jpeg, 0, 0, { width: w, height: h });
    if (s.opts.includeBleedMarks) drawBleedMarks(s.doc, w, h);
    if (s.opts.includePageNumbers) {
      s.doc.fontSize(9).fillColor('#888').text(String(s.count + 1), 0, h - 18, { width: w, align: 'center' });
    }
    s.count += 1;
    return;
  }
  const ext = s.opts.format === 'jpeg' ? 'jpg' : 'png';
  const out = path.join(s.opts.outputDir, `${s.opts.projectName}_page_${pad(page.index)}.${ext}`);
  const pipe = sharp(buf);
  await (s.opts.format === 'jpeg' ? pipe.flatten({ background: '#ffffff' }).jpeg({ quality: s.opts.quality }) : pipe.png()).toFile(out);
  s.paths.push(out);
}

async function endExport(id: string): Promise<string[]> {
  const s = sessions.get(id);
  if (!s) throw new Error('Export session not found');
  sessions.delete(id);
  if (s.kind === 'image') return s.paths;
  const done = new Promise<void>((resolve, reject) => { s.stream.on('finish', () => resolve()); s.stream.on('error', reject); });
  s.doc.end();
  await done;
  return [s.out];
}

/** Cancel a half-written export: close the file and remove the partial PDF. */
async function abortExport(id: string): Promise<void> {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  if (s.kind !== 'pdf') return;
  await new Promise<void>((resolve) => { s.stream.on('close', () => resolve()); s.stream.destroy(); });
  await fs.rm(s.out, { force: true });
}

function drawBleedMarks(doc: PDFKit.PDFDocument, w: number, h: number): void {
  const len = 12;
  doc.lineWidth(0.5).strokeColor('#000');
  const corners: [number, number][] = [[0, 0], [w, 0], [0, h], [w, h]];
  for (const [x, y] of corners) {
    doc.moveTo(x, y).lineTo(x + (x === 0 ? len : -len), y).stroke();
    doc.moveTo(x, y).lineTo(x, y + (y === 0 ? len : -len)).stroke();
  }
}

export function registerExportIpc(): void {
  ipcMain.handle('export:begin', (_e, format: 'pdf' | 'jpeg' | 'png', opts: PDFExportOptions | ImageExportOptions) => beginExport(format, opts));
  ipcMain.handle('export:addPage', (_e, id: string, page: ExportPageData) => addExportPage(id, page));
  ipcMain.handle('export:end', (_e, id: string) => endExport(id));
  ipcMain.handle('export:abort', (_e, id: string) => abortExport(id));
}

// Re-export for the BrowserWindow type used above.
export type { BrowserWindow };
