/**
 * useSavedPrompts.ts — the renderer side of Saved prompts (one shared list per window).
 * The list lives in the main process (`<Pebble>/saved-prompts.json`, electron/ipc/prompts.ipc.ts);
 * it is re-read whenever a picker opens, so a prompt saved in another window (Blend Studio)
 * shows up there too. Every change returns the current list, which replaces ours.
 */
import { ref } from 'vue';
import type { SavedPrompt, SavedPromptResult } from '@shared/ipc.types';

const prompts = ref<SavedPrompt[]>([]);
const loaded = ref(false);

async function refresh(): Promise<SavedPrompt[]> {
  try { prompts.value = await window.pebble.savedPromptsList(); loaded.value = true; } catch { /* keep the last list */ }
  return prompts.value;
}
function take(r: SavedPromptResult): SavedPromptResult { prompts.value = r.prompts; loaded.value = true; return r; }
const save = async (name: string, text: string, overwrite = false) => take(await window.pebble.savedPromptsSave(name, text, overwrite));
const rename = async (id: string, name: string, overwrite = false) => take(await window.pebble.savedPromptsRename(id, name, overwrite));
const remove = async (id: string) => take(await window.pebble.savedPromptsDelete(id));

export function useSavedPrompts() {
  return { prompts, loaded, refresh, save, rename, remove };
}
