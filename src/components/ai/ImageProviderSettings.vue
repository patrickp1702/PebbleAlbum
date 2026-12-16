<script setup lang="ts">
/**
 * ImageProviderSettings — the image-generation provider used by AI Enhance and SVG
 * Studio (<PEBBLE_HOME>/ai-provider.json, written by the main process, mode 0600):
 *   API key tab   OpenAI / Gemini / OpenAI-compatible / mock, model, key, base URL…
 *   MCP tab       an image tool of a server in Pebble's shared MCP server list
 * with Save, Test connection, Sample (one real tiny edit) and Clear.
 * Moved here from EnhanceView so the shared AI settings modal (ai/AiSettingsModal)
 * and AI Enhance show the SAME form. Emits `status` whenever the saved state changes.
 */
import { ref, reactive, computed, watch, onMounted } from 'vue';
import { useAppStore } from '@/stores/appStore';
import type {
  AiApiProviderKind, AiProviderConfig, AiProviderStatus, AiProviderTestResult, McpProviderSettings,
  McpServerSuggestion, McpServerSummary, McpToolSchemaProp,
} from '@shared/ipc.types';
import AppButton from '@/components/ui/AppButton.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppModal from '@/components/ui/AppModal.vue';
import AppSegmented from '@/components/ui/AppSegmented.vue';
import { PROVIDERS, PROVIDER_KINDS, providerLabel, errText } from '@/components/ai/imageProviders';

const emit = defineEmits<{ status: [AiProviderStatus | null] }>();
const app = useAppStore();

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
const savedLabel = computed(() => providerLabel(providerStatus.value));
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

watch(providerStatus, (s) => emit('status', s));
onMounted(() => { void loadProviderForm(); });
defineExpose({ reload: loadProviderForm });
</script>

<template>
  <div class="space-y-2">
    <div class="flex justify-end"><div class="w-44"><AppSegmented v-model="providerTab" :options="providerTabs" /></div></div>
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
