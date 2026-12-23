/**
 * useAllPagesEdit.ts — run an "All pages" edit (engine/allPages.ts) as ONE undo step.
 * Snapshots the album-wide page options of every page (background, time on screen, motion) and
 * the album defaults (meta.slideshowInterval, meta.motionDefaults) before and after the edit and
 * keeps only what it CHANGED (page id + key); undo / redo put back just those values, and only where
 * they still hold what this step left (a later This-page edit — of any page or field — is never reverted). By page id (survives reorders).
 * Slider drags coalesce (`coalesce`).
 * Refused while the AI agent edits the album. Re-renders the canvas and the motion layer.
 */
import type { AlbumMeta, AlbumPage, PebbleProject } from '@shared/pebble.types';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAgentStore } from '@/stores/agentStore';
import { useAppStore } from '@/stores/appStore';
import { motionRevision } from '@/components/motion/motionState';

/** Page fields an All-pages edit may change. 'motion.camera' = page.motion.camera only (its overlays are never touched). */
const PAGE_KEYS = ['backgroundColor', 'backgroundGradient', 'backgroundPattern', 'ownBackground', 'durationSec', 'motion.camera'] as const;
const CAM = 'motion.camera';
const META_KEYS = ['slideshowInterval', 'motionDefaults'] as const;
interface Snap { meta: Record<string, unknown>; pages: Record<string, Record<string, unknown>> }

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)) as T);
function pick(o: object, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = k === CAM ? (o as AlbumPage).motion?.camera : (o as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = clone(v);
  }
  return out;
}
/** Set (undefined = remove) one field; 'motion.camera' creates / removes an emptied page.motion. */
function setField(o: Record<string, unknown>, key: string, v: unknown) {
  if (key === CAM) {
    const pg = o as unknown as AlbumPage;
    if (v === undefined) {
      if (pg.motion) { delete pg.motion.camera; if (!Object.keys(pg.motion).length) delete pg.motion; }
    } else pg.motion = { ...(pg.motion ?? {}), camera: clone(v) as NonNullable<AlbumPage['motion']>['camera'] };
    return;
  }
  if (v === undefined) delete o[key]; else o[key] = clone(v);
}
function snapshot(p: PebbleProject): Snap {
  const pages: Snap['pages'] = {};
  for (const pg of p.pages) pages[pg.id] = pick(pg, PAGE_KEYS);
  return { meta: pick(p.meta, META_KEYS), pages };
}
/** One changed value: `page` = page id (null = meta), its key, the value before / after (undefined = absent). */
interface Change { page: string | null; key: string; before: unknown; after: unknown }
/** What changed between two snapshots. */
function diff(a: Snap, b: Snap): Change[] {
  const out: Change[] = [];
  const cmp = (page: string | null, keys: readonly string[], x: Record<string, unknown>, y: Record<string, unknown>) => {
    for (const k of keys) if (JSON.stringify(x[k]) !== JSON.stringify(y[k])) out.push({ page, key: k, before: x[k], after: y[k] });
  };
  cmp(null, META_KEYS, a.meta, b.meta);
  for (const id of Object.keys(b.pages)) cmp(id, PAGE_KEYS, a.pages[id] ?? {}, b.pages[id]);
  return out;
}

/** "Changes 12 of 20 pages · 3 with their own background kept" (the All-pages count line). */
export function scopeCountText(targets: number, total: number, own: number, override: boolean, what: string): string {
  return `Changes ${targets} of ${total} page${total === 1 ? '' : 's'}${!override && own ? ` · ${own} with their own ${what} kept` : ''}.`;
}

let last: { key: string; at: number; setAfter: (s: Snap) => void } | null = null;

export function useAllPagesEdit() {
  const project = useProjectStore();
  const editor = useEditorStore();
  const history = useHistoryStore();
  const agent = useAgentStore();
  const app = useAppStore();

  /** Put back `which` side of `changes` (only those page / key values). */
  function restore(p: PebbleProject, changes: Change[], which: 'before' | 'after') {
    if (project.project !== p) return;
    for (const c of changes) {
      const o = (c.page === null ? p.meta : p.pages.find((pg) => pg.id === c.page)) as unknown as Record<string, unknown> | undefined;
      if (!o) continue;
      // Changed again since (e.g. a This-page edit of that page after this step): leave it alone.
      const now = pick(o, [c.key])[c.key];
      if (JSON.stringify(now) !== JSON.stringify(which === 'before' ? c.after : c.before)) continue;
      setField(o, c.key, c[which]);
    }
    project.markDirty();
    editor.requestRender();
    motionRevision.value += 1;
  }

  /**
   * Apply `mutate` to the open album as one undoable step. false = refused / nothing changed.
   * `coalesce`: a key — repeated edits with it within ~1 s merge into the last step (slider drags).
   */
  function run(description: string, mutate: (meta: AlbumMeta, pages: AlbumPage[]) => void, coalesce?: string): boolean {
    const p = project.project;
    if (!p) return false;
    if (agent.locked) { app.toast('The AI agent is editing this album — wait for it or press Stop', 'info', 2500); return false; }
    const before = snapshot(p);
    mutate(p.meta, p.pages);
    let changes = diff(before, snapshot(p));
    if (!changes.length) return false;
    project.markDirty();
    editor.requestRender();
    motionRevision.value += 1;
    const now = Date.now();
    const top = history.undoStack[history.undoStack.length - 1];
    if (coalesce && last && last.key === coalesce && now - last.at < 1200 && top && !history.redoStack.length && top.type === 'page-all') {
      last.at = now; last.setAfter(snapshot(p));
      return true;
    }
    let first = true;
    history.run({
      type: 'page-all', description,
      execute: () => { if (first) { first = false; return; } restore(p, changes, 'after'); },
      undo: () => restore(p, changes, 'before'),
    });
    // A slider drag merged into this step: the changes from the FIRST before to the latest after.
    last = coalesce ? { key: coalesce, at: now, setAfter: (s) => { changes = diff(before, s); } } : null;
    return true;
  }

  return { run };
}
