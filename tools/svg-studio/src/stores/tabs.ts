/**
 * tabs.ts — editor tabs, each with its own drawing AND its own AI chat.
 * -----------------------------------------------------------------------------
 * Only the ACTIVE tab is live (in the doc store + the `ai` chat state). The others
 * are parked as plain snapshots; switching parks the active one and loads the next.
 * A tab's chat array is the same object while live and parked, so a generation that
 * finishes after a tab switch still lands in the tab it was started from.
 *
 * Every tab is kept in the session (<userData>/svg-studio/session.json): saved a
 * moment after each change and synchronously when the window closes, restored on
 * start. A tab can also be saved as a project (.svgstudio) — see fileActions.ts.
 */
import { reactive, watch } from 'vue';
import type { ArtKind, StudioSession, TabSnapshot } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { useDocStore, type DocState } from './doc';
import { ai, type ChatEntry } from '@studio/ai/aiState';

export interface ChatState { entries: ChatEntry[]; chatId: string | null; lastKind: ArtKind; lastPrompt: string }
export interface Tab {
  id: string;
  /** Parked document state (null while the tab is the live one). */
  state: DocState | null;
  chat: ChatState;
  /** The project file this tab is saved as. */
  projectPath: string | null;
  /** Parked tabs: name + unsaved flag for the tab bar (the live tab reads the doc store). */
  fileName: string;
  dirty: boolean;
}

/** Steps of undo history kept per tab in the session file (in memory it is the store's 200). */
const SESSION_HISTORY = 40;

export const tabs = reactive({
  list: [] as Tab[],
  active: '' as string,
  ready: false,
});

let seq = 0;
const newTabId = (): string => `t${Date.now().toString(36)}${(++seq).toString(36)}`;
const emptyChat = (): ChatState => ({ entries: [], chatId: null, lastKind: 'sticker', lastPrompt: '' });
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function activeTab(): Tab | undefined { return tabs.list.find((t) => t.id === tabs.active); }

/** Display name: the project's or the file's name without extension. */
export function tabTitle(t: Tab): string {
  const doc = useDocStore();
  const live = t.id === tabs.active;
  const name = t.projectPath ? t.projectPath.split(/[\\/]/).pop()! : live ? doc.fileName : t.fileName;
  return name.replace(/\.(svg|svgstudio)$/i, '') || 'Untitled';
}
export function tabDirty(t: Tab): boolean { return t.id === tabs.active ? useDocStore().dirty : t.dirty; }

/** Park the live tab: its document + chat into its record. */
function park(): void {
  const t = activeTab();
  if (!t) return;
  const doc = useDocStore();
  t.state = doc.exportState();
  t.fileName = doc.fileName;
  t.dirty = doc.dirty;
  t.chat = { entries: ai.entries, chatId: ai.chatId, lastKind: ai.lastKind, lastPrompt: ai.lastPrompt };
}

/** Make `t` the live tab (the previous one must be parked). */
function load(t: Tab): void {
  const doc = useDocStore();
  tabs.active = t.id;
  if (t.state) doc.importState(t.state);
  else doc.newDocument();
  t.state = null;
  ai.entries = t.chat.entries;
  ai.chatId = t.chat.chatId;
  ai.lastKind = t.chat.lastKind;
  ai.lastPrompt = t.chat.lastPrompt;
  doc.tool = 'select';
  void hydratePreviews(t.chat.entries);
}

const GONE = 'The source image of this card is no longer available.';

/** Chat cards restored from a session/project carry no preview data: read them back by id. */
async function hydratePreviews(entries: ChatEntry[]): Promise<void> {
  for (const e of entries) {
    if (e.role !== 'result' || !e.source || e.source.dataUrl) continue;
    // eslint-disable-next-line no-await-in-loop
    const url = await studio?.sourcePreview(e.source.id).catch(() => null);
    if (url) { e.source.dataUrl = url; if (e.error === GONE) e.error = null; }
    else if (!e.error) e.error = GONE;
  }
}

export function activate(id: string): void {
  if (id === tabs.active) return;
  const t = tabs.list.find((x) => x.id === id);
  if (!t) return;
  park();
  load(t);
}

/** Open a new tab (blank, or with a given document / chat / project) and switch to it. */
export function newTab(init: { state?: DocState | null; chat?: ChatState; projectPath?: string | null } = {}): Tab {
  park();
  const t: Tab = {
    id: newTabId(),
    state: init.state ?? null,
    chat: init.chat ?? emptyChat(),
    projectPath: init.projectPath ?? null,
    fileName: init.state?.fileName ?? 'Untitled.svg',
    dirty: !!init.state?.dirty,
  };
  tabs.list.push(t);
  load(tabs.list[tabs.list.length - 1]);
  return tabs.list[tabs.list.length - 1];
}

