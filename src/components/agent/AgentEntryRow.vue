<script setup lang="ts">
/**
 * AgentEntryRow — one line of the AI chat transcript.
 *   user    right-aligned bubble          note   small muted line
 *   tool    ONE compact line per call (✓/✗ tool · what), click to expand args + result
 *   done    highlighted summary           ask    highlighted, "your next message answers"
 *   error   red; after unusable replies, "What Pebble received" (excerpt) + Copy raw reply
 *                                         info   centred, muted
 * Image results show as small thumbnails; clicking one asks the panel to preview it.
 */
import { computed, ref } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import type { AgentRow } from '@/components/agent/agentRows';

const props = defineProps<{ row: AgentRow; expanded: boolean; pending: boolean; lastAsk: boolean }>();
const emit = defineEmits<{ toggle: []; preview: [src: string] }>();

const tool = computed(() => (props.row.type === 'tool' ? (props.row.call?.tool ?? props.row.result?.tool ?? 'tool') : ''));
/** tool_call text = "summary line\n{raw args JSON}": the line when collapsed, the JSON when expanded. */
const callLines = computed(() => (props.row.type === 'tool' ? (props.row.call?.text ?? '') : '').split('\n'));
const summary = computed(() => callLines.value[0].trim());
const argsText = computed(() => {
  const rest = callLines.value.slice(1).join('\n').trim();
  if (!rest) return callLines.value[0].trim();
  try { return JSON.stringify(JSON.parse(rest), null, 2); } catch { return rest; }
});
const images = computed(() => (props.row.type === 'tool' ? props.row.result?.images ?? [] : props.row.entry.images ?? []));
const ok = computed(() => (props.row.type === 'tool' ? props.row.result?.ok : undefined));
/** Error after unusable model replies: the raw text Pebble got (to diagnose a format failure). */
const raw = computed(() => (props.row.type === 'entry' && props.row.entry.kind === 'error' ? props.row.entry.raw ?? '' : ''));
const rawShort = computed(() => (raw.value.length > 600 ? `${raw.value.slice(0, 600)}…` : raw.value));
const rawOpen = ref(false);
const copied = ref(false);
async function copyRaw() {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(raw.value);
    else throw new Error('no clipboard');
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1800);
  } catch { rawOpen.value = true; /* the full text is selectable below */ }
}
const time = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '');
</script>

