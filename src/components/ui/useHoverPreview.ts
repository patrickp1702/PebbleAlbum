/**
 * useHoverPreview — drives HoverPreview.vue: a floating preview card for
 * name-only tiles ("what does 'Scallop Fan' look like?") without spending
 * panel space on permanent thumbnails.
 *
 *  - Mouse: shows after a short delay (DELAY ms). Once a card has been shown,
 *    moving to the next tile within WARM_MS switches instantly (tooltip
 *    "warm-up" convention), so scanning a row of tiles feels immediate.
 *  - Keyboard: shows on :focus-visible only, so a mouse click (which also
 *    focuses the button) doesn't re-open it.
 *  - Hides on leave/blur and on any scroll (the anchor would move away).
 *
 * `resolve(key)` produces the image lazily (cached by the caller); a stale
 * result (user already moved on) is ignored, and a failure just leaves the
 * card showing the name.
 */
import { reactive, onBeforeUnmount } from 'vue';

export interface HoverPreviewState {
  anchor: HTMLElement | null;
  label: string;
  src: string | null;
  failed: boolean;
}

const DELAY = 250;
const WARM_MS = 400;

export function useHoverPreview(resolve: (key: string) => Promise<string | null> | string | null) {
  const state = reactive<HoverPreviewState>({ anchor: null, label: '', src: null, failed: false });
  let timer: ReturnType<typeof setTimeout> | null = null;
  let warmUntil = 0;
  let current = '';

  const onScroll = () => hide();
  // A tile removed while hovered/focused (search filtered it out, its group
  // collapsed) fires no mouseleave/blur — poll cheaply while a card is up.
  let watchdog: ReturnType<typeof setInterval> | null = null;
  const startWatchdog = () => { if (!watchdog) watchdog = setInterval(() => { if (state.anchor && !state.anchor.isConnected) hide(); }, 250); };

  function open(el: HTMLElement, key: string, label: string) {
    current = key;
    state.anchor = el; state.label = label; state.src = null; state.failed = false;
    window.addEventListener('scroll', onScroll, true);
    startWatchdog();
    Promise.resolve()
      .then(() => resolve(key))
      .then((url) => {
        if (current !== key) return;
        if (url) state.src = url; else state.failed = true;
      })
      .catch(() => { if (current === key) state.failed = true; });
  }

  function show(el: HTMLElement, key: string, label: string) {
    if (timer) clearTimeout(timer);
    if (state.anchor || performance.now() < warmUntil) { open(el, key, label); return; }
    timer = setTimeout(() => { timer = null; open(el, key, label); }, DELAY);
  }

  function hide() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (state.anchor) warmUntil = performance.now() + WARM_MS;
    state.anchor = null; current = '';
    window.removeEventListener('scroll', onScroll, true);
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
  }

  /** Listeners to spread on a tile: `v-bind="preview.bind(id, label)"`. */
  function bind(key: string, label: string) {
    return {
      onMouseenter: (e: MouseEvent) => show(e.currentTarget as HTMLElement, key, label),
      onMouseleave: hide,
      onFocus: (e: FocusEvent) => {
        const el = e.currentTarget as HTMLElement;
        if (el.matches(':focus-visible')) show(el, key, label);
      },
      onBlur: hide,
    };
  }

  onBeforeUnmount(hide);
  return { state, bind, hide };
}
