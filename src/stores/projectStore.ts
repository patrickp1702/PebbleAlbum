/**
 * projectStore.ts
 * -----------------------------------------------------------------------------
 * Single source of truth for the loaded album. Holds meta, pages and the image
 * registry, tracks the dirty flag, and persists every change back to the
 * `.pebble` file via debounced autosave.
 */
import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import { v4 as uuid } from 'uuid';
import type {
  PebbleProject, AlbumMeta, AlbumPage, ImageRecord, PageImage,
} from '@shared/pebble.types';
import { resolveTheme } from '@/engine/themeEngine';
import { injectThemeVars } from '@/engine/themeEngine';
import { generateAlbum, type GeneratorConfig } from '@/engine/albumGenerator';
import { facingPageIndex } from '@/engine/spreads';
import { syncAiVersions, versionsByPhoto, isResultPath, isMergedFile, madeFor } from '@/engine/aiVersions';
import type { EnhanceResultFile } from '@shared/ipc.types';
import { useAppStore } from '@/stores/appStore';
// Video pages (add-on, src/types/video.types.ts): kept in their own block below.
import { useHistoryStore } from '@/stores/historyStore';
import type { AlbumAudioClip, PageVideo, VideoCut } from '@shared/video.types';
import {
  VIDEO_LAYOUT_ID, isVideoPage, canBecomeVideoPage, applyClipPatch, placeNewClip, splitClip, pickAfterSplit, normalizeClip, storedCuts, sanitizeCuts, storeLook,
} from '@/engine/videoPages';
import { migrateV1PageAudio, showSlots, showTotal } from '@/engine/showClock';

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/** A blank album meta with sensible print defaults. */
export function createDefaultMeta(partial: Partial<AlbumMeta> = {}): AlbumMeta {
  const now = new Date().toISOString();
  return {
    name: 'Untitled Album', createdAt: now, updatedAt: now, sourceFolder: '',
    albumWidth: 3600, albumHeight: 2400, dpi: 300, unit: 'inch',
    theme: 'elegant_rose', coverTitle: '', coverSubtitle: '', coverDate: '',
    proverbs: [], pageBackgroundColor: '#ffffff', gutterWidth: 20,
    bleedMargin: 10, safeMargin: 20, pageCount: 0, orientation: 'landscape',
    bindingType: 'left', pageTurnStyle: 'curl', pageTurnSpeed: 'normal', autoSave: true,
    ...partial,
  };
}

