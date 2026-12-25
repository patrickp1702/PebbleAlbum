<script setup lang="ts">
/**
 * EnhanceView.vue — "AI Enhance": identity-safe re-imagining of a project's photos.
 *
 * The user picks photos, describes the new scene / wardrobe / lighting, keeps the
 * identity paragraph, configures an image API, then copies ONE prompt into their
 * AI agent (connected to the pebble-album MCP server). The AGENT does the work out
 * of process — generate a variant → judge pose from a low-res preview + face
 * metrics → retry → composite the ORIGINAL face back with skin-tone matching —
 * through the `enhance_*` MCP tools (see mcp/enhance/, mcp/skills/pebble-enhance-studio.md).
 * This view only edits the queue/settings and shows the results. Two phases:
 *   1. start  — no usable project: "Open a folder…" (reuses the folder's saved
 *               .pebble, or creates + SAVES a real one so the MCP server can find
 *               it) or pick one of the saved projects.
 *   2. studio — left: the photo grid (checkbox = queued, status badge, the final's
 *               thumbnail + Show in folder once done); right: Scene, Identity and
 *               Image API cards, then the 1-2-3 steps with the live prompt preview.
 *
 * Entry: from Welcome (Tools → AI Enhance) the view starts in phase 1; from the
 * editor's top-bar "Enhance" button (`/enhance?from=editor`) it goes straight to
 * phase 2 with the album already open. Unlike Pixart/Collage this is a REAL saved
 * project — never stashed or swapped for an in-memory one. An in-memory Pixart/
 * Collage project (autoSave:false / no save path) counts as "no project".
 *
 * Model: the queue lives at `project.enhance` (EnhanceConfig, created with the
 * contract defaults when missing). ⚠ The agent edits the SAME .pebble while this
 * view is open, so this view does NOT use the store's whole-project autosave
 * (that would overwrite the agent's attempts, statuses and registered finals with
 * a stale copy). Instead every edit is tracked (`local`) and persisted by a
 * debounced MERGE-SAVE: re-read the file, re-apply only the fields/queue entries
 * the user changed here, take everything else from disk, write. "Reload results"
 * does the same merge without forcing a write.
 *
 * Privacy: photos leave the machine only when the agent calls `enhance_generate`,
 * and only to the provider configured here; the agent itself sees ≤ 640 px
 * previews. The API key is stored by the main process in <Pebble>/ai-provider.json
 * (mode 0600) and is never put in the .pebble or the MCP config.
 */
import { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount, type ComponentPublicInstance } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '@/stores/appStore';
import { useProjectStore, createDefaultMeta } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useAgentStore } from '@/stores/agentStore';
import { generateAlbum, DEFAULT_GENERATOR_CONFIG } from '@/engine/albumGenerator';
import { isResultPath, isMergedFile, versionsByPhoto, aiKindsOf, matchesAiFilter, countAiFilters, resolveStudioPhotos, type AiFilter } from '@/engine/aiVersions';
import { useUiPref } from '@/composables/useUiPref';
import { hasWork, mergeParked, takeParked } from '@/engine/enhanceQueue';
import type { EnhanceConfig, EnhanceItem, EnhanceStatus, ImageRecord, PebbleProject } from '@shared/pebble.types';
import type {
  AiProviderStatus, McpConnectInfo, EnhanceJobState, EnhanceResultFile,
} from '@shared/ipc.types';
import type { RecentProject } from '@shared/editor.types';
import AppButton from '@/components/ui/AppButton.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppEmptyState from '@/components/ui/AppEmptyState.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import CollapsibleSection from '@/components/ui/CollapsibleSection.vue';
import EnhanceCompare from '@/components/enhance/EnhanceCompare.vue';
import SavedPrompts from '@/components/enhance/SavedPrompts.vue';
import ImageProviderSettings from '@/components/ai/ImageProviderSettings.vue';
import { providerLabel } from '@/components/ai/imageProviders';

const route = useRoute();
const router = useRouter();
const app = useAppStore();
const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();
const agent = useAgentStore();

/**
 * The Album agent (editor AI chat) writes the .pebble file while it runs: this screen
 * must neither open nor save that album meanwhile. One toast per few seconds, never a loop.
 */
let lastAgentToast = 0;
function agentBusyToast(path: string | null | undefined) {
  if (Date.now() - lastAgentToast < 6000) return;
  lastAgentToast = Date.now();
  const name = (path ? basename(path).replace(/\.pebble$/i, '') : '') || 'this album';
  app.toast(`The AI agent is editing “${name}” — open it in AI Enhance when it has finished.`, 'info', 5000);
}
/** A save refused by main because the agent runs on the album (or the like). */
const isAgentRefusal = (e: unknown) => /agent/i.test(errText(e));

// ── Contract constants (must match mcp/enhance/* and the MCP skill doc) ──────
/** Verbatim identity paragraph — the default of `enhance.identityText`. */
const DEFAULT_IDENTITY_TEXT = 'Use the exact person/people from the attached photo as the identity reference. Preserve their face with full accuracy — facial features, face shape, jawline, nose, eyes, eyebrows, lips, and their natural expression exactly as in the reference. Keep the original skin tone, complexion, and any distinguishing marks unchanged. Maintain the original hairstyle\'s length, color, and texture realistically. Keep body proportions true to the reference. Keep the same head direction, gaze and camera angle. Do not beautify, slim, smooth, age, de-age, reshape, or otherwise reinterpret the identity in any way. The person must remain instantly recognizable as the same individual. Only the scene, wardrobe, lighting, and setting described may change — the identity must not.';
const MAX_ATTEMPTS_LIMIT = 6;
// Result folders + stems: engine/aiVersions.ts (= mcp/enhance/aiFiles.mjs).

// Image provider defaults: components/ai/imageProviders.ts.

const STATUS_STYLE: Record<EnhanceStatus, { label: string; cls: string }> = {
  pending: { label: 'Pending', cls: 'bg-pebble-surface-2 text-pebble-text-dim border border-pebble-border' },
  generating: { label: 'Generating', cls: 'bg-pebble-accent/15 text-pebble-accent-soft' },
  review: { label: 'Review', cls: 'bg-pebble-warning/15 text-pebble-warning' },
  compositing: { label: 'Compositing', cls: 'bg-pebble-accent/15 text-pebble-accent-soft' },
  done: { label: 'Done', cls: 'bg-pebble-success/15 text-pebble-success' },
  failed: { label: 'Failed', cls: 'bg-pebble-danger/15 text-pebble-danger' },
  skipped: { label: 'Skipped', cls: 'bg-pebble-surface-2 text-pebble-text-off border border-pebble-border' },
};

function defaultEnhance(): EnhanceConfig {
  return { scenePrompt: '', identityText: DEFAULT_IDENTITY_TEXT, keepFace: true, maxAttempts: 3, items: [] };
}
/** ipcRenderer.invoke wraps main-process errors — show only the real message. */
function errText(e: unknown): string {
  return String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}
function basename(p: string): string { return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p; }

// ═════════════════════════════ PHASE 1 — start ═════════════════════════════
const phase = ref<'start' | 'studio'>('start');
const opening = ref(false);
const saved = ref<RecentProject[]>([]);
const loadingSaved = ref(false);

/** A project the studio can use: saved (or savable) to a .pebble the MCP server reads. */
const hasRealProject = computed(() => !!project.project && project.project.meta.autoSave !== false);

async function refreshSaved() {
  loadingSaved.value = true;
  try { saved.value = await window.pebble.listSavedProjects(); } catch { saved.value = []; }
  finally { loadingSaved.value = false; }
}

/** Before replacing the store's project: persist unsaved edits of a REAL album. */
async function releaseCurrent() {
  if (project.project && project.dirty && project.savePath && project.project.meta.autoSave !== false) {
    try { await project.save(); } catch { /* the album keeps its .bak; don't block the switch */ }
  }
}

function adopt(p: PebbleProject, path: string) {
  project.setProject(p, path);
  history.clear(); // the previous album's undo stack must not apply to this one
  editor.selectObject(null);
  editor.setPage(0);
}

/** Open a saved project (from the list, or found for a folder). */
async function openSaved(path: string) {
  if (opening.value) return;
  if (await agent.isAlbumRunning(path)) { agentBusyToast(path); return; }
  opening.value = true;
  try {
    await releaseCurrent();
    const p = await window.pebble.loadProject(path);
    adopt(p, path);
    await window.pebble.addRecentProject(path, p.meta.name).catch(() => {});
    enterStudio();
  } catch (e) {
    app.toast(`Could not open project: ${errText(e)}`, 'error', 5000);
  } finally { opening.value = false; }
}

/** A project name whose `<name>.pebble` doesn't clobber another folder's album. */
function freeName(base: string): string {
  const taken = new Set(saved.value.map((r) => basename(r.path).replace(/\.pebble$/i, '').toLowerCase()));
  const clean = (s: string) => s.replace(/[^a-z0-9_\- ]/gi, '').trim() || 'album'; // = project.ipc sanitize
  let name = base; let i = 2;
  while (taken.has(clean(name).toLowerCase())) { name = `${base} ${i}`; i += 1; }
  return name;
}

/**
 * Open a folder… — reuse the folder's saved project, else create a REAL one
 * (same pipeline as the New album wizard with default settings) and save it
 * right away so the .pebble exists for the MCP server.
 */
