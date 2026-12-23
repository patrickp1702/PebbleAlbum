<script setup lang="ts">
/**
 * YouTubeAudioModal — "From YouTube link…" in the Audio tab's + Audio menu.
 * Paste one video link → the user's own yt-dlp fetches its audio into the music
 * library (electron/ipc/youtubeAudio.ipc.ts does the real work and the real URL
 * check). States: checking → missing (install command) | ready → running
 * (progress + Cancel) → done (Use in slideshow) | error (plain words + Try again).
 * Sits above the music picker inside the fullscreen preview, so it is an
 * absolute overlay (z 87), not an AppModal.
 */
import { ref, computed, watch, onBeforeUnmount, nextTick } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppButton from '@/components/ui/AppButton.vue';
import { useAppStore } from '@/stores/appStore';
import { checkYouTubeUrl } from '@/engine/youtubeUrl';
import type { MusicTrack, YtDlpStatus, YouTubeAudioProgress } from '@/types/ipc.types';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: 'update:open', v: boolean): void;
  /** A track was added to the library (the picker reloads its list). */
  (e: 'added', t: MusicTrack): void;
  /** "Use": add the new track to this album (the Audio tab drops it at the playhead). */
  (e: 'use', t: MusicTrack): void;
}>();
const app = useAppStore();

type State = 'checking' | 'missing' | 'ready' | 'running' | 'done' | 'error';
const state = ref<State>('checking');
const status = ref<YtDlpStatus | null>(null);
const url = ref('');
const touched = ref(false);
const progress = ref<YouTubeAudioProgress | null>(null);
const errorText = ref('');
const errorCode = ref('');
const result = ref<MusicTrack | null>(null);
const input = ref<HTMLInputElement | null>(null);

const check = computed(() => checkYouTubeUrl(url.value));
const urlHint = computed(() => (touched.value && url.value.trim() && !check.value.ok ? (check.value as { error: string }).error : ''));

async function refreshStatus() {
  state.value = 'checking';
  try { status.value = await window.pebble.ytDlpStatus(); } catch { status.value = null; }
  state.value = status.value?.found ? 'ready' : 'missing';
  if (state.value === 'ready') { await nextTick(); input.value?.focus(); }
}

let unsub: (() => void) | null = null;
watch(() => props.open, (o) => {
  if (o) {
    errorText.value = ''; result.value = null; progress.value = null; touched.value = false;
    void refreshStatus();
    window.addEventListener('keydown', onKey, true);
  } else {
    window.removeEventListener('keydown', onKey, true);
  }
}, { immediate: true });
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true);
  unsub?.(); unsub = null;
  if (state.value === 'running') void window.pebble.youtubeAudioCancel();
});

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.isComposing) return;
  e.stopPropagation();
  close();
}
function close() {
  if (state.value === 'running') return; // Cancel first — the button says so.
  emit('update:open', false);
}

async function start() {
  touched.value = true;
  if (!check.value.ok) return;
  state.value = 'running';
  progress.value = { phase: 'starting', percent: null };
  unsub?.();
  unsub = window.pebble.onYoutubeAudioProgress((p) => { if (state.value === 'running') progress.value = p; });
  try {
    const r = await window.pebble.youtubeAudioDownload(url.value.trim());
    if (r.ok) {
      result.value = r.track;
      state.value = 'done';
      emit('added', r.track);
    } else if (r.code === 'cancelled') {
      state.value = 'ready';
    } else if (r.code === 'not-installed') {
      await refreshStatus();
      if ((state.value as State) !== 'missing') { errorCode.value = r.code; errorText.value = r.error; state.value = 'error'; }
    } else {
      errorCode.value = r.code; errorText.value = r.error; state.value = 'error';
    }
  } catch (e) {
    errorCode.value = 'failed'; errorText.value = (e as Error).message || 'Something went wrong.'; state.value = 'error';
  } finally {
    unsub?.(); unsub = null;
  }
}
async function cancel() { await window.pebble.youtubeAudioCancel(); }
function again() { errorText.value = ''; state.value = 'ready'; void nextTick(() => input.value?.select()); }
function use() { if (result.value) emit('use', result.value); emit('update:open', false); }

async function copy(text: string) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
    }
    app.toast('Command copied — paste it in Terminal', 'success', 1800);
  } catch { app.toast('Copy failed — select and copy manually', 'error'); }
}

const pct = computed(() => progress.value?.percent ?? null);
const phaseText = computed(() => {
  const p = progress.value;
  if (!p || p.phase === 'starting') return 'Looking up the video…';
  if (p.phase === 'download') return `Downloading audio… ${Math.round(p.percent ?? 0)}%`;
  if (p.phase === 'convert') return 'Converting to audio…';
  return 'Saving to your music library…';
});
</script>

