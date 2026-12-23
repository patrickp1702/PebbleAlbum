/**
 * trayPopover.ts — place a popover that belongs to a button in the bottom tray.
 * The tray clips its content (overflow: hidden), so a popover positioned inside it
 * (absolute, above the button) is cut off and never seen. Callers render the popover
 * with <Teleport to="body"> and this fixed position: just above the button, left-aligned
 * with it, kept inside the window.
 */
import { ref, type Ref } from 'vue';

export function useTrayPopover(anchor: Ref<HTMLElement | null>, width: number) {
  const style = ref<Record<string, string>>({});
  /** Measure the button now (call when opening). */
  function place(): void {
    const r = anchor.value?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    style.value = {
      position: 'fixed',
      left: `${left}px`,
      bottom: `${Math.max(8, window.innerHeight - r.top + 4)}px`,
      maxHeight: `${Math.max(160, r.top - 16)}px`,
    };
  }
  return { style, place };
}