async function openFolder() {
  if (opening.value) return;
  const folder = await window.pebble.openFolderDialog();
  if (!folder) return;
  const existing = await window.pebble.findProjectForFolder(folder).catch(() => null);
  if (existing) { await openSaved(existing); return; }
  opening.value = true;
  try {
    const records = await window.pebble.listImages(folder);
    if (!records.length) { app.toast('No photos found in that folder.', 'info', 3500); return; }
    await releaseCurrent();
    await refreshSaved();
    const meta = createDefaultMeta({ name: freeName(basename(folder)), sourceFolder: folder });
    const pages = generateAlbum(meta, records, DEFAULT_GENERATOR_CONFIG);
    project.initProject(meta, records, pages);
    history.clear();
    editor.selectObject(null);
    editor.setPage(0);
    const path = await project.save();
    if (path) app.toast(`New project saved to ${path}`, 'success', 5000);
    enterStudio();
  } catch (e) {
    app.toast(`Could not create a project for that folder: ${errText(e)}`, 'error', 5000);
  } finally { opening.value = false; }
}

// ═════════════════════════════ PHASE 2 — studio ════════════════════════════
const enh = computed<EnhanceConfig | null>(() => project.project?.enhance ?? null);
const itemsByName = computed(() => new Map((enh.value?.items ?? []).map((i) => [i.filename, i])));
/** Queue candidates: every registry photo except the agent's own outputs. */
const photos = computed<ImageRecord[]>(() => project.images.filter((r) => !isResultPath(r.relativePath) && !isMergedFile(r.relativePath) && !r.relativePath.startsWith('enhanced/') && !r.relativePath.startsWith('.pebble_work/'))); // + the old agent's finals
/** Unselected photos' kept items (own prompt, attempt history) — see removeFromQueue. */
const parkedByName = computed(() => new Map((enh.value?.parked ?? []).map((i) => [i.filename, i])));
/**
 * Grid view = tab (All | Selected) × AI filter (any | AI generated | AI edited | Not edited).
 * The TAB is remembered per album folder (this machine's UI state, never in the album); the
 * AI filter starts at "any" every time the studio opens.
 */
const viewByFolder = useUiPref<Record<string, 'all' | 'queued'>>('enhanceViewByFolder', {});
const show = ref<'all' | 'queued'>('all');
const aiFilter = ref<AiFilter>('any');
const tabPhotos = computed(() => (show.value === 'queued' ? photos.value.filter((r) => itemsByName.value.has(r.relativePath)) : photos.value));
const shown = computed(() => (aiFilter.value === 'any' ? tabPhotos.value : tabPhotos.value.filter((r) => matchesAiFilter(versionsBy.value.get(r.relativePath), aiFilter.value))));
/** Chip counts, within the current tab (= what each chip would show). */
const filterCounts = computed(() => countAiFilters(tabPhotos.value.map((r) => r.relativePath), versionsBy.value));
const queuedCount = computed(() => enh.value?.items.length ?? 0);
const AI_FILTERS: { value: Exclude<AiFilter, 'any'>; label: string; icon: 'sparkles' | 'brush' | 'image'; title: string }[] = [
  { value: 'generated', label: 'AI generated', icon: 'sparkles', title: 'Photos that have AI-generated versions (ai-generated/, merged pictures count for their photo 1)' },
  { value: 'edited', label: 'Edited', icon: 'brush', title: 'Photos with individually edited versions (ai-edited/ — Image Editor / Blend Studio)' },
  { value: 'none', label: 'Not edited', icon: 'image', title: 'Photos with no AI version of either kind' },
];
type EmptyIcon = 'images' | 'check-circle' | 'sparkles' | 'brush' | 'image';
/** What the grid says when the tab + filter show nothing. */
const emptyState = computed<{ icon: EmptyIcon; title: string; text: string }>(() => {
  if (!photos.value.length) return { icon: 'images', title: 'No photos in this project', text: 'Add photos to the folder, then reopen it here.' };
  const sel = show.value === 'queued';
  const where = sel ? ' among the selected photos' : '';
  if (aiFilter.value === 'generated') return { icon: 'sparkles', title: `No AI-generated photos${where}`, text: 'Select photos, write a prompt and Generate (or Merge) — photos with AI versions are listed here.' };
  if (aiFilter.value === 'edited') return { icon: 'brush', title: `No edited photos${where}`, text: 'Click a photo, then Blend Studio or Edit original — what you save lands in ai-edited/ and is listed here.' };
  if (aiFilter.value === 'none') return { icon: 'image', title: sel ? 'Every selected photo has an AI version' : 'Every photo has an AI version', text: 'Nothing here is untouched — no photo without an AI-generated or edited version.' };
  return { icon: 'check-circle', title: 'Nothing selected', text: 'Tick photos under All — or select photos in the album and click Enhance.' };
});
function setAiFilter(f: AiFilter) { aiFilter.value = aiFilter.value === f ? 'any' : f; }
const filterName = computed(() => AI_FILTERS.find((f) => f.value === aiFilter.value)?.label ?? '');
/** Tab + filter as words ("the 12 shown photos — Selected · AI generated"). */
const viewLabel = computed(() => [show.value === 'queued' ? 'Selected' : '', filterName.value].filter(Boolean).join(' · '));
const counts = computed(() => {
  const c: Partial<Record<EnhanceStatus, number>> = {};
  for (const i of enh.value?.items ?? []) c[i.status] = (c[i.status] ?? 0) + 1;
  return c;
});

function ensureEnhance(): EnhanceConfig {
  const p = project.project!;
  if (!p.enhance) p.enhance = defaultEnhance(); // created lazily; persisted on the first edit
  return p.enhance;
}
const variations = computed(() => Math.min(4, Math.max(1, enh.value?.variations ?? 1)));
const useIdentity = computed(() => enh.value?.useIdentity !== false);

async function enterStudio(): Promise<boolean> {
  if (!project.project) return false;
  if (await agent.isAlbumRunning(project.savePath)) { agentBusyToast(project.savePath); return false; }
  // A brand-new album from the wizard may not have hit its first autosave yet.
  if (!project.savePath) {
    try { const path = await project.save(); if (path) app.toast(`Project saved to ${path}`, 'success', 4000); }
    catch (e) { app.toast(`Could not save the project: ${errText(e)}`, 'error', 5000); return false; }
  } else if (project.dirty) {
    try { await project.save(); } catch { /* merge-save below retries */ }
  }
  const fresh = !project.project.enhance; // first time in the studio for this folder
  ensureEnhance();
  resetLocal();
  phase.value = 'studio';
  restoreView();
  // A folder opened for the first time starts with every photo selected.
  if (fresh && photos.value.length) addToQueue(photos.value.map((r) => r.relativePath));
  void loadResults();
  void attachJob();
  void persist(false); // show what the agent already did (merge only — writes nothing without local edits)
  void refreshProviderStatus();
  void loadMcpInfo();
  return true;
}

// ── Local edit tracking + merge-save (see header) ───────────────────────────
type SettingKey = 'scenePrompt' | 'identityText' | 'keepFace' | 'maxAttempts' | 'variations' | 'useIdentity';
type LocalEdits = { settings: Set<SettingKey>; adds: Set<string>; removes: Set<string>; prompts: Map<string, string>; parked: Map<string, EnhanceItem> };
const newLocal = (): LocalEdits => ({ settings: new Set(), adds: new Set(), removes: new Set(), prompts: new Map(), parked: new Map() });
let local: LocalEdits = newLocal();
/** Forget the local edits (they are in memory and about to be written) — returns them, so a
 *  failed write can put them back. */
function resetLocal(): LocalEdits { const was = local; local = newLocal(); return was; }
/** A write failed: edits made before it count again (later ones win). */
function restoreLocal(was: LocalEdits) {
  for (const k of was.settings) local.settings.add(k);
  for (const n of was.adds) if (!local.removes.has(n)) local.adds.add(n);
  for (const n of was.removes) if (!local.adds.has(n)) local.removes.add(n);
  for (const [n, v] of was.prompts) if (!local.prompts.has(n)) local.prompts.set(n, v);
  for (const [n, v] of was.parked) if (!local.parked.has(n)) local.parked.set(n, v);
}
const hasLocalEdits = () => local.settings.size > 0 || local.adds.size > 0 || local.removes.size > 0 || local.prompts.size > 0;

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let persisting = false;
let persistAgain = false;
const syncing = ref(false);

/** Mark the project edited and schedule the merge-save (debounced like autosave). */
function edited() {
  project.dirty = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; void persist(false); }, 1500);
}

