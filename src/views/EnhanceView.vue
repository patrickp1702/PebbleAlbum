<script setup lang="ts">
/**
 * EnhanceView.vue — "AI Enhance": identity-safe re-imagining of a project's photos.
 *
 * The user picks photos, describes the new scene / wardrobe / lighting, keeps the
 * identity paragraph, configures an image API, then copies ONE prompt into their
 * AI agent (connected to the pebble-album MCP server). The AGENT does the work out
 * of process — generate a variant → judge pose from a low-res preview + face
 * metrics → retry → composite the ORIGINAL face back with skin-tone matching —
 * through the `enhance_*` MCP tools (see mcp/enhance/, mcp/skills/pebble-enhance.md).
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
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, type ComponentPublicInstance } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '@/stores/appStore';
import { useProjectStore, createDefaultMeta } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { generateAlbum, DEFAULT_GENERATOR_CONFIG } from '@/engine/albumGenerator';
import { isResultPath, isMergedFile, stemOf } from '@/engine/aiVersions';
import type { EnhanceConfig, EnhanceItem, EnhanceStatus, ImageRecord, PebbleProject } from '@shared/pebble.types';
import type {
  AiApiProviderKind, AiProviderConfig, AiProviderStatus, AiProviderTestResult, McpConnectInfo, McpProviderSettings,
  McpServerSuggestion, McpServerSummary, McpToolSchemaProp, EnhanceJobState, EnhanceResultFile,
} from '@shared/ipc.types';
import type { RecentProject } from '@shared/editor.types';
import AppButton from '@/components/ui/AppButton.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppEmptyState from '@/components/ui/AppEmptyState.vue';
import AppModal from '@/components/ui/AppModal.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import CollapsibleSection from '@/components/ui/CollapsibleSection.vue';
import EnhanceCompare from '@/components/enhance/EnhanceCompare.vue';

const route = useRoute();
const router = useRouter();
const app = useAppStore();
const project = useProjectStore();
const editor = useEditorStore();
const history = useHistoryStore();

// ── Contract constants (must match mcp/enhance/* and the MCP skill doc) ──────
/** Verbatim identity paragraph — the default of `enhance.identityText`. */
const DEFAULT_IDENTITY_TEXT = 'Use the exact person/people from the attached photo as the identity reference. Preserve their face with full accuracy — facial features, face shape, jawline, nose, eyes, eyebrows, lips, and their natural expression exactly as in the reference. Keep the original skin tone, complexion, and any distinguishing marks unchanged. Maintain the original hairstyle\'s length, color, and texture realistically. Keep body proportions true to the reference. Keep the same head direction, gaze and camera angle. Do not beautify, slim, smooth, age, de-age, reshape, or otherwise reinterpret the identity in any way. The person must remain instantly recognizable as the same individual. Only the scene, wardrobe, lighting, and setting described may change — the identity must not.';
const MAX_ATTEMPTS_LIMIT = 6;
// Result folders + stems: engine/aiVersions.ts (= mcp/enhance/aiFiles.mjs).

/**
 * Form defaults per provider (placeholders / prefill only). A renderer-side copy of
 * PROVIDER_DEFAULTS in mcp/enhance/providerConfig.mjs — that module imports node:fs
 * and cannot load in the renderer. The main process re-normalises on save, so the
 * .mjs table stays authoritative; keep the two in step.
 */
