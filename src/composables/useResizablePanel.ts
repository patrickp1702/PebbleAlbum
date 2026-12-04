/**
 * useResizablePanel.ts — width state + drag/keyboard logic for the right-hand
 * properties panel, shared by the album editor, Collage and Pixart views.
 *
 * The width is per-machine VIEW state (useUiPref key `rightPanelWidth`, one
 * shared key so all three views agree). It is deliberately NOT an album
 * capability: it never touches the .pebble file, so — despite docs/MCP.md's
 * "UI features need MCP tools" rule — there is no MCP tool for it.
 *
 * Default 304px (the original fixed width) is also the minimum; the maximum is
 * min(720, 55% of the window) and is re-applied whenever the window resizes.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useUiPref } from '@/composables/useUiPref';

export const PANEL_DEFAULT_W = 304;
export const PANEL_MIN_W = 304;
const PANEL_ABS_MAX_W = 720;

export function useResizablePanel() {
  const stored = useUiPref<number>('rightPanelWidth', PANEL_DEFAULT_W);
  const winW = ref(typeof window === 'undefined' ? 1440 : window.innerWidth);
  const max = computed(() => Math.max(PANEL_MIN_W, Math.min(PANEL_ABS_MAX_W, Math.round(winW.value * 0.55))));
  const clamp = (v: number) => Math.round(Math.min(max.value, Math.max(PANEL_MIN_W, Number.isFinite(v) ? v : PANEL_DEFAULT_W)));
  // Effective width: the stored preference clamped to the current window, so a
  // wide panel shrinks on a small window without forgetting the preference.
  const width = computed(() => clamp(stored.value));
  const min = PANEL_MIN_W;
  const dragging = ref(false);

  let startX = 0, startW = 0;
  let prevCursor = '', prevSelect = '';

  function onWinResize() { winW.value = window.innerWidth; }
  onMounted(() => window.addEventListener('resize', onWinResize));
  onBeforeUnmount(() => { window.removeEventListener('resize', onWinResize); endDrag(); });

  function endDrag() {
    if (!dragging.value) return;
    dragging.value = false;
    document.body.style.cursor = prevCursor;
    document.body.style.userSelect = prevSelect;
  }

  function onPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    startX = e.clientX; startW = width.value;
    dragging.value = true;
    prevCursor = document.body.style.cursor; prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }
  function onPointerMove(e: PointerEvent) {
    if (!dragging.value) return;
    stored.value = clamp(startW + (startX - e.clientX)); // dragging LEFT widens
  }
  function onPointerUp(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
    endDrag();
  }
  function reset() { stored.value = PANEL_DEFAULT_W; }
  function onKeyDown(e: KeyboardEvent) {
    // Delete/Backspace on the focused handle must not delete the selected photo.
    if (e.key === 'Delete' || e.key === 'Backspace') { e.stopPropagation(); e.preventDefault(); return; }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    // The editor's window keydown turns arrows into page-turns; the handle owns them.
    e.stopPropagation(); e.preventDefault();
    const step = e.shiftKey ? 64 : 16;
    stored.value = clamp(width.value + (e.key === 'ArrowLeft' ? step : -step));
  }

  return { width, min, max, dragging, onPointerDown, onPointerMove, onPointerUp, onKeyDown, reset };
}
