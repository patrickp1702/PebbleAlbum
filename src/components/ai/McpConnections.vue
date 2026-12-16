<script setup lang="ts">
/**
 * McpConnections — Pebble's SHARED MCP server list (<PEBBLE_HOME>/mcp-servers.json),
 * used by AI Enhance's image tool, SVG Studio and the Album agent's chat tool.
 * One row per server (name · command · tool count), with reconnect (tools/list)
 * and remove; "Add" takes pasted JSON (Claude / Cursor style) or a command line.
 */
import { ref, computed, onMounted } from 'vue';
import { useAppStore } from '@/stores/appStore';
import type { McpServerSuggestion, McpServerSummary } from '@shared/ipc.types';
import AppButton from '@/components/ui/AppButton.vue';
import AppIconButton from '@/components/ui/AppIconButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { errText } from '@/components/ai/imageProviders';

const emit = defineEmits<{ changed: [] }>();
const app = useAppStore();

const servers = ref<McpServerSummary[]>([]);
const loading = ref(true);
const busy = ref<string | null>(null);
const open = ref<string | null>(null);
const confirmRemove = ref<string | null>(null);
const adding = ref(false);
const addText = ref('');
const addName = ref('');
const addBusy = ref(false);
const suggestion = ref<McpServerSuggestion | null>(null);
const results = ref<Record<string, { ok: boolean; message: string }>>({});

const showSuggestion = computed(() => !!suggestion.value && addText.value !== suggestion.value.text
  && !servers.value.some((s) => s.name === suggestion.value!.name));

async function load() {
  loading.value = true;
  try { servers.value = (await window.pebble.listMcpServers()).servers; }
  catch (e) { app.toast(`Could not read the MCP server list: ${errText(e)}`, 'error', 5000); }
  finally { loading.value = false; }
  if (!servers.value.length) startAdd();
}
async function startAdd() {
  adding.value = true;
  if (!suggestion.value) { try { suggestion.value = await window.pebble.suggestMcpServer(); } catch { suggestion.value = null; } }
  if (!addText.value && suggestion.value && !servers.value.some((s) => s.name === suggestion.value!.name)) addText.value = suggestion.value.text;
}
async function add() {
  addBusy.value = true;
  try {
    const added = await window.pebble.addMcpServer(addText.value, addName.value.trim() || undefined);
    adding.value = false; addText.value = ''; addName.value = '';
    await load();
    const first = added[0];
    if (first) app.toast(`Added "${first.name}" — ${first.tools.length} tool${first.tools.length === 1 ? '' : 's'}.`, 'success', 2500);
    emit('changed');
  } catch (e) {
    await load(); // it may have been added even though listing its tools failed
    app.toast(errText(e), 'error', 6000);
  } finally { addBusy.value = false; }
}
async function refresh(name: string) {
  busy.value = name;
  try {
    const s = await window.pebble.refreshMcpTools(name);
    const i = servers.value.findIndex((x) => x.name === name);
    if (i >= 0) servers.value.splice(i, 1, s);
    results.value = { ...results.value, [name]: { ok: true, message: `Connected — ${s.tools.length} tool${s.tools.length === 1 ? '' : 's'}` } };
    emit('changed');
  } catch (e) {
    results.value = { ...results.value, [name]: { ok: false, message: errText(e) } };
  } finally { busy.value = null; }
}
async function remove(name: string) {
  confirmRemove.value = null;
  try {
    servers.value = (await window.pebble.removeMcpServer(name)).servers;
    app.toast(`Removed "${name}" from Pebble's MCP servers.`, 'info', 2500);
    emit('changed');
  } catch (e) { app.toast(errText(e), 'error', 5000); }
}
onMounted(load);
</script>

