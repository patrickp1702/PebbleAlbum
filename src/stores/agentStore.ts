/**
 * agentStore.ts — the in-app Album agent (AI chat that edits the open album).
 * -----------------------------------------------------------------------------
 * Contract: src/types/agent.types.ts. Main runs the model ↔ tool loop and writes
 * the .pebble file; this store shows the chat and keeps the open album in step:
 *
 *   send()            save the album if needed → suspend its autosave → lock the
 *                     editor → agentSend(). (Lock = `locked`, read by the editor.)
 *   project_changed   reload the album from disk (debounced), not dirty.
 *   finished          reload once more, THEN resume autosave and unlock.
 *   undoLastRun()     main puts back the copy taken before the last run → reload.
 *
 * The event subscription lives here (not in a component), so a run keeps the
 * album in sync even while the user is on another screen; `attach()` re-reads
 * the history when the editor opens an album and re-locks it if a run is going.
 */
import { defineStore } from 'pinia';
import { ref, computed, reactive } from 'vue';
import type {
  AgentApi, AgentEntry, AgentEvent, AgentHistory, AgentRunState, AgentSettingsView,
} from '@shared/agent.types';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useUiPref } from '@/composables/useUiPref';

/** The Album agent API from the preload (null in a build without it). */
function resolveApi(): AgentApi | null {
  const p = window.pebble as Partial<AgentApi> | undefined;
  return p && typeof p.agentSend === 'function' ? (p as AgentApi) : null;
}

const API_LABEL: Record<string, string> = { gemini: 'Gemini', openai: 'OpenAI', openai_compatible: 'Model' };