<template>
  <div v-if="open" class="absolute inset-0 z-[87] bg-black/60 flex items-center justify-center" @click.self="close">
    <div class="w-[26rem] flex flex-col rounded-2xl bg-pebble-surface border border-pebble-border shadow-modal" role="dialog" aria-modal="true" aria-label="Add audio from a YouTube link">
      <div class="flex items-center justify-between pl-4 pr-2 h-12 border-b border-pebble-border shrink-0">
        <div class="flex items-center gap-2 text-base font-semibold"><AppIcon name="link" :size="17" class="text-pebble-text-dim" />Audio from a YouTube link</div>
        <button type="button" class="pa-iconbtn" aria-label="Close" title="Close" :disabled="state === 'running'" @click="close"><AppIcon name="x" /></button>
      </div>

      <div class="p-4 space-y-3">
        <!-- checking -->
        <div v-if="state === 'checking'" class="text-sm text-pebble-text-dim py-2">Looking for yt-dlp…</div>

        <!-- yt-dlp missing -->
        <template v-else-if="state === 'missing'">
          <div class="flex items-start gap-2 text-sm">
            <AppIcon name="info" :size="16" class="text-pebble-accent-soft mt-0.5 shrink-0" />
            <span>Pebble uses <b>yt-dlp</b> to fetch the audio, and it isn’t installed. Install it once in Terminal:</span>
          </div>
          <div class="flex items-center gap-2">
            <code class="flex-1 px-2.5 h-8 flex items-center rounded-md bg-pebble-pressed border border-pebble-border font-mono text-sm select-all">{{ status?.installCommand ?? 'brew install yt-dlp' }}</code>
            <AppButton size="md" variant="secondary" icon="copy" @click="copy(status?.installCommand ?? 'brew install yt-dlp')">Copy command</AppButton>
          </div>
          <p class="pa-hint">Needs Homebrew (brew.sh). When it’s done, click Check again.</p>
          <div class="flex justify-end"><AppButton size="md" variant="primary" icon="repeat" @click="refreshStatus">Check again</AppButton></div>
        </template>

        <!-- paste a link -->
        <template v-else-if="state === 'ready'">
          <label class="block text-xs text-pebble-text-dim" for="yt-url">YouTube video link</label>
          <input id="yt-url" ref="input" v-model="url" type="url" spellcheck="false" autocomplete="off"
                 placeholder="https://www.youtube.com/watch?v=…" class="pa-input w-full h-8 text-sm"
                 @keydown.enter.prevent="start" @blur="touched = true" />
          <div v-if="urlHint" class="text-xs text-pebble-danger" role="alert">{{ urlHint }}</div>
          <p v-if="status?.outdated" class="pa-hint">Your yt-dlp ({{ status.version }}) is old. If this fails, run <code class="font-mono">{{ status.upgradeCommand }}</code>.</p>
          <p class="pa-hint">For your own use. Only use audio you have the right to use.</p>
          <div class="flex justify-end gap-2">
            <AppButton size="md" variant="secondary" @click="close">Close</AppButton>
            <AppButton size="md" variant="primary" icon="download" :disabled="!url.trim()" @click="start">Get audio</AppButton>
          </div>
        </template>

        <!-- running -->
        <template v-else-if="state === 'running'">
          <div class="text-sm truncate" :title="progress?.title">{{ progress?.title || 'YouTube video' }}</div>
          <div class="w-full h-1.5 rounded-full bg-pebble-pressed overflow-hidden" role="progressbar" :aria-valuenow="pct ?? undefined" aria-valuemin="0" aria-valuemax="100">
            <div v-if="pct !== null && progress?.phase === 'download'" class="h-full rounded-full bg-pebble-accent transition-all" :style="{ width: `${pct}%` }" />
            <div v-else class="h-full w-1/3 rounded-full bg-pebble-accent animate-pulse" />
          </div>
          <div class="text-xs text-pebble-text-dim tabular-nums" role="status">{{ phaseText }}</div>
          <div class="flex justify-end"><AppButton size="md" variant="secondary" icon="x" @click="cancel">Cancel</AppButton></div>
        </template>

        <!-- done -->
        <template v-else-if="state === 'done'">
          <div class="flex items-start gap-2 text-sm">
            <AppIcon name="check-circle" :size="16" class="text-pebble-success mt-0.5 shrink-0" />
            <span>Added <b class="break-words">{{ result?.name }}</b> to your music library.</span>
          </div>
          <div class="flex justify-end gap-2">
            <AppButton size="md" variant="secondary" @click="emit('update:open', false)">Close</AppButton>
            <AppButton size="md" variant="primary" icon="music" @click="use">Use in slideshow</AppButton>
          </div>
        </template>

        <!-- error -->
        <template v-else-if="state === 'error'">
          <div class="flex items-start gap-2 text-sm" role="alert">
            <AppIcon name="alert" :size="16" class="text-pebble-danger mt-0.5 shrink-0" />
            <span>{{ errorText }}</span>
          </div>
          <div v-if="errorCode === 'outdated'" class="flex items-center gap-2">
            <code class="flex-1 px-2.5 h-8 flex items-center rounded-md bg-pebble-pressed border border-pebble-border font-mono text-sm select-all">{{ status?.upgradeCommand ?? 'brew upgrade yt-dlp' }}</code>
            <AppButton size="md" variant="secondary" icon="copy" @click="copy(status?.upgradeCommand ?? 'brew upgrade yt-dlp')">Copy command</AppButton>
          </div>
          <div class="flex justify-end gap-2">
            <AppButton size="md" variant="secondary" @click="close">Close</AppButton>
            <AppButton size="md" variant="primary" icon="repeat" @click="again">Try again</AppButton>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
