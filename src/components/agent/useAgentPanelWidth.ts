/**
 * useAgentPanelWidth.ts — width of the editor's AI chat panel (its own per-machine
 * preference, `agentPanelWidth`, default 360px). Same shape as useResizablePanel()
 * so the shared PanelResizeHandle drives it.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useUiPref } from '@/composables/useUiPref';
import type { useResizablePanel } from '@/composables/useResizablePanel';

const DEFAULT_W = 360;
const MIN_W = 300;
const ABS_MAX_W = 640;

export function useAgentPanelWidth(): ReturnType<typeof useResizablePanel> {
  const stored = useUiPref<number>('agentPanelWidth', DEFAULT_W);
  const winW = ref(window.innerWidth);
  const max = computed(() => Math.max(MIN_W, Math.min(ABS_MAX_W, Math.round(winW.value * 0.4))));
  const clamp = (v: number) => Math.round(Math.min(max.value, Math.max(MIN_W, Number.isFinite(v) ? v : DEFAULT_W)));
  const width = computed(() => clamp(stored.value));
  const dragging = ref(false);
  let startX = 0; let startW = 0;

  const onWinResize = () => { winW.value = window.innerWidth; };
  onMounted(() => window.addEventListener('resize', onWinResize));
  onBeforeUnmount(() => { window.removeEventListener('resize', onWinResize); dragging.value = false; });

  function onPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    startX = e.clientX; startW = width.value; dragging.value = true;
  }
  function onPointerMove(e: PointerEvent) { if (dragging.value) stored.value = clamp(startW + (startX - e.clientX)); }
  function onPointerUp(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
    dragging.value = false;
  }
  function reset() { stored.value = DEFAULT_W; }
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Delete' || e.key === 'Backspace') { e.stopPropagation(); e.preventDefault(); return; }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.stopPropagation(); e.preventDefault();
    stored.value = clamp(width.value + (e.key === 'ArrowLeft' ? 1 : -1) * (e.shiftKey ? 64 : 16));
  }
  return { width, min: MIN_W, max, dragging, onPointerDown, onPointerMove, onPointerUp, onKeyDown, reset };
}