<template>
  <div class="space-y-2">
    <div class="flex items-center gap-2">
      <span class="pa-section">MCP servers</span>
      <span class="text-2xs text-pebble-text-off tabular-nums">{{ servers.length || '' }}</span>
      <AppButton class="ml-auto" size="sm" variant="secondary" icon="plus" :disabled="adding" @click="startAdd">Add</AppButton>
    </div>

    <div v-if="loading" class="text-xs text-pebble-text-dim py-2">Loading…</div>
    <div v-else-if="!servers.length && !adding" class="text-xs text-pebble-text-dim py-2">No servers yet.</div>

    <ul v-if="servers.length" class="rounded-md border border-pebble-border divide-y divide-pebble-border">
      <li v-for="s in servers" :key="s.name" class="px-2 py-1.5">
        <div class="flex items-center gap-2">
          <button type="button" class="flex items-center gap-1.5 min-w-0 flex-1 text-left" :aria-expanded="open === s.name" @click="open = open === s.name ? null : s.name">
            <AppIcon name="chevron-right" :size="12" :class="['shrink-0 transition-transform text-pebble-text-dim', open === s.name ? 'rotate-90' : '']" />
            <span class="text-sm font-medium truncate">{{ s.name }}</span>
            <span class="text-2xs text-pebble-text-off shrink-0 tabular-nums" :title="s.toolsAt ? `Tool list from ${new Date(s.toolsAt).toLocaleString()}` : 'Tools not listed yet'">{{ s.tools.length }} tools</span>
          </button>
          <template v-if="confirmRemove === s.name">
            <span class="text-2xs text-pebble-text-dim">Remove?</span>
            <AppButton size="sm" variant="danger" @click="remove(s.name)">Remove</AppButton>
            <AppButton size="sm" variant="ghost" @click="confirmRemove = null">Cancel</AppButton>
          </template>
          <template v-else>
            <AppIconButton icon="rotate-cw" size="sm" :label="busy === s.name ? 'Connecting…' : 'Test: connect and list tools'" :disabled="busy === s.name" @click="refresh(s.name)" />
            <AppIconButton icon="trash" size="sm" label="Remove from Pebble" @click="confirmRemove = s.name" />
          </template>
        </div>
        <div v-if="results[s.name]" class="flex items-start gap-1.5 pl-5 pt-0.5 text-2xs" :class="results[s.name].ok ? 'text-pebble-success' : 'text-pebble-danger'">
          <AppIcon :name="results[s.name].ok ? 'check-circle' : 'alert'" :size="12" class="mt-px shrink-0" /><span class="break-words min-w-0">{{ results[s.name].message }}</span>
        </div>
        <div v-if="open === s.name" class="pl-5 pt-1 space-y-1">
          <div class="font-mono text-2xs text-pebble-text-dim break-all">{{ s.command }} {{ s.args.join(' ') }}</div>
          <div v-if="s.envKeys.length" class="text-2xs text-pebble-text-off">env: {{ s.envKeys.join(', ') }}</div>
          <div v-if="s.tools.length" class="flex flex-wrap gap-1">
            <span v-for="t in s.tools" :key="t.name" class="pa-chip !bg-pebble-surface-2 !text-pebble-text-dim font-mono" :title="t.description">{{ t.name }}</span>
          </div>
        </div>
      </li>
    </ul>

    <!-- Add server: paste JSON or a command line -->
    <div v-if="adding" class="space-y-1.5 rounded-md border border-pebble-border bg-pebble-surface-2 p-2">
      <div class="flex items-center">
        <span class="pa-label">Add MCP server</span>
        <button v-if="servers.length" type="button" class="ml-auto text-2xs text-pebble-text-dim hover:text-pebble-text" @click="adding = false">Cancel</button>
      </div>
      <textarea v-model="addText" class="pa-input w-full min-h-[76px] resize-y font-mono text-2xs leading-snug" spellcheck="false"
                placeholder='{"my-server": {"command": "node", "args": ["/path/server.js"], "env": {}}}  — or a command line: bash ~/x.sh --stdio' />
      <p v-if="showSuggestion" class="pa-hint">
        Found <b class="text-pebble-text">{{ suggestion!.name }}</b> in {{ suggestion!.source }}.
        <button type="button" class="text-pebble-accent-soft hover:underline" @click="addText = suggestion!.text">Use it</button>
      </p>
      <div class="flex items-center gap-1.5">
        <input v-model="addName" class="pa-input flex-1 min-w-0 !py-1 text-xs" placeholder="Name (optional)" spellcheck="false" />
        <AppButton size="sm" icon="plus" :disabled="addBusy || !addText.trim()" @click="add">{{ addBusy ? 'Connecting…' : 'Add' }}</AppButton>
      </div>
    </div>
  </div>
</template>
