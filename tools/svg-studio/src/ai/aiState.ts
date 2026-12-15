/**
 * aiState.ts — renderer state shared by the ai/ components (chat, trace preview, header,
 * Add-to-Pebble dialog, export panel). A plain reactive singleton: none of it is part of
 * the document, so it does not live in the doc store.
 */
import { reactive } from 'vue';
import type { ArtKind, ArtStyle, PebbleTarget, SourceImage, StudioProviderInfo, TraceOptions } from '@shared-studio/ipc';
import artColors from '@/config/artColors.json';

export interface ChatUser { id: number; role: 'user'; text: string; kind: ArtKind; style: ArtStyle; mock?: boolean }
export interface ChatResult {
  id: number;
  role: 'result';
  pending: boolean;
  kind: ArtKind;
  style: ArtStyle;
  /** The user's words (file-name / label suggestion). */
  prompt: string;
  source: SourceImage | null;
  error: string | null;
  /** Last trace options used in this card (kept when the card re-renders). */
  options?: TraceOptions;
}
export type ChatEntry = ChatUser | ChatResult;

export const ai = reactive({
  provider: null as StudioProviderInfo | null,
  entries: [] as ChatEntry[],
  status: '' as string,
  busy: false,
  /** The AI chat the conversation continues (set from the last result; null = the next message starts a new chat). */
  chatId: null as string | null,
  /** Last generated/traced kind → Add-to-Pebble default target. */
  lastKind: 'sticker' as ArtKind,
  /** Last prompt (a name suggestion for files). */
  lastPrompt: '',
  addDialog: { open: false, svg: null as string | null, target: null as PebbleTarget | null },
  export: { pngWidth: 2048, pngTransparent: true, pngBackground: '#ffffff', jpegWidth: 2048, jpegBackground: '#ffffff' },
  lastSaved: null as { path: string; name: string; what: string } | null,
});

/** The chat composer's kind + style chips (also the trace defaults of an uploaded image). */
export const composer = reactive({ kind: 'sticker' as ArtKind, style: 'gold' as ArtStyle });

let seq = 0;
/** Unique across restarts too (chat cards come back from the session). */
export const nextId = (): number => (seq = Math.max(seq + 1, Date.now()));

export function targetForKind(kind: ArtKind): PebbleTarget {
  return kind === 'corner' ? 'corner' : kind === 'frame' ? 'frame' : 'sticker';
}

/** Pebble's gold family (lower-case hex), for "Gold art" detection. */
export const GOLD_FAMILY = new Set((artColors.goldFamily as string[]).map((h) => h.toLowerCase()));

/** The SVG is drawn in Pebble's gold family (a gold gradient or gold fills). */
export function looksGold(svg: string): boolean {
  const hexes = (svg.match(/#[0-9a-f]{6}\b/gi) || []).map((h) => h.toLowerCase());
  if (!hexes.length) return false;
  const gold = hexes.filter((h) => GOLD_FAMILY.has(h)).length;
  return gold >= 2 && gold / hexes.length >= 0.6;
}

/** "rose corner with lilies" → "rose-corner-with-lilies" (file-name friendly). */
export function slugify(s: string, fallback = 'traced'): string {
  const out = String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 6).join('-');
  return out || fallback;
}

/** "rose corner with lilies" → "Rose corner with lilies" (display name, ≤ 40 chars). */
export function displayName(s: string, fallback: string): string {
  const t = String(s || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  return t ? t[0].toUpperCase() + t.slice(1) : fallback;
}

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function errText(e: unknown): string {
  const m = String((e as Error)?.message ?? e ?? 'Unknown error');
  // Electron prefixes rejected invokes with "Error invoking remote method 'x': Error: …".
  return m.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}
