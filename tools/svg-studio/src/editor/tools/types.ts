/** Tool contract: the canvas routes pointer/key events to the active tool. */
import type { Pt } from '../pathData';

export interface PointerCtx {
  e: PointerEvent | MouseEvent;
  /** viewport-local screen px */
  s: Pt;
  /** root user units */
  u: Pt;
  /** the DOM element under the pointer at pointerdown (handles carry data-* attributes) */
  target: Element | null;
}

export interface Tool {
  cursor?: () => string;
  /** button pressed */
  down?(c: PointerCtx): void;
  /** pointer moved while pressed */
  drag?(c: PointerCtx): void;
  /** pointer moved, nothing pressed */
  hover?(c: PointerCtx): void;
  up?(c: PointerCtx): void;
  dblclick?(c: PointerCtx): void;
  /** Return true when the key was consumed (Enter / Escape / Delete …). */
  key?(e: KeyboardEvent): boolean;
  /** Tool switched away / gesture aborted. */
  cancel?(): void;
}

export const DRAG_PX = 3;