/** The live tab is untouched (blank drawing, no history, no chat, not a project) — reuse it for Open. */
export function activeIsPristine(): boolean {
  const doc = useDocStore();
  const t = activeTab();
  return !!t && !t.projectPath && !doc.dirty && !doc.canUndo && !doc.canRedo && !doc.filePath && !ai.entries.length
    && !Array.from(doc.root.children).some((c) => c.localName !== 'defs');
}

/** Replace the live tab's content (used when it is pristine). */
export function replaceActive(init: { state: DocState; chat?: ChatState; projectPath?: string | null }): void {
  const t = activeTab();
  if (!t) { newTab(init); return; }
  t.state = init.state;
  t.chat = init.chat ?? emptyChat();
  t.projectPath = init.projectPath ?? null;
  load(t);
}

/** Recently closed tabs (this run), newest last — ⇧⌘T reopens them. */
const closed: TabSnapshot[] = [];

/** The tab holds something worth keeping: a drawing, or a chat. */
function hasWork(t: Tab): boolean {
  if (t.id === tabs.active) return ai.entries.length > 0 || Array.from(useDocStore().root.children).some((c) => c.localName !== 'defs');
  return t.chat.entries.length > 0 || /<(path|rect|circle|ellipse|line|polyline|polygon|text|image|use|g)\b/.test(t.state?.xml ?? '');
}

export function closeTab(id: string = tabs.active): void {
  const i = tabs.list.findIndex((t) => t.id === id);
  if (i < 0) return;
  const t = tabs.list[i];
  // Unsaved work (never saved as a project, or changed since): ask. ⇧⌘T can still bring it back.
  if (hasWork(t) && (tabDirty(t) || !t.projectPath)
    && !window.confirm(`Close "${tabTitle(t)}"? It is not saved as a project (⌘S). You can reopen it with ⇧⌘T until you quit.`)) return;
  const wasActive = t.id === tabs.active;
  try {
    closed.push(wasActive ? activeSnapshot(SESSION_HISTORY) : plain(parkedSnapshot(t)));
    if (closed.length > 10) closed.shift();
  } catch { /* reopening is best effort */ }
  tabs.list.splice(i, 1);
  if (!wasActive) return;
  tabs.active = '';
  const next = tabs.list[Math.min(i, tabs.list.length - 1)];
  if (next) load(next);
  else newTab();
}

/** ⇧⌘T: bring back the last closed tab (drawing, history, chat). */
export function reopenClosedTab(): void {
  const s = closed.pop();
  if (!s) { useDocStore().setStatus('No closed tab to reopen'); return; }
  newTab({ state: stateOf(s), chat: chatOf(s), projectPath: s.projectPath });
  void hydratePreviews(ai.entries);
}

export function cycleTab(dir: 1 | -1): void {
  if (tabs.list.length < 2) return;
  const i = tabs.list.findIndex((t) => t.id === tabs.active);
  activate(tabs.list[(i + dir + tabs.list.length) % tabs.list.length].id);
}

/** Set the AI chat id of the tab a generation was started in (it may no longer be the live tab). */
export function setTabChatId(tabId: string, chatId: string): void {
  if (tabId === tabs.active) { ai.chatId = chatId; return; }
  const t = tabs.list.find((x) => x.id === tabId);
  if (t) t.chat.chatId = chatId;
}

// ── Snapshots (session + project files) ──────────────────────────────────────

/** Chat entries without preview data (re-read by id on restore) and without in-flight state. */
function chatForDisk(c: ChatState): TabSnapshot['chat'] {
  const entries = plain(c.entries).map((e) => {
    if (e.role !== 'result') return e;
    const r = { ...e, pending: false };
    if (e.pending && !e.source && !e.error) r.error = 'Interrupted (the app was closed while generating).';
    if (r.source) r.source = { ...r.source, dataUrl: '' };
    return r;
  });
  return { entries, chatId: c.chatId, lastKind: c.lastKind, lastPrompt: c.lastPrompt };
}

/** Snapshot of the live tab (for Save project). */
export function activeSnapshot(maxHistory = 0): TabSnapshot {
  const doc = useDocStore();
  const t = activeTab();
  const s = doc.exportState(maxHistory);
  return plain({
    id: t?.id ?? '',
    xml: s.xml, fileName: s.fileName, filePath: s.filePath, projectPath: t?.projectPath ?? null, dirty: s.dirty,
    history: maxHistory > 0 ? plain(s.history) : null,
    view: s.view, reference: s.reference ? { ...s.reference } : null,
    chat: chatForDisk({ entries: ai.entries, chatId: ai.chatId, lastKind: ai.lastKind, lastPrompt: ai.lastPrompt }),
  });
}

