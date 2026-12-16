<script setup lang="ts">
/**
 * AgentSettingsSection — where the Album agent's chat model lives
 * (<PEBBLE_HOME>/ai-agent.json via agentSettings*; contract: types/agent.types.ts).
 *   MCP chat  a preset (e.g. "Gemini (TabBridge)") or, under Advanced, the server
 *             from the shared MCP list + chat tool + image tool
 *   API       provider · model · base URL (compatible) · key (write-only: the saved
 *             key is never shown, only its hint; blank = keep it)
 * plus max rounds / AI pictures per request, Test (one "reply OK" round trip) and Save.
 */
import { ref, reactive, computed, onMounted } from 'vue';
import { useAppStore } from '@/stores/appStore';
import { useAgentStore } from '@/stores/agentStore';
import type { AgentApi, AgentApiProvider, AgentMcpPreset, AgentSettings, AgentSettingsView, AgentTestResult } from '@shared/agent.types';
import type { McpServerSummary } from '@shared/ipc.types';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import { errText } from '@/components/ai/imageProviders';

const emit = defineEmits<{ saved: [AgentSettingsView] }>();
const app = useAppStore();
const agent = useAgentStore();

/** TabBridge argument names — the defaults when nothing is saved yet. */
const MCP_DEFAULTS: NonNullable<AgentSettings['mcp']> = {
  server: '', chatTool: '', imageTool: '', promptArg: 'prompt', chatIdArg: 'chatId', imageArg: 'image', imagesArg: 'images',
  imageToolArgs: { imageTool: false, output: 'none' }, replyTimeoutSec: 240, maxImagesKB: 900,
};
const API_PROVIDERS: { value: AgentApiProvider; label: string; model: string }[] = [
  { value: 'gemini', label: 'Google Gemini', model: 'e.g. gemini-2.5-pro' },
  { value: 'openai', label: 'OpenAI', model: 'e.g. gpt-5' },
  { value: 'openai_compatible', label: 'OpenAI-compatible endpoint', model: 'model id' },
];

let api: AgentApi | null = null;
const loaded = ref(false);
const unavailable = ref(false);
const view = ref<AgentSettingsView | null>(null);
const presets = ref<AgentMcpPreset[]>([]);
const servers = ref<McpServerSummary[]>([]);
const showAdvanced = ref(false);
const saving = ref(false);
const testing = ref(false);
const result = ref<AgentTestResult | null>(null);

const form = reactive({
  transport: 'mcp' as AgentSettings['transport'],
  mcp: { ...MCP_DEFAULTS },
  apiProvider: 'gemini' as AgentApiProvider,
  model: '',
  baseUrl: '',
  apiKey: '',
  maxRounds: 40,
  maxEnhancePerRun: 5 as number | '', // '' = the field was cleared
});

const transportOptions = [
  { value: 'mcp' as const, label: 'MCP chat', icon: 'bot' as const, title: 'A chat tool of an MCP server, e.g. Gemini in your browser via TabBridge' },
  { value: 'api' as const, label: 'API', icon: 'lock' as const, title: 'A chat API with your key' },
];
const presetValue = computed(() => {
  const i = presets.value.findIndex((p) => p.server === form.mcp.server && p.chatTool === form.mcp.chatTool && p.imageTool === form.mcp.imageTool);
  return i >= 0 ? String(i) : 'custom';
});
const currentPreset = computed(() => presets.value[Number(presetValue.value)] ?? null);
const serverKnown = computed(() => !form.mcp.server || servers.value.some((s) => s.name === form.mcp.server));
const serverTools = computed(() => servers.value.find((s) => s.name === form.mcp.server)?.tools.map((t) => t.name) ?? []);
const keyHint = computed(() => view.value?.api?.keyHint ?? null);
const modelPlaceholder = computed(() => API_PROVIDERS.find((p) => p.value === form.apiProvider)?.model ?? 'model id');

function choosePreset(v: string) {
  result.value = null;
  if (v === 'custom') { showAdvanced.value = true; return; }
  const p = presets.value[Number(v)];
  if (p) Object.assign(form.mcp, { server: p.server, chatTool: p.chatTool, imageTool: p.imageTool });
}

function applyView(v: AgentSettingsView | null) {
  view.value = v;
  if (!v) return;
  form.transport = v.transport ?? 'mcp';
  form.mcp = { ...MCP_DEFAULTS, ...(v.mcp ?? {}) };
  if (v.api) { form.apiProvider = v.api.provider; form.model = v.api.model ?? ''; form.baseUrl = v.api.baseUrl ?? ''; }
  form.apiKey = '';
  form.maxRounds = v.maxRounds ?? 40;
  form.maxEnhancePerRun = v.maxEnhancePerRun ?? 5;
}