/** Merge the file on disk into memory, keeping the user's local edits. */
function applyDisk(disk: PebbleProject) {
  const p = project.project!;
  const mem = ensureEnhance();
  const d = disk.enhance ?? defaultEnhance();
  if (!local.settings.has('scenePrompt')) mem.scenePrompt = d.scenePrompt;
  if (!local.settings.has('identityText')) mem.identityText = d.identityText;
  if (!local.settings.has('keepFace')) mem.keepFace = d.keepFace;
  if (!local.settings.has('maxAttempts')) mem.maxAttempts = d.maxAttempts;
  if (!local.settings.has('variations')) mem.variations = d.variations;
  if (!local.settings.has('useIdentity')) mem.useIdentity = d.useIdentity;
  // Queue: the agent's item records win; membership = disk ± what the user changed here.
  const diskBy = new Map(d.items.map((i) => [i.filename, i]));
  const memBy = new Map(mem.items.map((i) => [i.filename, i]));
  const names = d.items.map((i) => i.filename).filter((n) => !local.removes.has(n));
  for (const n of local.adds) if (!diskBy.has(n)) names.push(n);
  mem.items = names.map((n) => diskBy.get(n) ?? memBy.get(n)).filter((i): i is EnhanceItem => !!i);
  // Per-photo prompts typed here win over the disk copy.
  for (const [n, pr] of local.prompts) { const it = mem.items.find((i) => i.filename === n); if (it) it.prompt = pr; }
  // Unselected photos keep their item (prompt, attempts) in `parked`: disk's + the ones unselected here
  // (the agent's latest record of them when it has one). Anything selected again leaves it.
  const keep = mergeParked({ diskParked: d.parked, diskItems: diskBy, removes: local.removes, localParked: local.parked, prompts: local.prompts, inQueue: new Set(names) });
  if (keep.length) mem.parked = keep; else delete mem.parked;
  // Finals are registered by the agent; pages only change if someone else edited them.
  p.imageRegistry = disk.imageRegistry ?? p.imageRegistry;
  if (JSON.stringify(disk.pages ?? []) !== JSON.stringify(p.pages)) { p.pages = disk.pages ?? []; history.clear(); editor.requestRender(); }
  project.syncUsage(p);
}

/**
 * Re-read the .pebble, merge, and (when there were local edits, or `force`) write
 * the result back. Used by the debounced save, Save, Reload results and on leave.
 */
async function persist(force: boolean): Promise<boolean> {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (persisting) { persistAgain = true; return false; }
  const path = project.savePath;
  if (!project.project || !path) return false;
  if (agent.locked) { agentBusyToast(path); return false; } // the agent owns the file right now
  persisting = true; syncing.value = true;
  let taken: LocalEdits | null = null;
  try {
    let disk: PebbleProject | null = null;
    try { disk = await window.pebble.loadProject(path); } catch { disk = null; } // missing/corrupt ⇒ write memory as-is
    // ⚠ Decide AFTER the read: an edit made while it was in flight (e.g. Album → Enhance selecting
    // a photo right after opening) must be written now — deciding before the await and then
    // clearing the edits lost that selection at the next merge ("sometimes not selected").
    if (disk) applyDisk(disk);
    const write = force || hasLocalEdits() || project.dirty;
    taken = resetLocal();
    if (write) {
      project.saveState = 'saving';
      const payload = JSON.parse(JSON.stringify(project.project)) as PebbleProject; // proxy-free copy for IPC
      payload.meta.updatedAt = new Date().toISOString();
      await window.pebble.saveProject(payload, path);
      project.saveState = 'saved';
      setTimeout(() => { if (project.saveState === 'saved') project.saveState = 'idle'; }, 1500);
    }
    taken = null;
    project.dirty = hasLocalEdits(); // edits made during the write go out with the next one
    finalNonce.value += 1;
    return true;
  } catch (e) {
    if (taken) restoreLocal(taken); // not written: keep them for the next try
    project.saveState = 'error';
    if (isAgentRefusal(e)) agentBusyToast(path); // main refused: the agent is editing it
    else app.toast(`Could not save the Enhance queue: ${errText(e)}`, 'error', 5000);
    return false;
  } finally {
    persisting = false; syncing.value = false;
    if (persistAgain) { persistAgain = false; void persist(false); }
  }
}

async function saveNow() { if (await persist(true)) app.toast('Saved.', 'success', 1500); }
async function reloadResults() {
  if (!(await persist(false))) return;
  const c = counts.value;
  app.toast(`Reloaded — ${c.done ?? 0} done, ${c.failed ?? 0} failed, ${(c.pending ?? 0) + (c.review ?? 0)} to go.`, 'info', 3000);
}

// ── Settings (Scene + Identity cards) ───────────────────────────────────────
function setSetting<K extends SettingKey>(k: K, v: EnhanceConfig[K]) {
  ensureEnhance()[k] = v;
  local.settings.add(k);
  edited();
}
function onMaxAttempts(e: Event) {
  const n = Math.round(Number((e.target as HTMLInputElement).value));
  const v = Number.isFinite(n) ? Math.min(MAX_ATTEMPTS_LIMIT, Math.max(1, n)) : 3;
  (e.target as HTMLInputElement).value = String(v);
  setSetting('maxAttempts', v);
}
const identityIsDefault = computed(() => (enh.value?.identityText ?? '') === DEFAULT_IDENTITY_TEXT);

// ── Queue (photo grid) ──────────────────────────────────────────────────────
function newItem(filename: string): EnhanceItem {
  return { filename, status: 'pending', attempts: [], updatedAt: new Date().toISOString() };
}
/** The order photos were ticked in (Merge numbers them this way). Saving re-sorts the
 *  queue itself, so the tick order is kept here, apart from it. */
const tickOrder = ref<string[]>([]);
/** Select photos. A photo selected before gets its kept item back (own prompt, attempt history). */
function addToQueue(names: string[]) {
  for (const n of names) if (!tickOrder.value.includes(n)) tickOrder.value.push(n);
  const e = ensureEnhance();
  for (const n of names) {
    if (itemsByName.value.has(n)) continue;
    e.items.push(takeParked(e, n) ?? newItem(n));
    local.removes.delete(n); local.parked.delete(n); local.adds.add(n);
  }
  edited();
}
/**
 * Unselect photos — NON-destructive: the item (own prompt, the agent's attempt history) moves to
 * `enhance.parked` and comes back when the photo is selected again; AI files are never touched.
 * (It used to drop the item, so it asked first — and a "No" there left other photos selected.)
 */
function removeFromQueue(names: string[]) {
  const e = ensureEnhance();
  const drop = new Set(names);
  tickOrder.value = tickOrder.value.filter((n) => !drop.has(n));
  const gone = e.items.filter((i) => drop.has(i.filename));
  e.items = e.items.filter((i) => !drop.has(i.filename));
  // Kept only when there is work in it (own prompt, attempts) — not N untouched default items.
  const worth = gone.filter((it) => hasWork(it));
  if (worth.length) {
    const keep = new Map((e.parked ?? []).map((i) => [i.filename, i]));
    for (const it of worth) { keep.set(it.filename, it); local.parked.set(it.filename, it); }
    e.parked = [...keep.values()];
  }
  for (const n of names) { local.adds.delete(n); local.removes.add(n); }
  edited();
}
function toggle(rec: ImageRecord) {
  if (itemsByName.value.has(rec.relativePath)) removeFromQueue([rec.relativePath]);
  else addToQueue([rec.relativePath]);
}
/** Select all / none act on the photos SHOWN (current tab + AI filter). */
const shownUnselected = computed(() => shown.value.filter((r) => !itemsByName.value.has(r.relativePath)));
const shownSelected = computed(() => shown.value.filter((r) => itemsByName.value.has(r.relativePath)));
function selectAll() { if (shownUnselected.value.length) addToQueue(shownUnselected.value.map((r) => r.relativePath)); }
function selectNone() { if (shownSelected.value.length) removeFromQueue(shownSelected.value.map((r) => r.relativePath)); }
const selectAllTitle = computed(() => (aiFilter.value === 'any' && show.value === 'all'
  ? `Select all ${photos.value.length} photos`
  : `Select the ${shown.value.length} shown photo${shown.value.length === 1 ? '' : 's'} only (${viewLabel.value})`));
const selectNoneTitle = computed(() => `Unselect the ${shownSelected.value.length} shown photo${shownSelected.value.length === 1 ? '' : 's'}${aiFilter.value === 'any' && show.value === 'all' ? '' : ` only (${viewLabel.value})`} — their own prompts and AI files are kept`);
/** Exactly these photos selected (in this order: Merge numbers them so), every other one unselected. */
function selectOnly(rels: string[]) {
  const want = new Set(rels);
  const others = (enh.value?.items ?? []).map((i) => i.filename).filter((n) => !want.has(n));
  if (others.length) removeFromQueue(others);
  addToQueue(rels);
  tickOrder.value = [...rels];
}

