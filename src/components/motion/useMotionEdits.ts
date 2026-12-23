/**
 * useMotionEdits.ts — every PAGE MOTION edit as ONE undo step (add-on; src/types/motion.types.ts).
 * -----------------------------------------------------------------------------
 * Follows the projectStore patterns (videoEdit / audioEdit): snapshot → mutate a copy →
 * normalise → one history command that swaps the whole `page.motion` (by page id, so it
 * still finds the page after reorders); slider drags coalesce into one step. Sticker
 * animations swap the `anim` of the given decorations. Overlay masks follow the photo
 * eraser's rules: a NEW mask file per save, undo / redo just swap the path.
 * Refused (with a toast) on a locked page, a video page, or while the AI agent edits.
 */
import { v4 as uuid } from 'uuid';
import type { AlbumPage, Decoration } from '@shared/pebble.types';
import type { CameraSpec, OverlayKind, OverlaySpec, PageMotion, StickerAnim, StickerAnimPreset } from '@shared/motion.types';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAgentStore } from '@/stores/agentStore';
import { useAppStore } from '@/stores/appStore';
import { MAX_OVERLAYS, newOverlay, normalizeOverlay, OVERLAY_KINDS } from '@/engine/motion/overlays';
import { normalizeAnim } from '@/engine/motion/stickerAnim';
import { motionRevision, motionUi } from './motionState';

/** Clean copy of a page's motion; undefined when nothing is set (the field is then removed). */
export function normalizeMotion(m: PageMotion | undefined): PageMotion | undefined {
  if (!m) return undefined;
  const out: PageMotion = {};
  const ovs = (m.overlays ?? []).filter((o) => o && OVERLAY_KINDS[o.kind]).map(normalizeOverlay);
  if (ovs.length) out.overlays = ovs;
  // Any move is the page's OWN setting ('none' / 'auto' too); absent = follows the album default.
  if (m.camera && m.camera.move) {
    out.camera = { move: m.camera.move };
    const k = m.camera.strength;
    if (typeof k === 'number' && Number.isFinite(k) && k !== 1) out.camera.strength = Math.max(0.25, Math.min(2, k));
  }
  return out.overlays || out.camera ? out : undefined;
}
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)) as T);

let lastEdit: { key: string; at: number; setAfter: (m: PageMotion | undefined) => void } | null = null;