const PROVIDERS: Record<AiApiProviderKind, { label: string; model: string; baseUrl: string; size: string; quality: string; mask: boolean }> = {
  openai: { label: 'OpenAI Images', model: 'gpt-image-2.5-sunburst', baseUrl: 'https://api.openai.com/v1', size: 'auto', quality: 'high', mask: true },
  gemini: { label: 'Google Gemini (image)', model: 'gemini-3.1-flash-image', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', size: '', quality: '', mask: false },
  openai_compatible: { label: 'OpenAI-compatible endpoint', model: '', baseUrl: '', size: 'auto', quality: '', mask: true },
  mock: { label: 'Mock (offline test)', model: 'mock', baseUrl: '', size: '', quality: '', mask: true },
};
const PROVIDER_KINDS = Object.keys(PROVIDERS) as AiApiProviderKind[];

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
const show = ref<'all' | 'queued'>('all');
const shown = computed(() => (show.value === 'queued' ? photos.value.filter((r) => itemsByName.value.has(r.relativePath)) : photos.value));
const queuedCount = computed(() => enh.value?.items.length ?? 0);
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

async function enterStudio() {
  if (!project.project) return;
  // A brand-new album from the wizard may not have hit its first autosave yet.
  if (!project.savePath) {
    try { const path = await project.save(); if (path) app.toast(`Project saved to ${path}`, 'success', 4000); }
    catch (e) { app.toast(`Could not save the project: ${errText(e)}`, 'error', 5000); return; }
  } else if (project.dirty) {
    try { await project.save(); } catch { /* merge-save below retries */ }
  }
  const fresh = !project.project.enhance; // first time in the studio for this folder
  ensureEnhance();
  resetLocal();
  phase.value = 'studio';
  // A folder opened for the first time starts with every photo selected.
  if (fresh && photos.value.length) addToQueue(photos.value.map((r) => r.relativePath));
  void loadResults();
  void attachJob();
  void persist(false); // show what the agent already did (merge only — writes nothing without local edits)
  void loadProviderForm();
  void loadMcpInfo();
}

// ── Local edit tracking + merge-save (see header) ───────────────────────────
type SettingKey = 'scenePrompt' | 'identityText' | 'keepFace' | 'maxAttempts' | 'variations' | 'useIdentity';
const local = { settings: new Set<SettingKey>(), adds: new Set<string>(), removes: new Set<string>(), prompts: new Map<string, string>() };
function resetLocal() { local.settings.clear(); local.adds.clear(); local.removes.clear(); local.prompts.clear(); }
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
  persisting = true; syncing.value = true;
  const write = force || hasLocalEdits() || project.dirty;
  try {
    let disk: PebbleProject | null = null;
    try { disk = await window.pebble.loadProject(path); } catch { disk = null; } // missing/corrupt ⇒ write memory as-is
    if (disk) applyDisk(disk);
    resetLocal();
    if (write) {
      project.saveState = 'saving';
      const payload = JSON.parse(JSON.stringify(project.project)) as PebbleProject; // proxy-free copy for IPC
      payload.meta.updatedAt = new Date().toISOString();
      await window.pebble.saveProject(payload, path);
      project.saveState = 'saved';
      setTimeout(() => { if (project.saveState === 'saved') project.saveState = 'idle'; }, 1500);
    }
    project.dirty = false;
    finalNonce.value += 1;
    return true;
  } catch (e) {
    project.saveState = 'error';
    app.toast(`Could not save the Enhance queue: ${errText(e)}`, 'error', 5000);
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
function addToQueue(names: string[]) {
  for (const n of names) if (!tickOrder.value.includes(n)) tickOrder.value.push(n);
  const e = ensureEnhance();
  for (const n of names) {
    if (itemsByName.value.has(n)) continue;
    e.items.push(newItem(n));
    local.removes.delete(n); local.adds.add(n);
  }
  edited();
}
function removeFromQueue(names: string[]) {
  const e = ensureEnhance();
  const drop = new Set(names);
  tickOrder.value = tickOrder.value.filter((n) => !drop.has(n));
  e.items = e.items.filter((i) => !drop.has(i.filename));
  for (const n of names) { local.adds.delete(n); local.removes.add(n); }
  edited();
}
/** Unqueueing forgets the item's attempts in the queue (files on disk stay) — ask first. */
function confirmDrop(items: EnhanceItem[]): boolean {
  const withWork = items.filter((i) => i.attempts.length || i.resultPath).length;
  // eslint-disable-next-line no-alert
  return !withWork || window.confirm(`Unselect ${withWork} photo${withWork === 1 ? '' : 's'} that your agent has worked on? Their attempt history is dropped from the project; the files stay on disk.`);
}
function toggle(rec: ImageRecord) {
  const it = itemsByName.value.get(rec.relativePath);
  if (!it) addToQueue([rec.relativePath]);
  else if (confirmDrop([it])) removeFromQueue([rec.relativePath]);
}
function selectAll() { addToQueue(photos.value.map((r) => r.relativePath)); }
/**
 * Album → Enhance with one photo selected (no AI version yet): make it the ONLY selected
 * photo (others are unselected — asking first if any of them has AI work), show the
 * Selected filter and focus the prompt, so the next step is just "write, Generate".
 */
const promptBox = ref<HTMLTextAreaElement | null>(null);
function focusPhotoForGenerate(rel: string) {
  if (!photos.value.some((r) => r.relativePath === rel)) return;
  const others = (enh.value?.items ?? []).filter((i) => i.filename !== rel);
  if (others.length && confirmDrop(others)) removeFromQueue(others.map((i) => i.filename));
  addToQueue([rel]);
  show.value = 'queued';
  app.toast(`${rel.split('/').pop()} is selected — write the prompt, then Generate.`, 'info', 4500);
  setTimeout(() => promptBox.value?.focus(), 200);
}
function selectNone() {
  const items = enh.value?.items ?? [];
  if (items.length && confirmDrop(items)) removeFromQueue(items.map((i) => i.filename));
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


// ── Image API (provider card) ───────────────────────────────────────────────
const form = reactive<{ provider: AiApiProviderKind; apiKey: string; model: string; baseUrl: string; size: string; quality: string }>({
  provider: 'openai', apiKey: '', model: PROVIDERS.openai.model, baseUrl: PROVIDERS.openai.baseUrl, size: PROVIDERS.openai.size, quality: PROVIDERS.openai.quality,
});
const providerStatus = ref<AiProviderStatus | null>(null);
const testResult = ref<AiProviderTestResult | null>(null);
const showKey = ref(false);
const showAdvanced = ref(false);
const savingProvider = ref(false);
const testingProvider = ref(false);
const confirmClear = ref(false);
const def = computed(() => PROVIDERS[form.provider]);
const providerOptions = PROVIDER_KINDS.map((k) => ({ value: k, label: PROVIDERS[k].label }));

/** Switching provider: replace values that were still the old provider's defaults. */
watch(() => form.provider, (now, before) => {
  if (!before || now === before) return;
  const a = PROVIDERS[before]; const b = PROVIDERS[now];
  if (!form.model || form.model === a.model) form.model = b.model;
  if (!form.baseUrl || form.baseUrl === a.baseUrl) form.baseUrl = b.baseUrl;
  if (form.size === a.size) form.size = b.size;
  if (form.quality === a.quality) form.quality = b.quality;
  testResult.value = null;
});

async function loadProviderForm() {
  try {
    providerStatus.value = await window.pebble.getAiProviderStatus();
    const cfg = await window.pebble.getAiProviderConfig();
    await loadMcpServers();
    if (cfg) {
      providerTab.value = cfg.provider === 'mcp' ? 'mcp' : 'api';
      const apiKind = cfg.provider === 'mcp' ? (cfg.apiProvider ?? 'openai') : cfg.provider;
      const hasApi = cfg.provider !== 'mcp' || !!(cfg.apiKey || cfg.model);
      form.provider = apiKind;
      // (the provider watcher runs after this tick — assign the rest after it)
      await Promise.resolve();
      if (hasApi) Object.assign(form, { apiKey: cfg.apiKey ?? '', model: cfg.model ?? '', baseUrl: cfg.baseUrl ?? '', size: cfg.size ?? '', quality: cfg.quality ?? '' });
      if (cfg.mcp) applyMcpSettings(cfg.mcp);
    }
    // Nothing saved for MCP yet: start from the last added server and its known image tool.
    if (!mcpForm.server && mcpLast.value) await chooseServer(mcpLast.value, { refreshIfEmpty: false });
    if (!mcpServers.value.length) void loadSuggestion();
  } catch (e) { app.toast(`Could not read the image API settings: ${errText(e)}`, 'error', 5000); }
}
function apiConfig(): AiProviderConfig {
  return {
    provider: form.provider, apiKey: form.apiKey.trim(), model: form.model.trim(),
    baseUrl: form.baseUrl.trim() || undefined, size: form.size.trim(), quality: form.quality.trim(),
  };
}
/** Both tabs travel together; `provider` says which one is active. */
function formConfig(): AiProviderConfig {
  const api = apiConfig();
  const mcp = mcpSettings();
  if (providerTab.value === 'mcp') return { ...api, provider: 'mcp', apiProvider: form.provider, mcp };
  return mcp.server ? { ...api, mcp } : api;
}
async function saveProvider() {
  savingProvider.value = true;
  try {
    providerStatus.value = await window.pebble.saveAiProviderConfig(formConfig());
    app.toast('Image API settings saved.', 'success', 2000);
  } catch (e) { app.toast(errText(e), 'error', 5000); }
  finally { savingProvider.value = false; }
}
async function testProviderNow() {
  testingProvider.value = true; testResult.value = null; samplePreview.value = '';
  try {
    if (providerTab.value === 'mcp' && !mcpForm.tool && mcpForm.server) {
      // No tool chosen yet: the test is just a fresh tools/list of the server.
      const s = await window.pebble.refreshMcpTools(mcpForm.server);
      replaceServer(s);
      testResult.value = { ok: true, message: `Connected to "${s.name}" — ${s.tools.length} tool${s.tools.length === 1 ? '' : 's'}. Choose the image tool.` };
    } else {
      testResult.value = await window.pebble.testAiProvider(formConfig());
      if (providerTab.value === 'mcp' && testResult.value.tools) await loadMcpServers(); // cached tool list was refreshed
    }
  } catch (e) { testResult.value = { ok: false, message: errText(e) }; }
  finally { testingProvider.value = false; }
}
/** One REAL edit of a tiny built-in picture (uses the provider account — e.g. adds a Gemini chat). */
async function sampleProviderNow() {
  samplingProvider.value = true; testResult.value = null; samplePreview.value = '';
  try {
    const r = await window.pebble.sampleAiProvider(formConfig());
    testResult.value = r;
    samplePreview.value = r.previewDataUrl ?? '';
  } catch (e) { testResult.value = { ok: false, message: errText(e) }; }
  finally { samplingProvider.value = false; }
}

// ── Image API → MCP tab ─────────────────────────────────────────────────────
const providerTab = ref<'api' | 'mcp'>('api');
const providerTabs = [
  { value: 'api' as const, label: 'API key', icon: 'lock' as const, title: 'An image API with your key (OpenAI, Gemini API, …)' },
  { value: 'mcp' as const, label: 'MCP', icon: 'bot' as const, title: 'An image tool of an MCP server, e.g. your Gemini connector' },
];
const mcpForm = reactive({
  server: '', tool: '', imageArg: '', promptArg: '', followUpArg: '',
  /** Other tool arguments, as typed (coerced to the schema's types by the main process). */
  args: {} as Record<string, string>,
  maxImageKB: 700, timeoutSec: 300, imageEncoding: 'dataUrl' as 'dataUrl' | 'base64',
});
const mcpServers = ref<McpServerSummary[]>([]);
const mcpLast = ref('');
const showMcpAdvanced = ref(false);
const addingServer = ref(false);
const addText = ref('');
const addName = ref('');
const addBusy = ref(false);
const suggestion = ref<McpServerSuggestion | null>(null);
const refreshingTools = ref(false);
const samplingProvider = ref(false);
const samplePreview = ref('');
const presetNote = ref('');
const confirmRemoveServer = ref(false);

const currentServer = computed(() => mcpServers.value.find((x) => x.name === mcpForm.server) ?? null);
const currentTool = computed(() => currentServer.value?.tools.find((t) => t.name === mcpForm.tool) ?? null);
const toolProps = computed<[string, McpToolSchemaProp][]>(() => Object.entries(currentTool.value?.inputSchema?.properties ?? {}));
const otherProps = computed(() => toolProps.value.filter(([k]) => ![mcpForm.imageArg, mcpForm.promptArg, mcpForm.followUpArg].includes(k)));
const propType = (p: McpToolSchemaProp) => (Array.isArray(p.type) ? p.type[0] : p.type) ?? 'string';
const propOptions = computed(() => toolProps.value.map(([k, p]) => ({ value: k, label: `${k} · ${propType(p)}` })));

function applyMcpSettings(m: McpProviderSettings) {
  Object.assign(mcpForm, {
    server: m.server ?? '', tool: m.tool ?? '', imageArg: m.imageArg ?? '', promptArg: m.promptArg ?? '', followUpArg: m.followUpArg ?? '',
    args: Object.fromEntries(Object.entries(m.args ?? {}).map(([k, v]) => [k, String(v)])),
    maxImageKB: m.maxImageKB ?? 700, timeoutSec: m.timeoutSec ?? 300, imageEncoding: m.imageEncoding ?? 'dataUrl',
  });
}
function mcpSettings(): McpProviderSettings {
  const keep = new Set(otherProps.value.map(([k]) => k));
  const args: Record<string, string> = {};
  // Only arguments the chosen tool has (when its schema is known) and that have a value.
  for (const [k, v] of Object.entries(mcpForm.args)) if (String(v).trim() && (!toolProps.value.length || keep.has(k))) args[k] = String(v).trim();
  return {
    server: mcpForm.server, tool: mcpForm.tool, imageArg: mcpForm.imageArg, promptArg: mcpForm.promptArg, followUpArg: mcpForm.followUpArg,
    args, maxImageKB: Number(mcpForm.maxImageKB) || 700, timeoutSec: Number(mcpForm.timeoutSec) || 300, imageEncoding: mcpForm.imageEncoding,
  };
}
function replaceServer(s: McpServerSummary) {
  const i = mcpServers.value.findIndex((x) => x.name === s.name);
  if (i >= 0) mcpServers.value.splice(i, 1, s); else mcpServers.value.push(s);
}
async function loadMcpServers() {
  try {
    const r = await window.pebble.listMcpServers();
    mcpServers.value = r.servers; mcpLast.value = r.last;
  } catch (e) { app.toast(`Could not read the MCP server list: ${errText(e)}`, 'error', 5000); }
}
async function loadSuggestion() {
  try { suggestion.value = await window.pebble.suggestMcpServer(); } catch { suggestion.value = null; }
  if (!mcpServers.value.length) { addingServer.value = true; if (suggestion.value && !addText.value) addText.value = suggestion.value.text; }
}

/** Renderer-side guess for tools without a preset (image / prompt / follow-up argument). */
function guessArgs(names: string[]) {
  const find = (cands: string[], re: RegExp, not = '') => cands.find((n) => names.includes(n)) || names.find((n) => n !== not && re.test(n)) || '';
  const imageArg = find(['image', 'input_image', 'inputImage', 'image_url', 'imageUrl', 'image_base64', 'images'], /image|photo|picture/i);
  const promptArg = find(['prompt', 'instruction', 'instructions', 'text', 'message'], /prompt|instruct|text|message/i, imageArg);
  const followUpArg = names.includes('chatId') ? 'chatId' : names.find((n) => /^(chat|conversation|session|job|task)_?id$/i.test(n)) || '';
  return { imageArg, promptArg, followUpArg };
}
/** A tool was picked: preset (Gemini__image …) or best guesses, and the schema defaults. */
async function onToolChosen() {
  testResult.value = null; samplePreview.value = ''; presetNote.value = '';
  const tool = currentTool.value;
  if (!tool) return;
  const names = toolProps.value.map(([k]) => k);
  const preset = await window.pebble.mcpToolPreset(tool.name).catch(() => null);
  if (preset) {
    Object.assign(mcpForm, { imageArg: preset.imageArg, promptArg: preset.promptArg, followUpArg: preset.followUpArg, maxImageKB: preset.maxImageKB, timeoutSec: preset.timeoutSec, imageEncoding: 'dataUrl' });
    mcpForm.args = Object.fromEntries(Object.entries(preset.args).map(([k, v]) => [k, String(v)]));
    presetNote.value = `${preset.label} preset applied. ${preset.note}`;
  } else {
    Object.assign(mcpForm, guessArgs(names));
    mcpForm.args = Object.fromEntries(toolProps.value.filter(([, p]) => p.default !== undefined).map(([k, p]) => [k, String(p.default)]));
  }
}
/** Select a server; pick its known image tool when nothing valid is chosen. */
async function chooseServer(name: string, { refreshIfEmpty = true } = {}) {
  mcpForm.server = name; testResult.value = null; samplePreview.value = '';
  if (refreshIfEmpty && currentServer.value && !currentServer.value.tools.length) await refreshTools();
  const tools = currentServer.value?.tools ?? [];
  if (mcpForm.tool && tools.some((t) => t.name === mcpForm.tool)) return;
  mcpForm.tool = '';
  for (const t of tools) {
    // eslint-disable-next-line no-await-in-loop
    if (await window.pebble.mcpToolPreset(t.name).catch(() => null)) { mcpForm.tool = t.name; await onToolChosen(); return; }
  }
  if (tools.length === 1) { mcpForm.tool = tools[0].name; await onToolChosen(); }
}
function onServerSelect(e: Event) {
  const v = (e.target as HTMLSelectElement).value;
  if (v === '__add__') { (e.target as HTMLSelectElement).value = mcpForm.server; startAddServer(); return; }
  void chooseServer(v);
}
function startAddServer() {
  addingServer.value = true; addName.value = '';
  if (!addText.value && suggestion.value && !mcpServers.value.some((x) => x.name === suggestion.value!.name)) addText.value = suggestion.value.text;
  if (!suggestion.value) void loadSuggestion();
}
async function addServer() {
  addBusy.value = true;
  try {
    const added = await window.pebble.addMcpServer(addText.value, addName.value.trim() || undefined);
    await loadMcpServers();
    addingServer.value = false; addText.value = ''; addName.value = '';
    const first = added[0];
    if (first) {
      mcpForm.tool = '';
      await chooseServer(first.name, { refreshIfEmpty: false });
      app.toast(`Added "${first.name}" — ${first.tools.length} tool${first.tools.length === 1 ? '' : 's'}.`, 'success', 2500);
    }
  } catch (e) {
    await loadMcpServers(); // it may have been added even though listing its tools failed
    app.toast(errText(e), 'error', 6000);
  } finally { addBusy.value = false; }
}
async function refreshTools() {
  if (!mcpForm.server) return;
  refreshingTools.value = true;
  try { replaceServer(await window.pebble.refreshMcpTools(mcpForm.server)); }
  catch (e) { testResult.value = { ok: false, message: errText(e) }; }
  finally { refreshingTools.value = false; }
}
async function removeServerNow() {
  confirmRemoveServer.value = false;
  const name = mcpForm.server;
  try {
    const r = await window.pebble.removeMcpServer(name);
    mcpServers.value = r.servers; mcpLast.value = r.last;
    Object.assign(mcpForm, { server: '', tool: '' });
    if (r.last) await chooseServer(r.last, { refreshIfEmpty: false });
    else startAddServer();
    app.toast(`Removed "${name}" from Pebble's MCP servers.`, 'info', 2500);
  } catch (e) { app.toast(errText(e), 'error', 5000); }
}
function setArg(k: string, v: string) { mcpForm.args = { ...mcpForm.args, [k]: v }; }
const savedLabel = computed(() => {
  const st = providerStatus.value;
  if (!st?.configured) return '';
  if (st.provider === 'mcp') return `MCP · ${st.mcpServer} · ${st.mcpTool}`;
  return PROVIDERS[st.provider as AiApiProviderKind]?.label ?? st.provider ?? '';
});
const savedIsMcp = computed(() => providerStatus.value?.provider === 'mcp');

async function clearProvider() {
  confirmClear.value = false;
  try {
    await window.pebble.clearAiProviderConfig();
    providerStatus.value = await window.pebble.getAiProviderStatus();
    form.apiKey = ''; testResult.value = null;
    app.toast('Image API settings removed.', 'info', 2000);
  } catch (e) { app.toast(errText(e), 'error', 5000); }
}

// ── Results (the ai-generated / ai-edited folders are the record) ───────────
const results = ref<EnhanceResultFile[]>([]);
const folder = computed(() => project.meta?.sourceFolder ?? '');
/** Photo relativePath → its versions (sidecar source, else the file-name stem). */
const versionsBy = computed(() => {
  const byStem = new Map(photos.value.map((r) => [stemOf(r.relativePath), r.relativePath]));
  const m = new Map<string, EnhanceResultFile[]>();
  for (const f of results.value) {
    const src = f.source && photos.value.some((r) => r.relativePath === f.source) ? f.source : byStem.get(f.stem);
    if (!src) continue;
    const list = m.get(src) ?? [];
    list.push(f); m.set(src, list);
  }
  return m;
});
const versionCount = computed(() => results.value.length);
let resultsTimer: ReturnType<typeof setTimeout> | null = null;
async function loadResults() {
  if (!folder.value) return;
  try { results.value = await window.pebble.enhanceResults(folder.value); } catch { results.value = []; }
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
  return (itemsByName.value.get(rel)?.prompt ?? '').trim() || (enh.value?.scenePrompt ?? '').trim();
}
const queuedReady = computed(() => (enh.value?.items ?? []).filter((i) => promptFor(i.filename)));
const generateBlocker = computed(() => {
  if (!providerStatus.value?.configured) return 'Save an Image API or MCP tool first (below).';
  if (!queuedReady.value.length) return queuedCount.value ? 'Write a prompt (or give the selected photos their own).' : 'Select the photos to generate.';
  if (jobActive.value) return 'A run is in progress.';
  return '';
});
async function startJob(rels: string[], v: number) {
  if (starting.value || !folder.value) return;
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
    await enterStudio();
    const photo = typeof route.query.photo === 'string' ? route.query.photo : '';
    if (!photo) return;
    await loadResults();
    // Album → Enhance on a photo with NO AI version yet: the compare window would be empty —
    // select just that photo for Generate instead and put the cursor in the prompt.
    if (route.query.from === 'editor' && !(versionsBy.value.get(photo)?.length)) { focusPhotoForGenerate(photo); return; }
    // Otherwise (it has versions, or back from the Image Editor): its compare window.
    openCompare(photo, typeof route.query.show === 'string' ? route.query.show : null);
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
        <!-- Left: photo grid (checkbox = selected for Generate · click = compare) -->
        <section class="flex-1 flex flex-col min-w-0">
          <div class="h-10 shrink-0 flex items-center gap-2 px-3 bg-pebble-surface border-b border-pebble-border">
            <span class="pa-section mr-1">Photos</span>
            <div class="w-48"><AppSegmented v-model="show" :options="[{ value: 'all', label: `All ${photos.length}` }, { value: 'queued', label: `Selected ${queuedCount}` }]" /></div>
            <button type="button" class="pa-btn !h-7" @click="selectAll">Select all</button>
            <button type="button" class="pa-btn !h-7" :disabled="!queuedCount" @click="selectNone">None</button>
            <span class="flex-1 min-w-0 text-right pa-hint truncate">Tick = generate · click a photo to compare its versions · {{ versionCount }} file{{ versionCount === 1 ? '' : 's' }} in ai-generated / ai-edited</span>
            <AppIconButton icon="folder" size="sm" label="Show the ai-generated folder" :disabled="!versionCount" @click="revealResults" />
            <AppIconButton icon="rotate-cw" size="sm" label="Rescan the result folders" @click="loadResults" />
          </div>

          <div class="flex-1 overflow-auto p-3">
            <AppEmptyState v-if="!shown.length" :icon="show === 'queued' ? 'check-circle' : 'images'"
                           :title="show === 'queued' ? 'Nothing selected' : 'No photos in this project'"
                           :text="show === 'queued' ? 'Switch to All and tick the photos to generate.' : 'Add photos to the folder, then reopen it here.'" />
            <div v-else class="grid gap-3" style="grid-template-columns: repeat(auto-fill, minmax(160px, 1fr))">
              <div v-for="rec in shown" :key="rec.relativePath" :ref="(el) => tileRef(el, rec.relativePath)"
                   class="group relative rounded-lg bg-pebble-surface border overflow-hidden transition-colors"
                   :class="[itemsByName.has(rec.relativePath) ? 'border-pebble-accent ring-1 ring-pebble-accent' : 'border-pebble-border hover:border-pebble-border-strong',
                            compareRel === rec.relativePath ? 'outline outline-2 outline-offset-2 outline-pebble-accent-soft' : '']">
                <button type="button" class="relative block w-full aspect-square bg-pebble-hover cursor-zoom-in"
                        :title="`${rec.relativePath} — click to compare with its AI versions`" @click="openCompare(rec.relativePath)">
                  <img v-if="thumbs[rec.relativePath]" :src="thumbs[rec.relativePath]" class="w-full h-full object-cover" alt="" draggable="false" />
                  <AppIcon v-else name="image" :size="24" :stroke="1.5" class="absolute inset-0 m-auto text-pebble-text-off" />
                  <span v-if="tileStatus(rec.relativePath)" class="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded text-2xs font-medium flex items-center gap-1 backdrop-blur-sm"
                        :class="tileStatus(rec.relativePath)!.cls">
                    <AppIcon v-if="tileStatus(rec.relativePath)!.spin" name="rotate-cw" :size="11" class="animate-spin" />{{ tileStatus(rec.relativePath)!.label }}
                  </span>
                  <span v-if="itemsByName.get(rec.relativePath)?.prompt" class="absolute top-1.5 right-1.5 h-5 px-1 rounded bg-black/60 text-white grid place-items-center"
                        :title="`Own prompt: ${itemsByName.get(rec.relativePath)!.prompt}`"><AppIcon name="pencil" :size="11" /></span>
                </button>
                <span v-if="showMergeNumbers && mergeNo.get(rec.relativePath)" class="absolute top-1.5 left-9 h-6 min-w-6 px-1.5 rounded bg-pebble-accent text-white text-xs font-semibold grid place-items-center pointer-events-none"
                      :title="`Photo ${mergeNo.get(rec.relativePath)} for Merge (the order you ticked them)`">{{ mergeNo.get(rec.relativePath) }}</span>
                <button type="button" class="absolute top-1.5 left-1.5 h-6 w-6 rounded grid place-items-center bg-black/55 hover:bg-black/75"
                        :title="itemsByName.has(rec.relativePath) ? 'Selected for Generate — click to unselect' : 'Select for Generate'" @click.stop="toggle(rec)">
                  <input type="checkbox" :checked="itemsByName.has(rec.relativePath)" tabindex="-1" class="pointer-events-none" aria-hidden="true" />
                </button>
                <div class="px-2 py-1.5 flex items-center gap-1 min-h-[34px]">
                  <span class="flex-1 min-w-0 text-2xs truncate text-pebble-text-dim" :title="rec.relativePath">{{ rec.filename }}</span>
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

        <!-- Right: Scene · Identity · Image API · steps -->
        <aside class="w-[400px] shrink-0 bg-pebble-surface border-l border-pebble-border overflow-y-auto">
          <div class="p-4 space-y-5">
            <!-- (1) Prompt -->
            <section class="space-y-2">
              <div class="pa-section">Prompt</div>
              <textarea ref="promptBox" class="pa-input w-full min-h-[84px] resize-y" :value="enh.scenePrompt"
                        placeholder="e.g. a studio portrait in a navy suit, soft window light — or: repaint as a watercolour"
                        @input="setSetting('scenePrompt', ($event.target as HTMLTextAreaElement).value)" />
              <p class="pa-hint">For every selected photo without its own prompt. Click a photo to give it its own.</p>
              <div class="flex items-center gap-3 text-xs">
                <label class="flex items-center gap-1.5" title="How many AI versions to make of each photo">
                  <span class="text-pebble-text-dim">Versions</span>
                  <select class="pa-input !h-7 !py-0 w-14 text-xs" :value="variations" @change="setSetting('variations', Number(($event.target as HTMLSelectElement).value))">
                    <option v-for="n in 4" :key="n" :value="n">{{ n }}</option>
                  </select>
                </label>
                <label class="flex items-center gap-1.5 cursor-pointer" title="Append the identity paragraph to every prompt (for photos of people)">
                  <input type="checkbox" :checked="useIdentity" @change="setSetting('useIdentity', ($event.target as HTMLInputElement).checked)" />Keep identity
                </label>
                <button type="button" class="ml-auto flex items-center gap-0.5 text-2xs text-pebble-text-dim hover:text-pebble-text" @click="showIdentity = !showIdentity">
                  <AppIcon :name="showIdentity ? 'chevron-down' : 'chevron-right'" :size="12" />Identity text
                </button>
              </div>
              <div v-if="showIdentity" class="space-y-1">
                <textarea class="pa-input w-full min-h-[110px] resize-y text-xs leading-relaxed" :value="enh.identityText" :disabled="!useIdentity"
                          @input="setSetting('identityText', ($event.target as HTMLTextAreaElement).value)" />
                <button type="button" class="text-2xs text-pebble-accent-soft hover:underline disabled:opacity-40 disabled:no-underline"
                        :disabled="identityIsDefault" @click="setSetting('identityText', DEFAULT_IDENTITY_TEXT)">Reset to default</button>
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
                <p class="pa-hint">Keeps running if you leave this screen. {{ myJob.provider }}</p>
              </template>
              <template v-else>
                <AppButton class="w-full" icon="sparkles" :disabled="!!generateBlocker || starting" :title="generateBlocker" @click="generateAll">
                  {{ starting ? 'Starting…' : `Generate ${queuedReady.length} photo${queuedReady.length === 1 ? '' : 's'}${variations > 1 ? ` × ${variations}` : ''}` }}
                </AppButton>
                <p class="pa-hint">{{ generateBlocker || `Saved to ai-generated/ as name__ai01.png… via ${savedLabel}` }}</p>
                <!-- Merge: the selected photos together, one request, one new picture -->
                <div class="border-t border-pebble-border pt-2 space-y-1.5">
                  <AppButton class="w-full" variant="secondary" icon="layers" :disabled="!!mergeBlocker || starting" :title="mergeBlocker || 'Send the selected photos TOGETHER with the prompt — one new picture'" @click="startMerge">
                    {{ starting ? 'Starting…' : `Merge ${mergeOrder.length >= 2 && mergeOrder.length <= MERGE_MAX ? mergeOrder.length + ' photos' : 'photos'} into one${variations > 1 ? ` × ${variations}` : ''}` }}
                  </AppButton>
                  <p class="pa-hint">{{ mergeBlocker || 'Photos are numbered in the order you ticked them — say e.g. “the girl from photo 1 standing in the middle of photo 2”.' }} Saved to ai-generated/ as merged-&lt;photo names&gt;__ai01 — here it is a version of photo 1 (compare, Blend Studio with every photo's faces); in the album it is a photo of its own, in Unused.</p>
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

            <!-- (3) Image API: an API key provider, or an MCP server's image tool -->
            <section class="space-y-2">
              <div class="flex items-center gap-2">
                <button type="button" class="flex items-center gap-1 min-w-0 pa-section hover:text-pebble-text" :aria-expanded="apiOpen" @click="apiOpen = !apiOpen">
                  <AppIcon name="chevron-right" :size="13" :stroke="2.25" :class="['transition-transform text-pebble-text-dim', apiOpen ? 'rotate-90' : '']" />Image API
                </button>
                <span v-if="!apiOpen" class="min-w-0 truncate text-2xs text-pebble-text-dim" :title="savedLabel">{{ savedLabel || 'not set up' }}</span>
                <div v-if="apiOpen" class="ml-auto w-44"><AppSegmented v-model="providerTab" :options="providerTabs" /></div>
              </div>
              <div v-if="apiOpen" class="space-y-2">
              <template v-if="providerTab === 'api'">
              <label class="block space-y-1">
                <span class="pa-label">Provider</span>
                <select v-model="form.provider" class="pa-input w-full">
                  <option v-for="o in providerOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                </select>
              </label>
              <label class="block space-y-1">
                <span class="pa-label">Model</span>
                <input v-model="form.model" class="pa-input w-full" :placeholder="def.model || 'model id'" spellcheck="false" />
              </label>
              <label v-if="form.provider === 'openai_compatible'" class="block space-y-1">
                <span class="pa-label">Base URL</span>
                <input v-model="form.baseUrl" class="pa-input w-full font-mono text-xs" placeholder="https://your-host/v1" spellcheck="false" />
              </label>
              <label v-if="form.provider !== 'mock'" class="block space-y-1">
                <span class="pa-label">API key</span>
                <span class="flex items-center gap-1">
                  <input v-model="form.apiKey" :type="showKey ? 'text' : 'password'" class="pa-input flex-1 min-w-0 font-mono text-xs" autocomplete="off" spellcheck="false" placeholder="Paste your key" />
                  <AppIconButton :icon="showKey ? 'eye-off' : 'eye'" :label="showKey ? 'Hide key' : 'Show key'" size="sm" @click="showKey = !showKey" />
                </span>
              </label>
              <p v-else class="pa-hint">The mock provider runs offline and needs no key — for testing the loop.</p>

              <button type="button" class="flex items-center gap-1 text-2xs text-pebble-text-dim hover:text-pebble-text" @click="showAdvanced = !showAdvanced">
                <AppIcon :name="showAdvanced ? 'chevron-down' : 'chevron-right'" :size="13" />Advanced
              </button>
              <div v-if="showAdvanced" class="space-y-2 pl-4">
                <label v-if="form.provider !== 'openai_compatible'" class="block space-y-1">
                  <span class="pa-label">Base URL</span>
                  <input v-model="form.baseUrl" class="pa-input w-full font-mono text-xs" :placeholder="def.baseUrl || '(not used)'" spellcheck="false" />
                </label>
                <div class="flex gap-2">
                  <label class="flex-1 space-y-1"><span class="pa-label">Size</span><input v-model="form.size" class="pa-input w-full" :placeholder="def.size || 'auto'" spellcheck="false" /></label>
                  <label class="flex-1 space-y-1"><span class="pa-label">Quality</span><input v-model="form.quality" class="pa-input w-full" :placeholder="def.quality || 'default'" spellcheck="false" /></label>
                </div>
              </div>
              </template>

              <!-- MCP tab -->
              <template v-else>
                <label class="block space-y-1">
                  <span class="pa-label">Server</span>
                  <span class="flex items-center gap-1">
                    <select class="pa-input flex-1 min-w-0" :value="mcpForm.server" @change="onServerSelect">
                      <option v-if="!mcpServers.length" value="" disabled>No servers yet — add one</option>
                      <option v-else-if="!mcpForm.server" value="" disabled>Choose a server…</option>
                      <option v-for="sv in mcpServers" :key="sv.name" :value="sv.name">{{ sv.name }}</option>
                      <option value="__add__">+ Add MCP server…</option>
                    </select>
                    <AppIconButton icon="rotate-cw" size="sm" label="Reconnect and list tools again" :disabled="!mcpForm.server || refreshingTools" @click="refreshTools" />
                    <AppIconButton icon="trash" size="sm" label="Remove this server from Pebble" :disabled="!mcpForm.server" @click="confirmRemoveServer = true" />
                  </span>
                </label>

                <!-- Add server: paste JSON (Claude / Cursor style) or a command line -->
                <div v-if="addingServer" class="space-y-1.5 rounded-md border border-pebble-border bg-pebble-surface-2 p-2">
                  <div class="flex items-center">
                    <span class="pa-label">Add MCP server</span>
                    <button v-if="mcpServers.length" type="button" class="ml-auto text-2xs text-pebble-text-dim hover:text-pebble-text" @click="addingServer = false">Cancel</button>
                  </div>
                  <textarea v-model="addText" class="pa-input w-full min-h-[76px] resize-y font-mono text-2xs leading-snug" spellcheck="false"
                            placeholder='{"my-server": {"command": "node", "args": ["/path/server.js"], "env": {}}}  — or a command line: bash ~/x.sh --stdio' />
                  <p v-if="suggestion && addText !== suggestion.text && !mcpServers.some((x) => x.name === suggestion!.name)" class="pa-hint">
                    Found <b class="text-pebble-text">{{ suggestion.name }}</b> in {{ suggestion.source }}.
                    <button type="button" class="text-pebble-accent-soft hover:underline" @click="addText = suggestion!.text">Use it</button>
                  </p>
                  <div class="flex items-center gap-1.5">
                    <input v-model="addName" class="pa-input flex-1 min-w-0 !py-1 text-xs" placeholder="Name (optional)" spellcheck="false" />
                    <AppButton size="sm" icon="plus" :disabled="addBusy || !addText.trim()" @click="addServer">{{ addBusy ? 'Connecting…' : 'Add' }}</AppButton>
                  </div>
                  <p class="pa-hint">Pebble starts it, lists its tools and keeps both in its own server list.</p>
                </div>

                <label v-if="mcpForm.server" class="block space-y-1">
                  <span class="pa-label flex items-center">Tool
                    <span v-if="currentServer?.toolsAt" class="ml-auto font-normal normal-case text-pebble-text-off" :title="`Tool list from ${new Date(currentServer.toolsAt).toLocaleString()}`">{{ currentServer.tools.length }} tools</span>
                  </span>
                  <select v-model="mcpForm.tool" class="pa-input w-full" :disabled="refreshingTools" @change="onToolChosen">
                    <option value="" disabled>{{ refreshingTools ? 'Listing tools…' : currentServer?.tools.length ? 'Choose the image tool…' : 'No tools listed — reconnect' }}</option>
                    <option v-for="t in currentServer?.tools ?? []" :key="t.name" :value="t.name">{{ t.name }}</option>
                  </select>
                  <span v-if="currentTool?.description" class="pa-hint line-clamp-2" :title="currentTool.description">{{ currentTool.description }}</span>
                </label>
                <p v-if="presetNote" class="flex items-start gap-1.5 text-2xs text-pebble-accent-soft">
                  <AppIcon name="sparkles" :size="12" class="mt-px shrink-0" /><span>{{ presetNote }}</span>
                </p>

                <template v-if="currentTool">
                  <button type="button" class="flex items-center gap-1 text-2xs text-pebble-text-dim hover:text-pebble-text" @click="showMcpAdvanced = !showMcpAdvanced">
                    <AppIcon :name="showMcpAdvanced ? 'chevron-down' : 'chevron-right'" :size="13" />Advanced
                    <span v-if="!showMcpAdvanced" class="text-pebble-text-off">· image → {{ mcpForm.imageArg || '?' }}, prompt → {{ mcpForm.promptArg || '?' }}</span>
                  </button>
                  <div v-if="showMcpAdvanced" class="space-y-2 pl-4">
                    <div class="flex gap-2">
                      <label class="flex-1 min-w-0 space-y-1">
                        <span class="pa-label">Image argument</span>
                        <select v-model="mcpForm.imageArg" class="pa-input w-full !py-1 text-xs">
                          <option value="" disabled>Choose…</option>
                          <option v-for="o in propOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                        </select>
                      </label>
                      <label class="flex-1 min-w-0 space-y-1">
                        <span class="pa-label">Prompt argument</span>
                        <select v-model="mcpForm.promptArg" class="pa-input w-full !py-1 text-xs">
                          <option value="" disabled>Choose…</option>
                          <option v-for="o in propOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                        </select>
                      </label>
                    </div>
                    <label class="block space-y-1">
                      <span class="pa-label">Follow-up argument <span class="font-normal normal-case text-pebble-text-off">(re-asked while the tool says “pending”)</span></span>
                      <select v-model="mcpForm.followUpArg" class="pa-input w-full !py-1 text-xs">
                        <option value="">None — no polling</option>
                        <option v-for="o in propOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                      </select>
                    </label>
                    <div v-if="otherProps.length" class="space-y-1">
                      <span class="pa-label">Other arguments <span class="font-normal normal-case text-pebble-text-off">(blank = not sent)</span></span>
                      <div v-for="[k, p] in otherProps" :key="k" class="flex items-center gap-2" :title="p.description">
                        <span class="w-28 shrink-0 truncate font-mono text-2xs text-pebble-text-dim">{{ k }}</span>
                        <select v-if="p.enum?.length || propType(p) === 'boolean'" class="pa-input flex-1 min-w-0 !py-0.5 text-xs" :value="mcpForm.args[k] ?? ''" @change="setArg(k, ($event.target as HTMLSelectElement).value)">
                          <option value="">—</option>
                          <option v-for="v in (p.enum?.length ? p.enum.map(String) : ['true', 'false'])" :key="v" :value="v">{{ v }}</option>
                        </select>
                        <input v-else class="pa-input flex-1 min-w-0 !py-0.5 text-xs" :value="mcpForm.args[k] ?? ''" :placeholder="p.default !== undefined ? String(p.default) : propType(p)"
                               :inputmode="propType(p) === 'number' || propType(p) === 'integer' ? 'decimal' : undefined" spellcheck="false"
                               @input="setArg(k, ($event.target as HTMLInputElement).value)" />
                      </div>
                    </div>
                    <div class="flex gap-2">
                      <label class="flex-1 space-y-1"><span class="pa-label">Max image KB</span><input v-model.number="mcpForm.maxImageKB" type="number" min="50" max="5000" step="50" class="pa-input w-full !py-1 text-xs tabular-nums" /></label>
                      <label class="flex-1 space-y-1"><span class="pa-label">Timeout s</span><input v-model.number="mcpForm.timeoutSec" type="number" min="30" max="900" step="10" class="pa-input w-full !py-1 text-xs tabular-nums" /></label>
                      <label class="flex-1 space-y-1"><span class="pa-label">Image as</span>
                        <select v-model="mcpForm.imageEncoding" class="pa-input w-full !py-1 text-xs"><option value="dataUrl">data: URL</option><option value="base64">base64</option></select>
                      </label>
                    </div>
                  </div>
                </template>
              </template>

              <div class="flex items-center gap-1.5 pt-1">
                <AppButton size="sm" icon="save" :disabled="savingProvider" @click="saveProvider">{{ savingProvider ? 'Saving…' : 'Save' }}</AppButton>
                <AppButton size="sm" variant="secondary" :disabled="testingProvider || samplingProvider" @click="testProviderNow">{{ testingProvider ? 'Testing…' : 'Test connection' }}</AppButton>
                <AppButton v-if="providerTab === 'mcp'" size="sm" variant="secondary" icon="sparkles" :disabled="testingProvider || samplingProvider || !currentTool"
                           title="One real edit of a tiny built-in test picture (no photo of yours)" @click="sampleProviderNow">{{ samplingProvider ? 'Editing…' : 'Sample' }}</AppButton>
                <AppButton size="sm" variant="ghost" icon="trash" :disabled="!providerStatus?.configured" @click="confirmClear = true">Clear</AppButton>
              </div>
              <p v-if="samplingProvider" class="pa-hint">Sending a tiny test picture{{ providerTab === 'mcp' ? ` to ${mcpForm.tool}` : '' }} — this can take a minute…</p>
              <div v-if="testResult" class="flex items-start gap-1.5 text-xs" :class="testResult.ok ? 'text-pebble-success' : 'text-pebble-danger'">
                <AppIcon :name="testResult.ok ? 'check-circle' : 'alert'" :size="14" class="mt-px shrink-0" />
                <span class="flex-1 min-w-0 break-words">{{ testResult.message }}<span v-if="testResult.latencyMs != null" class="text-pebble-text-dim"> · {{ testResult.latencyMs >= 10000 ? `${Math.round(testResult.latencyMs / 1000)} s` : `${testResult.latencyMs} ms` }}</span></span>
                <img v-if="samplePreview" :src="samplePreview" class="h-14 w-auto rounded border border-pebble-border shrink-0" alt="Sample result" />
              </div>
              <p class="pa-hint">
                <template v-if="providerStatus?.configured">
                  Saved: <b class="text-pebble-text">{{ savedLabel }}</b><template v-if="!savedIsMcp"> · {{ providerStatus.model }}</template><template v-if="providerStatus.keyHint"> · key {{ providerStatus.keyHint }}</template>
                  · {{ providerStatus.supportsMask ? 'face mask supported' : 'no mask — identity text only' }}
                </template>
                <template v-else>No image API saved yet.</template>
                <br /><span class="font-mono break-all">{{ providerStatus?.file }}</span>
              </p>
              <p class="flex items-start gap-1.5 text-xs text-pebble-warning">
                <AppIcon name="info" :size="14" class="mt-px shrink-0" />
                <span v-if="savedIsMcp">Photos go to <b>{{ providerStatus?.mcpTool }}</b> on {{ providerStatus?.mcpServer }} when the agent runs enhance_generate or you press Try on a photo.<template v-if="/gemini/i.test(providerStatus?.mcpTool ?? '')"> Each edit adds a chat to your Gemini history.</template></span>
                <span v-else>Queued photos are uploaded to this provider when the agent runs enhance_generate or you press Try on a photo. Nothing is sent until then.</span>
              </p>
              </div>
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
                    :prompt="itemsByName.get(comparePhoto.relativePath)?.prompt ?? ''" :shared-prompt="enh?.scenePrompt ?? ''"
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

    <AppModal :open="confirmClear" title="Remove the image API settings?" width="420px" @update:open="(v) => { if (!v) confirmClear = false; }">
      <p class="text-sm">This deletes <span class="font-mono text-xs break-all">{{ providerStatus?.file }}</span>, including the API key. The agent can't generate images until you save new settings.</p>
      <template #footer>
        <AppButton variant="ghost" @click="confirmClear = false">Cancel</AppButton>
        <AppButton variant="danger" icon="trash" @click="clearProvider">Remove</AppButton>
      </template>
    </AppModal>
    <AppModal :open="confirmRemoveServer" title="Remove this MCP server from Pebble?" width="420px" @update:open="(v) => { if (!v) confirmRemoveServer = false; }">
      <p class="text-sm">“{{ mcpForm.server }}” and its saved tool list are removed from Pebble's list. The server itself and your other apps' configs are not touched.</p>
      <template #footer>
        <AppButton variant="ghost" @click="confirmRemoveServer = false">Cancel</AppButton>
        <AppButton variant="danger" icon="trash" @click="removeServerNow">Remove</AppButton>
      </template>
    </AppModal>
  </div>
</template>
