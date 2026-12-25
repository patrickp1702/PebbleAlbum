/**
 * prompts.ipc.ts — Saved prompts: the user's named AI prompts, app-wide.
 * -----------------------------------------------------------------------------
 * ONE file, `<Pebble>/saved-prompts.json` (next to ai-provider.json / ai-agent.json; PEBBLE_HOME
 * moves it for test instances) — never inside an album or photo folder. Every change is a
 * read-modify-write under a lock (several windows — the studio and Blend Studio — may save at
 * once) and is written atomically (temp file + rename). The list logic is src/engine/savedPrompts.ts.
 */
import { ipcMain } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { SavedPrompt, SavedPromptResult } from '../../src/types/ipc.types';
import { parseSavedPrompts, addPrompt, renamePrompt, removePrompt } from '../../src/engine/savedPrompts';
import { pebbleRoot } from './project.ipc';

export const SAVED_PROMPTS_FILE = 'saved-prompts.json';
function file(): string { return path.join(pebbleRoot(), SAVED_PROMPTS_FILE); }

/**
 * The list on disk. Missing file = none saved yet. Any other READ error throws (the change is
 * refused — never write over a file we could not read). Content that is not a valid list (bad
 * JSON, entries dropped as invalid/oversized) is copied to `saved-prompts.damaged-<time>.json`
 * before a change writes over it (`damaged`).
 */
async function readList(): Promise<{ list: SavedPrompt[]; damaged: string | null }> {
  let raw: string;
  try { raw = await fs.readFile(file(), 'utf-8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { list: [], damaged: null };
    throw new Error(`Could not read your saved prompts (${file()}): ${(e as Error).message}`);
  }
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return { list: [], damaged: raw }; }
  const list = parseSavedPrompts(data);
  const entries = Array.isArray(data) ? data : (data as { prompts?: unknown })?.prompts;
  const lost = !Array.isArray(entries) || entries.length !== list.length; // something was dropped
  return { list, damaged: lost && raw.trim() ? raw : null };
}

async function backupDamaged(raw: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await fs.writeFile(path.join(pebbleRoot(), `saved-prompts.damaged-${stamp}.json`), raw, 'utf-8');
}

async function writeList(list: SavedPrompt[]): Promise<void> {
  await fs.mkdir(pebbleRoot(), { recursive: true });
  const target = file();
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify({ version: 1, prompts: list }, null, 2), 'utf-8');
    await fs.rename(tmp, target);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** One change at a time (read → change → write). */
let chain: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}
function change(fn: (list: SavedPrompt[]) => SavedPromptResult): Promise<SavedPromptResult> {
  return locked(async () => {
    const { list, damaged } = await readList();
    const r = fn(list);
    if (r.ok) {
      if (damaged !== null) await backupDamaged(damaged); // keep what we could not read before replacing it
      await writeList(r.prompts);
    }
    return r;
  });
}

export function registerPromptsIpc(): void {
  ipcMain.handle('prompts:list', () => locked(async () => (await readList()).list));
  ipcMain.handle('prompts:save', (_e, name: string, text: string, overwrite?: boolean) => change((l) => addPrompt(l, name, text, { overwrite: !!overwrite })));
  ipcMain.handle('prompts:rename', (_e, id: string, name: string, overwrite?: boolean) => change((l) => renamePrompt(l, String(id), name, { overwrite: !!overwrite })));
  ipcMain.handle('prompts:delete', (_e, id: string) => change((l) => removePrompt(l, String(id))));
}
