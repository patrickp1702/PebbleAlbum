/**
 * libraryDir.ts — root of the user's global Pebble art library (stickers/, corners/, frames/).
 * PEBBLE_LIBRARY_DIR overrides it (tests; Electron's home path ignores $HOME on macOS);
 * otherwise ~/PebbleAlbum.
 */
import { app } from 'electron';
import path from 'node:path';

export function libraryDir(): string {
  const o = process.env.PEBBLE_LIBRARY_DIR;
  return o && o.trim() ? path.resolve(o.trim()) : path.join(app.getPath('home'), 'PebbleAlbum');
}