export const useAgentStore = defineStore('agent', () => {
  const project = useProjectStore();
  const editor = useEditorStore();
  const history = useHistoryStore();

  let api: AgentApi | null = null;
  const available = ref<boolean | null>(null); // null = not checked yet
  const panelOpen = useUiPref<boolean>('agentPanelOpen', false);

  /** Album whose chat is shown. */
  const path = ref<string | null>(null);
  const entries = ref<AgentEntry[]>([]);
  const chatUrl = ref('');
  const runState = ref<AgentRunState>('idle');
  const round = ref(0);
  const detail = ref('');
  const runId = ref('');
  const settings = ref<AgentSettingsView | null>(null);
  /** Albums with a run going in main (as far as this window knows). */
  const runningPaths = reactive(new Set<string>());
  /**
   * Runs THIS window started or saw events of, until their 'finished' event. A history
   * read that raced the start (running: false) must not unlock / resume autosave.
   */
  const liveRuns = new Set<string>();
  /** A send is between "lock" and "agentSend resolved" (the album may have no path yet). */
  const sending = ref(false);
  const undoAvailable = ref(false);
  const lastRunAt = ref('');
  const undoing = ref(false);
  /** Another album's run holds the chat model (agentBusy) — this album can't start one. */
  const busyElsewhere = ref<string | null>(null);
  /** Main can't chat about this album (e.g. it isn't saved in the Pebble folder) — shown once, Send off. */
  const unavailableReason = ref('');
  let localSeq = 0;

  const running = computed(() => !!path.value && runningPaths.has(path.value));
  /** The OPEN album is being edited by the agent (or a send is starting) → the editor is locked. */
  const locked = computed(() => sending.value || undoing.value || (!!project.savePath && runningPaths.has(project.savePath)));
  /** Name of the album another run is busy on ('' = none). */
  const busyAlbum = computed(() => (busyElsewhere.value ? albumName(busyElsewhere.value) : ''));

  // ── Labels ────────────────────────────────────────────────────────────────
  const modelName = computed(() => {
    const s = settings.value;
    if (!s?.configured) return 'The model';
    if (s.transport === 'mcp') return (s.mcp?.chatTool ?? '').split('__')[0] || 'The model';
    return API_LABEL[s.api?.provider ?? ''] ?? 'The model';
  });
  const transportLabel = computed(() => {
    const s = settings.value;
    if (!s?.configured) return 'Not set up';
    if (s.transport === 'mcp') {
      const server = s.mcp?.server ?? '';
      return `${modelName.value} · ${/tabbridge/i.test(server) ? 'TabBridge' : server || 'MCP'}`;
    }
    return `${modelName.value} · ${s.api?.model || 'API'}`;
  });
  const statusText = computed(() => {
    if (!running.value) return '';
    const r = round.value ? ` · round ${round.value}` : '';
    if (runState.value === 'running_tool') return `Running ${detail.value || 'a tool'}…${r}`;
    if (runState.value === 'stopping') return 'Stopping…';
    // detail while thinking: "waiting for the reply (40 s)", "last reply not readable — asking again (1/2)".
    return `${modelName.value} is thinking…${r}${detail.value ? ` · ${detail.value}` : ''}`;
  });

  // ── Setup ─────────────────────────────────────────────────────────────────
  let subscribed = false;
  async function init(): Promise<boolean> {
    if (available.value !== null) return available.value;
    api = resolveApi();
    available.value = !!api;
    if (api && !subscribed) { subscribed = true; api.onAgentEvent(onEvent); }
    if (api) void loadSettings();
    return available.value;
  }
  async function loadSettings() {
    if (!api) return;
    try { settings.value = await api.agentSettingsGet(); } catch { settings.value = null; }
  }

  function applyHistory(h: AgentHistory) {
    entries.value = h.entries ?? [];
    chatUrl.value = h.chatUrl ?? '';
    undoAvailable.value = !!h.undoAvailable;
    lastRunAt.value = h.lastRunAt ?? '';
    if (h.running) runningPaths.add(h.projectPath);
    else if (!liveRuns.has(h.projectPath)) runningPaths.delete(h.projectPath); // (a stale read never unlocks a live run)
    if (h.runId) runId.value = h.runId;
  }

  /** Is another album's run using the chat model? (Re-checked on every 'finished'.) */
  async function refreshBusy() {
    if (!api || typeof api.agentBusy !== 'function') { busyElsewhere.value = null; return; }
    try {
      const b = await api.agentBusy();
      busyElsewhere.value = b.running && b.projectPath && b.projectPath !== path.value ? b.projectPath : null;
    } catch { busyElsewhere.value = null; }
  }

  /**
   * Is the agent editing the album at `p` right now? For screens that would WRITE the
   * file (AI Enhance, delete): this window's view, else main's (busy check + history).
   */
  async function isAlbumRunning(p: string | null | undefined): Promise<boolean> {
    if (!p) return false;
    if (runningPaths.has(p) || liveRuns.has(p)) return true;
    if (!(await init()) || !api) return false;
    try {
      if (typeof api.agentBusy === 'function') {
        const b = await api.agentBusy();
        if (b.running && b.projectPath === p) return true;
      }
      return !!(await api.agentHistory(p)).running;
    } catch { return false; }
  }

  /** Show the chat of the open album (editor mount / first save). Re-locks a running album. */
  async function attach(p: string | null) {
    if (!(await init()) || !api) return;
    if (!p) { path.value = null; entries.value = []; chatUrl.value = ''; unavailableReason.value = ''; return; }
    const switching = path.value !== p;
    path.value = p;
    if (switching) { entries.value = []; chatUrl.value = ''; runState.value = 'idle'; round.value = 0; detail.value = ''; undoAvailable.value = false; }
    try {
      const h = await api.agentHistory(p);
      if (path.value !== p) return;
      unavailableReason.value = '';
      applyHistory(h);
      if (h.running) { project.suspendAutosave(p); onLock(); if (runState.value === 'idle') runState.value = 'thinking'; }
      else if (!liveRuns.has(p) && !sending.value) project.resumeAutosave(p);
    } catch (e) {
      // e.g. "The AI agent works on albums saved in <folder>. Save the album there first."
      if (path.value === p) unavailableReason.value = errText(e);
    }
    void refreshBusy();
  }

  // ── Events ────────────────────────────────────────────────────────────────
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  let reloadChain: Promise<void> = Promise.resolve();
  let urlRound = -1;

  function onEvent(e: AgentEvent) {
    if (e.type === 'project_changed') {
      if (e.projectPath === project.savePath) scheduleReload();
    } else if (e.type === 'finished') {
      void onFinished(e.projectPath);
    } else if (e.type === 'state' || e.type === 'entry') {
      if (e.type === 'entry' || e.state !== 'idle') { runningPaths.add(e.projectPath); liveRuns.add(e.projectPath); }
      if (e.projectPath !== path.value) busyElsewhere.value = e.projectPath;
    }
    if (e.projectPath !== path.value) return;
    if (e.type === 'entry') addEntry(e.entry);
    else if (e.type === 'state') {
      runState.value = e.state; round.value = e.round; detail.value = e.detail ?? '';
      if (e.runId) runId.value = e.runId;
      // The browser chat link appears once main knows the chat (first reply).
      if (!chatUrl.value && api && e.round !== urlRound) {
        urlRound = e.round;
        const p = e.projectPath;
        void api.agentHistory(p).then((h) => { if (path.value === p && h.chatUrl) chatUrl.value = h.chatUrl; }).catch(() => {});
      }
    }
  }

  function addEntry(en: AgentEntry) {
    const list = entries.value;
    const i = list.findIndex((x) => x.id === en.id);
    if (i >= 0) { list.splice(i, 1, en); return; }
    // The user's own message was shown at once (local id) — swap in main's copy.
    if (en.kind === 'user') {
      const j = list.findIndex((x) => x.id.startsWith('local-') && x.kind === 'user' && x.text === en.text);
      if (j >= 0) { list.splice(j, 1, en); return; }
    }
    list.push(en);
  }

  function pushLocal(kind: AgentEntry['kind'], text: string) {
    entries.value.push({ id: `local-${++localSeq}`, kind, text, at: new Date().toISOString() });
  }

  function scheduleReload(delay = 300) {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { reloadTimer = null; void queueReload(); }, delay);
  }
  /** Reloads run one after another (a 'finished' reload always lands last). */
  function queueReload(): Promise<void> {
    reloadChain = reloadChain.then(reloadAlbum, reloadAlbum);
    return reloadChain;
  }
  async function reloadAlbum() {
    if (!project.savePath || !project.project) return;
    try {
      if (!(await project.reloadFromDisk())) return;
    } catch (e) { pushLocal('error', `Could not reload the album: ${errText(e)}`); return; }
    history.clear(); // undo steps point at the replaced objects
    editor.cropImageId = null;
    editor.selectObject(null);
    const last = Math.max(0, project.pages.length - 1);
    if (editor.activePageIndex > last) editor.setPage(last);
    editor.requestRender();
  }

  async function onFinished(p: string) {
    try {
      if (p === project.savePath) {
        if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
        await queueReload(); // the final state, before autosave may run again
        await project.refreshAiVersions(); // pictures the run made → the photo's version list
      }
    } finally {
      liveRuns.delete(p);
      project.resumeAutosave(p);
      runningPaths.delete(p);
      if (busyElsewhere.value === p) busyElsewhere.value = null;
      void refreshBusy();
      if (p === path.value) {
        runState.value = 'idle'; round.value = 0; detail.value = '';
        // The history file is the record (catches anything streamed while away).
        if (api) { try { const h = await api.agentHistory(p); if (path.value === p) applyHistory(h); } catch { /* keep the live list */ } }
      }
    }
  }

  /** Lock started: no selection / crop on the stale copy, no undo into it. */
  function onLock() {
    history.clear();
    editor.cropImageId = null;
    editor.selectObject(null);
    editor.requestRender();
  }

  // ── Actions ───────────────────────────────────────────────────────────────
  async function send(text: string): Promise<boolean> {
    const t = text.trim();
    if (!t || sending.value || undoing.value || running.value || !project.project) return false;
    if (unavailableReason.value && project.savePath && path.value === project.savePath) return false;
    // Lock FIRST (sending ⇒ locked, synchronously), so no edit can land before the save and the run.
    sending.value = true;
    onLock();
    let p: string | null = null;
    try {
      if (!(await init()) || !api) return false;
      if (busyElsewhere.value) { await refreshBusy(); if (busyElsewhere.value) return false; }
      // The agent works on the FILE: it must hold everything the user did so far.
      try {
        if (!project.savePath || project.dirty) await project.save();
      } catch (e) { pushLocal('error', `Could not save the album first: ${errText(e)}`); return false; }
      p = project.savePath;
      if (!p) { pushLocal('error', 'The album has no file yet.'); return false; }
      if (path.value !== p) await attach(p); // (a never-saved album gets its chat now)
      if (unavailableReason.value) return false; // main can't chat about this album (shown in the panel)
      liveRuns.add(p);
      project.suspendAutosave(p);
      runningPaths.add(p);
      runState.value = 'thinking'; round.value = 0; detail.value = '';
      undoAvailable.value = false;
      pushLocal('user', t);
      try {
        const r = await api.agentSend(p, t, { activePage: editor.activePageIndex });
        runId.value = r.runId;
        return true;
      } catch (e) {
        liveRuns.delete(p);
        runningPaths.delete(p);
        project.resumeAutosave(p);
        runState.value = 'idle';
        pushLocal('error', errText(e));
        void refreshBusy();
        return false;
      }
    } finally { sending.value = false; }
  }

  /** Put back the album as it was before the last run (main restores its copy), then reload. */
  async function undoLastRun(): Promise<boolean> {
    const p = path.value;
    if (!api || !p || running.value || undoing.value || typeof api.agentUndoLastRun !== 'function') return false;
    undoing.value = true; // locked: no edit / autosave of the copy that is about to be replaced
    project.suspendAutosave(p);
    try {
      const r = await api.agentUndoLastRun(p);
      if (r.ok && p === project.savePath) { await queueReload(); await project.refreshAiVersions(); }
      if (path.value === p) applyHistory(r.history);
      if (!r.ok) pushLocal('error', r.message || 'Could not undo the last AI run.');
      return r.ok;
    } catch (e) { pushLocal('error', errText(e)); return false; }
    finally { project.resumeAutosave(p); undoing.value = false; }
  }

  async function stop() {
    if (!api || !path.value) return;
    runState.value = 'stopping';
    try { await api.agentStop(path.value); } catch (e) { pushLocal('error', errText(e)); }
  }
  async function newChat() {
    if (!api || !path.value || running.value) return;
    try { applyHistory(await api.agentNewChat(path.value)); } catch (e) { pushLocal('error', errText(e)); }
  }
  async function clearHistory() {
    if (!api || !path.value || running.value) return;
    try { applyHistory(await api.agentClearHistory(path.value)); } catch (e) { pushLocal('error', errText(e)); }
  }

  return {
    available, panelOpen, path, entries, chatUrl, runState, round, detail, runId, settings, sending,
    undoAvailable, lastRunAt, undoing, busyElsewhere, busyAlbum, unavailableReason,
    running, locked, modelName, transportLabel, statusText,
    init, attach, loadSettings, send, stop, newChat, clearHistory, undoLastRun, refreshBusy, isAlbumRunning,
    /** For the settings modal (null when the agent API is unavailable). */
    getApi: async () => { await init(); return api; },
  };
});

function albumName(p: string): string { return p.split(/[\\/]/).pop()?.replace(/\.pebble$/i, '') || p; }

function errText(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  // Electron wraps main-process errors: "Error invoking remote method 'x': Error: msg".
  return m.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}