// ── Grid view state: the tab is remembered per album folder ─────────────────
const viewKey = () => (project.meta?.sourceFolder ?? '').replace(/[\\/]+$/, '');
function restoreView() {
  const v = viewByFolder.value[viewKey()];
  show.value = v === 'queued' ? 'queued' : 'all';
  aiFilter.value = 'any'; // the AI filter starts at "any" every time the studio opens
}
watch(show, (v) => {
  const k = viewKey();
  if (k && phase.value === 'studio' && viewByFolder.value[k] !== v) viewByFolder.value = { ...viewByFolder.value, [k]: v };
});
/** Album → Enhance: the grid's own UI state back to defaults (the tab is kept). */
function resetGridUi() {
  aiFilter.value = 'any';
  closeCompare();
  showFailures.value = false;
}
const gridEl = ref<HTMLElement | null>(null);
async function scrollToPhoto(rel: string) {
  await nextTick();
  const el = [...(gridEl.value?.querySelectorAll<HTMLElement>('[data-photo]') ?? [])].find((x) => x.dataset.photo === rel);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
const promptBox = ref<HTMLTextAreaElement | null>(null);
/**
 * Album → Enhance with photo(s) selected in the album: clear the grid's filters, select exactly
 * those photos (the others are unselected — non-destructively), keep the remembered tab, scroll
 * to them. One photo that already has versions also gets its compare window; otherwise the
 * cursor goes to the prompt ("write, Generate").
 */
async function arriveFromAlbum(names: string[], showVersion: string | null) {
  const rels = resolveStudioPhotos(names, photos.value.map((r) => r.relativePath), results.value);
  resetGridUi();
  if (!rels.length) {
    if (names.length) app.toast('The photo selected in the album is not one AI Enhance can work on (an AI version or a file outside the photo folder).', 'info', 5000);
    return;
  }
  selectOnly(rels);
  const one = rels.length === 1 ? rels[0] : null;
  const label = one ? (one.split('/').pop() ?? one) : `${rels.length} photos`;
  if (one && versionsBy.value.get(one)?.length) openCompare(one, showVersion);
  else {
    app.toast(`${label} ${one ? 'is' : 'are'} selected — write the prompt, then Generate.`, 'info', 4500);
    setTimeout(() => promptBox.value?.focus(), 200);
  }
  void scrollToPhoto(rels[0]);
}

// ── Thumbnails (lazy: loaded when a tile scrolls into view) ─────────────────
const thumbs = reactive<Record<string, string>>({});
const finals = reactive<Record<string, string>>({});
/** Bumped after every reload/merge so a re-composited final.jpg is re-read. */
const finalNonce = ref(0);
const absOf = (rel: string) => `${project.meta?.sourceFolder ?? ''}/${rel}`;
async function thumbUrl(abs: string, size = 240): Promise<string> {
  return window.pebble.readImageBase64(await window.pebble.generateThumbnail(abs, size));
}

const thumbQueue: string[] = [];
let thumbWorkers = 0;
function pumpThumbs() {
  while (thumbWorkers < 4 && thumbQueue.length) {
    const rel = thumbQueue.shift()!;
    if (thumbs[rel]) continue;
    const rec = project.images.find((r) => r.relativePath === rel);
    thumbWorkers += 1;
    void thumbUrl(rec?.absolutePath || absOf(rel))
      .then((u) => { thumbs[rel] = u; }, () => { thumbs[rel] = ''; })
      .finally(() => { thumbWorkers -= 1; pumpThumbs(); });
  }
}
let io: IntersectionObserver | null = null;
function tileRef(el: Element | ComponentPublicInstance | null, rel: string) {
  if (!(el instanceof HTMLElement) || !io || el.dataset.rel) return;
  el.dataset.rel = rel;
  io.observe(el);
}
function onIntersect(entries: IntersectionObserverEntry[]) {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    const el = en.target as HTMLElement;
    io?.unobserve(el);
    const rel = el.dataset.rel;
    if (rel && !(rel in thumbs)) thumbQueue.push(rel);
  }
  pumpThumbs();
}


// ── Image API: the form is ai/ImageProviderSettings (shared with the AI settings modal) ──
const providerStatus = ref<AiProviderStatus | null>(null);
async function refreshProviderStatus() {
  try { providerStatus.value = await window.pebble.getAiProviderStatus(); } catch { /* the form shows the error */ }
}
const savedLabel = computed(() => providerLabel(providerStatus.value));
const savedIsMcp = computed(() => providerStatus.value?.provider === 'mcp');

// ── Results (the ai-generated / ai-edited folders are the record) ───────────
const results = ref<EnhanceResultFile[]>([]);
const folder = computed(() => project.meta?.sourceFolder ?? '');
/** Photo relativePath → its versions (sidecar source, else the file-name stem). */
const versionsBy = computed(() => versionsByPhoto(photos.value.map((r) => r.relativePath), results.value, true)); // merged: under photo 1
/** Tile badges: has AI-generated / edited versions. */
const kindsOf = (rel: string) => aiKindsOf(versionsBy.value.get(rel));
const versionCount = computed(() => results.value.length);
let resultsTimer: ReturnType<typeof setTimeout> | null = null;
let resultsError = '';
async function loadResults() {
  if (!folder.value) return;
  try { results.value = await window.pebble.enhanceResults(folder.value); resultsError = ''; } catch (e) {
    results.value = [];
    const m = errText(e); // e.g. a damaged version list: say so once, not on every scan
    if (m !== resultsError) { resultsError = m; app.toast(`Could not list the AI versions: ${m}`, 'error', 9000); }
  }
}
/** Debounced: many progress events → one folder scan. */
function scheduleResults(ms = 400) { if (resultsTimer) clearTimeout(resultsTimer); resultsTimer = setTimeout(() => { resultsTimer = null; void loadResults(); }, ms); }
const resultThumbs = reactive<Record<string, string>>({});
function resultThumb(f: EnhanceResultFile): string {
  const key = `${f.absolutePath}@${f.mtimeMs}`;
  if (resultThumbs[key] === undefined) {
    resultThumbs[key] = '';
    void thumbUrl(f.absolutePath, 160).then((u) => { resultThumbs[key] = u; }, () => {});
  }
  return resultThumbs[key];
}
/** The newest few versions of a photo for its tile (edits first, then AI, newest first). */
function tileVersions(rel: string): EnhanceResultFile[] {
  const list = versionsBy.value.get(rel) ?? [];
  return [...list].sort((a, b) => (a.kind === b.kind ? b.mtimeMs - a.mtimeMs : a.kind === 'edit' ? -1 : 1)).slice(0, 3);
}

// ── Generate (in-app batch job, main process) ───────────────────────────────
const job = ref<EnhanceJobState | null>(null);
/** The job only belongs to this studio when it runs on this folder. */
const myJob = computed(() => (job.value && folder.value && job.value.folder.replace(/\/+$/, '') === folder.value.replace(/\/+$/, '') ? job.value : null));
const jobActive = computed(() => !!job.value && ['running', 'paused', 'stopping'].includes(job.value.state));
const taskBy = computed(() => new Map((myJob.value?.tasks ?? []).map((t) => [t.filename, t])));
const starting = ref(false);
let offJob: (() => void) | null = null;
let lastDone = -1;
function onJobEvent(st: EnhanceJobState) {
  job.value = st;
  const n = st.done + st.failed;
  if (n !== lastDone) { lastDone = n; scheduleResults(); }
  if (['done', 'stopped', 'failed'].includes(st.state)) scheduleResults(100);
}
async function attachJob() {
  try { job.value = await window.pebble.enhanceJobState(); } catch { job.value = null; }
}
function promptFor(rel: string): string {
  // An unselected photo (Regenerate in its compare window) still uses the prompt it was given.
  return (itemsByName.value.get(rel)?.prompt ?? parkedByName.value.get(rel)?.prompt ?? '').trim() || (enh.value?.scenePrompt ?? '').trim();
}
const queuedReady = computed(() => (enh.value?.items ?? []).filter((i) => promptFor(i.filename)));
/** Next to the Prompt heading: who the shared prompt is for. */
const promptScope = computed(() => {
  const n = queuedCount.value;
  if (!n) return 'select photos to use it';
  const own = (enh.value?.items ?? []).filter((i) => i.prompt?.trim()).length;
  const uses = n - own;
  return own ? `for ${uses} of ${n} selected · ${own} with their own` : `for the ${n} selected photo${n === 1 ? '' : 's'}`;
});
const generateBlocker = computed(() => {
  if (!providerStatus.value?.configured) return 'Save an Image API or MCP tool first (below).';
  if (!queuedReady.value.length) return queuedCount.value ? 'Write a prompt (or give the selected photos their own).' : 'Select the photos to generate.';
  if (jobActive.value) return 'A run is in progress.';
  return '';
});
async function startJob(rels: string[], v: number) {
  if (starting.value || !folder.value) return;
  if (agent.locked) { agentBusyToast(project.savePath); return; }
  const items = rels.map((r) => ({ filename: r, prompt: promptFor(r) })).filter((i) => i.prompt);
  if (!items.length) { app.toast('Write a prompt first.', 'info', 3000); return; }
  const total = items.length * v;
  // eslint-disable-next-line no-alert
  if (total > 8 && !window.confirm(`Generate ${total} images (${items.length} photo${items.length === 1 ? '' : 's'} × ${v}) with ${savedLabel.value}?${savedIsMcp.value && /gemini/i.test(providerStatus.value?.mcpTool ?? '') ? '\n\nEach one adds a chat to your Gemini history.' : ''}`)) return;
  starting.value = true;
  try {
    await persist(false); // keep prompts/selection on disk before a long run
    job.value = await window.pebble.enhanceJobStart({ folder: folder.value, items, variations: v, identityText: useIdentity.value ? (enh.value?.identityText ?? '') : '', album: project.meta?.name });
    lastDone = 0;
  } catch (e) { app.toast(errText(e), 'error', 6000); }
  finally { starting.value = false; }
}
function generateAll() { void startJob(queuedReady.value.map((i) => i.filename), variations.value); }

