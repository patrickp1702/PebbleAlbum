/**
 * paths.ts — the file paths the renderer may name back to the main process. Only paths
 * the main process itself obtained from an open/save dialog (or wrote) this session are
 * trusted for overwrite (saveSvg) and Reveal; a renderer-supplied path is never written
 * blindly.
 */
import path from 'node:path';

const known = new Set<string>();

export function rememberPath(p: string): void { known.add(path.resolve(p)); }
export function isKnownPath(p: string): boolean { return path.isAbsolute(p) && known.has(path.resolve(p)); }

/** `p` is `root` or inside it (no `..` escape). */
export function isInside(p: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
