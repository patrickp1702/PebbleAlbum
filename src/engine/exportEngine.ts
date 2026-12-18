/**
 * exportEngine.ts
 * -----------------------------------------------------------------------------
 * Renderer-side export orchestration. Each page is rendered to a full-DPI PNG
 * data URL (via a render callback supplied by the canvas layer) and then handed
 * to the main process over IPC for PDF / JPEG / PNG output.
 *
 * The actual Fabric.js → dataURL rendering lives in the canvas component; this
 * module is the glue + validation layer so it stays testable.
 */
import { displayFile } from './aiVersions';
import type { PebbleProject, AlbumPage } from '@shared/pebble.types';
import { ensureFontsLoaded } from './fontLoader';
import { facingPageIndex } from './spreads';
import type { ExportPageData, PDFExportOptions, ImageExportOptions } from '@shared/ipc.types';

export type ExportFormat = 'pdf' | 'jpeg' | 'png';

export interface ExportRequest {
  format: ExportFormat;
  quality: number;        // 1..100 (jpeg)
  dpiOverride?: number;
  includeBleedMarks: boolean;
  includePageNumbers: boolean;
  range: 'all' | 'current' | 'custom';
  rangeStart?: number;    // 1-based inclusive
  rangeEnd?: number;
  outputDir: string;
  openAfter: boolean;
}

/** A function the canvas layer provides: render a page at `scale` × album px → PNG data URL. */
export type PageRenderer = (page: AlbumPage, scale: number) => Promise<string>;

/**
 * Resolve which page indices to export based on the request. With `pages`, VIDEO
 * pages (add-on, src/types/video.types.ts) are left out — unless `videoPrinted`
 * (meta.videoPagesInPrint === 'frame'): then they print as normal pages (their first frame).
 */
export function resolveRange(req: ExportRequest, total: number, currentIndex: number, pages?: AlbumPage[], videoPrinted = false): number[] {
  const out = resolveRangeAll(req, total, currentIndex);
  return pages && !videoPrinted ? out.filter((i) => pages[i]?.type !== 'video') : out;
}
/** The album prints its video pages (their first frame) instead of leaving them out. */
export const printsVideoPages = (project: Pick<PebbleProject, 'meta'>): boolean => project.meta?.videoPagesInPrint === 'frame';

/** Video pages inside the requested range (they are skipped by PDF / JPEG / PNG). */
export function videoPagesInRange(req: ExportRequest, pages: AlbumPage[], currentIndex: number): number {
  return resolveRangeAll(req, pages.length, currentIndex).filter((i) => pages[i]?.type === 'video').length;
}

function resolveRangeAll(req: ExportRequest, total: number, currentIndex: number): number[] {
  if (req.range === 'current') return [currentIndex];
  if (req.range === 'custom') {
    const s = Math.max(1, req.rangeStart ?? 1) - 1;
    const e = Math.min(total, req.rangeEnd ?? total);
    const out: number[] = [];
    for (let i = s; i < e; i += 1) out.push(i);
    return out;
  }
  return Array.from({ length: total }, (_, i) => i);
}

export interface PrintWarning { page: number; kind: string; message: string }

/**
 * Pre-export print checklist. Flags low-resolution images (below ~150 effective
 * DPI at print size) and missing source images.
 */
