/**
 * fontLoader.ts — make sure the bundled webfonts (src/assets/fonts.css) are
 * decoded before Fabric measures/draws text or an export rasterises a page.
 * Canvas text silently falls back to a system font if the face isn't loaded yet.
 */
import fontsData from '@/config/fonts.json';

interface FontEntry { family: string; weights?: string[]; italic?: boolean }

const ALL: FontEntry[] = (fontsData as { fonts: FontEntry[] }).fonts;
const inflight = new Map<string, Promise<void>>();

function loadFamily(entry: FontEntry): Promise<void> {
  const cached = inflight.get(entry.family);
  if (cached) return cached;
  const q = `"${entry.family}"`;
  const specs: string[] = [`400 48px ${q}`];
  for (const w of entry.weights ?? []) if (w !== '400') specs.push(`${w} 48px ${q}`);
  if (entry.italic) specs.push(`italic 400 48px ${q}`, `italic 300 48px ${q}`);
  const p = Promise.all(specs.map((s) => document.fonts.load(s, 'Aa Éé'))).then(() => undefined)
    .catch(() => undefined); // a missing face must never block rendering
  inflight.set(entry.family, p);
  return p;
}

/** Load the given families (default: every family in fonts.json). Cached per family. */
export async function ensureFontsLoaded(families?: string[]): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return;
  const wanted = families
    ? families.map((f) => ALL.find((e) => e.family === f) ?? { family: f })
    : ALL;
  await Promise.all(wanted.map(loadFamily));
}