// ── Merge: the selected photos (2–6) → ONE new picture, in tick order ───────────
const MERGE_MAX = 6;
/** Selected photos in the order they were ticked ("photo 1", "photo 2"…). */
const mergeOrder = computed(() => {
  const queued = (enh.value?.items ?? []).map((i) => i.filename).filter((f) => photos.value.some((r) => r.relativePath === f));
  const inQueue = new Set(queued);
  const ticked = tickOrder.value.filter((f) => inQueue.has(f));
  return [...ticked, ...queued.filter((f) => !ticked.includes(f))]; // ticked first, in tick order
});
const mergeNo = computed(() => new Map(mergeOrder.value.map((f, k) => [f, k + 1])));
const showMergeNumbers = computed(() => mergeOrder.value.length >= 2 && mergeOrder.value.length <= MERGE_MAX);
const mergePrompt = computed(() => ((enh.value?.scenePrompt ?? '').trim() || (mergeOrder.value[0] ? promptFor(mergeOrder.value[0]) : '')).trim());
const mergeBlocker = computed(() => {
  if (!providerStatus.value?.configured) return 'Save an Image API or MCP tool first (below).';
  const n = mergeOrder.value.length;
  if (n < 2) return 'Select 2 to 6 photos to merge.';
  if (n > MERGE_MAX) return `Merge takes up to ${MERGE_MAX} photos — ${n} are selected.`;
  if (!mergePrompt.value) return 'Write the prompt: how to combine them (e.g. "the girl from photo 1 in the middle of photo 2").';
  if (jobActive.value) return 'A run is in progress.';
  return '';
});
async function startMerge() {
  if (starting.value || !folder.value || mergeBlocker.value) return;
  if (agent.locked) { agentBusyToast(project.savePath); return; }
  // Read the order and prompt BEFORE saving (saving re-sorts the queue).
  const order = [...mergeOrder.value]; const prompt = mergePrompt.value;
  starting.value = true;
  try {
    await persist(false);
    job.value = await window.pebble.enhanceJobStart({
      folder: folder.value, merge: true, variations: variations.value, album: project.meta?.name,
      items: order.map((f) => ({ filename: f, prompt })),
      identityText: useIdentity.value ? (enh.value?.identityText ?? '') : '',
    });
    lastDone = 0;
  } catch (e) { app.toast(errText(e), 'error', 6000); }
  finally { starting.value = false; }
}
async function jobControl(a: 'pause' | 'resume' | 'stop') { try { job.value = await window.pebble.enhanceJobControl(a); } catch (e) { app.toast(errText(e), 'error'); } }
async function dismissJob() { await window.pebble.enhanceJobDismiss(); job.value = null; }
const jobPct = computed(() => (myJob.value && myJob.value.total ? Math.round(((myJob.value.done + myJob.value.failed) / myJob.value.total) * 100) : 0));
const jobFailures = computed(() => (myJob.value?.tasks ?? []).filter((t) => t.errors.length));
const showFailures = ref(false);
function tileStatus(rel: string): { label: string; cls: string; spin?: boolean } | null {
  const t = taskBy.value.get(rel);
  if (t && myJob.value) {
    if (t.status === 'running') {
      const v = myJob.value.current?.filename === rel ? myJob.value.current.variation : t.outputs.length + 1;
      return { label: myJob.value.variations > 1 ? `Generating ${v}/${myJob.value.variations}` : 'Generating…', cls: 'bg-pebble-accent text-white', spin: true };
    }
    if (t.status === 'queued' && jobActive.value) return { label: 'Queued', cls: 'bg-black/60 text-white' };
    if (t.status === 'failed') return { label: 'Failed', cls: 'bg-pebble-danger text-white' };
  }
  const n = versionsBy.value.get(rel)?.length ?? 0;
  if (n) return { label: `${n} version${n === 1 ? '' : 's'}`, cls: 'bg-black/60 text-white' };
  return null;
}

// ── Per-photo prompt ───────────────────────────────────────────────────────
function setPhotoPrompt(rel: string, text: string) {
  if (!itemsByName.value.has(rel)) addToQueue([rel]); // a photo given a prompt is meant to be generated
  const it = itemsByName.value.get(rel) ?? ensureEnhance().items.find((i) => i.filename === rel);
  if (!it) return;
  it.prompt = text;
  it.updatedAt = new Date().toISOString();
  local.prompts.set(rel, text);
  edited();
}

// ── Side panel disclosure ──────────────────────────────────────────────────
const showIdentity = ref(false);
/** Image API card: open until a provider is saved, then folded to its one-line summary. */
const apiOpen = ref(true);
watch(() => providerStatus.value?.configured, (c, before) => { if (c && before === undefined) apiOpen.value = false; });
const agentOpen = ref(false);
function revealResults() { if (folder.value) void window.pebble.revealInExplorer(`${folder.value}/${results.value.some((r) => r.kind === 'ai') ? 'ai-generated' : 'ai-edited'}`); }
function window_reveal(p: string) { void window.pebble.revealInExplorer(p); }

// ── Compare window ─────────────────────────────────────────────────────────
const compareRel = ref<string | null>(null);
const compareMin = ref(false);
const compareInitial = ref<string | null>(null);
const comparePhoto = computed(() => photos.value.find((r) => r.relativePath === compareRel.value) ?? null);
function openCompare(rel: string, initial: string | null = null) { compareRel.value = rel; compareInitial.value = initial; compareMin.value = false; }
function closeCompare() { compareRel.value = null; compareMin.value = false; }
const compareBusy = computed(() => {
  const st = compareRel.value ? tileStatus(compareRel.value) : null;
  return st?.spin ? `${st.label}${myJob.value?.current?.message ? ` — ${myJob.value.current.message}` : ''}` : null;
});
async function trashVersion(f: EnhanceResultFile) {
  // eslint-disable-next-line no-alert
  if (!window.confirm(`Move ${f.file} to the Trash?`)) return;
  try { await window.pebble.enhanceTrashResult(folder.value, f.absolutePath); await loadResults(); app.toast(`${f.file} moved to the Trash.`, 'info', 2500); }
  catch (e) { app.toast(errText(e), 'error', 5000); }
}
/**
 * Blend Studio — its OWN window (AI version locked as the background, the original on
 * top for face restore / blending). Falls back to the in-window Image Editor.
 */
async function openEditor(f: EnhanceResultFile | null) {
  const photo = comparePhoto.value;
  if (!photo) return;
  await persist(false);
  const req = { folder: folder.value, source: photo.relativePath, base: f?.relativePath ?? null, album: project.meta?.name ?? '' };
  try {
    const r = await window.pebble.openBlendWindow(req);
    // The editor window takes over — the compare window has done its job.
    closeCompare();
    app.toast(r.reused ? 'Blend Studio is already open for this version — brought it to the front.' : 'Opened in Blend Studio (its own window). Saving there brings the result back here.', 'info', 3500);
  } catch {
    void router.push({ path: '/pixart', query: { folder: req.folder, source: req.source, ...(req.base ? { base: req.base } : {}), album: req.album } });
  }
}
/** A Blend Studio window saved a result for this folder → show it. */
let offBlend: (() => void) | null = null;

// ── Agent hand-off (MCP config + the Enhance prompt) ────────────────────────
const mcp = ref<McpConnectInfo | null>(null);
async function loadMcpInfo() {
  if (mcp.value) return;
  try { mcp.value = await window.pebble.getMcpConnectInfo(); }
  catch (e) { app.toast(`Could not load the MCP config: ${errText(e)}`, 'error'); }
}
const sceneText = computed(() => (enh.value?.scenePrompt ?? '').trim());
const prompt = computed(() => {
  const t = mcp.value?.promptEnhance ?? '';
  const e = enh.value;
  const fill: Record<string, string> = {
    // The .pebble file name is what the server matches directly (meta.name can
    // collide across projects); fall back to meta.name for an unsaved project.
    '{{PROJECT}}': (project.savePath ? project.savePath.split(/[\\/]/).pop()?.replace(/\.pebble$/i, '') : null) || project.meta?.name || 'my project',
    '{{SCENE}}': sceneText.value || '(describe it in the Scene box first)',
    '{{IDENTITY}}': (e?.identityText ?? DEFAULT_IDENTITY_TEXT).trim(),
    '{{COUNT}}': String(queuedCount.value),
    '{{MAX_ATTEMPTS}}': String(e?.maxAttempts ?? 3),
  };
  // Function replacers: user text may contain `$&`-style sequences.
  return Object.entries(fill).reduce((s, [k, v]) => s.replaceAll(k, () => v), t);
});
const promptBlocker = computed(() => {
  if (!queuedCount.value) return 'Tick at least one photo to queue it first.';
  if (!sceneText.value) return 'Describe the scene you want first.';
  return '';
});

async function copy(text: string, label: string) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
    }
    app.toast(`${label} copied to clipboard`, 'success', 1800);
  } catch { app.toast('Copy failed — select and copy manually', 'error'); }
}
async function copyPrompt() {
  if (promptBlocker.value) return;
  if (project.dirty) await persist(false); // the agent must read the queue the user sees
  await copy(prompt.value, 'Enhance prompt');
}

// ── Navigation ──────────────────────────────────────────────────────────────
// Always merge from disk before leaving: the agent may have registered finals since the
// last reload, and the editor's whole-project autosave would otherwise overwrite them.
async function goHome() { await persist(false); void router.push('/'); }
async function openInEditor() { await persist(false); void router.push('/editor'); }
function backToStart() { void refreshSaved(); phase.value = 'start'; }

