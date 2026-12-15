<script setup lang="ts">
/**
 * ChatPanel — the AI column (left, ~340 px, `doc.chatOpen`): provider line, the
 * conversation (prompt bubbles, result cards with the generated PNG + live trace
 * preview), and the composer (kind + style chips, Generate ⌘Enter, Import image,
 * Try sample offline). Live status lines come from studio.onStatus.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRefs, watch } from 'vue';
import type { ArtKind, ArtStyle } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import StudioIcon from '@studio/ui/StudioIcon.vue';
import IconBtn from '@studio/ui/IconBtn.vue';
import TracePreview from './TracePreview.vue';
import { ai, composer, errText, nextId, type ChatResult } from './aiState';
import { uploadImage } from './upload';
import { tabs, setTabChatId } from '@studio/stores/tabs';

const prompt = ref('');
const { kind, style } = toRefs(composer);
// A different kind or style is a different piece of art: the next message starts a new AI chat.
watch([kind, style], () => { if (ai.chatId) { ai.chatId = null; ai.status = ''; } });
const list = ref<HTMLElement | null>(null);

const KINDS: { value: ArtKind; label: string; icon: string; title: string }[] = [
  { value: 'sticker', label: 'Symbol', icon: 'ai-symbol', title: 'A symbol / sticker' },
  { value: 'corner', label: 'Corner', icon: 'ai-corner', title: 'A corner ornament (drawn for the top-left corner)' },
  { value: 'frame', label: 'Frame', icon: 'frame', title: 'A photo frame: one corner is generated and mirrored into all four' },
  { value: 'sketch', label: 'Sketch', icon: 'ai-sketch', title: 'A line-art sketch' },
  { value: 'icon', label: 'Icon', icon: 'grid', title: 'A simple, bold app / UI-style icon (square; added to Pebble as a sticker)' },
];
const STYLES: { value: ArtStyle; label: string; title: string }[] = [
  { value: 'gold', label: 'Gold foil', title: "Traced line art in Pebble's gold (follows the album's art colour)" },
  { value: 'line', label: 'Line art', title: 'Dark ink outlines only' },
  { value: 'filled', label: 'Filled', title: 'Solid filled silhouette in one colour' },
  { value: 'flat', label: 'Flat', title: 'A few solid colours, traced as colour layers' },
];

const providerTitle = computed(() => {
  const p = ai.provider;
  if (!p) return 'Reading the AI settings…';
  const fb = p.fallbacks.length ? `\nFallback: ${p.fallbacks.join(', ')}` : '';
  return `${p.label}${fb}\nSettings: ${p.file} (set in Pebble → AI Enhance → Image API)`;
});
const isMock = computed(() => ai.provider?.provider === 'mock');

async function refreshProvider(): Promise<void> {
  try { ai.provider = await studio.providerInfo(); } catch (e) {
    ai.provider = { configured: false, provider: null, label: errText(e), model: null, fallbacks: [], file: '' };
  }
}

async function scrollDown(): Promise<void> {
  await nextTick();
  list.value?.scrollTo({ top: list.value.scrollHeight, behavior: 'smooth' });
}

function pushResult(text: string): ChatResult {
  const r: ChatResult = { id: nextId(), role: 'result', pending: true, kind: kind.value, style: style.value, prompt: text, source: null, error: null };
  ai.entries.push(r);
  return ai.entries[ai.entries.length - 1] as ChatResult; // the reactive proxy
}

async function generate(mock = false): Promise<void> {
  if (ai.busy) return;
  const text = prompt.value.trim();
  if (!text && !mock) return;
  ai.entries.push({ id: nextId(), role: 'user', text: text || '(sample)', kind: kind.value, style: style.value, mock });
  const card = pushResult(text);
  ai.busy = true; ai.status = mock ? 'Offline sample…' : 'Sending…';
  ai.lastKind = kind.value; ai.lastPrompt = text;
  if (!mock) prompt.value = '';
  void scrollDown();
  // The tab this conversation belongs to (the user may switch tabs while it runs).
  const tabId = tabs.active;
  try {
    const prev = ai.entries.slice(0, -2).reverse().find((e) => e.role === 'user' && !e.mock);
    const src = await studio.generate({ prompt: text || 'sample', kind: kind.value, style: style.value, mock, chatId: mock ? undefined : ai.chatId ?? undefined, previous: ai.chatId && prev?.role === 'user' ? prev.text : undefined });
    card.source = src;
    if (!mock && src.chatId) setTabChatId(tabId, src.chatId);
  } catch (e) {
    card.error = errText(e);
  } finally {
    card.pending = false; ai.busy = false; ai.status = '';
    void scrollDown();
  }
}

function newChat(): void {
  ai.chatId = null;
}

function removeEntry(id: number): void {
  const i = ai.entries.findIndex((e) => e.id === id);
  if (i >= 0) ai.entries.splice(i, 1);
}

// Cards added from outside the panel (upload, drop) scroll into view too.
watch(() => ai.entries.length, (n, o) => { if (n > o) void scrollDown(); });

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void generate(); }
}

let offStatus: (() => void) | null = null;
onMounted(() => {
  void refreshProvider();
  offStatus = studio?.onStatus((m) => { ai.status = m; }) ?? null;
});
onBeforeUnmount(() => offStatus?.());
</script>

<template>
  <aside class="w-[340px] h-full flex flex-col min-h-0 bg-pebble-surface border-r border-pebble-border" data-chat-panel>
    <!-- Provider line -->
    <div class="shrink-0 h-9 px-3 flex items-center gap-2 border-b border-pebble-border" :title="providerTitle">
      <StudioIcon name="sparkles" :size="15" class="text-pebble-accent-soft" />
      <span class="text-xs text-pebble-text truncate flex-1" data-provider-label>{{ ai.provider?.label ?? '…' }}</span>
      <span v-if="isMock" class="pa-chip">mock</span>
      <button v-if="ai.chatId" type="button" class="pa-chip hover:!text-pebble-text" data-new-chat
              title="Continuing the same AI chat — click to start a fresh chat" @click="newChat">
        <StudioIcon name="plus" :size="11" /> New chat
      </button>
      <StudioIcon v-if="ai.provider" :name="ai.provider.configured ? 'check' : 'alert'" :size="14"
                  :class="ai.provider.configured ? 'text-pebble-success' : 'text-pebble-warning'" />
      <IconBtn icon="repeat" label="Re-read the AI settings" :size="14" class="!w-6 !h-6" @click="refreshProvider" />
    </div>

    <!-- Conversation -->
    <div ref="list" class="flex-1 min-h-0 overflow-y-auto studio-scroll px-3 py-3 space-y-3" data-chat-list>
      <div v-if="!ai.entries.length" class="pt-6 text-center space-y-2">
        <StudioIcon name="ai-chat" :size="28" class="mx-auto text-pebble-text-off" />
        <p class="pa-hint max-w-[240px] mx-auto">Describe a symbol, corner, frame, icon or sketch. The image is traced into clean SVG you can edit and add to Pebble.</p>
        <button type="button" class="pa-btn mx-auto" data-upload-empty title="PNG, JPEG, WebP… are traced to SVG here; an SVG goes straight into the drawing. You can also drop files on the window." @click="uploadImage">
          <StudioIcon name="ai-import" :size="14" /> Upload an image or SVG
        </button>
      </div>
      <template v-for="e in ai.entries" :key="e.id">
        <div v-if="e.role === 'user'" class="flex justify-end">
          <div class="max-w-[85%] rounded-lg rounded-br-sm bg-pebble-accent/15 px-2.5 py-1.5 text-sm text-pebble-text whitespace-pre-wrap break-words">
            {{ e.text }}
            <div class="mt-0.5 text-2xs text-pebble-text-dim">{{ KINDS.find((k) => k.value === e.kind)?.label }} · {{ STYLES.find((s) => s.value === e.style)?.label }}{{ e.mock ? ' · offline sample' : '' }}</div>
          </div>
        </div>
        <div v-else class="rounded-lg border border-pebble-border bg-pebble-surface-2 p-2" data-result-card>
          <div v-if="e.pending" class="space-y-1.5 py-2">
            <div class="h-1 rounded-full bg-pebble-border overflow-hidden"><div class="h-full w-1/3 bg-pebble-accent pa-indeterminate" /></div>
            <p class="pa-hint truncate" :title="ai.status">{{ ai.status || 'Working…' }}</p>
          </div>
          <div v-else-if="e.error" class="flex items-start gap-2">
            <StudioIcon name="alert" :size="15" class="text-pebble-danger mt-0.5" />
            <p class="text-xs text-pebble-danger whitespace-pre-wrap break-words flex-1" data-result-error>{{ e.error }}</p>
            <IconBtn icon="x" label="Remove" :size="14" class="!w-6 !h-6" @click="removeEntry(e.id)" />
          </div>
          <template v-else-if="e.source">
            <div class="flex items-center gap-2">
              <img :src="e.source.dataUrl" alt="Generated image" class="w-14 h-14 rounded border border-pebble-border object-contain bg-white" />
              <div class="min-w-0 flex-1">
                <div class="text-xs text-pebble-text truncate" :title="e.source.model">{{ e.source.model }}</div>
                <div class="text-2xs text-pebble-text-dim truncate" :title="e.source.note || e.source.prompt">{{ e.source.width }}×{{ e.source.height }}{{ e.source.note ? ` · ${e.source.note}` : '' }}</div>
              </div>
              <IconBtn icon="x" label="Remove" :size="14" class="!w-6 !h-6" @click="removeEntry(e.id)" />
            </div>
            <TracePreview :entry="e" />
          </template>
        </div>
      </template>
    </div>

    <!-- Composer -->
    <div class="shrink-0 border-t border-pebble-border p-2.5 space-y-2">
      <div class="flex gap-1">
        <button v-for="k in KINDS" :key="k.value" type="button" :title="k.title" :aria-pressed="kind === k.value"
                class="flex-1 inline-flex items-center justify-center gap-1 h-7 rounded-md text-2xs font-medium border transition-colors"
                :class="kind === k.value ? 'bg-pebble-accent text-pebble-on-accent border-transparent' : 'border-pebble-border text-pebble-text-dim hover:text-pebble-text hover:bg-pebble-hover'"
                @click="kind = k.value">
          <StudioIcon :name="k.icon" :size="13" /> {{ k.label }}
        </button>
      </div>
      <div class="flex gap-1">
        <button v-for="s in STYLES" :key="s.value" type="button" :title="s.title" :aria-pressed="style === s.value"
                class="flex-1 h-6 rounded-full text-2xs font-medium border transition-colors"
                :class="style === s.value ? 'border-pebble-accent text-pebble-accent-soft bg-pebble-accent/10' : 'border-pebble-border text-pebble-text-dim hover:text-pebble-text'"
                @click="style = s.value">
          {{ s.label }}
        </button>
      </div>
      <textarea v-model="prompt" rows="3" :placeholder="ai.chatId ? 'Ask for a change, e.g. make the lines thinner' : 'e.g. a rose with two buds and leaves'" data-prompt
                class="pa-input w-full resize-none !text-sm" @keydown="onKey" />
      <div class="flex items-center gap-1">
        <IconBtn icon="ai-import" label="Upload an image (traced to SVG) or an SVG (used as is) — or drop a file on the window" shortcut="⌘U" data-upload @click="uploadImage" />
        <IconBtn icon="ai-sample" label="Try sample (offline, no AI)" data-try-sample @click="generate(true)" />
        <span class="flex-1 text-2xs text-pebble-text-off truncate px-1" :title="ai.status">{{ ai.busy ? ai.status : '' }}</span>
        <button type="button" class="pa-btn !bg-pebble-accent !text-pebble-on-accent !border-transparent hover:!bg-pebble-accent-hover"
                :disabled="ai.busy || !prompt.trim()" title="Generate (⌘Enter)" data-generate @click="generate()">
          <StudioIcon name="ai-send" :size="14" /> Generate
        </button>
      </div>
    </div>
  </aside>
</template>