function settingsFromForm(): AgentSettings {
  const s: AgentSettings = {
    transport: form.transport,
    maxRounds: Math.max(1, Math.min(200, Math.round(Number(form.maxRounds) || 40))),
    maxCallsPerRound: view.value?.maxCallsPerRound,
    // Cleared = the default (main fills it in); 0 only when typed.
    maxEnhancePerRun: typeof form.maxEnhancePerRun === 'number' && Number.isFinite(form.maxEnhancePerRun) ? Math.max(0, Math.min(50, Math.round(form.maxEnhancePerRun))) : undefined,
  };
  if (form.mcp.server || form.transport === 'mcp') {
    s.mcp = { ...form.mcp, server: form.mcp.server.trim(), chatTool: form.mcp.chatTool.trim(), imageTool: form.mcp.imageTool.trim(),
      replyTimeoutSec: Number(form.mcp.replyTimeoutSec) || 240 };
  }
  if (form.transport === 'api' || form.model) {
    s.api = { provider: form.apiProvider, model: form.model.trim(), baseUrl: form.apiProvider === 'openai_compatible' ? form.baseUrl.trim() || undefined : undefined,
      apiKey: form.apiKey.trim() || undefined };
  }
  return s;
}

async function load() {
  api = await agent.getApi();
  if (!api) { unavailable.value = true; loaded.value = true; return; }
  try {
    const [v, p, list] = await Promise.all([api.agentSettingsGet(), api.agentPresets().catch(() => []), window.pebble.listMcpServers().catch(() => null)]);
    presets.value = p; servers.value = list?.servers ?? [];
    applyView(v);
    // Nothing saved yet: start from the first preset (e.g. Gemini via TabBridge).
    if (!v?.configured && !form.mcp.server && p[0]) choosePreset('0');
    showAdvanced.value = form.transport === 'mcp' && presetValue.value === 'custom' && !!form.mcp.server;
  } catch (e) { app.toast(`Could not read the agent settings: ${errText(e)}`, 'error', 5000); }
  finally { loaded.value = true; }
}
async function save() {
  if (!api) return;
  saving.value = true;
  try {
    const v = await api.agentSettingsSave(settingsFromForm());
    applyView(v);
    await agent.loadSettings();
    app.toast('Album agent settings saved.', 'success', 2000);
    emit('saved', v);
  } catch (e) { app.toast(errText(e), 'error', 6000); }
  finally { saving.value = false; }
}
async function test() {
  if (!api) return;
  testing.value = true; result.value = null;
  try { result.value = await api.agentSettingsTest(settingsFromForm()); }
  catch (e) { result.value = { ok: false, message: errText(e) }; }
  finally { testing.value = false; }
}
function openUrl(u: string) { void window.pebble.openExternal(u); }
onMounted(load);
defineExpose({ reload: load });
</script>

