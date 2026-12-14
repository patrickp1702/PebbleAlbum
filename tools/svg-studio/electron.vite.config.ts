/**
 * SVG Studio — its own electron-vite build (separate from PebbleAlbum's).
 *
 *   npm run svg-studio:dev     dev server + Electron window
 *   npm run svg-studio:build   typecheck + build into tools/svg-studio/out
 *   npm run svg-studio         run the built app
 *
 * Run from the repository root (package.json's dependencies are shared with Pebble).
 * Aliases:
 *   @studio → tools/svg-studio/src     (the tool's renderer)
 *   @shared-studio → tools/svg-studio/shared  (IPC contract, used by main + preload + renderer)
 *   @       → src (Pebble's renderer) — ONLY for reusing Pebble's ui/ components + icon set.
 */
import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import vue from '@vitejs/plugin-vue';

const here = __dirname;
const repo = resolve(here, '../..');

const shared = { '@shared-studio': resolve(here, 'shared') };
/** Studio-only packages live in devDependencies (Pebble's installer must not ship them); keep them external. */
const studioDeps = ['potrace', 'svgo', 'image-q'];

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ include: studioDeps })],
    resolve: { alias: shared },
    build: {
      outDir: resolve(here, 'out/main'),
      rollupOptions: { input: { index: resolve(here, 'electron/main.ts') } },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: shared },
    build: {
      outDir: resolve(here, 'out/preload'),
      rollupOptions: {
        input: { index: resolve(here, 'electron/preload.ts') },
        output: { format: 'cjs', entryFileNames: 'index.cjs' },
      },
    },
  },
  renderer: {
    root: here,
    plugins: [vue()],
    resolve: {
      alias: {
        ...shared,
        '@studio': resolve(here, 'src'),
        '@': resolve(repo, 'src'),
      },
    },
    css: { postcss: resolve(here, 'postcss.config.cjs') },
    build: {
      outDir: resolve(here, 'out/renderer'),
      rollupOptions: { input: { index: resolve(here, 'index.html') } },
    },
  },
});
