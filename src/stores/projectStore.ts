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
    project.value = p;
    savePath.value = path;
    dirty.value = false;
    saveState.value = 'idle';
    if (p.meta) injectThemeVars(resolveTheme(p.meta));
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
    syncUsage(p);
    project.value = p;
    dirty.value = false;
    saveState.value = 'idle';
    if (p.meta) injectThemeVars(resolveTheme(p.meta));
    return true;
  }

  /**
   * Re-run the album generator on the current images + meta with the new smart
   * (aspect-aware) layout logic, replacing all pages. Returns the new page count.
   */
  function regenerate(config: Partial<GeneratorConfig> = {}): number {
    if (!project.value) return 0;
    const generated = generateAlbum(project.value.meta, project.value.imageRegistry, config);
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
    const pi = facingPageIndex(pages.value, si);
    if (pi === null) return;
    const src = found.image;
    const twin = pages.value[pi].images.find((im) => im.spanId === src.spanId && im.id !== src.id);
    if (!twin) return;
    const dx = (si - pi) * meta.albumWidth; // left→right twin: −W; right→left: +W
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

  // Keep the dirty flag in sync with deep mutations of the project tree.
  watch(project, () => { /* deep watch handled by explicit markDirty calls */ }, { deep: false });

  return {
    project, savePath, dirty, saveState, lastSavedPath,
    meta, pages, images, theme, unusedImages,
    setProject, initProject, syncUsage, markDirty, save, regenerate,
    getPage, findImage, mirrorSpan, addPage, deletePage, duplicatePage, reorderPage,
    aiResults, aiResultsError, aiVersionsBy, applyAiResults, refreshAiVersions,
    autosaveSuspended, suspendAutosave, resumeAutosave, reloadFromDisk,
  };
});
