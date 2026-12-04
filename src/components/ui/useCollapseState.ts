/**
 * useCollapseState — remembered open/closed state for a panel's collapsible
 * sections (see CollapsibleSection.vue). Stored per machine via useUiPref as
 * `{ [id]: collapsed }`; an id never toggled falls back to `defaultOpen(id)`,
 * so defaults can change later without a migration. View state only — never
 * written to the album file.
 */
import { useUiPref } from '@/composables/useUiPref';

export function useCollapseState(prefKey: string, defaultOpen: (id: string) => boolean = () => true) {
  const collapsed = useUiPref<Record<string, boolean>>(prefKey, {});
  function isOpen(id: string): boolean {
    const v = collapsed.value[id];
    return typeof v === 'boolean' ? !v : defaultOpen(id);
  }
  function toggle(id: string): void {
    collapsed.value = { ...collapsed.value, [id]: isOpen(id) };
  }
  return { isOpen, toggle };
}
