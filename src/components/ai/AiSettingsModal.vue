<script setup lang="ts">
/**
 * AiSettingsModal — the ONE place for every AI feature's settings:
 *   Connections       Pebble's shared MCP server list (mcp-servers.json)
 *   Image generation  the image provider of AI Enhance + SVG Studio (ai-provider.json)
 *   Album agent       the chat model of the editor's AI chat (ai-agent.json)
 * Opened from the Welcome header, the AI chat panel's gear and the editor.
 * (AI Enhance embeds the same Image generation form in its side panel.)
 */
import { ref, watch } from 'vue';
import AppModal from '@/components/ui/AppModal.vue';
import AppTabs from '@/components/ui/AppTabs.vue';
import McpConnections from '@/components/ai/McpConnections.vue';
import ImageProviderSettings from '@/components/ai/ImageProviderSettings.vue';
import AgentSettingsSection from '@/components/agent/AgentSettingsSection.vue';

type AiSettingsTab = 'connections' | 'image' | 'agent';

const props = withDefaults(defineProps<{ open: boolean; tab?: AiSettingsTab }>(), { tab: 'agent' });
const emit = defineEmits<{ (e: 'update:open', v: boolean): void }>();

const TABS = [
  { id: 'connections', label: 'Connections', icon: 'bot' },
  { id: 'image', label: 'Image generation', icon: 'image' },
  { id: 'agent', label: 'Album agent', icon: 'sparkles' },
] as const;
const active = ref<AiSettingsTab>(props.tab);
watch(() => props.open, (o) => { if (o) active.value = props.tab; });
/** A server added/removed under Connections: the other tabs re-read the list when shown. */
const rev = ref(0);
</script>

<template>
  <AppModal :open="open" title="AI settings" width="560px" @update:open="emit('update:open', $event)">
    <div class="-mx-5 -mt-5 mb-4">
      <AppTabs v-model="active" :tabs="TABS" class="px-3" />
    </div>
    <!-- One fixed height for every tab, so the (centred) dialog doesn't jump when switching. -->
    <div class="h-[min(520px,56vh)] overflow-y-auto -mr-2 pr-2">
      <McpConnections v-if="active === 'connections'" @changed="rev++" />
      <ImageProviderSettings v-else-if="active === 'image'" :key="`img${rev}`" />
      <AgentSettingsSection v-else :key="`agent${rev}`" />
    </div>
  </AppModal>
</template>
