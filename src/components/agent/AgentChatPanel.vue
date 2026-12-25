<script setup lang="ts">
/**
 * AgentChatPanel — the editor's AI chat (right dock). The user asks for a change;
 * Pebble's main process drives an outside chat model that runs Pebble's album
 * tools until it is done, and the album updates live (stores/agentStore.ts).
 *   header      transport · open the chat in the browser · Undo last run · New chat · Clear · Settings · Hide
 *   transcript  history + live events, auto-scrolls unless the user scrolled up
 *   footer      status line · quick prompts · input (Enter sends) · Send / Stop
 */
import { ref, computed, watch, nextTick, onMounted } from 'vue';
import { useAgentStore } from '@/stores/agentStore';
import { useEditorStore } from '@/stores/editorStore';
import { useAppStore } from '@/stores/appStore';
import { useProjectStore } from '@/stores/projectStore';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppModal from '@/components/ui/AppModal.vue';
import SavedPrompts from '@/components/enhance/SavedPrompts.vue';
import PanelResizeHandle from '@/components/editor/PanelResizeHandle.vue';
import AgentEntryRow from '@/components/agent/AgentEntryRow.vue';
import { buildRows } from '@/components/agent/agentRows';
import { useAgentPanelWidth } from '@/components/agent/useAgentPanelWidth';

const emit = defineEmits<{ settings: []; close: [] }>();

const agent = useAgentStore();
const editor = useEditorStore();
const app = useAppStore();
const project = useProjectStore();
/** An album is open (a never-saved one gets its file — and its chat — on the first send). */
const hasAlbum = computed(() => !!project.project);
const panel = useAgentPanelWidth();

const text = ref('');
const input = ref<HTMLTextAreaElement | null>(null);
const scroller = ref<HTMLElement | null>(null);
const expanded = ref(new Set<string>());
const preview = ref('');
const confirmClear = ref(false);
const confirmUndo = ref(false);
const canUndo = computed(() => agent.undoAvailable && !agent.running && !agent.sending && !agent.undoing);
const undoLabel = computed(() => `Undo last AI run${agent.lastRunAt ? ` (${new Date(agent.lastRunAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })})` : ''}`);
/** The last done / error line — where the small "Undo this run" link goes. */
const lastOutcomeId = computed(() => {
  const last = [...agent.entries].reverse().find((e) => e.kind === 'done' || e.kind === 'error' || e.kind === 'user');
  return last && last.kind !== 'user' ? last.id : '';
});
async function undoNow() {
  confirmUndo.value = false;
  if (await agent.undoLastRun()) app.toast('The album is back to how it was before the last AI run.', 'success', 3000);
}
const sendBlocked = computed(() => !!agent.busyAlbum || agent.undoing || (!!agent.unavailableReason && !!project.savePath));

const rows = computed(() => buildRows(agent.entries));
const lastAskId = computed(() => {
  const last = [...agent.entries].reverse().find((e) => e.kind !== 'info');
  return last?.kind === 'ask' ? last.id : '';
});
const QUICK = computed(() => [
  { label: 'Design this page', text: `Design page ${editor.activePageIndex + 1}: ` },
  { label: 'Design the whole album', text: 'Design the whole album: ' },
  { label: 'Check for problems', text: 'Check the album for problems (empty slots, unplaced or duplicate photos, overlaps, text off the page) and fix them.' },
]);

function toggle(key: string) {
  const s = new Set(expanded.value);
  if (s.has(key)) s.delete(key); else s.add(key);
  expanded.value = s;
}

// ── Auto-scroll: stick to the bottom unless the user scrolled up ───────────
let stick = true;
function onScroll() {
  const el = scroller.value;
  if (el) stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
}
function toBottom() { const el = scroller.value; if (el) el.scrollTop = el.scrollHeight; }
watch(() => [agent.entries.length, agent.entries[agent.entries.length - 1]?.id, agent.statusText], async () => {
  if (!stick) return;
  await nextTick(); toBottom();
});
watch(() => agent.path, async () => { stick = true; await nextTick(); toBottom(); });
onMounted(async () => { await nextTick(); toBottom(); autoGrow(); });

