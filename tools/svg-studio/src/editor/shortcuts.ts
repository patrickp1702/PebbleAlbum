/**
 * shortcuts.ts — editor keyboard shortcuts + native-menu commands.
 *
 * Keys are ignored while focus is in an input / textarea / contenteditable.
 * The same command may arrive twice (a menu accelerator AND the page keydown);
 * `run()` drops a repeat of the same command from the other source within 300 ms.
 */
import { useDocStore, type ToolId } from '@studio/stores/doc';
import type { MenuCommand } from '@shared-studio/ipc';
import { studio } from '@studio/lib/api';
import { ed, zoomAt, fitView, setZoom } from './state';
import { TOOLS } from './tools';
import { deleteSelection, duplicate, group, ungroup, nudge, arrange } from './ops';
import { installClipboard, isTextField, menuCopy, menuPaste } from './clipboard';
import { deleteNodes, nudgeNodes } from './tools/node';

export type EditorCommand =
  | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'duplicate' | 'delete' | 'selectAll'
  | 'group' | 'ungroup' | 'zoomIn' | 'zoomOut' | 'zoomFit' | 'zoom100' | 'toggleXml'
  | 'front' | 'forward' | 'backward' | 'back';

let last = { cmd: '', src: '', t: 0 };

export function run(cmd: EditorCommand, src: 'key' | 'menu' | 'ui' = 'ui'): void {
  const now = performance.now();
  if (src !== 'ui' && last.cmd === cmd && last.src !== src && now - last.t < 300) return;
  last = { cmd, src, t: now };
  const doc = useDocStore();
  switch (cmd) {
    case 'undo': cancelGesture(); doc.undo(); break;
    case 'redo': cancelGesture(); doc.redo(); break;
    case 'cut': void menuCopy(true); break;
    case 'copy': void menuCopy(false); break;
    case 'paste': void menuPaste(); break;
    case 'duplicate': duplicate(); break;
    case 'delete': if (doc.tool === 'node' && ed.node.sel.length) deleteNodes(); else deleteSelection(); break;
    case 'selectAll': doc.selectAll(); break;
    case 'group': group(); break;
    case 'ungroup': ungroup(); break;
    case 'zoomIn': zoomAt(1.25); break;
    case 'zoomOut': zoomAt(0.8); break;
    case 'zoomFit': fitView(); break;
    case 'zoom100': setZoom(1); break;
    case 'toggleXml': doc.xmlOpen = !doc.xmlOpen; break;
    case 'front': case 'forward': case 'backward': case 'back': arrange(cmd); break;
  }
}

function cancelGesture(): void {
  const doc = useDocStore();
  TOOLS[doc.tool].cancel?.();
}

export function setTool(t: ToolId): void {
  const doc = useDocStore();
  if (doc.tool === t) return;
  doc.tool = t;
}

const LETTERS: Record<string, ToolId | 'poly'> = {
  v: 'select', a: 'node', p: 'pen', f: 'freehand', e: 'ellipse', r: 'rect', c: 'circle', y: 'poly',
  t: 'text', k: 'crop', x: 'scissors', h: 'pan', z: 'zoom',
};

function onKeyDown(e: KeyboardEvent): void {
  if (isTextField(e.target as Element) || isTextField(document.activeElement)) return;
  const doc = useDocStore();
  const mod = e.metaKey || e.ctrlKey;
  if (!mod && TOOLS[doc.tool].key?.(e)) { e.preventDefault(); return; }
  if (e.key === ' ' || e.code === 'Space') {
    if (!e.repeat) ed.spaceDown = true;
    e.preventDefault();
    return;
  }
  if (mod) {
    const k = e.key.toLowerCase();
    let cmd: EditorCommand | null = null;
    if (k === 'z' && !e.altKey) cmd = e.shiftKey ? 'redo' : 'undo';
    else if (k === 'y' && e.ctrlKey) cmd = 'redo';
    else if (k === 'd') cmd = 'duplicate';
    else if (k === 'g') cmd = e.shiftKey ? 'ungroup' : 'group';
    else if (k === 'a') cmd = 'selectAll';
    else if (e.code === 'BracketRight' || e.key === ']' || e.key === '}') cmd = e.shiftKey ? 'front' : 'forward';
    else if (e.code === 'BracketLeft' || e.key === '[' || e.key === '{') cmd = e.shiftKey ? 'back' : 'backward';
    else if (e.code === 'Equal' || k === '=' || k === '+') cmd = 'zoomIn';
    else if (e.code === 'Minus' || k === '-') cmd = 'zoomOut';
    else if (e.code === 'Digit0' || k === '0') cmd = 'zoomFit';
    else if (e.code === 'Digit1' || k === '1') cmd = 'zoom100';
    if (cmd) { e.preventDefault(); run(cmd, 'key'); }
    return;
  }
  if (e.altKey) return;
  switch (e.key) {
    case 'Delete': case 'Backspace': e.preventDefault(); run('delete', 'key'); return;
    case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
      e.preventDefault();
      const d = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0;
      const dy = e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0;
      if (doc.tool === 'node' && ed.node.sel.length) nudgeNodes(dx, dy); else nudge(dx, dy);
      return;
    }
    case 'Escape':
      if (doc.tool !== 'select') { doc.tool = 'select'; return; }
      if (doc.selection.length) doc.clearSelection();
      else if (doc.focus) { const f = doc.focus; doc.focus = null; doc.select(f); }
      return;
  }
  const letter = LETTERS[e.key.toLowerCase()];
  if (letter && !e.repeat) {
    e.preventDefault();
    if (letter === 'poly') setTool(ed.lastPolyTool);
    else if (letter === 'text' && e.shiftKey) setTool('textPath');
    else setTool(letter);
  }
}

function onKeyUp(e: KeyboardEvent): void {
  if (e.key === ' ' || e.code === 'Space') ed.spaceDown = false;
}

function onMenu(cmd: MenuCommand): void {
  const tf = isTextField(document.activeElement);
  switch (cmd) {
    case 'undo': case 'redo': case 'selectAll':
      if (tf) { document.execCommand(cmd); return; }
      run(cmd, 'menu'); return;
    case 'cut': case 'copy': case 'paste': case 'delete':
      if (tf) { document.execCommand(cmd); return; }
      run(cmd, 'menu'); return;
    case 'duplicate': case 'group': case 'ungroup': case 'zoomIn': case 'zoomOut': case 'zoomFit': case 'zoom100': case 'toggleXml':
      if (tf && cmd !== 'toggleXml' && !cmd.startsWith('zoom')) return;
      run(cmd, 'menu'); return;
    default: return; // file commands etc. belong to other areas
  }
}

/** Install key, clipboard and menu handlers. Returns the uninstaller. */
export function installShortcuts(): () => void {
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  const blur = () => { ed.spaceDown = false; };
  window.addEventListener('blur', blur);
  const offClip = installClipboard();
  const offMenu = studio?.onMenu?.(onMenu) ?? null;
  return () => {
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', blur);
    offClip();
    offMenu?.();
  };
}
