/**
 * facePhotos.ts — the photo editor's FACE PHOTOS: photos added only to take faces from
 * (Faces tab of the page panel; Blend → Faces uses them). Never placed on the page.
 *
 * One list per editing session (the photo editor holds one in-memory page): Pixart starts
 * empty; Blend Studio / Image Editor start with the original(s) the AI picture was made
 * from. Paths are relative to the page's sourceFolder; their ImageRecords are kept in the
 * in-memory project's registry (thumbnails, sizes).
 */
import { ref } from 'vue';
import { useProjectStore } from '@/stores/projectStore';
import type { ImageRecord } from '@shared/pebble.types';

export const facePhotos = ref<string[]>([]);

export function setFacePhotos(rels: string[]): void {
  facePhotos.value = [...new Set(rels.filter(Boolean))];
}

export function removeFacePhoto(rel: string): void {
  facePhotos.value = facePhotos.value.filter((r) => r !== rel);
}

/** Make sure the project knows these files (registry records for thumbnails / sizes). */
async function register(folder: string, rels: string[]): Promise<void> {
  const project = useProjectStore();
  const reg = project.project?.imageRegistry;
  if (!reg) return;
  const missing = rels.filter((r) => !reg.some((x) => x.relativePath === r));
  if (!missing.length) return;
  const recs = await window.pebble.enhanceRecords(folder, missing);
  for (const r of recs) if (!reg.some((x) => x.relativePath === r.relativePath)) reg.push({ ...r, parsedLabels: r.parsedLabels ?? {}, usedOnPages: [] } as ImageRecord);
}

/** Ask for photos (file dialog) and add them to the list. Returns the added paths. */
export async function pickFacePhotos(): Promise<string[]> {
  const folder = useProjectStore().meta?.sourceFolder;
  if (!folder) return [];
  const rels = await window.pebble.editorPickFacePhotos(folder);
  if (!rels.length) return [];
  await register(folder, rels);
  setFacePhotos([...facePhotos.value, ...rels]);
  return rels;
}
