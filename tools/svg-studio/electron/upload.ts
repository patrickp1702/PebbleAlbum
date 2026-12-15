/**
 * upload.ts — Upload image: one entry point for the dialog, a file dropped on the window
 * and a pasted image file.
 *   • SVG (.svg / .svgz, or SVG text under any name) → sanitised and returned as markup:
 *     the renderer uses it as is (the drawing when it is empty, otherwise a group).
 *   • A raster (PNG, JPEG, WebP, GIF, TIFF, AVIF) → re-encoded into the tool's work folder
 *     like an AI image, so the chat shows the same trace card (vectorise → editor).
 * The bytes are untrusted: sizes are capped, gzip output is capped, rasters must decode.
 */
import { app, dialog } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import type { UploadedImage } from '../shared/ipc';
import { newId, storeWorkImage } from './ai';
import { svgFromText } from './files';
import { mainWindow } from './state';

const MAX_BYTES = 50 * 1024 * 1024;
const RASTER_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'tif', 'tiff', 'avif'];
const RASTER_FORMATS = new Set(['png', 'jpeg', 'webp', 'gif', 'tiff', 'heif']);

/** A display-safe file name (no folders, no control characters). */
function cleanName(name: unknown): string {
  // eslint-disable-next-line no-control-regex
  const n = path.basename(String(name ?? '')).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  return n || 'image';
}

function isSvgText(buf: Buffer): boolean {
  const head = buf.subarray(0, 4096).toString('utf8').replace(/^﻿/, '').trimStart();
  return head.startsWith('<') && /<svg[\s>]/i.test(head);
}

export async function classifyUpload(data: Buffer, rawName: unknown): Promise<UploadedImage> {
  const name = cleanName(rawName);
  if (!data.length) throw new Error(`${name} is empty.`);
  if (data.length > MAX_BYTES) throw new Error(`${name} is larger than 50 MB.`);
  let buf = data;
  // .svgz (gzip-compressed SVG)
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try { buf = gunzipSync(buf, { maxOutputLength: MAX_BYTES }); } catch { throw new Error(`${name} could not be unpacked (or is larger than 50 MB unpacked).`); }
  }
  if (isSvgText(buf)) return { kind: 'svg', ...svgFromText(buf.toString('utf8'), name) };

  let format: string | undefined;
  try { format = (await sharp(buf, { animated: false }).metadata()).format; } catch { format = undefined; }
  if (!format || !RASTER_FORMATS.has(format)) {
    throw new Error(`${name} is not an image SVG Studio can read. Use PNG, JPEG, WebP, GIF, TIFF, AVIF or SVG.`);
  }
  const source = await storeWorkImage(buf, newId('upload'), { model: 'Uploaded image', note: name });
  return { kind: 'image', name, source };
}

/** QA only (unpackaged + debug port): answers the Upload dialog for the scripted test. */
const QA_UPLOAD = !app.isPackaged && process.env.STUDIO_DEBUG_PORT ? process.env.STUDIO_QA_UPLOAD_FILE || '' : '';

async function pickFile(): Promise<string | null> {
  if (QA_UPLOAD) return QA_UPLOAD;
  const w = mainWindow();
  const opts: Electron.OpenDialogOptions = {
    title: 'Upload an image or SVG',
    properties: ['openFile'],
    filters: [
      { name: 'Images and SVG', extensions: ['svg', 'svgz', ...RASTER_EXT] },
      { name: 'SVG', extensions: ['svg', 'svgz'] },
      { name: 'Images (traced to SVG)', extensions: RASTER_EXT },
    ],
  };
  const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

export async function uploadImage(): Promise<UploadedImage | null> {
  const file = await pickFile();
  if (!file) return null;
  const st = await fs.stat(file);
  if (st.size > MAX_BYTES) throw new Error(`${path.basename(file)} is larger than 50 MB.`);
  return classifyUpload(await fs.readFile(file), path.basename(file));
}

export async function uploadImageData(name: unknown, data: unknown): Promise<UploadedImage> {
  if (!(data instanceof Uint8Array)) throw new Error('Nothing to upload.');
  if (data.byteLength > MAX_BYTES) throw new Error(`${cleanName(name)} is larger than 50 MB.`);
  return classifyUpload(Buffer.from(data.buffer, data.byteOffset, data.byteLength), name);
}