export function runPrintChecklist(
  project: PebbleProject,
  records: { filename: string; width: number; height: number; missing?: boolean }[],
): PrintWarning[] {
  const warns: PrintWarning[] = [];
  const byName = new Map(records.map((r) => [r.filename, r]));
  const targetDpi = project.meta.dpi;
  const videoPrinted = printsVideoPages(project);
  const hasVideo = project.pages.some((p) => p.type === 'video'); // left out or printed: the pairs may shift
  project.pages.forEach((page, pi) => {
    if (page.type === 'video') return; // video pages are not printed
    page.images.forEach((img) => {
      // Video pages (not printed) shift the facing pairs: a photo across the spread whose
      // other half is no longer on the facing sheet would print split.
      if (img.spanId && hasVideo) {
        const twinPage = project.pages.findIndex((p, k) => k !== pi && p.images.some((o) => o.spanId === img.spanId && o.id !== img.id));
        if (twinPage >= 0 && pi < twinPage && facingPageIndex(project.pages, pi, videoPrinted) !== twinPage) {
          warns.push({ page: pi + 1, kind: 'spread', message: `${img.filename} runs across pages ${pi + 1}–${twinPage + 1}, which no longer face each other in print (${videoPrinted ? 'a printed video page shifts the pairs' : 'a video page is left out before them'}). Move a page or the photo.` });
        }
      }
      // The file actually printed: the photo's AI version when it shows one.
      const rec = byName.get(displayFile(img)) ?? byName.get(img.filename);
      if (!rec || rec.missing) {
        warns.push({ page: pi + 1, kind: 'missing', message: `Missing source image: ${img.filename}` });
        return;
      }
      // Effective DPI = source pixels / printed inches.
      const printedInchesW = img.position.width / targetDpi;
      const effDpi = printedInchesW > 0 ? rec.width / printedInchesW : targetDpi;
      if (effDpi < 150) {
        warns.push({ page: pi + 1, kind: 'lowres', message: `${img.filename} ~${Math.round(effDpi)} DPI (below 150).` });
      }
    });
  });
  return warns;
}

/**
 * Drive the export. Renders each page to a data URL, then dispatches to the
 * appropriate IPC channel.
 * @returns the output path(s) reported by the main process.
 */
export async function runExport(
  project: PebbleProject,
  req: ExportRequest,
  currentIndex: number,
  renderPage: PageRenderer,
  onProgress?: (pct: number, step: string) => void,
): Promise<string | string[]> {
  await ensureFontsLoaded(); // webfonts must be decoded before text is rasterised
  const dpi = req.dpiOverride ?? project.meta.dpi;
  const videoPrinted = printsVideoPages(project);
  const indices = resolveRange(req, project.pages.length, currentIndex, project.pages, videoPrinted); // video pages left out unless printed
  if (!indices.length) {
    throw new Error(videoPagesInRange(req, project.pages, currentIndex)
      ? 'Nothing to export — video pages are left out of PDF, JPEG and PNG (they appear in Save video).'
      : 'Nothing to export in this range.');
  }
  // Printed position of each page (video pages take no place in the printed book).
  const printedIndex = (albumIndex: number) => (videoPrinted ? albumIndex : project.pages.slice(0, albumIndex).filter((p) => p.type !== 'video').length);

  // Album px are ALREADY at the album's DPI (3600×2400 @300 dpi = 12×8 in), so
  // the render scale is 1 unless a different DPI is asked for.
  const scale = dpi / (project.meta.dpi > 0 ? project.meta.dpi : dpi);
  const name = project.meta.name || 'PebbleAlbum';
  const opts: PDFExportOptions | ImageExportOptions = req.format === 'pdf'
    ? {
      outputDir: req.outputDir, projectName: name, dpi: project.meta.dpi,
      includeBleedMarks: req.includeBleedMarks, includePageNumbers: req.includePageNumbers,
      widthPx: project.meta.albumWidth, heightPx: project.meta.albumHeight,
    }
    : { outputDir: req.outputDir, projectName: name, quality: req.quality, format: req.format };

  // ⚠ One page at a time: render → hand to the main process → drop. Collecting
  // every page first held the whole album in memory and crashed the window.
  const session = await window.pebble.exportBegin(req.format, opts);
  try {
    for (let i = 0; i < indices.length; i += 1) {
      const page = project.pages[indices[i]];
      onProgress?.(Math.round((i / indices.length) * 98), `Page ${i + 1} of ${indices.length}`);
      // eslint-disable-next-line no-await-in-loop
      const pageData: ExportPageData = { index: printedIndex(indices[i]), dataUrl: await renderPage(page, scale) };
      // eslint-disable-next-line no-await-in-loop
      await window.pebble.exportAddPage(session, pageData);
    }
    onProgress?.(99, 'Finishing file');
    const paths = await window.pebble.exportEnd(session);
    onProgress?.(100, 'Done');
    return req.format === 'pdf' ? paths[0] : paths;
  } catch (e) {
    await window.pebble.exportAbort(session).catch(() => { /* already closed */ });
    throw e;
  }
}