// ── Input ──────────────────────────────────────────────────────────────────
function autoGrow() {
  const el = input.value; if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  el.style.overflowY = el.scrollHeight > 160 ? 'auto' : 'hidden';
}
watch(text, () => nextTick(autoGrow));
async function send() {
  if (agent.running) return;
  const t = text.value;
  if (!t.trim()) return;
  if (sendBlocked.value) return;
  if (agent.settings && !agent.settings.configured) { app.toast('Set up the chat model first (Settings).', 'info', 3000); emit('settings'); return; }
  stick = true;
  text.value = '';
  const ok = await agent.send(t);
  if (!ok && !text.value) text.value = t; // keep what was typed when the run could not start
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
}
function quick(t: string) { text.value = t; void nextTick(() => { input.value?.focus(); const n = t.length; input.value?.setSelectionRange(n, n); }); }
function openChat() { if (agent.chatUrl) void window.pebble.openExternal(agent.chatUrl); }
async function clearNow() { confirmClear.value = false; await agent.clearHistory(); }
</script>

<template>
  <aside class="relative shrink-0 flex flex-col min-h-0 bg-pebble-surface border-l border-pebble-border" :style="{ width: panel.width.value + 'px' }"
         aria-label="AI chat">
    <PanelResizeHandle :panel="panel" />

    <!-- Header -->
    <div class="h-10 shrink-0 flex items-center gap-1 pl-3 pr-1 border-b border-pebble-border">
      <AppIcon name="sparkles" :size="15" class="text-pebble-accent-soft shrink-0" />
      <span class="text-xs font-medium truncate min-w-0" :title="agent.settings?.configured ? `Chat model: ${agent.transportLabel}` : 'No chat model set up'">{{ agent.transportLabel }}</span>
      <AppIconButton v-if="agent.chatUrl" icon="external" size="sm" label="Open this chat in the browser" @click="openChat" />
      <div class="flex-1" />
      <AppIconButton v-if="canUndo" icon="rotate-ccw" size="sm" :label="undoLabel" data-agent-undo @click="confirmUndo = true" />
      <AppIconButton icon="plus" size="sm" label="New chat (the model forgets this conversation)" :disabled="agent.running || !agent.path" disabled-hint="Stop the run first" @click="agent.newChat()" />
      <AppIconButton icon="trash" size="sm" label="Clear history" :disabled="agent.running || !agent.entries.length" disabled-hint="Nothing to clear" @click="confirmClear = true" />
      <AppIconButton icon="settings" size="sm" label="AI settings" @click="emit('settings')" />
      <AppIconButton icon="chevron-right" size="sm" label="Hide AI chat" @click="emit('close')" />
    </div>

    <!-- Not available / not set up -->
    <div v-if="agent.available === false" class="flex-1 grid place-items-center p-6 text-center">
      <div class="space-y-2">
        <AppIcon name="bot" :size="26" class="text-pebble-text-off mx-auto" />
        <p class="text-sm">The album agent isn't available in this build.</p>
      </div>
    </div>
    <template v-else>
      <div v-if="agent.unavailableReason && project.savePath" class="m-2 mb-0 rounded-md border border-pebble-border bg-pebble-surface-2 px-2.5 py-2 text-xs flex items-start gap-2" role="status" data-agent-unavailable>
        <AppIcon name="info" :size="14" class="text-pebble-accent-soft shrink-0 mt-px" />
        <span class="flex-1 min-w-0 break-words">{{ agent.unavailableReason }}</span>
      </div>
      <div v-if="agent.busyAlbum && !agent.running" class="m-2 mb-0 rounded-md border border-pebble-warning/40 bg-pebble-warning/10 px-2.5 py-2 text-xs flex items-center gap-2" role="status">
        <AppIcon name="clock" :size="14" class="text-pebble-warning shrink-0" />
        <span class="flex-1 min-w-0 truncate" :title="agent.busyElsewhere ?? ''">AI agent is busy on <b>{{ agent.busyAlbum }}</b></span>
      </div>
      <div v-if="agent.settings && !agent.settings.configured" class="m-2 mb-0 rounded-md border border-pebble-border bg-pebble-surface-2 px-2.5 py-2 text-xs flex items-center gap-2">
        <AppIcon name="info" :size="14" class="text-pebble-accent-soft shrink-0" />
        <span class="flex-1">Choose the chat model first.</span>
        <AppButton size="sm" variant="secondary" icon="settings" @click="emit('settings')">Set up</AppButton>
      </div>

      <!-- Transcript -->
      <div ref="scroller" class="flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-1.5 select-text" @scroll="onScroll">
        <div v-if="!agent.entries.length" class="h-full grid place-items-center text-center px-4">
          <div class="space-y-1.5 text-pebble-text-dim">
            <AppIcon name="sparkles" :size="24" class="mx-auto text-pebble-text-off" />
            <p class="text-sm text-pebble-text">Ask for a change</p>
            <p class="text-xs">The agent edits this album while you watch.</p>
          </div>
        </div>
        <template v-for="r in rows" :key="r.key">
          <AgentEntryRow :row="r" :expanded="expanded.has(r.key)"
                         :pending="agent.running" :last-ask="r.type === 'entry' && r.entry.id === lastAskId && !agent.running"
                         @toggle="toggle(r.key)" @preview="preview = $event" />
          <div v-if="canUndo && r.type === 'entry' && r.entry.id === lastOutcomeId" class="flex justify-end -mt-0.5">
            <button type="button" class="inline-flex items-center gap-1 text-2xs text-pebble-text-dim hover:text-pebble-text" @click="confirmUndo = true">
              <AppIcon name="rotate-ccw" :size="11" />Undo this run
            </button>
          </div>
        </template>
      </div>

      <!-- Footer -->
      <div class="shrink-0 border-t border-pebble-border p-2 space-y-1.5">
        <div v-if="agent.running" class="flex items-center gap-1.5 text-2xs text-pebble-accent-soft" role="status">
          <AppIcon name="rotate-cw" :size="12" class="animate-spin shrink-0" />
          <span class="truncate">{{ agent.statusText }}</span>
        </div>
        <div v-else-if="!text && hasAlbum" class="flex flex-wrap gap-1">
          <button v-for="q in QUICK" :key="q.label" type="button" class="pa-chip !bg-pebble-surface-2 !text-pebble-text-dim border border-pebble-border hover:!text-pebble-text hover:border-pebble-border-strong h-6"
                  @click="quick(q.text)">{{ q.label }}</button>
        </div>
        <div class="flex items-end gap-1.5">
          <textarea ref="input" v-model="text" rows="1" spellcheck="true"
                    class="pa-input flex-1 min-w-0 resize-none overflow-hidden leading-snug max-h-40 !py-1.5"
                    :placeholder="lastAskId ? 'Answer the question…' : 'Ask the agent…'" title="Enter sends · Shift+Enter adds a line"
                    :disabled="!hasAlbum" @keydown="onKey" />
          <SavedPrompts v-if="hasAlbum" class="mb-0.5" :text="text" where="agent-chat" placement="top" @pick="quick" />
          <AppButton v-if="agent.running" variant="secondary" size="md" icon="stop" :disabled="agent.runState === 'stopping'" title="Stop the agent after the current step" @click="agent.stop()">Stop</AppButton>
          <AppButton v-else size="md" icon="send" :disabled="!text.trim() || agent.sending || !hasAlbum || sendBlocked"
                     :title="agent.unavailableReason && project.savePath ? agent.unavailableReason : agent.busyAlbum ? `The AI agent is busy on ${agent.busyAlbum}` : 'Send (Enter)'" @click="send">Send</AppButton>
        </div>
      </div>
    </template>

    <AppModal :open="!!preview" title="Image" width="760px" @update:open="(v) => { if (!v) preview = ''; }">
      <img :src="preview" class="w-full max-h-[64vh] object-contain rounded border border-pebble-border" alt="Tool result image" />
    </AppModal>
    <AppModal :open="confirmUndo" title="Undo the last AI run?" width="420px" @update:open="(v) => { if (!v) confirmUndo = false; }">
      <p class="text-sm">The album goes back to how it was just before the last AI run<span v-if="agent.lastRunAt"> ({{ new Date(agent.lastRunAt).toLocaleString() }})</span>. Changes made since then are lost too.</p>
      <template #footer>
        <AppButton variant="ghost" @click="confirmUndo = false">Cancel</AppButton>
        <AppButton icon="rotate-ccw" @click="undoNow">Undo run</AppButton>
      </template>
    </AppModal>
    <AppModal :open="confirmClear" title="Clear the chat history?" width="400px" @update:open="(v) => { if (!v) confirmClear = false; }">
      <p class="text-sm">Removes this album's chat lines here and starts a new chat with the model. The album is not changed.</p>
      <template #footer>
        <AppButton variant="ghost" @click="confirmClear = false">Cancel</AppButton>
        <AppButton variant="danger" icon="trash" @click="clearNow">Clear</AppButton>
      </template>
    </AppModal>
  </aside>
</template>