export const useProjectStore = defineStore('project', () => {
  const project = ref<PebbleProject | null>(null);
  const savePath = ref<string | null>(null);
  const dirty = ref(false);
  const saveState = ref<SaveState>('idle');

  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Album agent (stores/agentStore.ts): while a run edits an album's .pebble file on
   * disk, the in-memory copy of THAT album is stale — it must never be written back.
   * Paths listed here neither autosave nor save(); the agent reloads them from disk.
   */
  const autosavePausedFor = ref<string[]>([]);
  const autosaveSuspended = computed(() => !!savePath.value && autosavePausedFor.value.includes(savePath.value));
  function suspendAutosave(path: string): void {
    if (!autosavePausedFor.value.includes(path)) autosavePausedFor.value = [...autosavePausedFor.value, path];
    if (savePath.value === path && autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
  }
  function resumeAutosave(path: string): void {
    autosavePausedFor.value = autosavePausedFor.value.filter((x) => x !== path);
  }

  const meta = computed(() => project.value?.meta ?? null);
  const pages = computed(() => project.value?.pages ?? []);
  const images = computed(() => project.value?.imageRegistry ?? []);
  const theme = computed(() => (meta.value ? resolveTheme(meta.value) : null));

  /** Images not yet placed on any page (drives the Image Bin). */
  const unusedImages = computed<ImageRecord[]>(() =>
    images.value.filter((r) => !r.skipped && r.usedOnPages.length === 0));

  // ── AI Enhance versions (ai-generated / ai-edited) — see engine/aiVersions.ts ──
  /** Every file in the album folder's result folders (last scan). */
  const aiResults = ref<EnhanceResultFile[]>([]);
  /** Original photo → its versions. */
  const aiVersionsBy = computed(() => versionsByPhoto(
    images.value.map((r) => r.relativePath).filter((r) => !isResultPath(r)), aiResults.value));
  /** Why the AI versions can't be listed ('' = fine), e.g. a damaged list file. The album keeps what it shows. */
  const aiResultsError = ref('');
  let aiScanFor = '';
  /**
   * Apply a result-folder listing to the open album (merge, follow, validate).
   * Returns true when the album changed (it is then marked dirty → autosaved).
   */
  function applyAiResults(results: EnhanceResultFile[]): boolean {
    aiResults.value = results;
    const p = project.value;
    if (!p) return false;
    const n = syncAiVersions(p, results);
    if (n) { syncUsage(p); markDirty(); }
    return n > 0;
  }
  /** Rescan the album folder's result folders and apply them. Real albums only. */
  async function refreshAiVersions(): Promise<boolean> {
    const p = project.value; const folder = p?.meta.sourceFolder;
    if (!p || !folder || p.meta.autoSave === false) return false;
    const scan = aiScanFor = `${savePath.value ?? ''}|${folder}`;
    let results: EnhanceResultFile[];
    try { results = await window.pebble.enhanceResults(folder); } catch (e) {
      if (project.value === p && aiScanFor === scan) {
        const m = (e as Error)?.message ?? '';
        aiResultsError.value = /is damaged/.test(m) ? m.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''; // (an offline folder is reported elsewhere)
      }
      return false;
    }
    aiResultsError.value = '';
    if (project.value !== p || aiScanFor !== scan) return false; // another album opened meanwhile
    const changed = applyAiResults(results);
    return (await addMergedPhotos(p, folder, results, scan)) || changed;
  }
  /**
   * Merged pictures (`merged-…`, AI Enhance → Merge, and their Blend Studio edits) made for
   * THIS album are photos of their own: any not in the registry yet join it as Unused.
   */
  async function addMergedPhotos(p: PebbleProject, folder: string, results: EnhanceResultFile[], scan: string): Promise<boolean> {
    const known = new Set(p.imageRegistry.map((r) => r.relativePath));
    const missing = results.filter((f) => isMergedFile(f.relativePath) && madeFor(f, p.meta) && !known.has(f.relativePath)).map((f) => f.relativePath);
    if (!missing.length) return false;
    let recs: ImageRecord[];
    try { recs = await window.pebble.enhanceRecords(folder, missing); } catch { return false; }
    if (project.value !== p || aiScanFor !== scan) return false;
    const fresh = recs.filter((r) => !p.imageRegistry.some((x) => x.relativePath === r.relativePath));
    if (!fresh.length) return false;
    p.imageRegistry.push(...fresh.map((r) => ({ ...r, parsedLabels: r.parsedLabels ?? {}, usedOnPages: [] })));
    syncUsage(p); markDirty();
    return true;
  }

  function setProject(p: PebbleProject, path: string | null): void {
    aiResults.value = []; aiResultsError.value = '';
    // ⚠ Drop any autosave armed for the PREVIOUS project. Otherwise an album
    // edited <2s before Collage/Pixart swaps in its in-memory project would
    // fire save() on THAT project (no save path) and write a stray .pebble.
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
    const cleaned = cleanVideoPages(p); // video pages hold no photos / decorations
    const migrated = migrateV1PageAudio(p); // v1 page audio clips → the album audio timeline
    project.value = p;
    savePath.value = path;
    dirty.value = false;
    saveState.value = 'idle';
    if (p.meta) injectThemeVars(resolveTheme(p.meta));
    if (cleaned) { syncUsage(p); markDirty(); }
    else if (migrated) markDirty();
  }

  /** Create a fresh project shell from generated pages + scanned images. */
  function initProject(m: AlbumMeta, registry: ImageRecord[], generated: AlbumPage[]): void {
    const p: PebbleProject = {
      version: '1.0', meta: { ...m, pageCount: generated.length },
      pages: generated, imageRegistry: registry,
    };
    syncUsage(p);
    setProject(p, null);
    dirty.value = true;
  }

  /** Recompute which pages each registry image is used on. */
  function syncUsage(p: PebbleProject): void {
    const map = new Map<string, string[]>();
    for (const page of p.pages) {
      for (const img of page.images) {
        const arr = map.get(img.filename) ?? [];
        arr.push(page.id);
        map.set(img.filename, arr);
      }
    }
    for (const rec of p.imageRegistry) rec.usedOnPages = map.get(rec.relativePath) ?? [];
  }

  function markDirty(): void {
    dirty.value = true;
    if (project.value) project.value.meta.updatedAt = new Date().toISOString();
    scheduleAutosave();
  }

  function scheduleAutosave(): void {
    if (!project.value?.meta.autoSave || autosaveSuspended.value) return;
    if (autosaveTimer) clearTimeout(autosaveTimer);
    // Re-check at fire time: the in-memory tools (autoSave:false) must never save,
    // nor an album the AI agent is editing on disk.
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      if (project.value?.meta.autoSave && !autosaveSuspended.value) save().catch(onAutosaveError);
    }, 2000);
  }
  /** A failed AUTOsave (e.g. main refuses: the AI agent is editing the file) → one quiet
   *  toast per few seconds; the album stays "Unsaved" and the next edit/save retries. */
  let lastAutosaveToast = 0;
  function onAutosaveError(e: unknown): void {
    if (Date.now() - lastAutosaveToast < 8000) return;
    lastAutosaveToast = Date.now();
    const msg = String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
    useAppStore().toast(`Autosave skipped: ${msg}`, 'info', 4000);
  }

  /** Last saved-to path, surfaced to the UI so the user knows where it went. */
  const lastSavedPath = ref<string | null>(null);

  /**
   * Persist to disk. The first save writes to ~/Documents/Pebble/<name>.pebble
   * (NO dialog) and registers it in the saved-projects list; later saves update
   * that file in place. So every project is automatically listed and openable.
   * @returns the saved path on the FIRST save (so the caller can announce it), else null.
   */
  async function save(): Promise<string | null> {
    if (!project.value) return null;
    if (autosaveSuspended.value) throw new Error('The AI agent is editing this album — saving resumes when it finishes.');
    saveState.value = 'saving';
    try {
      syncUsage(project.value);
      // ⚠ Send a PLAIN deep copy over IPC. The store holds a Vue reactive proxy,
      // and Electron's structured-clone of a proxy can throw "could not be
      // cloned" — which surfaced as "Could not save the project". JSON round-trip
      // guarantees a serialisable, proxy-free object.
      const payload = JSON.parse(JSON.stringify(project.value)) as PebbleProject;
      let firstSavePath: string | null = null;
      if (!savePath.value) {
        const saved = await window.pebble.saveProject(payload);
        savePath.value = saved;
        firstSavePath = saved;
        await window.pebble.addRecentProject(saved, project.value.meta.name);
      } else {
        await window.pebble.saveProject(payload, savePath.value);
      }
      lastSavedPath.value = savePath.value;
      dirty.value = false;
      saveState.value = 'saved';
      setTimeout(() => { if (saveState.value === 'saved') saveState.value = 'idle'; }, 1500);
      return firstSavePath;
    } catch (e) {
      saveState.value = 'error';
      throw e;
    }
  }

  /**
   * Replace the open album with its file on disk (the AI agent wrote it), keeping the
   * save path and NOT marking it dirty. Overlapping calls: the newest one wins.
   * @returns false when nothing was replaced (no path, another album opened meanwhile).
   */
  let reloadSeq = 0;
  async function reloadFromDisk(): Promise<boolean> {
    const path = savePath.value;
    if (!path || !project.value) return false;
    const seq = ++reloadSeq;
    const p = await window.pebble.loadProject(path);
    if (seq !== reloadSeq || savePath.value !== path || !project.value) return false;
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
    const cleaned = [cleanVideoPages(p), migrateV1PageAudio(p)].some(Boolean); // video pages hold no photos / decorations; v1 page audio → album timeline
    syncUsage(p);
    project.value = p;
    dirty.value = false;
    saveState.value = 'idle';
    if (p.meta) injectThemeVars(resolveTheme(p.meta));
    if (cleaned) markDirty();
    return true;
  }

  /**
   * Re-run the album generator on the current images + meta with the new smart
   * (aspect-aware) layout logic, replacing all pages. Returns the new page count.
   */
  function regenerate(config: Partial<GeneratorConfig> = {}): number {
    if (!project.value) return 0;
    const generated = generateAlbum(project.value.meta, project.value.imageRegistry, config);
    // Video pages are not the generator's: keep them, at the same relative places.
    keepVideoPages(project.value.pages, generated);
    project.value.pages = generated;
    project.value.meta.pageCount = generated.length;
    syncUsage(project.value);
    markDirty();
    return generated.length;
  }

  function getPage(index: number): AlbumPage | undefined { return pages.value[index]; }

  /** Find a PageImage by id across pages (used by properties panel). */
  function findImage(id: string): { page: AlbumPage; image: PageImage } | null {
    for (const page of pages.value) {
      const image = page.images.find((i) => i.id === id);
      if (image) return { page, image };
    }
    return null;
  }

  /**
   * Photo across a spread (`PageImage.spanId`): copy the edited half's geometry
   * + look onto its twin on the FACING page, shifted by one page width, so the
   * picture stays continuous across the gutter. Model-only (the twin's page is
   * not on the canvas); the twin renders when its page is shown. Ids, z-order
   * and captions stay per-half. No-op when there is no twin.
   */
  function mirrorSpan(id: string): void {
    const found = findImage(id);
    const meta = project.value?.meta;
    if (!found?.image.spanId || !meta) return;
    const si = pages.value.indexOf(found.page);
    const pi = facingPageIndex(pages.value, si, project.value?.meta.videoPagesInPrint === 'frame'); // (video pages pair when printed)
    if (pi === null) return;
    const src = found.image;
    const twin = pages.value[pi].images.find((im) => im.spanId === src.spanId && im.id !== src.id);
    if (!twin) return;
    const dx = Math.sign(si - pi) * meta.albumWidth; // left→right twin: −W; right→left: +W (a video page between doesn't count)
    const copy = <T>(v: T): T => (v == null ? v : JSON.parse(JSON.stringify(v)) as T);
    twin.position = { ...copy(src.position), x: src.position.x + dx };
    twin.slotRect = src.slotRect ? { ...src.slotRect, x: src.slotRect.x + dx } : undefined;
    twin.clipPolygon = src.clipPolygon?.map((q) => ({ x: q.x + dx, y: q.y }));
    twin.free = src.free; twin.manual = src.manual; twin.fit = src.fit;
    twin.focus = copy(src.focus); twin.coverZoom = src.coverZoom;
    twin.effects = copy(src.effects); twin.border = copy(src.border); twin.shadow = copy(src.shadow);
    twin.opacity = src.opacity; twin.visible = src.visible; twin.locked = src.locked;
    twin.maskId = src.maskId; twin.maskSkew = src.maskSkew;
    twin.eraseMask = src.eraseMask; twin.filterMask = src.filterMask;
    markDirty();
  }

  function addPage(at: number, page: AlbumPage): void {
    if (!project.value) return;
    project.value.pages.splice(at, 0, page);
    project.value.pages.forEach((p, i) => { p.index = i; });
    project.value.meta.pageCount = project.value.pages.length;
    markDirty();
  }

  function deletePage(index: number): void {
    if (!project.value) return;
    project.value.pages.splice(index, 1);
    project.value.pages.forEach((p, i) => { p.index = i; });
    project.value.meta.pageCount = project.value.pages.length;
    markDirty();
  }

  function duplicatePage(index: number): void {
    const src = pages.value[index];
    if (!src) return;
    const copy: AlbumPage = JSON.parse(JSON.stringify(src));
    copy.id = uuid();
    copy.images.forEach((i) => { i.id = uuid(); });
    // Fresh ids for text + decorations too (as the MCP duplicate_page does), so
    // the copy never shares ids with its source page.
    copy.decorations?.forEach((d) => { d.id = uuid(); });
    copy.textBlocks?.forEach((t) => { t.id = uuid(); });
    addPage(index + 1, copy);
  }

  function reorderPage(from: number, to: number): void {
    if (!project.value) return;
    const arr = project.value.pages;
    const [moved] = arr.splice(from, 1);
    arr.splice(to, 0, moved);
    arr.forEach((p, i) => { p.index = i; });
    markDirty();
  }


  // ── Video pages (add-on; contract src/types/video.types.ts) ─────────────────────
  // Every edit here is ONE undo step: the page is snapshotted before/after and
  // restored by id. Slider drags coalesce into one step (same `coalesce` key).
  /**
   * Put the old video pages back among the generator's new pages: each follows the
   * same photo page it followed before (the k-th photo page before it → after the
   * k-th new photo page), never before the cover nor after the back cover, in order.
   */
  function keepVideoPages(old: AlbumPage[], generated: AlbumPage[]): void {
    const photoNew = generated.filter((g) => !isVideoPage(g));
    let photosSeen = 0;
    for (const p of old) {
      if (!isVideoPage(p)) { photosSeen += 1; continue; }
      const anchor = photoNew[Math.min(photosSeen, photoNew.length) - 1]; // undefined = album start
      let at = anchor ? generated.indexOf(anchor) + 1 : 0;
      while (at < generated.length && isVideoPage(generated[at])) at += 1; // after earlier video pages
      if (at === 0 && generated[0]?.type === 'cover') at = 1;
      const backAt = generated.findIndex((g) => g.type === 'back_cover');
      if (backAt >= 0 && at > backAt) at = backAt;
      generated.splice(at, 0, p);
    }
    generated.forEach((p, i) => { p.index = i; });
  }
  /** Photos / decorations on a video page (an older build, an old MCP server): back to Unused. */
  function cleanVideoPages(p: PebbleProject): boolean {
    let changed = false;
    for (const pg of p.pages ?? []) {
      if (!isVideoPage(pg)) continue;
      if (pg.images?.length || pg.decorations?.length) { pg.images = []; pg.decorations = []; changed = true; }
    }
    return changed;
  }
  const videoPageCount = computed(() => pages.value.filter((p) => isVideoPage(p)).length);
  /**
   * What a video edit can change on a page — ONLY these fields are snapshotted and put
   * back, onto the SAME page object (Object.assign), so older undo steps that hold the
   * page / its photos / its texts keep working, and texts are never touched. Photos and
   * decorations keep their ORIGINAL object references (a later photo undo still finds them).
   */
  interface VideoSnap {
    type: AlbumPage['type']; layoutId: string; images: PageImage[]; decorations: AlbumPage['decorations'];
    backgroundColor?: string; backgroundGradient?: AlbumPage['backgroundGradient']; backgroundPattern?: string; backgroundTexture?: string; ownBackground?: true;
    video?: PageVideo;
  }
  const OPTIONAL_SNAP_KEYS = ['backgroundColor', 'backgroundGradient', 'backgroundPattern', 'backgroundTexture', 'ownBackground', 'video'] as const;
  /** A copy of a page video that shares nothing with it (its parts and their settings too). */
  const copyVideo = (v: PageVideo | undefined): PageVideo | undefined => (v ? JSON.parse(JSON.stringify(v)) as PageVideo : undefined);
  function snapVideoFields(pg: AlbumPage): VideoSnap {
    return {
      type: pg.type, layoutId: pg.layoutId, images: [...pg.images], decorations: [...pg.decorations],
      backgroundColor: pg.backgroundColor,
      backgroundGradient: pg.backgroundGradient ? { ...pg.backgroundGradient } : undefined,
      backgroundPattern: pg.backgroundPattern, backgroundTexture: pg.backgroundTexture, ownBackground: pg.ownBackground,
      video: copyVideo(pg.video),
    };
  }
  /** Bumped when an undo / redo restored a video edit (the editor re-renders on it). */
  const videoRevision = ref(0);
  function restoreVideoFields(pageId: string, s: VideoSnap): void {
    const p = project.value;
    const pg = p?.pages.find((x) => x.id === pageId);
    if (!p || !pg) return;
    Object.assign(pg, {
      type: s.type, layoutId: s.layoutId, images: [...s.images], decorations: [...s.decorations],
      video: copyVideo(s.video),
      backgroundColor: s.backgroundColor, backgroundGradient: s.backgroundGradient ? { ...s.backgroundGradient } : undefined,
      backgroundPattern: s.backgroundPattern, backgroundTexture: s.backgroundTexture, ownBackground: s.ownBackground,
    });
    for (const k of OPTIONAL_SNAP_KEYS) if (pg[k] === undefined) delete pg[k]; // keep the saved JSON as before
    syncUsage(p);
    markDirty();
    videoRevision.value += 1;
  }
  let lastEdit: { key: string; at: number; setAfter: (a: VideoSnap) => void } | null = null;
  /** Run `mutate` on page `index` as one undoable step. false from mutate = nothing changed. */
  function videoEdit(index: number, description: string, mutate: (pg: AlbumPage) => boolean, coalesce?: string, side?: { apply: () => void; revert: () => void }): boolean {
    const pg = project.value?.pages[index];
    if (!pg || !project.value) return false;
    const history = useHistoryStore();
    const before = snapVideoFields(pg);
    if (!mutate(pg)) return false;
    side?.apply(); // a change on ANOTHER page that belongs to this step (e.g. unlinking a spread twin)
    syncUsage(project.value);
    markDirty();
    let after = snapVideoFields(pg);
    const pageId = pg.id;
    const now = Date.now();
    const top = history.undoStack[history.undoStack.length - 1];
    if (coalesce && lastEdit && lastEdit.key === `${pageId}|${coalesce}` && now - lastEdit.at < 1200 && top && !history.redoStack.length && top.type === 'video') {
      lastEdit.at = now; lastEdit.setAfter(after);
      return true;
    }
    let first = true;
    history.run({
      type: 'video', description,
      execute: () => { if (first) { first = false; return; } side?.apply(); restoreVideoFields(pageId, after); },
      undo: () => { side?.revert(); restoreVideoFields(pageId, before); },
    });
    lastEdit = coalesce ? { key: `${pageId}|${coalesce}`, at: now, setAfter: (a) => { after = a; } } : null;
    return true;
  }

  /**
   * Page `index` → a video page. Photos go back to Unused (the registry's usage is
   * recomputed), stickers / patterns / shapes are removed, texts stay; black page,
   * no layout. The CALLER confirms first when photos or decorations would go.
   */
  function convertToVideoPage(index: number): boolean {
    const page = pages.value[index];
    if (!page || !canBecomeVideoPage(page)) return false;
    // A photo across the spread loses its half here: its twin on the facing page becomes an
    // ordinary photo (spanId removed; undo links it again).
    const spans = new Set(page.images.map((im) => im.spanId).filter((x): x is string => !!x));
    const twins = spans.size ? pages.value.filter((p) => p !== page).flatMap((p) => p.images.filter((im) => im.spanId && spans.has(im.spanId))) : [];
    const twinSpan = twins.map((im) => im.spanId);
    const side = twins.length ? {
      apply: () => { twins.forEach((im) => { delete im.spanId; }); },
      revert: () => { twins.forEach((im, k) => { im.spanId = twinSpan[k]; }); },
    } : undefined;
    return videoEdit(index, 'Convert to video page', (pg) => {
      pg.type = 'video';
      pg.layoutId = VIDEO_LAYOUT_ID;
      pg.images = [];
      pg.decorations = [];
      pg.backgroundColor = '#000000';
      delete pg.backgroundGradient; delete pg.backgroundPattern; delete pg.backgroundTexture; delete pg.ownBackground;
      return true;
    }, undefined, side);
  }
  /** A video page → an empty photo page (texts kept; the video file stays on disk). */
  function convertToPhotoPage(index: number): boolean {
    if (!isVideoPage(pages.value[index])) return false;
    return videoEdit(index, 'Convert to photo page', (pg) => {
      pg.type = 'spread';
      pg.layoutId = 'two_equal';
      pg.backgroundColor = project.value?.meta.pageBackgroundColor;
      delete pg.ownBackground; // back to following the album's All-pages background edits
      delete pg.video; delete pg.audioClips;
      return true;
    });
  }
  /** Set / replace (or with null remove) the page's video (its cuts come with it; sanitized to its length). */
  function setPageVideo(index: number, video: PageVideo | null): boolean {
    if (!isVideoPage(pages.value[index])) return false;
    return videoEdit(index, video ? 'Set video' : 'Remove video', (pg) => {
      if (video) {
        const v = copyVideo(video)!;
        const cuts = v.cuts ? storedCuts(v.cuts, v.durationSec) : undefined;
        if (cuts) v.cuts = cuts; else delete v.cuts;
        pg.video = v;
      } else delete pg.video;
      return true;
    });
  }
  /**
   * The video's kept parts (trim / split / delete in the Video tab). One undo step each.
   * Stored sanitized; the whole video is stored as "no cuts".
   */
  function setVideoCuts(index: number, cuts: VideoCut[], description = 'Cut video', coalesce?: string): boolean {
    const pg = pages.value[index];
    if (!isVideoPage(pg) || !pg?.video) return false;
    const next = storedCuts(sanitizeCuts(cuts, pg.video.durationSec), pg.video.durationSec);
    return videoEdit(index, description, (p) => {
      if (!p.video) return false;
      if (JSON.stringify(p.video.cuts ?? null) === JSON.stringify(next ?? null)) return false;
      if (next) p.video.cuts = JSON.parse(JSON.stringify(next)) as VideoCut[]; else delete p.video.cuts;
      return true;
    }, coalesce);
  }
  /**
   * Any other change of the page's video (look: background / Fit-Fill / rotate / mirror; the
   * stabilized copy + its parts …) as ONE undo step. `mutate` edits a copy; the result is
   * normalized (parts sanitized, defaults left out). false = nothing changed / refused.
   */
  function editPageVideo(index: number, description: string, mutate: (v: PageVideo) => boolean, coalesce?: string): boolean {
    const pg = pages.value[index];
    if (!isVideoPage(pg) || !pg?.video) return false;
    const draft = copyVideo(pg.video)!;
    if (!mutate(draft)) return false;
    const cuts = storedCuts(draft.cuts ?? [], draft.durationSec);
    if (cuts) draft.cuts = cuts; else delete draft.cuts;
    storeLook(draft);
    if (!draft.stabFile) delete draft.stabFile;
    if (JSON.stringify(draft) === JSON.stringify(pg.video)) return false;
    return videoEdit(index, description, (p) => { p.video = draft; return true; }, coalesce);
  }
  /** The video's own sound, 0..1 (0 = muted). Slider drags coalesce into one undo step. */
  function setVideoVolume(index: number, volume: number): boolean {
    const v = Math.max(0, Math.min(1, volume));
    return videoEdit(index, 'Video volume', (pg) => {
      if (!pg.video || pg.video.volume === v) return false;
      pg.video.volume = v;
      return true;
    }, 'video-volume');
  }
  // ── Album audio timeline (meta.audioClips; add-on) ───────────────────────────
  // Album-wide (photo pages too): `at` is on the show clock (engine/showClock.ts). Every
  // edit is ONE undo step that swaps the whole clip list; slider drags coalesce.
  /** Bumped when an undo / redo restored an audio edit. */
  const audioRevision = ref(0);
  const audioClips = computed<AlbumAudioClip[]>(() => project.value?.meta.audioClips ?? []);
  /** The show length right now: clips are placed / trimmed within it. */
  const showLength = () => showTotal(showSlots(pages.value, project.value?.meta));
  let lastAudioEdit: { key: string; at: number; setAfter: (a: AlbumAudioClip[]) => void } | null = null;
  function setAudioList(list: AlbumAudioClip[]): void {
    const m = project.value?.meta;
    if (!m) return;
    if (list.length) m.audioClips = list.map((c) => ({ ...c })); else delete m.audioClips;
    markDirty();
    audioRevision.value += 1;
  }
  /** Replace the clip list via `mutate` (null = nothing changed) as one undoable step. */
  function audioEdit(description: string, mutate: (list: AlbumAudioClip[]) => AlbumAudioClip[] | null, coalesce?: string): boolean {
    const m = project.value?.meta;
    if (!m) return false;
    const history = useHistoryStore();
    const before = (m.audioClips ?? []).map((c) => ({ ...c }));
    const next = mutate(before.map((c) => ({ ...c })));
    if (!next) return false;
    let after = next.map((c) => ({ ...c }));
    setAudioList(after);
    const now = Date.now();
    const top = history.undoStack[history.undoStack.length - 1];
    if (coalesce && lastAudioEdit && lastAudioEdit.key === coalesce && now - lastAudioEdit.at < 1200 && top && !history.redoStack.length && top.type === 'audio') {
      lastAudioEdit.at = now; lastAudioEdit.setAfter(after);
      return true;
    }
    let first = true;
    history.run({
      type: 'audio', description,
      execute: () => { if (first) { first = false; return; } setAudioList(after); },
      undo: () => { setAudioList(before); },
    });
    lastAudioEdit = coalesce ? { key: coalesce, at: now, setAfter: (a) => { after = a.map((c) => ({ ...c })); } } : null;
    return true;
  }
  /** Add `track` at show time `playhead` on the first free lane. Returns the clip, or null (no room). */
  function addAlbumAudioClip(track: { path: string; name: string }, playhead: number, trackDuration: number): AlbumAudioClip | null {
    if (!project.value) return null;
    const clip = placeNewClip(audioClips.value, {
      id: uuid(), track: track.path, name: track.name, volume: 1, fadeIn: 0, fadeOut: 0,
    }, playhead, trackDuration, showLength());
    if (!clip) return null;
    audioEdit('Add audio', (list) => [...list, normalizeClip(clip)]);
    return clip;
  }
  /**
   * Move / trim / restyle clip `id` (lane rules in engine/videoPages.ts). `coalesce`
   * merges a slider drag into one undo step. false = refused (no room there).
   */
  function updateAlbumAudioClip(id: string, patch: Partial<AlbumAudioClip>, opts: { trackDuration?: number; coalesce?: string; description?: string } = {}): boolean {
    const next = applyClipPatch(audioClips.value, id, patch, showLength(), opts.trackDuration ?? 0);
    if (!next) return false;
    return audioEdit(opts.description ?? 'Edit audio clip', (list) => {
      const i = list.findIndex((c) => c.id === id);
      if (i < 0 || JSON.stringify(list[i]) === JSON.stringify(next)) return null;
      return list.map((c) => (c.id === id ? next : c));
    }, opts.coalesce ? `${id}|${opts.coalesce}` : undefined);
  }
  function removeAlbumAudioClip(id: string): boolean {
    if (!audioClips.value.some((c) => c.id === id)) return false;
    return audioEdit('Delete audio clip', (list) => list.filter((c) => c.id !== id));
  }
  /**
   * Split clip `id` at show time `t` (both halves keep the track aligned and the speed; the cut is
   * at source from + (t − at) × speed). One undo step. Returns the id of the half to select next:
   * the right half, or the piece between two cuts (so split, split, Delete removes a middle part).
   */
  function splitAlbumAudioClip(id: string, t: number): string | null {
    const clip = audioClips.value.find((c) => c.id === id);
    if (!clip) return null;
    const parts = splitClip(clip, t, uuid());
    if (!parts) return null;
    let after: AlbumAudioClip[] = [];
    const ok = audioEdit('Split audio clip', (list) => {
      const i = list.findIndex((c) => c.id === id);
      if (i < 0) return null;
      after = [...list.slice(0, i), parts[0], parts[1], ...list.slice(i + 1)];
      return after;
    });
    return ok ? pickAfterSplit(after, parts[0].id, parts[1].id) : null;
  }

  /**
   * The old "Background" playlist (meta.slideshowMusic) → Audio-tab clips: append `added`
   * (engine/playlistClips.ts) as ONE undo step and delete the playlist (for good: undo only
   * removes the clips). `p` = the project the
   * clips were made for (a newer album / reload from disk meanwhile → nothing happens).
   */
  function adoptPlaylistClips(p: PebbleProject, added: AlbumAudioClip[]): boolean {
    const m = project.value?.meta;
    if (project.value !== p || !m || !added.length) return false;
    const before = (m.audioClips ?? []).map((c) => ({ ...c }));
    const after = [...before, ...added].map((c) => ({ ...c }));
    // The playlist is gone for good (it is no longer played or shown anywhere): undo removes
    // the clips but does not bring it back; redo adds the clips again.
    delete m.slideshowMusic;
    const apply = (clips: AlbumAudioClip[]) => {
      const meta = project.value?.meta;
      if (!meta) return;
      delete meta.slideshowMusic;
      setAudioList(clips); // marks dirty
    };
    useHistoryStore().run({
      type: 'audio', description: 'Background music → audio clips',
      execute: () => apply(after), undo: () => apply(before),
    });
    lastAudioEdit = null;
    return true;
  }

  // Keep the dirty flag in sync with deep mutations of the project tree.
  watch(project, () => { /* deep watch handled by explicit markDirty calls */ }, { deep: false });

  return {
    project, savePath, dirty, saveState, lastSavedPath,
    meta, pages, images, theme, unusedImages,
    setProject, initProject, syncUsage, markDirty, save, regenerate,
    getPage, findImage, mirrorSpan, addPage, deletePage, duplicatePage, reorderPage,
    aiResults, aiResultsError, aiVersionsBy, applyAiResults, refreshAiVersions,
    autosaveSuspended, suspendAutosave, resumeAutosave, reloadFromDisk,
    // Video pages (add-on)
    videoPageCount, videoRevision, convertToVideoPage, convertToPhotoPage, setPageVideo, setVideoVolume, setVideoCuts, editPageVideo,
    // Album audio timeline (add-on)
    audioClips, audioRevision, addAlbumAudioClip, updateAlbumAudioClip, removeAlbumAudioClip, splitAlbumAudioClip, adoptPlaylistClips,
  };
});
