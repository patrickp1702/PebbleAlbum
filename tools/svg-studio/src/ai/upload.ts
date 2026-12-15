/**
 * upload.ts — Upload image (⌘U, the chat's upload button, or files dropped on the window).
 *   • An SVG is used as is: it becomes the drawing when the tab is empty, otherwise it is
 *     added as one group (same path as pasting an SVG; sanitised in the main process).
 *   • A PNG / JPEG / WebP / GIF / TIFF / AVIF gets the same chat card as an AI image:
 *     trace it to SVG with the sliders, then "Open in editor" / "Add to Pebble".
 *     The composer's kind + style chips set the trace defaults.
 */
import { reactive } from 'vue';
import type { UploadedImage } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { useDocStore } from '@studio/stores/doc';
import { pasteSvgDocument } from '@studio/editor/pasteSvg';
import { ai, composer, errText, nextId, type ChatResult } from './aiState';

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 12;

/** Drop-target state for the window overlay. */
export const dropState = reactive({ over: false });

function baseName(name: string): string {
  return name.replace(/\.[a-z0-9]{1,5}$/i, '');
}

function pushCard(name: string): ChatResult {
  const doc = useDocStore();
  doc.chatOpen = true;
  ai.entries.push({ id: nextId(), role: 'result', pending: true, kind: composer.kind, style: composer.style, prompt: baseName(name), source: null, error: null });
  return ai.entries[ai.entries.length - 1] as ChatResult; // the reactive proxy
}

/** "rose.png: …" unless the message already names the file. */
function errFor(name: string, e: unknown): string {
  const m = errText(e);
  return m.includes(name) ? m : `${name}: ${m}`;
}

function showError(name: string, e: unknown): void {
  const card = pushCard(name);
  card.error = errFor(name, e);
  card.pending = false;
}

/** Put an upload where it belongs: SVG → the drawing; raster → a trace card in the chat. */
async function place(r: UploadedImage, card: ChatResult | null): Promise<void> {
  const doc = useDocStore();
  if (r.kind === 'image') {
    const c = card ?? pushCard(r.name);
    c.source = r.source;
    c.pending = false;
    return;
  }
  if (card) { const i = ai.entries.indexOf(card); if (i >= 0) ai.entries.splice(i, 1); }
  const how = await pasteSvgDocument(r.svg, r.name);
  if (!how) return;
  if (how === 'drawing') { doc.fileName = /\.svg$/i.test(r.name) ? r.name : `${baseName(r.name)}.svg`; doc.filePath = null; }
  if (r.note) doc.setStatus(`${doc.status} · ${r.note}`);
}

/** The Upload dialog (⌘U / upload buttons). */
export async function uploadImage(): Promise<void> {
  let r: UploadedImage | null;
  try { r = await studio.uploadImage(); } catch (e) { showError('Upload', e); return; }
  if (r) await place(r, null);
}

/** Files dropped on the window (or pasted image files). One at a time, in order. */
export async function uploadFiles(files: File[]): Promise<void> {
  const doc = useDocStore();
  if (files.length > MAX_FILES) doc.setStatus(`Uploading the first ${MAX_FILES} of ${files.length} files`);
  for (const f of files.slice(0, MAX_FILES)) {
    if (f.size > MAX_BYTES) { showError(f.name, new Error(`${f.name} is larger than 50 MB.`)); continue; }
    // A raster shows its card (with the progress bar) at once; an SVG replaces nothing until it is read.
    const svgLike = /\.svgz?$/i.test(f.name) || f.type === 'image/svg+xml';
    const card = svgLike ? null : pushCard(f.name);
    try {
      const r = await studio.uploadImageData(f.name, new Uint8Array(await f.arrayBuffer()));
      await place(r, card);
    } catch (e) {
      if (card) { card.error = errFor(f.name, e); card.pending = false; } else showError(f.name, e);
    }
  }
}

const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');

/** Window-wide drag & drop of image / SVG files. Returns the uninstall function. */
export function installDrop(): () => void {
  let depth = 0;
  const enter = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; dropState.over = true; };
  const over = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; };
  const leave = (e: DragEvent) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) dropState.over = false; };
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0; dropState.over = false;
    const files = Array.from(e.dataTransfer!.files);
    if (files.length) void uploadFiles(files);
  };
  document.addEventListener('dragenter', enter);
  document.addEventListener('dragover', over);
  document.addEventListener('dragleave', leave);
  document.addEventListener('drop', drop);
  return () => {
    document.removeEventListener('dragenter', enter);
    document.removeEventListener('dragover', over);
    document.removeEventListener('dragleave', leave);
    document.removeEventListener('drop', drop);
  };
}
