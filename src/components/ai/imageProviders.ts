/**
 * imageProviders.ts — renderer-side defaults of the image-generation providers
 * (AI Enhance / SVG Studio), shared by ai/ImageProviderSettings.vue and EnhanceView.
 *
 * Form defaults per provider (placeholders / prefill only). A renderer-side copy of
 * PROVIDER_DEFAULTS in mcp/enhance/providerConfig.mjs — that module imports node:fs
 * and cannot load in the renderer. The main process re-normalises on save, so the
 * .mjs table stays authoritative; keep the two in step.
 */
import type { AiApiProviderKind, AiProviderStatus } from '@shared/ipc.types';

export const PROVIDERS: Record<AiApiProviderKind, { label: string; model: string; baseUrl: string; size: string; quality: string; mask: boolean }> = {
  openai: { label: 'OpenAI Images', model: 'gpt-image-2.5-sunburst', baseUrl: 'https://api.openai.com/v1', size: 'auto', quality: 'high', mask: true },
  gemini: { label: 'Google Gemini (image)', model: 'gemini-3.1-flash-image', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', size: '', quality: '', mask: false },
  openai_compatible: { label: 'OpenAI-compatible endpoint', model: '', baseUrl: '', size: 'auto', quality: '', mask: true },
  mock: { label: 'Mock (offline test)', model: 'mock', baseUrl: '', size: '', quality: '', mask: true },
};
export const PROVIDER_KINDS = Object.keys(PROVIDERS) as AiApiProviderKind[];

/** One-line summary of the saved image provider ('' when none is saved). */
export function providerLabel(st: AiProviderStatus | null | undefined): string {
  if (!st?.configured) return '';
  if (st.provider === 'mcp') return `MCP · ${st.mcpServer} · ${st.mcpTool}`;
  return PROVIDERS[st.provider as AiApiProviderKind]?.label ?? st.provider ?? '';
}

export function errText(e: unknown): string {
  return String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}
