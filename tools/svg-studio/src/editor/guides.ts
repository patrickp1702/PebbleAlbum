/**
 * guides.ts — user guides dragged out of the rulers (ed.userGuides, user units, editor-session
 * only). Drag from a ruler to make one, drag a guide to move it, drag it back onto its ruler
 * (or out of the canvas) to delete it. Snapping picks them up via snapTargets (snap.ts).
 */
import { useDocStore } from '@studio/stores/doc';
import { ed, clientToUser, clientToScreen, type Guide } from './state';

/** Start dragging: `axis` 'x' = a vertical guide (from the left ruler), 'y' = horizontal (top ruler). */
export function beginGuideDrag(axis: 'x' | 'y', e: PointerEvent, existing?: Guide): void {
  e.preventDefault();
  e.stopPropagation();
  const doc = useDocStore();
  const g: Guide = existing ?? (axis === 'x' ? { x: clientToUser(e.clientX, e.clientY).x } : { y: clientToUser(e.clientX, e.clientY).y });
  if (!existing) ed.userGuides.push(g);
  ed.dragging = true;
  const snap = (v: number) => (doc.snapping.enabled && doc.snapping.pixel ? Math.round(v) : Math.round(v * 100) / 100);
  const outside = (ev: PointerEvent) => {
    const s = clientToScreen(ev.clientX, ev.clientY);
    return axis === 'x' ? s.x < 0 || s.x > ed.vw : s.y < 0 || s.y > ed.vh;
  };
  const move = (ev: PointerEvent) => {
    const u = clientToUser(ev.clientX, ev.clientY);
    const i = ed.userGuides.indexOf(g);
    const target = outside(ev) ? null : snap(axis === 'x' ? u.x : u.y);
    if (target === null) { doc.setStatus('Release to delete the guide'); return; }
    if (i >= 0) { if (axis === 'x') g.x = target; else g.y = target; }
    doc.setStatus(`Guide ${axis === 'x' ? 'x' : 'y'} = ${target}`);
  };
  const up = (ev: PointerEvent) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    ed.dragging = false;
    doc.setStatus('');
    if (outside(ev)) { const i = ed.userGuides.indexOf(g); if (i >= 0) ed.userGuides.splice(i, 1); }
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}