function parkedSnapshot(t: Tab): TabSnapshot {
  const s = t.state!;
  const cap = <T>(a: T[]) => a.slice(Math.max(0, a.length - SESSION_HISTORY));
  return {
    id: t.id,
    xml: s.xml, fileName: s.fileName, filePath: s.filePath, projectPath: t.projectPath, dirty: s.dirty,
    history: s.history ? plain({ undo: cap(s.history.undo), redo: cap(s.history.redo), base: s.history.base }) : null,
    view: s.view, reference: s.reference ? { ...s.reference } : null,
    chat: chatForDisk(t.chat),
  };
}

/** Keep the session file well under the main process's 200 MB cap. */
const SESSION_BUDGET = 120 * 1024 * 1024;

export function sessionSnapshot(): StudioSession {
  // plain(): parked states live in the reactive tab list (proxies cannot cross IPC).
  const s: StudioSession = plain({
    version: 1,
    active: tabs.active || null,
    tabs: tabs.list.map((t) => (t.id === tabs.active ? activeSnapshot(SESSION_HISTORY) : parkedSnapshot(t))),
  });
  // Too big (many large drawings): drop old undo steps first, then the reference images — never the drawings.
  const size = () => JSON.stringify(s).length;
  for (const keep of [10, 0]) {
    if (size() <= SESSION_BUDGET) return s;
    for (const t of s.tabs) {
      if (!t.history) continue;
      t.history.undo = keep ? t.history.undo.slice(-keep) : [];
      t.history.redo = keep ? t.history.redo.slice(-keep) : [];
    }
  }
  if (size() > SESSION_BUDGET) for (const t of s.tabs) t.reference = null;
  return s;
}

/** A snapshot (session / project) → a parked-tab document state. */
export function stateOf(s: TabSnapshot): DocState {
  return {
    xml: s.xml,
    fileName: s.fileName || 'Untitled.svg',
    filePath: s.filePath,
    dirty: !!s.dirty,
    history: s.history ? { undo: s.history.undo, redo: s.history.redo, base: s.history.base } : null,
    view: s.view ?? null,
    reference: s.reference ?? null,
  };
}
export function chatOf(s: TabSnapshot): ChatState {
  return {
    entries: (Array.isArray(s.chat?.entries) ? s.chat.entries : []) as ChatEntry[],
    chatId: s.chat?.chatId ?? null,
    lastKind: s.chat?.lastKind ?? 'sticker',
    lastPrompt: s.chat?.lastPrompt ?? '',
  };
}

// ── Start-up + autosave ──────────────────────────────────────────────────────

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave(): void {
  if (!tabs.ready || !studio) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      void studio.sessionSave(sessionSnapshot()).catch((e) => useDocStore().setStatus(`Could not keep the open tabs: ${(e as Error).message}`));
    } catch (e) { useDocStore().setStatus(`Could not keep the open tabs: ${(e as Error).message}`); }
  }, 800);
}

/** Restore the last session (or start with one blank tab) and keep the session saved. */
export async function initTabs(): Promise<void> {
  const doc = useDocStore();
  let session: StudioSession | null = null;
  try { session = (await studio?.sessionLoad()) ?? null; } catch { session = null; }
  const note = session?.note;
  if (note) doc.setStatus(note);
  const restored: Tab[] = [];
  for (const s of session?.tabs ?? []) {
    try {
      restored.push({ id: s.id || newTabId(), state: stateOf(s), chat: chatOf(s), projectPath: s.projectPath ?? null, fileName: s.fileName || 'Untitled.svg', dirty: !!s.dirty });
    } catch { /* skip a broken tab */ }
  }
  if (restored.length) {
    tabs.list = restored;
    const first = tabs.list.find((t) => t.id === session?.active) ?? tabs.list[0];
    try { load(first); } catch (e) {
      doc.setStatus(`Could not restore a tab: ${(e as Error).message}`);
      tabs.list = tabs.list.filter((t) => t !== first);
      tabs.active = '';
      newTab();
    }
  } else {
    tabs.list = [{ id: newTabId(), state: null, chat: emptyChat(), projectPath: null, fileName: doc.fileName, dirty: false }];
    tabs.active = tabs.list[0].id;
    ai.entries = tabs.list[0].chat.entries;
  }
  tabs.ready = true;
  // QA hook (no app data beyond what the window shows): lets the test driver inspect tabs.
  (window as unknown as { __studioTabs?: unknown }).__studioTabs = { tabs, sessionSnapshot, activate, newTab, closeTab, reopenClosedTab };
  watch(() => [doc.rev, doc.dirty, doc.zoom, doc.panX, doc.panY, doc.reference, tabs.active, tabs.list.length, ai.chatId, ai.entries], scheduleSave, { deep: true });
  window.addEventListener('beforeunload', () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { studio?.sessionSaveSync(sessionSnapshot()); } catch { /* nothing more we can do while closing */ }
  });
}
