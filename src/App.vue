<script setup lang="ts">
/**
 * App.vue — Root shell. Hosts the router view and global overlays (toasts).
 */
import { onMounted, onBeforeUnmount } from 'vue';
import { useAppStore } from '@/stores/appStore';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useHistoryStore } from '@/stores/historyStore';
import type { PageImage } from '@shared/pebble.types';
import { isMergedFile } from '@/engine/aiVersions';
import AppToast from '@/components/ui/AppToast.vue';

const app = useAppStore();
const project = useProjectStore();
let offBlend: (() => void) | null = null;
let offJob: (() => void) | null = null;
/** Merged photos already added to the album (job events repeat). */
const mergedSeen = new Set<string>();
onMounted(() => {
  document.documentElement.classList.toggle('light', app.preferences.uiTheme === 'light');
  // A Blend Studio window saved a result for the open album's folder → pick it up
  // (the photo shows its newest edit unless a version was pinned in its version bar).
  offBlend = window.pebble.onBlendSaved?.((info) => {
    // Only a real album (Blend Studio / Pixart hold an in-memory page with autoSave off).
    if (project.meta?.sourceFolder !== info.folder || project.meta.autoSave === false) return;
    // A blend of a MERGED picture is a photo of its own (merged-…__editNN): it joins the
    // album (Unused), and where the merged picture it was made on is placed, it takes its spot.
    if (isMergedFile(info.relativePath)) { void showMergedEdit(info.relativePath, info.from ?? null); return; }
    void project.refreshAiVersions().then(() => {
      if (!project.aiVersionsBy.get(info.source)?.some((f) => f.relativePath === info.relativePath)) return;
      // The album shows the blended picture as ONE photo wherever the original is placed
      // (pinned to it; Original ⇄ AI in the photo panel switches back). One undo step.
      const targets: PageImage[] = [];
      for (const pg of project.pages) for (const pi of pg.images) if (pi.filename === info.source) targets.push(pi);
      if (!targets.length) return;
      const before = targets.map((pi) => ({ pi, v: pi.version, p: pi.versionPinned }));
      const done = () => { project.markDirty(); useEditorStore().requestRender(); };
      useHistoryStore().run({
        type: 'version', description: 'Show the Blend Studio result',
        execute: () => { for (const pi of targets) { pi.version = info.relativePath; pi.versionPinned = true; } done(); },
        undo: () => { for (const b of before) { if (b.v) b.pi.version = b.v; else delete b.pi.version; if (b.p) b.pi.versionPinned = true; else delete b.pi.versionPinned; } done(); },
      });
      app.toast(`Blend Studio saved ${info.relativePath.split('/').pop()} — the album now shows it (${targets.length} place${targets.length === 1 ? '' : 's'}).`, 'success', 4500);
    });
  }) ?? null;
  // AI Enhance → Merge finished: the new picture (ai-generated/merged-…) joins the open album
  // as a photo of its own (Unused in the photo tray) — in the album it is never a version of photo 1.
  offJob = window.pebble.onEnhanceJob?.((st) => {
    const meta = project.meta; const p = project.project;
    if (!st || !meta || !p || meta.autoSave === false || st.folder !== meta.sourceFolder) return;
    const fresh = st.tasks.filter((t) => t.sources && t.sources.length > 1).flatMap((t) => t.outputs).filter((rel) => !mergedSeen.has(rel));
    if (!fresh.length) return;
    fresh.forEach((rel) => mergedSeen.add(rel));
    void window.pebble.enhanceRecords(meta.sourceFolder, fresh).then((recs) => {
      if (project.project !== p) return;
      const added = recs.filter((r) => !p.imageRegistry.some((x) => x.relativePath === r.relativePath));
      if (!added.length) return;
      p.imageRegistry.push(...added.map((r) => ({ ...r, parsedLabels: r.parsedLabels ?? {}, usedOnPages: [] })));
      project.syncUsage(p); project.markDirty();
      app.toast(`Merged photo saved: ${added.map((r) => r.relativePath).join(', ')} — it's in the album's photos (Unused); drag it onto any page.`, 'success', 7000);
    }).catch(() => {});
  }) ?? null;
});
onBeforeUnmount(() => { offBlend?.(); offJob?.(); });

async function showMergedEdit(rel: string, from: string | null) {
  const p = project.project; const folder = project.meta?.sourceFolder;
  if (!p || !folder) return;
  if (!p.imageRegistry.some((r) => r.relativePath === rel)) {
    const recs = await window.pebble.enhanceRecords(folder, [rel]).catch(() => []);
    if (project.project !== p || !recs.length) return;
    if (!p.imageRegistry.some((r) => r.relativePath === rel)) p.imageRegistry.push(...recs.map((r) => ({ ...r, parsedLabels: r.parsedLabels ?? {}, usedOnPages: [] })));
  }
  const targets: PageImage[] = [];
  if (from) for (const pg of p.pages) for (const pi of pg.images) if (pi.filename === from) targets.push(pi);
  const done = () => { project.syncUsage(p); project.markDirty(); useEditorStore().requestRender(); };
  if (!targets.length) {
    done();
    app.toast(`Blend Studio saved ${rel.split('/').pop()} — it's in the album's photos (Unused); drag it onto any page.`, 'success', 6000);
    return;
  }
  useHistoryStore().run({
    type: 'version', description: 'Show the Blend Studio result',
    execute: () => { for (const pi of targets) pi.filename = rel; done(); },
    undo: () => { for (const pi of targets) pi.filename = from!; done(); },
  });
  app.toast(`Blend Studio saved ${rel.split('/').pop()} — it replaces the merged picture in ${targets.length} place${targets.length === 1 ? '' : 's'} (undo to go back; the merged picture stays in Unused).`, 'success', 6000);
}
</script>

<template>
  <div class="h-full w-full text-pebble-text">
    <router-view v-slot="{ Component }">
      <transition name="fade" mode="out-in">
        <component :is="Component" />
      </transition>
    </router-view>
    <AppToast />
  </div>
</template>
