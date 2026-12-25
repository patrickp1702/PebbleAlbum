/**
 * enhanceQueue.ts — AI Enhance studio: the "parked" items of unselected photos (pure logic).
 *
 * Unselecting a photo never throws its work away: its queue item (own prompt, the agent's attempt
 * history) moves to `enhance.parked` and comes back when the photo is selected again — in the
 * studio (views/EnhanceView.vue) and in the MCP tools (mcp/enhance/tools.mjs: enhance_set_queue,
 * enhance_generate). Items without any work (no prompt, no attempts, no result) are not kept.
 */
import type { EnhanceItem } from '@shared/pebble.types';

/** Is there anything in this item worth keeping? */
export function hasWork(it: Pick<EnhanceItem, 'prompt' | 'attempts' | 'resultPath'> | null | undefined): boolean {
  return !!it && (!!it.prompt?.trim() || (it.attempts?.length ?? 0) > 0 || !!it.resultPath);
}

const time = (it: EnhanceItem | undefined) => (it ? Date.parse(it.updatedAt) || 0 : -1);

/**
 * The parked list after a merge-save: what the file has + the photos unselected here since the
 * last save. For those, the in-memory copy wins when it is newer than the file's (else the agent's
 * record on disk), and prompts typed here since the last save are applied — also to items that
 * were unselected right after (within the save delay or during a save). Photos in the queue,
 * and items with no work, are left out.
 */
export function mergeParked(a: {
  diskParked: readonly EnhanceItem[] | undefined;
  /** The file's queue items, by filename. */
  diskItems: ReadonlyMap<string, EnhanceItem>;
  /** Unselected here since the last save. */
  removes: Iterable<string>;
  /** Their in-memory items (as they were when unselected). */
  localParked: ReadonlyMap<string, EnhanceItem>;
  /** Per-photo prompts typed here since the last save. */
  prompts: ReadonlyMap<string, string>;
  /** Filenames in the merged queue. */
  inQueue: ReadonlySet<string>;
}): EnhanceItem[] {
  const parked = new Map<string, EnhanceItem>();
  for (const it of a.diskParked ?? []) parked.set(it.filename, it);
  for (const n of a.removes) {
    const disk = a.diskItems.get(n) ?? parked.get(n);
    const mem = a.localParked.get(n);
    const it = mem && (!disk || time(mem) > time(disk)) ? mem : disk;
    if (it) parked.set(n, it);
  }
  for (const [n, pr] of a.prompts) {
    const it = parked.get(n);
    if (it && (it.prompt ?? '') !== pr) parked.set(n, { ...it, prompt: pr });
  }
  return [...parked.values()].filter((i) => !a.inQueue.has(i.filename) && hasWork(i));
}

/**
 * Select a photo again: its parked item (removed from `parked`), or null. Mutates `e`.
 * (= takeParked() in mcp/enhance/tools.mjs.)
 */
export function takeParked(e: { parked?: EnhanceItem[] }, filename: string): EnhanceItem | null {
  const i = e.parked?.findIndex((x) => x.filename === filename) ?? -1;
  if (i < 0) return null;
  const [it] = e.parked!.splice(i, 1);
  if (!e.parked!.length) delete e.parked;
  return it;
}