onMounted(async () => {
  io = new IntersectionObserver(onIntersect, { rootMargin: '300px' });
  offJob = window.pebble.onEnhanceJob(onJobEvent);
  offBlend = window.pebble.onBlendSaved((info) => { if (info.folder === folder.value) void loadResults(); });
  if ((route.query.from === 'editor' || route.query.from === 'pixart') && hasRealProject.value) {
    if (!(await enterStudio())) return;
    const q = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && !!x);
    const names = [...q(route.query.photos), ...q(route.query.photo)];
    const showVersion = typeof route.query.show === 'string' && route.query.show ? route.query.show : null;
    await loadResults();
    // Album → Enhance: exactly the album's selected photo(s) are selected here (see arriveFromAlbum).
    if (route.query.from === 'editor') { if (names.length) await arriveFromAlbum(names, showVersion); return; }
    // Back from the Image Editor: that photo's compare window.
    const photo = resolveStudioPhotos(names, photos.value.map((r) => r.relativePath), results.value)[0];
    if (photo) openCompare(photo, showVersion);
    return;
  }
  await refreshSaved();
});
onBeforeUnmount(() => {
  offJob?.(); offJob = null;
  offBlend?.(); offBlend = null;
  if (resultsTimer) clearTimeout(resultsTimer);
  io?.disconnect(); io = null;
  if (phase.value === 'studio' && project.dirty) void persist(false);
});
</script>

