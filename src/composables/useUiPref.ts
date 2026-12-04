/**
 * useUiPref.ts — tiny persisted UI preference (panel width, collapsed tray,
 * collapsed sections…). Per-machine view state only: it lives in localStorage
 * under `pebble.ui.<key>`, never in the album file, and every read/write is
 * guarded so a blocked/cleared storage just falls back to the default.
 *
 * Refs created with the same key share ONE reactive value (module cache), so
 * two components reading `useUiPref('rightPanelWidth', 304)` stay in sync.
 */
import { effectScope, ref, watch, type Ref } from 'vue';

const PREFIX = 'pebble.ui.';
const cache = new Map<string, Ref<unknown>>();

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw == null) return fallback;
    const v = JSON.parse(raw) as unknown;
    // Keep the stored value only when it has the same basic type as the default.
    return (typeof v === typeof fallback && (v === null) === (fallback === null)) ? (v as T) : fallback;
  } catch { return fallback; }
}

export function useUiPref<T>(key: string, fallback: T): Ref<T> {
  const hit = cache.get(key);
  if (hit) return hit as Ref<T>;
  const r = ref(read(key, fallback)) as Ref<T>;
  // ⚠ Detached scope: a watch created during a component's setup is stopped
  // when that component unmounts — the cached ref would then silently stop
  // persisting for every later user (e.g. editor → Collage, or a tab remount).
  effectScope(true).run(() => {
    watch(r, (v) => { try { localStorage.setItem(PREFIX + key, JSON.stringify(v)); } catch { /* storage unavailable */ } }, { deep: true });
  });
  cache.set(key, r as Ref<unknown>);
  return r;
}