<template>
  <div v-if="!loaded" class="text-xs text-pebble-text-dim py-2">Loading…</div>
  <div v-else-if="unavailable" class="text-sm text-pebble-text-dim py-2">The album agent isn't available in this build.</div>
  <div v-else class="space-y-3">
    <AppSegmented v-model="form.transport" :options="transportOptions" />

    <!-- MCP chat -->
    <template v-if="form.transport === 'mcp'">
      <label class="block space-y-1">
        <span class="pa-label">Chat model</span>
        <select class="pa-input w-full" :value="presetValue" @change="choosePreset(($event.target as HTMLSelectElement).value)">
          <option v-for="(p, i) in presets" :key="i" :value="String(i)">{{ p.label }}</option>
          <option value="custom">Custom…</option>
        </select>
        <span v-if="currentPreset?.note" class="pa-hint block">{{ currentPreset.note }}</span>
      </label>
      <p v-if="!serverKnown" class="flex items-start gap-1.5 text-2xs text-pebble-warning">
        <AppIcon name="alert" :size="13" class="mt-px shrink-0" /><span>“{{ form.mcp.server }}” isn't in Pebble's MCP server list — add it under Connections.</span>
      </p>
      <p v-else-if="!presets.length && !form.mcp.server" class="pa-hint">No chat presets yet — add an MCP server (e.g. TabBridge) under Connections, or set it up under Advanced.</p>

      <button type="button" class="flex items-center gap-1 text-2xs text-pebble-text-dim hover:text-pebble-text" :aria-expanded="showAdvanced" @click="showAdvanced = !showAdvanced">
        <AppIcon name="chevron-right" :size="13" :class="['transition-transform', showAdvanced ? 'rotate-90' : '']" />Advanced
        <span v-if="!showAdvanced && form.mcp.server" class="text-pebble-text-off truncate">· {{ form.mcp.server }} · {{ form.mcp.chatTool || '?' }}</span>
      </button>
      <div v-if="showAdvanced" class="space-y-2 pl-4">
        <label class="block space-y-1">
          <span class="pa-label">Server</span>
          <select v-model="form.mcp.server" class="pa-input w-full">
            <option value="" disabled>Choose a server…</option>
            <option v-if="!serverKnown" :value="form.mcp.server">{{ form.mcp.server }} (not in the list)</option>
            <option v-for="s in servers" :key="s.name" :value="s.name">{{ s.name }}</option>
          </select>
        </label>
        <div class="flex gap-2">
          <label class="flex-1 min-w-0 space-y-1">
            <span class="pa-label">Chat tool</span>
            <input v-model="form.mcp.chatTool" list="agent-tools" class="pa-input w-full !py-1 font-mono text-xs" placeholder="Gemini__chat" spellcheck="false" />
          </label>
          <label class="flex-1 min-w-0 space-y-1">
            <span class="pa-label">Image tool <span class="text-pebble-text-off">(optional)</span></span>
            <input v-model="form.mcp.imageTool" list="agent-tools" class="pa-input w-full !py-1 font-mono text-xs" placeholder="Gemini__image" spellcheck="false" />
          </label>
          <datalist id="agent-tools"><option v-for="t in serverTools" :key="t" :value="t" /></datalist>
        </div>
        <label class="flex items-center gap-2">
          <span class="pa-label flex-1">Reply timeout (s)</span>
          <input v-model.number="form.mcp.replyTimeoutSec" type="number" min="30" max="900" step="10" class="pa-input w-20 !py-1 text-xs tabular-nums" />
        </label>
      </div>
    </template>

    <!-- API -->
    <template v-else>
      <label class="block space-y-1">
        <span class="pa-label">Provider</span>
        <select v-model="form.apiProvider" class="pa-input w-full">
          <option v-for="p in API_PROVIDERS" :key="p.value" :value="p.value">{{ p.label }}</option>
        </select>
      </label>
      <label class="block space-y-1">
        <span class="pa-label">Model</span>
        <input v-model="form.model" class="pa-input w-full font-mono text-xs" :placeholder="modelPlaceholder" spellcheck="false" />
      </label>
      <label v-if="form.apiProvider === 'openai_compatible'" class="block space-y-1">
        <span class="pa-label">Base URL</span>
        <input v-model="form.baseUrl" class="pa-input w-full font-mono text-xs" placeholder="https://your-host/v1" spellcheck="false" />
      </label>
      <label class="block space-y-1">
        <span class="pa-label">API key</span>
        <input v-model="form.apiKey" type="password" class="pa-input w-full font-mono text-xs" autocomplete="off" spellcheck="false"
               :placeholder="keyHint ? `Saved (${keyHint}) — leave blank to keep` : 'Paste your key'" />
      </label>
    </template>

    <label class="flex items-center gap-2">
      <span class="pa-label flex-1">Max rounds per request</span>
      <input v-model.number="form.maxRounds" type="number" min="1" max="200" step="1" class="pa-input w-20 !py-1 text-xs tabular-nums" />
    </label>
    <label class="flex items-center gap-2" title="How many pictures the agent may make with AI in one request (Image generation provider). 0 = never.">
      <span class="pa-label flex-1">Max AI pictures per request <span class="text-pebble-text-off">(0 = off)</span></span>
      <input v-model.number="form.maxEnhancePerRun" type="number" min="0" max="50" step="1" placeholder="5" class="pa-input w-20 !py-1 text-xs tabular-nums" />
    </label>

    <div class="flex items-center gap-1.5 pt-1">
      <AppButton size="sm" icon="save" :disabled="saving" @click="save">{{ saving ? 'Saving…' : 'Save' }}</AppButton>
      <AppButton size="sm" variant="secondary" :disabled="testing" title="Send one short message and wait for “OK”" @click="test">{{ testing ? 'Testing…' : 'Test' }}</AppButton>
    </div>
    <div v-if="testing" class="pa-hint">Waiting for the model's reply — a browser chat can take a while…</div>
    <div v-if="result" class="flex items-start gap-1.5 text-xs" :class="result.ok ? 'text-pebble-success' : 'text-pebble-danger'">
      <AppIcon :name="result.ok ? 'check-circle' : 'alert'" :size="14" class="mt-px shrink-0" />
      <span class="flex-1 min-w-0 break-words">{{ result.message }}<span v-if="result.elapsedMs != null" class="text-pebble-text-dim"> · {{ result.elapsedMs >= 10000 ? `${Math.round(result.elapsedMs / 1000)} s` : `${result.elapsedMs} ms` }}</span>
        <button v-if="result.chatUrl" type="button" class="ml-1 text-pebble-accent-soft hover:underline" @click="openUrl(result.chatUrl)">Open chat</button>
      </span>
    </div>
    <p v-if="view?.file" class="pa-hint"><span v-if="view.configured">Saved. </span><span class="font-mono break-all">{{ view.file }}</span></p>
  </div>
</template>
