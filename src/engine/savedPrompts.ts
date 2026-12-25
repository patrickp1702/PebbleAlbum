/**
 * savedPrompts.ts — the user's named AI prompts ("Saved prompts"), pure logic.
 * -----------------------------------------------------------------------------
 * App-wide (not per album): the main process keeps them in `<Pebble>/saved-prompts.json`
 * (electron/ipc/prompts.ipc.ts) and applies these functions under its write lock; the
 * renderer only shows them (components/enhance/SavedPrompts.vue).
 *
 * Only the text the user TYPED is saved — never the identity paragraph or anything else
 * Pebble appends when it sends the request. Names are unique, compared without case and
 * extra spaces; saving or renaming onto a taken name needs `overwrite`.
 */
import type { SavedPrompt, SavedPromptResult } from '@shared/ipc.types';

export const PROMPT_NAME_MAX = 60;
export const PROMPT_TEXT_MAX = 8000;
export const PROMPTS_MAX = 500;

/** "  Golden   hour " → "Golden hour" (one line, ≤ 60 characters). */
export function cleanPromptName(name: unknown): string {
  return String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, PROMPT_NAME_MAX).trim();
}
/** The comparison key of a name: case and spacing don't make two names different. */
export function nameKey(name: unknown): string { return cleanPromptName(name).toLowerCase(); }
/** The text as typed, minus leading/trailing blank space. */
export function cleanPromptText(text: unknown): string { return String(text ?? '').replace(/\r\n?/g, '\n').trim(); }

/** Why a name/text pair can't be saved, or '' when it can. */
export function validatePrompt(name: unknown, text: unknown): string {
  if (!cleanPromptName(name)) return 'Give the prompt a name.';
  const t = cleanPromptText(text);
  if (!t) return 'The prompt is empty — type it first.';
  if (t.length > PROMPT_TEXT_MAX) return `The prompt is too long (max ${PROMPT_TEXT_MAX} characters).`;
  return '';
}

/** A suggested name for a new prompt: its first few words. */
export function suggestName(text: unknown): string {
  const words = cleanPromptText(text).replace(/\s+/g, ' ').split(' ').filter(Boolean).slice(0, 5).join(' ');
  return cleanPromptName(words.replace(/[.,;:!?]+$/, ''));
}

const newId = () => `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Sorted by name (the picker's order). */
export function sortPrompts(list: readonly SavedPrompt[]): SavedPrompt[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
}

/**
 * The file's contents → a clean list: entries without a name or text dropped, names cleaned,
 * duplicate names (or ids) merged — the most recently updated one wins. Never throws.
 */
export function parseSavedPrompts(raw: unknown): SavedPrompt[] {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { prompts?: unknown }).prompts) ? (raw as { prompts: unknown[] }).prompts : [];
  const byName = new Map<string, SavedPrompt>();
  const ids = new Set<string>();
  for (const e of arr) {
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    const name = cleanPromptName(o.name);
    const text = cleanPromptText(o.text);
    if (!name || !text || text.length > PROMPT_TEXT_MAX) continue;
    const now = new Date(0).toISOString();
    const p: SavedPrompt = {
      id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : newId(),
      name, text,
      createdAt: typeof o.createdAt === 'string' ? o.createdAt : now,
      updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : typeof o.createdAt === 'string' ? o.createdAt : now,
    };
    const prev = byName.get(nameKey(name));
    if (prev && Date.parse(prev.updatedAt) >= Date.parse(p.updatedAt)) continue;
    if (prev) ids.delete(prev.id);
    if (ids.has(p.id)) p.id = newId();
    ids.add(p.id);
    byName.set(nameKey(name), p);
  }
  return sortPrompts([...byName.values()]).slice(0, PROMPTS_MAX);
}

/** Save `text` under `name`. A taken name → `exists` unless `overwrite` (keeps that entry's id). */
export function addPrompt(list: readonly SavedPrompt[], name: unknown, text: unknown, opts: { overwrite?: boolean; now?: string } = {}): SavedPromptResult {
  const err = validatePrompt(name, text);
  if (err) return { ok: false, reason: 'invalid', message: err, prompts: [...list] };
  const n = cleanPromptName(name); const t = cleanPromptText(text);
  const now = opts.now ?? new Date().toISOString();
  const taken = list.find((p) => nameKey(p.name) === nameKey(n));
  if (taken && !opts.overwrite) return { ok: false, reason: 'exists', message: `A prompt named “${taken.name}” already exists.`, existing: taken, prompts: [...list] };
  if (!taken && list.length >= PROMPTS_MAX) return { ok: false, reason: 'invalid', message: `You have ${PROMPTS_MAX} saved prompts — delete some first.`, prompts: [...list] };
  const saved: SavedPrompt = taken ? { ...taken, name: n, text: t, updatedAt: now } : { id: newId(), name: n, text: t, createdAt: now, updatedAt: now };
  return { ok: true, saved, prompts: sortPrompts([...list.filter((p) => p !== taken), saved]) };
}

/** Rename by id. Onto another prompt's name → `exists` unless `overwrite` (that prompt is replaced). */
export function renamePrompt(list: readonly SavedPrompt[], id: string, newName: unknown, opts: { overwrite?: boolean; now?: string } = {}): SavedPromptResult {
  const me = list.find((p) => p.id === id);
  if (!me) return { ok: false, reason: 'missing', message: 'That prompt no longer exists.', prompts: [...list] };
  const n = cleanPromptName(newName);
  if (!n) return { ok: false, reason: 'invalid', message: 'Give the prompt a name.', prompts: [...list] };
  const other = list.find((p) => p.id !== id && nameKey(p.name) === nameKey(n));
  if (other && !opts.overwrite) return { ok: false, reason: 'exists', message: `A prompt named “${other.name}” already exists.`, existing: other, prompts: [...list] };
  const saved: SavedPrompt = { ...me, name: n, updatedAt: opts.now ?? new Date().toISOString() };
  return { ok: true, saved, prompts: sortPrompts(list.filter((p) => p !== me && p !== other).concat(saved)) };
}

/** Delete by id (a missing id changes nothing). */
export function removePrompt(list: readonly SavedPrompt[], id: string): SavedPromptResult {
  const me = list.find((p) => p.id === id);
  return me ? { ok: true, saved: me, prompts: list.filter((p) => p !== me) } : { ok: false, reason: 'missing', message: 'That prompt no longer exists.', prompts: [...list] };
}

/** The picker's search: every word must appear in the name or the text. */
export function searchPrompts(list: readonly SavedPrompt[], query: string): SavedPrompt[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...list];
  return list.filter((p) => { const hay = `${p.name}\n${p.text}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
}