export function useMotionEdits() {
  const project = useProjectStore();
  const editor = useEditorStore();
  const history = useHistoryStore();
  const agent = useAgentStore();
  const app = useAppStore();

  const pageById = (id: string) => project.pages.find((p) => p.id === id);
  /** Why page `pg` can't be edited now (null = it can). */
  function refusal(pg: AlbumPage | undefined): string | null {
    if (!pg) return 'No page';
    if (agent.locked) return 'The AI agent is editing this album — wait for it or press Stop';
    if (pg.locked) return 'Page is locked — unlock it (right-click the page) to change its motion';
    if (pg.type === 'video') return 'Video pages have no overlays or camera moves (the video is the motion)';
    return null;
  }
  function guard(pg: AlbumPage | undefined): boolean {
    const why = refusal(pg);
    if (why) { app.toast(why, 'info', 2500); return false; }
    return true;
  }
  function setMotion(pageId: string, m: PageMotion | undefined) {
    const pg = pageById(pageId);
    if (!pg) return;
    if (m) pg.motion = clone(m); else delete pg.motion;
    project.markDirty();
    motionRevision.value += 1;
  }

  /** Change page `index`'s motion via `mutate` (on a copy) as one undoable step. */
  function editMotion(index: number, description: string, mutate: (m: PageMotion) => boolean | void, coalesce?: string): boolean {
    const pg = project.pages[index];
    if (!guard(pg)) return false;
    const before = normalizeMotion(clone(pg.motion));
    const draft: PageMotion = clone(pg.motion) ?? {};
    if (mutate(draft) === false) return false;
    let after = normalizeMotion(draft);
    if (JSON.stringify(after ?? null) === JSON.stringify(before ?? null)) return false;
    const pageId = pg.id;
    setMotion(pageId, after);
    const now = Date.now();
    const top = history.undoStack[history.undoStack.length - 1];
    if (coalesce && lastEdit && lastEdit.key === `${pageId}|${coalesce}` && now - lastEdit.at < 1200 && top && !history.redoStack.length && top.type === 'motion') {
      lastEdit.at = now; lastEdit.setAfter(after);
      return true;
    }
    let first = true;
    history.run({
      type: 'motion', description,
      execute: () => { if (first) { first = false; return; } setMotion(pageId, after); },
      undo: () => { setMotion(pageId, before); },
    });
    lastEdit = coalesce ? { key: `${pageId}|${coalesce}`, at: now, setAfter: (m) => { after = clone(m); } } : null;
    return true;
  }

  const idx = () => editor.activePageIndex;

  function addOverlay(kind: OverlayKind): string | null {
    const pg = project.pages[idx()];
    if ((pg?.motion?.overlays?.length ?? 0) >= MAX_OVERLAYS) { app.toast(`Up to ${MAX_OVERLAYS} overlays per page.`, 'info', 2500); return null; }
    const ov = newOverlay(kind, uuid());
    const ok = editMotion(idx(), `Add ${OVERLAY_KINDS[kind].label.toLowerCase()}`, (m) => { m.overlays = [...(m.overlays ?? []), ov]; });
    if (!ok) return null;
    motionUi.selectedOverlay = ov.id;
    return ov.id;
  }
  function updateOverlay(id: string, patch: Partial<OverlaySpec>, description = 'Edit overlay', coalesce?: string): boolean {
    return editMotion(idx(), description, (m) => {
      const o = m.overlays?.find((x) => x.id === id);
      if (!o) return false;
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete (o as unknown as Record<string, unknown>)[k];
        else (o as unknown as Record<string, unknown>)[k] = v;
      }
      return true;
    }, coalesce ? `${id}|${coalesce}` : undefined);
  }
  function removeOverlay(id: string): boolean {
    const ok = editMotion(idx(), 'Remove overlay', (m) => {
      const n = m.overlays?.length ?? 0;
      m.overlays = (m.overlays ?? []).filter((x) => x.id !== id);
      return m.overlays.length !== n;
    });
    if (ok && motionUi.selectedOverlay === id) { motionUi.selectedOverlay = null; motionUi.brush.on = false; }
    return ok;
  }
  /** The overlay's erase mask (brush stroke saved as a new file; undefined = no erasing). */
  function setOverlayMask(pageId: string, overlayId: string, mask: string | undefined, description = 'Erase / restore overlay'): boolean {
    const i = project.pages.findIndex((p) => p.id === pageId);
    if (i < 0) return false;
    return editMotion(i, description, (m) => {
      const o = m.overlays?.find((x) => x.id === overlayId);
      if (!o || o.mask === mask) return false;
      if (mask) o.mask = mask; else delete o.mask;
      return true;
    });
  }
  function setCamera(spec: CameraSpec | null, coalesce?: string): boolean {
    return editMotion(idx(), 'Camera motion', (m) => { if (spec) m.camera = { ...spec }; else delete m.camera; }, coalesce);
  }

  // ── Sticker animation ────────────────────────────────────────────────────────
  /** Set (null = remove) the animation of decorations `ids` on page `index` — one undo step. */
  function setStickerAnim(index: number, ids: string[], anim: StickerAnim | null, coalesce?: string): boolean {
    const pg = project.pages[index];
    if (!pg) return false;
    if (agent.locked || pg.locked) { app.toast(agent.locked ? 'The AI agent is editing this album — wait for it or press Stop' : 'Page is locked — unlock it to change its stickers', 'info', 2500); return false; }
    const next = normalizeAnim(anim);
    const decos = pg.decorations.filter((d) => ids.includes(d.id) && d.type === 'sticker');
    if (!decos.length) return false;
    const before = decos.map((d) => clone(d.anim));
    if (decos.every((d) => JSON.stringify(d.anim ?? null) === JSON.stringify(next))) return false;
    const pageId = pg.id; const decoIds = decos.map((d) => d.id);
    const apply = (vals: (StickerAnim | null | undefined)[]) => {
      const p = pageById(pageId);
      if (!p) return;
      decoIds.forEach((id, k) => {
        const d = p.decorations.find((x) => x.id === id);
        if (!d) return;
        const v = vals[k];
        if (v) d.anim = clone(v); else delete d.anim;
      });
      project.markDirty();
      motionRevision.value += 1;
    };
    let after = decoIds.map(() => next);
    apply(after);
    const now = Date.now();
    const key = `${pageId}|anim|${decoIds.join(',')}|${coalesce ?? ''}`;
    const top = history.undoStack[history.undoStack.length - 1];
    if (coalesce && lastEdit && lastEdit.key === key && now - lastEdit.at < 1200 && top && !history.redoStack.length && top.type === 'motion') {
      lastEdit.at = now; lastEdit.setAfter(undefined);
      return true;
    }
    let first = true;
    history.run({
      type: 'motion', description: next ? 'Animate sticker' : 'Stop sticker animation',
      execute: () => { if (first) { first = false; return; } apply(after); },
      undo: () => apply(before),
    });
    lastEdit = coalesce ? { key, at: now, setAfter: () => { after = decoIds.map((id) => clone(pageById(pageId)?.decorations.find((d) => d.id === id)?.anim) ?? null); } } : null;
    return true;
  }

  /** Built-in animated stickers: a twinkling star / a beating heart (an emoji sticker + preset). */
  function addAnimatedSticker(which: 'star' | 'heart'): boolean {
    const pg = project.pages[idx()];
    if (!guard(pg) || !pg || !project.meta) return false;
    const size = Math.round(project.meta.albumHeight * 0.12);
    const preset: StickerAnimPreset = which === 'star' ? 'twinkle' : 'pulse';
    const d: Decoration = {
      id: uuid(), type: 'sticker', params: { emoji: which === 'star' ? '⭐' : '❤️' },
      position: { x: project.meta.albumWidth / 2 - size / 2, y: project.meta.albumHeight / 2 - size / 2, width: size, height: size, rotation: 0 },
      opacity: 1, blendMode: 'normal', zIndex: 400, visible: true, locked: false, anim: { preset },
    };
    const pageId = pg.id;
    history.run({
      type: 'decoration', description: which === 'star' ? 'Add twinkling star' : 'Add beating heart',
      execute: () => { const p = pageById(pageId); if (p && !p.decorations.some((x) => x.id === d.id)) p.decorations.push(clone(d)); project.markDirty(); motionRevision.value += 1; editor.requestRender(); },
      undo: () => { const p = pageById(pageId); if (p) p.decorations = p.decorations.filter((x) => x.id !== d.id); if (editor.selectedObjectId === d.id) editor.selectObject(null); project.markDirty(); motionRevision.value += 1; editor.requestRender(); },
    });
    setTimeout(() => editor.requestSelect(d.id, true), 120);
    return true;
  }

  return { refusal, editMotion, addOverlay, updateOverlay, removeOverlay, setOverlayMask, setCamera, setStickerAnim, addAnimatedSticker };
}
