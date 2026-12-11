/**
 * artTint.ts — which decorations take an art colour, what they show by default,
 * and the ONE undoable way to change it (selection, page or whole album).
 *
 * Stored per decoration in `params.color` (hex; absent = follow the theme) and
 * `params.finish` ('flat'; absent = gold-foil shading). Rendering lives in
 * pageRenderer (stickers via stickerTint, overlays via overlayUrlFor) and in the
 * MCP previews; see config/artColor.ts for the colour chain.
 */
import type { AlbumPage, Decoration } from '@shared/pebble.types';
import type { Theme } from '@shared/theme.types';
import { getPattern } from '@/engine/decoEngine';
import { isTintableSticker } from '@/config/stickers';
import { ART_GOLD, artOverride, themeArtColor, type ArtFinish } from '@/config/artColor';
import { useHistoryStore } from '@/stores/historyStore';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';

/** True for decorations whose art can be recoloured (line-art stickers, tintable frames & corners). */
export function isTintableDecoration(d: Decoration | null | undefined): boolean {
  if (!d) return false;
  if (d.type === 'sticker') return isTintableSticker(d.params?.svg) && typeof d.params?.file !== 'string';
  const def = getPattern(d.renderer ?? '');
  return def?.type === 'svg_overlay' && (def.tint !== false || def.recolor === 'gold');
}

/** The colour a tintable decoration shows when it follows the theme. */
export function themeColorFor(d: Decoration, theme: Theme | null | undefined): string {
  const decor = themeArtColor(theme);
  if (decor) return decor;
  if (d.type === 'sticker') return ART_GOLD;
  const def = getPattern(d.renderer ?? '');
  if (def?.tint === false) return ART_GOLD; // recolor:"gold" art
  return def?.color ?? theme?.colors.accent ?? ART_GOLD;
}

/** Current colour + whether it is a manual override. */
export function currentArtColor(d: Decoration, theme: Theme | null | undefined): { color: string; manual: boolean; finish: ArtFinish } {
  const o = artOverride(d.params);
  return { color: o.color ?? themeColorFor(d, theme), manual: !!o.color, finish: o.finish };
}

/** Every tintable decoration on the given pages. */
export function tintableOn(pages: AlbumPage[]): Decoration[] {
  return pages.flatMap((p) => p.decorations.filter(isTintableDecoration));
}

export interface ArtColorChange {
  /** Hex colour, or null = follow the theme (clears the override). Undefined = keep. */
  color?: string | null;
  /** New finish. Undefined = keep. */
  finish?: ArtFinish;
}

/**
 * Set colour / finish on decorations as ONE undo step (re-renders the canvas;
 * page-strip thumbnails follow via their colour signature watch).
 */
export function applyArtColor(decos: Decoration[], change: ArtColorChange, description = 'Decoration colour'): void {
  const targets = decos.filter(isTintableDecoration);
  if (!targets.length) return;
  const project = useProjectStore();
  const editor = useEditorStore();
  type Snap = { color?: unknown; finish?: unknown };
  const before: Snap[] = targets.map((d) => ({ color: d.params.color, finish: d.params.finish }));
  const write = (d: Decoration, s: Snap) => {
    const p = { ...(d.params ?? {}) };
    if (s.color === undefined || s.color === null) delete p.color; else p.color = s.color;
    if (s.finish === undefined || s.finish === 'foil') delete p.finish; else p.finish = s.finish;
    d.params = p;
  };
  const after: Snap[] = targets.map((d, i) => ({
    color: change.color === undefined ? before[i].color : change.color ?? undefined,
    finish: change.finish === undefined ? before[i].finish : change.finish,
  }));
  // Re-applying the colour/finish an item already has is a no-op: no empty undo step.
  const norm = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : v ?? undefined);
  const same = (a: Snap, b: Snap) => norm(a.color) === norm(b.color) && (a.finish ?? 'foil') === (b.finish ?? 'foil');
  if (before.every((b, i) => same(b, after[i]))) return;
  const set = (snaps: Snap[]) => { targets.forEach((d, i) => write(d, snaps[i])); project.markDirty(); editor.requestRender(); };
  useHistoryStore().run({ type: 'decoration', description, execute: () => set(after), undo: () => set(before) });
}