<template>
  <div class="h-full w-full flex flex-col bg-pebble-bg">
    <!-- ─────────────────────────── START PHASE ─────────────────────────── -->
    <template v-if="phase === 'start'">
      <header class="pa-topbar">
        <AppIconButton icon="home" label="Back to home" @click="router.push('/')" />
        <span class="font-semibold">AI Enhance</span>
        <span class="text-xs text-pebble-text-dim">Identity-safe re-imagining</span>
      </header>

      <section class="flex-1 overflow-auto">
        <div class="mx-auto w-full max-w-[1100px] px-10 py-8">
          <AppEmptyState icon="sparkles" title="Pick the photos to enhance"
                         text="Generate AI versions of your photos with your image API or MCP tool (e.g. Gemini), in bulk — then compare, blend and finish them in the Image Editor.">
            <AppButton size="lg" icon="folder" :disabled="opening" @click="openFolder">{{ opening ? 'Opening…' : 'Open a folder…' }}</AppButton>
            <template #hint>
              A folder that already has an album reuses it; otherwise a project is created and saved for it.
              Results go to <code>ai-generated/</code> and your edits to <code>ai-edited/</code>, inside the photo folder.
            </template>
          </AppEmptyState>

          <div class="flex items-center gap-2 mt-4 mb-3">
            <h2 class="text-base font-semibold">Or use a saved project</h2>
            <span v-if="saved.length" class="text-xs text-pebble-text-dim tabular-nums">{{ saved.length }}</span>
            <AppIconButton class="ml-auto" icon="rotate-cw" label="Refresh the list" size="sm" @click="refreshSaved" />
          </div>
          <div v-if="loadingSaved" class="rounded-lg border border-pebble-border bg-pebble-surface py-8 text-center text-sm text-pebble-text-dim">Loading projects…</div>
          <div v-else-if="saved.length" class="grid grid-cols-2 xl:grid-cols-3 gap-3">
            <button v-for="r in saved" :key="r.path" type="button" :disabled="opening"
                    class="group flex items-center gap-3 text-left rounded-lg bg-pebble-surface border border-pebble-border p-3 transition-colors hover:bg-pebble-hover hover:border-pebble-border-strong disabled:opacity-50"
                    :title="r.path" @click="openSaved(r.path)">
              <div class="h-9 w-9 shrink-0 rounded-md bg-pebble-surface-2 border border-pebble-border grid place-items-center group-hover:text-pebble-accent-soft">
                <AppIcon name="book" :size="17" />
              </div>
              <div class="flex-1 min-w-0">
                <div class="text-sm font-medium truncate">{{ r.name }}</div>
                <div class="text-xs text-pebble-text-dim truncate">{{ r.imageCount }} photos · {{ new Date(r.lastOpened).toLocaleDateString() }}</div>
              </div>
              <AppIcon name="chevron-right" :size="14" class="text-pebble-text-off group-hover:text-pebble-text" />
            </button>
          </div>
          <p v-else class="pa-hint">No saved projects yet — open a folder above.</p>
        </div>
      </section>
    </template>

    <!-- ─────────────────────────── STUDIO PHASE ────────────────────────── -->
    <template v-else-if="enh">
      <header class="pa-topbar">
        <AppIconButton icon="home" label="Back to home" @click="goHome" />
        <div class="flex items-baseline gap-2 min-w-0 ml-1">
          <span class="font-semibold truncate max-w-[22rem]" :title="project.savePath ?? ''">AI Enhance — {{ project.meta?.name }}</span>
          <span class="text-xs shrink-0" :class="project.saveState === 'saved' ? 'text-pebble-success' : project.saveState === 'error' ? 'text-pebble-danger' : project.dirty ? 'text-pebble-warning' : 'text-pebble-text-dim'">
            {{ project.saveState === 'saving' ? 'Saving…' : project.saveState === 'saved' ? 'Saved' : project.saveState === 'error' ? 'Save failed' : project.dirty ? 'Unsaved' : '' }}
          </span>
        </div>
        <div class="flex-1" />
        <AppButton size="md" variant="ghost" icon="folder" title="Work on a different folder or project" @click="backToStart"><span class="hidden xl:inline">Other project…</span></AppButton>
        <AppButton size="md" variant="ghost" icon="rotate-cw" :disabled="syncing" title="Re-read the project file to show what your agent has done" @click="reloadResults">Reload results</AppButton>
        <AppButton size="md" variant="secondary" icon="book" title="Open this project in the album editor" @click="openInEditor">Open in editor</AppButton>
        <AppButton size="md" variant="secondary" icon="save" :disabled="syncing" title="Save the queue and settings now" @click="saveNow">Save</AppButton>
      </header>

      <div class="flex-1 flex min-h-0">
        <!-- Left: photo grid (check = selected for Generate · click = compare) -->
        <section class="flex-1 flex flex-col min-w-0">
          <div class="h-10 shrink-0 flex items-center gap-2 px-3 bg-pebble-surface border-b border-pebble-border">
            <!-- View: tab (remembered per album) + AI filter chips -->
            <div class="w-44 shrink-0" data-enhance-tab :data-value="show">
              <AppSegmented v-model="show" :options="[{ value: 'all', label: `All ${photos.length}`, title: 'Every photo of the album folder' }, { value: 'queued', label: `Selected ${queuedCount}`, title: 'Only the photos selected for Generate / Merge' }]" />
            </div>
            <div class="flex items-center gap-0.5 rounded-md border border-pebble-border bg-pebble-bg p-0.5" role="group" aria-label="Filter by AI versions" data-enhance-filters :data-value="aiFilter">
              <button v-for="f in AI_FILTERS" :key="f.value" type="button"
                      class="h-6 px-1.5 rounded inline-flex items-center gap-1 text-xs font-medium transition-colors"
                      :class="aiFilter === f.value ? 'bg-pebble-accent text-pebble-on-accent' : 'text-pebble-text-dim hover:text-pebble-text hover:bg-pebble-hover'"
                      :aria-pressed="aiFilter === f.value" :title="`${f.label}: ${f.title}${aiFilter === f.value ? ' — click again to show every photo' : ''}`"
                      :data-enhance-filter="f.value" @click="setAiFilter(f.value)">
                <AppIcon :name="f.icon" :size="13" />
                <span class="hidden xl:inline">{{ f.label }}</span>
                <span class="tabular-nums" :class="aiFilter === f.value ? '' : 'text-pebble-text-off'" :data-count="filterCounts[f.value]">{{ filterCounts[f.value] }}</span>
              </button>
            </div>
            <div class="flex-1" />
            <div class="flex items-center gap-1">
              <button type="button" class="pa-btn !h-7 !px-2" :disabled="!shownUnselected.length" :title="selectAllTitle" data-enhance-select-all @click="selectAll">
                <AppIcon name="check-circle" :size="13" />Select all<span v-if="aiFilter !== 'any'" class="tabular-nums text-pebble-text-dim">{{ shownUnselected.length }}</span>
              </button>
              <button type="button" class="pa-btn !h-7 !px-2" :disabled="!shownSelected.length" :title="selectNoneTitle" data-enhance-select-none @click="selectNone">None</button>
            </div>
            <div class="w-px h-5 bg-pebble-border" />
            <span class="hidden xl:inline pa-hint tabular-nums" title="Files in ai-generated/ and ai-edited/ · click a photo to compare its versions">{{ versionCount }} AI file{{ versionCount === 1 ? '' : 's' }}</span>
            <AppIconButton icon="folder" size="sm" label="Show the ai-generated folder" :disabled="!versionCount" @click="revealResults" />
            <AppIconButton icon="rotate-cw" size="sm" label="Rescan the result folders" @click="loadResults" />
          </div>

          <div ref="gridEl" class="flex-1 overflow-auto p-3">
            <AppEmptyState v-if="!shown.length" :icon="emptyState.icon" :title="emptyState.title" :text="emptyState.text" data-enhance-empty>
              <AppButton v-if="aiFilter !== 'any' && photos.length" size="sm" variant="secondary" icon="x" @click="aiFilter = 'any'">Clear the filter</AppButton>
              <AppButton v-if="show === 'queued' && photos.length" size="sm" variant="ghost" icon="images" @click="show = 'all'">Show all photos</AppButton>
            </AppEmptyState>
            <div v-else class="grid gap-3" style="grid-template-columns: repeat(auto-fill, minmax(160px, 1fr))">
              <div v-for="rec in shown" :key="rec.relativePath" :ref="(el) => tileRef(el, rec.relativePath)"
                   :data-photo="rec.relativePath" :data-selected="itemsByName.has(rec.relativePath) ? '' : undefined"
                   class="group relative rounded-lg bg-pebble-surface border overflow-hidden transition-[border-color,box-shadow]"
                   :class="[itemsByName.has(rec.relativePath) ? 'border-pebble-accent ring-2 ring-pebble-accent/60' : 'border-pebble-border hover:border-pebble-border-strong',
                            compareRel === rec.relativePath ? 'outline outline-2 outline-offset-2 outline-pebble-accent-soft' : '']">
                <button type="button" class="relative block w-full aspect-square bg-pebble-hover cursor-zoom-in"
                        :title="`${rec.relativePath} — click to compare with its AI versions`" @click="openCompare(rec.relativePath)">
                  <img v-if="thumbs[rec.relativePath]" :src="thumbs[rec.relativePath]" class="w-full h-full object-cover" alt="" draggable="false" />
                  <AppIcon v-else name="image" :size="24" :stroke="1.5" class="absolute inset-0 m-auto text-pebble-text-off" />
                  <span v-if="tileStatus(rec.relativePath)" class="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded text-2xs font-medium flex items-center gap-1 backdrop-blur-sm"
                        :class="tileStatus(rec.relativePath)!.cls">
                    <AppIcon v-if="tileStatus(rec.relativePath)!.spin" name="rotate-cw" :size="11" class="animate-spin" />{{ tileStatus(rec.relativePath)!.label }}
                  </span>
                  <!-- Badges: AI generated · edited · own prompt -->
                  <span class="absolute top-1.5 right-1.5 flex items-center gap-1">
                    <span v-if="kindsOf(rec.relativePath).generated" class="h-5 w-5 rounded bg-black/60 text-white grid place-items-center" title="Has AI-generated versions" data-badge="generated"><AppIcon name="sparkles" :size="11" /></span>
                    <span v-if="kindsOf(rec.relativePath).edited" class="h-5 w-5 rounded bg-pebble-success/85 text-white grid place-items-center" title="Has edited versions (ai-edited)" data-badge="edited"><AppIcon name="brush" :size="11" /></span>
                    <span v-if="itemsByName.get(rec.relativePath)?.prompt" class="h-5 w-5 rounded bg-black/60 text-white grid place-items-center"
                          :title="`Own prompt: ${itemsByName.get(rec.relativePath)!.prompt}`" data-badge="prompt"><AppIcon name="pencil" :size="11" /></span>
                    <span v-else-if="parkedByName.get(rec.relativePath)?.prompt" class="h-5 w-5 rounded bg-black/40 text-white/70 grid place-items-center"
                          :title="`Own prompt (kept — used when selected again): ${parkedByName.get(rec.relativePath)!.prompt}`" data-badge="prompt-kept"><AppIcon name="pencil" :size="11" /></span>
                  </span>
                </button>
                <span v-if="showMergeNumbers && mergeNo.get(rec.relativePath)" class="absolute top-1.5 left-9 h-6 min-w-6 px-1.5 rounded bg-pebble-accent text-white text-xs font-semibold grid place-items-center pointer-events-none"
                      :title="`Photo ${mergeNo.get(rec.relativePath)} for Merge (the order you ticked them)`">{{ mergeNo.get(rec.relativePath) }}</span>
                <button type="button" class="absolute top-1.5 left-1.5 h-6 w-6 rounded-full grid place-items-center transition-[background-color,opacity]"
                        :class="itemsByName.has(rec.relativePath) ? 'bg-pebble-accent text-white shadow' : 'bg-black/45 text-transparent ring-1 ring-inset ring-white/80 opacity-75 group-hover:opacity-100 hover:bg-black/70 hover:text-white/70'"
                        role="checkbox" :aria-checked="itemsByName.has(rec.relativePath)" data-enhance-tile-check
                        :title="itemsByName.has(rec.relativePath) ? 'Selected for Generate — click to unselect (its prompt is kept)' : 'Select for Generate'" @click.stop="toggle(rec)">
                  <AppIcon name="check" :size="14" :stroke="2.75" />
                </button>
                <div class="px-2 py-1.5 flex items-center gap-1 min-h-[34px]">
                  <span class="flex-1 min-w-0 text-2xs truncate" :class="itemsByName.has(rec.relativePath) ? 'text-pebble-text' : 'text-pebble-text-dim'" :title="rec.relativePath">{{ rec.filename }}</span>
                  <button v-for="f in tileVersions(rec.relativePath)" :key="f.relativePath" type="button"
                          class="h-6 w-6 shrink-0 rounded overflow-hidden border bg-pebble-hover"
                          :class="f.kind === 'edit' ? 'border-pebble-success' : 'border-pebble-border'"
                          :title="`${f.file}${f.prompt ? ` — ${f.prompt}` : ''}`" @click="openCompare(rec.relativePath, f.relativePath)">
                    <img v-if="resultThumb(f)" :src="resultThumb(f)" class="w-full h-full object-cover" alt="" draggable="false" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- Right: Prompt · Generate · Image API · agent hand-off -->
        <aside class="w-[400px] shrink-0 bg-pebble-surface border-l border-pebble-border overflow-y-auto">
          <div class="p-4 space-y-4">
            <!-- (1) Prompt -->
            <section class="space-y-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="pa-section shrink-0">Prompt</span>
                <span class="flex-1 min-w-0 truncate pa-hint" :title="promptScope">{{ promptScope }}</span>
                <SavedPrompts :text="enh.scenePrompt" where="enhance-shared" @pick="(t) => setSetting('scenePrompt', t)" />
              </div>
              <textarea ref="promptBox" class="pa-input w-full min-h-[84px] resize-y" :value="enh.scenePrompt" title="For every selected photo without its own prompt — click a photo to give it its own"
                        placeholder="e.g. a studio portrait in a navy suit, soft window light — or: repaint as a watercolour" data-enhance-prompt
                        @input="setSetting('scenePrompt', ($event.target as HTMLTextAreaElement).value)" />
              <div class="flex items-center gap-3 text-xs">
                <label class="flex items-center gap-1.5" title="How many AI versions to make of each photo">
                  <span class="text-pebble-text-dim">Versions</span>
                  <select class="pa-input !h-7 !py-0 w-14 text-xs" :value="variations" @change="setSetting('variations', Number(($event.target as HTMLSelectElement).value))">
                    <option v-for="n in 4" :key="n" :value="n">{{ n }}</option>
                  </select>
                </label>
                <label class="flex items-center gap-1.5 cursor-pointer" title="Append the identity paragraph to every prompt when it is sent (for photos of people). It is never part of the prompt you type or save.">
                  <input type="checkbox" :checked="useIdentity" @change="setSetting('useIdentity', ($event.target as HTMLInputElement).checked)" />Keep identity
                </label>
                <button type="button" class="ml-auto flex items-center gap-0.5 text-2xs text-pebble-text-dim hover:text-pebble-text" :aria-expanded="showIdentity" @click="showIdentity = !showIdentity">
                  <AppIcon :name="showIdentity ? 'chevron-down' : 'chevron-right'" :size="12" />Identity text
                </button>
              </div>
              <div v-if="showIdentity" class="space-y-1 rounded-md border border-pebble-border bg-pebble-bg/40 p-2">
                <textarea class="pa-input w-full min-h-[110px] resize-y text-xs leading-relaxed" :value="enh.identityText" :disabled="!useIdentity"
                          @input="setSetting('identityText', ($event.target as HTMLTextAreaElement).value)" />
                <div class="flex items-center gap-2">
                  <span class="pa-hint flex-1">Added after your prompt when it is sent.</span>
                  <button type="button" class="text-2xs text-pebble-accent-soft hover:underline disabled:opacity-40 disabled:no-underline"
                          :disabled="identityIsDefault" @click="setSetting('identityText', DEFAULT_IDENTITY_TEXT)">Reset to default</button>
                </div>
              </div>
            </section>

            <!-- (2) Generate -->
            <section class="space-y-2 rounded-lg border border-pebble-border bg-pebble-surface-2 p-3">
              <template v-if="myJob && jobActive">
                <div class="flex items-center gap-2 text-xs">
                  <AppIcon name="rotate-cw" :size="14" :class="myJob.state === 'running' ? 'animate-spin text-pebble-accent-soft' : 'text-pebble-text-dim'" />
                  <span class="font-medium">{{ myJob.state === 'paused' ? 'Paused' : myJob.state === 'stopping' ? 'Stopping after this one…' : 'Generating' }} {{ myJob.done + myJob.failed }} / {{ myJob.total }}</span>
                  <span v-if="myJob.failed" class="text-pebble-danger">· {{ myJob.failed }} failed</span>
                  <div class="flex-1" />
                  <AppIconButton v-if="myJob.state === 'running'" icon="pause" size="sm" label="Pause after the current image" @click="jobControl('pause')" />
                  <AppIconButton v-else-if="myJob.state === 'paused'" icon="play" size="sm" label="Resume" @click="jobControl('resume')" />
                  <AppIconButton icon="x" size="sm" label="Stop after the current image" :disabled="myJob.state === 'stopping'" @click="jobControl('stop')" />
                </div>
                <div class="h-1.5 rounded-full bg-pebble-hover overflow-hidden"><div class="h-full bg-pebble-accent transition-all" :style="{ width: jobPct + '%' }" /></div>
                <p v-if="myJob.current" class="pa-hint truncate" :title="myJob.current.message">{{ myJob.current.filename }}<template v-if="myJob.variations > 1"> ({{ myJob.current.variation }}/{{ myJob.variations }})</template> — {{ myJob.current.message }}</p>
                <p class="pa-hint" title="Keeps running if you leave this screen">{{ myJob.provider }}</p>
              </template>
              <template v-else>
                <AppButton class="w-full" icon="sparkles" :disabled="!!generateBlocker || starting" :title="generateBlocker" @click="generateAll">
                  {{ starting ? 'Starting…' : `Generate ${queuedReady.length} photo${queuedReady.length === 1 ? '' : 's'}${variations > 1 ? ` × ${variations}` : ''}` }}
                </AppButton>
                <p v-if="generateBlocker" class="pa-hint">{{ generateBlocker }}</p>
                <!-- Merge: the selected photos together, one request, one new picture -->
                <div class="border-t border-pebble-border pt-2 space-y-1.5">
                  <AppButton class="w-full" variant="secondary" icon="layers" :disabled="!!mergeBlocker || starting" :title="mergeBlocker || 'Send the selected photos TOGETHER with the prompt — one new picture. Photos are numbered in tick order (“the girl from photo 1 in photo 2”). Saved as ai-generated/merged-<photo names>…; in the album it is a photo of its own (Unused).'" @click="startMerge">
                    {{ starting ? 'Starting…' : `Merge ${mergeOrder.length >= 2 && mergeOrder.length <= MERGE_MAX ? mergeOrder.length + ' photos' : 'photos'} into one${variations > 1 ? ` × ${variations}` : ''}` }}
                  </AppButton>
                  <p v-if="mergeBlocker && mergeOrder.length >= 2" class="pa-hint">{{ mergeBlocker }}</p>
                </div>
                <div v-if="myJob" class="flex items-center gap-1.5 text-xs border-t border-pebble-border pt-2">
                  <AppIcon :name="myJob.failed || myJob.state === 'failed' ? 'alert' : 'check-circle'" :size="14" :class="myJob.failed || myJob.state === 'failed' ? 'text-pebble-warning' : 'text-pebble-success'" />
                  <span class="flex-1 min-w-0 truncate" :title="myJob.error ?? ''">
                    <template v-if="myJob.state === 'failed' && myJob.error">{{ myJob.error }}</template>
                    <template v-else>Last run: {{ myJob.done }} created<template v-if="myJob.failed">, {{ myJob.failed }} failed</template><template v-if="myJob.state === 'stopped'"> (stopped)</template></template>
                  </span>
                  <button v-if="jobFailures.length" type="button" class="text-2xs text-pebble-accent-soft hover:underline" @click="showFailures = !showFailures">{{ showFailures ? 'Hide' : 'Why?' }}</button>
                  <AppIconButton icon="x" size="sm" label="Dismiss" @click="dismissJob" />
                </div>
                <ul v-if="showFailures && jobFailures.length" class="space-y-1 max-h-40 overflow-auto">
                  <li v-for="t in jobFailures" :key="t.filename" class="text-2xs"><b>{{ t.filename }}</b>: <span class="text-pebble-text-dim">{{ t.errors[t.errors.length - 1] }}</span></li>
                </ul>
                <p v-if="jobActive && !myJob" class="pa-hint text-pebble-warning">A run is in progress for another folder.</p>
              </template>
            </section>

            <!-- (3) Image API: an API key provider, or an MCP server's image tool (ai/ImageProviderSettings) -->
            <section class="space-y-2">
              <div class="flex items-center gap-2">
                <button type="button" class="flex items-center gap-1 min-w-0 pa-section hover:text-pebble-text" :aria-expanded="apiOpen" @click="apiOpen = !apiOpen">
                  <AppIcon name="chevron-right" :size="13" :stroke="2.25" :class="['transition-transform text-pebble-text-dim', apiOpen ? 'rotate-90' : '']" />Image API
                </button>
                <span v-if="!apiOpen" class="min-w-0 truncate text-2xs text-pebble-text-dim" :title="savedLabel">{{ savedLabel || 'not set up' }}</span>
              </div>
              <ImageProviderSettings v-show="apiOpen" @status="providerStatus = $event" />
            </section>

            <!-- Hand-off: 1-2-3 -->
            <section class="space-y-3 border-t border-pebble-border pt-3">
              <button type="button" class="flex items-center gap-1 pa-section hover:text-pebble-text" :aria-expanded="agentOpen" @click="agentOpen = !agentOpen">
                <AppIcon name="chevron-right" :size="13" :stroke="2.25" :class="['transition-transform text-pebble-text-dim', agentOpen ? 'rotate-90' : '']" />Run it with your agent
                <span class="font-normal normal-case tracking-normal text-pebble-text-off">· pose checks + face composite</span>
              </button>
              <template v-if="agentOpen">
              <label class="flex items-start gap-2 text-xs cursor-pointer">
                <input type="checkbox" class="mt-0.5" :checked="enh.keepFace" @change="setSetting('keepFace', ($event.target as HTMLInputElement).checked)" />
                <span>Keep the face pixels during generation (inpainting) when the provider supports it</span>
              </label>
              <label class="flex items-center gap-2 text-xs">
                <span class="pa-label">Max attempts per photo</span>
                <input type="number" min="1" :max="MAX_ATTEMPTS_LIMIT" step="1" class="pa-input w-16 !py-1 tabular-nums" :value="enh.maxAttempts" @change="onMaxAttempts" />
              </label>
              <div class="flex items-start gap-2">
                <span class="pa-kbd shrink-0">1</span>
                <div class="flex-1 min-w-0 text-xs">
                  <div class="flex items-center gap-2">
                    <span class="flex-1">Copy MCP config <span class="text-pebble-text-dim">(if your agent isn't connected yet)</span></span>
                    <AppButton size="sm" variant="secondary" icon="copy" :disabled="!mcp" @click="mcp && copy(mcp.configJson, 'MCP config')">Copy</AppButton>
                  </div>
                  <p class="pa-hint mt-1">Paste it into your agent's MCP settings, then restart the agent so it picks up the server. Requires <b>Node.js</b>.</p>
                </div>
              </div>
              <div class="flex items-start gap-2">
                <span class="pa-kbd shrink-0">2</span>
                <div class="flex-1 min-w-0 text-xs">
                  <div class="flex items-center gap-2">
                    <span class="flex-1">Copy the Enhance prompt</span>
                    <AppButton size="sm" icon="copy" :disabled="!!promptBlocker || !mcp" :title="promptBlocker || 'Copy the prompt for your agent'" @click="copyPrompt">Copy prompt</AppButton>
                  </div>
                  <p v-if="promptBlocker" class="pa-hint mt-1 text-pebble-warning">{{ promptBlocker }}</p>
                </div>
              </div>
              <pre class="pa-code max-h-56 overflow-auto whitespace-pre-wrap text-2xs leading-relaxed select-text">{{ prompt || 'Loading…' }}</pre>
              <div class="flex items-start gap-2">
                <span class="pa-kbd shrink-0">3</span>
                <div class="flex-1 min-w-0 text-xs">
                  <div class="flex items-center gap-2">
                    <span class="flex-1">Paste it into your agent</span>
                    <AppButton size="sm" variant="ghost" icon="rotate-cw" :disabled="syncing" @click="reloadResults">Reload results</AppButton>
                  </div>
                  <p class="pa-hint mt-1">The agent works on the saved project file and writes to the same <code>ai-generated/</code> and <code>ai-edited/</code> folders. Reload to see its results.</p>
                </div>
              </div>
              </template>
            </section>
          </div>
        </aside>
      </div>
    </template>

    <!-- Compare window (floating) + its minimized chip -->
    <EnhanceCompare v-if="comparePhoto && !compareMin" :key="comparePhoto.relativePath" :photo="comparePhoto"
                    :versions="versionsBy.get(comparePhoto.relativePath) ?? []" :initial="compareInitial"
                    :prompt="itemsByName.get(comparePhoto.relativePath)?.prompt ?? parkedByName.get(comparePhoto.relativePath)?.prompt ?? ''" :shared-prompt="enh?.scenePrompt ?? ''"
                    :busy="compareBusy" :job-running="jobActive"
                    @close="closeCompare" @minimize="compareMin = true"
                    @set-prompt="(t) => setPhotoPrompt(comparePhoto!.relativePath, t)"
                    @regenerate="(v) => startJob([comparePhoto!.relativePath], v)"
                    @trash="trashVersion" @open-editor="openEditor" @reveal="(p) => window_reveal(p)" />
    <div v-if="comparePhoto && compareMin" class="fixed bottom-3 right-3 z-40 flex items-center gap-1 rounded-full border border-pebble-border-strong bg-pebble-surface-2 pl-3 pr-1 py-1 shadow-xl">
      <AppIcon name="compare" :size="14" class="text-pebble-accent-soft" />
      <button type="button" class="text-xs font-medium max-w-[14rem] truncate hover:underline" title="Restore the compare window" @click="compareMin = false">{{ comparePhoto.filename }}</button>
      <span v-if="compareBusy" class="text-2xs text-pebble-accent-soft flex items-center gap-1"><AppIcon name="rotate-cw" :size="11" class="animate-spin" /></span>
      <span class="text-2xs text-pebble-text-dim">{{ versionsBy.get(comparePhoto.relativePath)?.length ?? 0 }} versions</span>
      <AppIconButton icon="maximize" size="sm" label="Restore" @click="compareMin = false" />
      <AppIconButton icon="x" size="sm" label="Close" @click="closeCompare" />
    </div>

  </div>
</template>