<template>
  <!-- Tool call + its result: one line -->
  <div v-if="row.type === 'tool'" class="text-2xs">
    <button type="button" :aria-expanded="expanded" @click="emit('toggle')"
            class="w-full flex items-center gap-1.5 h-6 px-1.5 rounded text-left text-pebble-text-dim hover:bg-pebble-hover hover:text-pebble-text">
      <AppIcon v-if="!row.result && pending" name="rotate-cw" :size="12" class="animate-spin text-pebble-accent-soft" />
      <AppIcon v-else-if="!row.result" name="minus" :size="12" class="text-pebble-text-off" />
      <AppIcon v-else-if="ok === false" name="x" :size="12" :stroke="2.5" class="text-pebble-danger" />
      <AppIcon v-else name="check" :size="12" :stroke="2.5" class="text-pebble-success" />
      <span class="font-mono text-pebble-text shrink-0">{{ tool }}</span>
      <span v-if="summary" class="truncate min-w-0">· {{ summary }}</span>
      <AppIcon name="chevron-right" :size="11" :class="['ml-auto shrink-0 transition-transform text-pebble-text-off', expanded ? 'rotate-90' : '']" />
    </button>
    <div v-if="expanded" class="mx-1.5 mt-0.5 mb-1 space-y-1 rounded-md border border-pebble-border bg-pebble-bg p-2 font-mono text-2xs leading-snug select-text">
      <div v-if="row.call" class="whitespace-pre-wrap break-words text-pebble-text-dim"><span class="text-pebble-text-off">args </span>{{ argsText || '—' }}</div>
      <div v-if="row.result" class="whitespace-pre-wrap break-words max-h-48 overflow-auto" :class="ok === false ? 'text-pebble-danger' : 'text-pebble-text'">
        <span class="text-pebble-text-off">result </span>{{ row.result.text || '—' }}
      </div>
      <div v-else class="text-pebble-text-off">{{ pending ? 'running…' : 'no result' }}</div>
    </div>
    <div v-if="images.length" class="flex flex-wrap gap-1 pl-6 pt-0.5 pb-1">
      <button v-for="(src, k) in images" :key="k" type="button" title="Show larger" @click="emit('preview', src)"
              class="rounded border border-pebble-border overflow-hidden hover:border-pebble-accent-soft">
        <img :src="src" class="h-14 w-auto block" alt="Tool result image" />
      </button>
    </div>
  </div>

  <!-- User bubble -->
  <div v-else-if="row.entry.kind === 'user'" class="flex justify-end pl-8">
    <div class="rounded-lg rounded-br-sm bg-pebble-accent/20 border border-pebble-accent/30 px-2.5 py-1.5 text-sm text-pebble-text whitespace-pre-wrap break-words select-text"
         :title="time(row.entry.at)">{{ row.entry.text }}</div>
  </div>

  <!-- Model note -->
  <div v-else-if="row.entry.kind === 'note'" class="flex items-start gap-1.5 px-1.5 text-xs text-pebble-text-dim select-text">
    <AppIcon name="sparkles" :size="12" class="mt-0.5 shrink-0 text-pebble-text-off" /><span class="break-words min-w-0">{{ row.entry.text }}</span>
  </div>

  <!-- Done summary -->
  <div v-else-if="row.entry.kind === 'done'" class="rounded-lg border border-pebble-success/40 bg-pebble-success/10 px-2.5 py-2 text-sm select-text">
    <div class="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-pebble-success mb-0.5"><AppIcon name="check-circle" :size="13" />Done</div>
    <div class="whitespace-pre-wrap break-words text-pebble-text">{{ row.entry.text }}</div>
  </div>

  <!-- Question to the user -->
  <div v-else-if="row.entry.kind === 'ask'" class="rounded-lg border border-pebble-warning/50 bg-pebble-warning/10 px-2.5 py-2 text-sm select-text">
    <div class="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-pebble-warning mb-0.5"><AppIcon name="help" :size="13" />Question</div>
    <div class="whitespace-pre-wrap break-words text-pebble-text">{{ row.entry.text }}</div>
    <div v-if="lastAsk" class="mt-1 text-2xs text-pebble-text-dim">Your next message answers it.</div>
  </div>

  <!-- Error -->
  <div v-else-if="row.entry.kind === 'error'" class="rounded-md bg-pebble-danger/10 border border-pebble-danger/30 px-2 py-1.5 text-xs text-pebble-danger select-text">
    <div class="flex items-start gap-1.5">
      <AppIcon name="alert" :size="13" class="mt-px shrink-0" /><span class="break-words min-w-0 whitespace-pre-wrap">{{ row.entry.text }}</span>
    </div>
    <div v-if="raw" class="mt-1.5 pl-5">
      <div class="flex items-center gap-2 text-2xs">
        <button type="button" :aria-expanded="rawOpen" class="flex items-center gap-1 text-pebble-text-dim hover:text-pebble-text" @click="rawOpen = !rawOpen">
          <AppIcon name="chevron-right" :size="11" :class="['transition-transform', rawOpen ? 'rotate-90' : '']" />What Pebble received
        </button>
        <button type="button" class="ml-auto flex items-center gap-1 text-pebble-text-dim hover:text-pebble-text" title="Copy the model's last reply exactly as Pebble got it" @click="copyRaw">
          <AppIcon :name="copied ? 'check' : 'copy'" :size="11" />{{ copied ? 'Copied' : 'Copy raw reply' }}
        </button>
      </div>
      <pre class="mt-1 max-h-48 overflow-auto rounded border border-pebble-border bg-pebble-bg p-1.5 font-mono text-2xs leading-snug text-pebble-text-dim whitespace-pre-wrap break-words">{{ rawOpen ? raw : rawShort }}</pre>
    </div>
  </div>

  <!-- Info -->
  <div v-else-if="row.entry.kind === 'info'" class="flex items-center gap-2 text-2xs text-pebble-text-off">
    <span class="flex-1 h-px bg-pebble-border" /><span class="shrink-0">{{ row.entry.text }}</span><span class="flex-1 h-px bg-pebble-border" />
  </div>

  <!-- A lone tool_call / tool_result kind arriving as a plain entry (should not happen) -->
  <div v-else class="px-1.5 text-2xs text-pebble-text-dim break-words">{{ row.entry.text }}</div>
</template>
