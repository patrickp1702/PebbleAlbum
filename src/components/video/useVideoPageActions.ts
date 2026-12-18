/**
 * useVideoPageActions — the ONE implementation of the video-page actions shared by
 * the page strip menu, the canvas "Add a video" call to action and the Video panel:
 * convert a page (asking first when photos / decorations would go), choose /
 * replace / remove the video, convert an unplayable codec to MP4.
 * Store work: projectStore (convertToVideoPage …, one undo step each).
 */
import { ref } from 'vue';
import { v4 as uuid } from 'uuid';
import type { TextBlock } from '@shared/pebble.types';
import { useProjectStore } from '@/stores/projectStore';
import { useEditorStore } from '@/stores/editorStore';
import { useAppStore } from '@/stores/appStore';
import type { VideoCut } from '@shared/video.types';
import { conversionLosses, isVideoPage, patchParts, videoCuts } from '@/engine/videoPages';
import { playability, playKey } from './videoState';

/** Shared across all users of the composable: one pick / conversion / stabilization at a time. */
const busy = ref<'' | 'pick' | 'convert' | 'stabilize'>('');
const convertPct = ref(0);
/** Stabilize progress (0..100) of the page being stabilized (its id), shared. */
const stab = ref<{ pageId: string; pct: number } | null>(null);

const cleanError = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');

export function useVideoPageActions() {
  const project = useProjectStore();
  const editor = useEditorStore();
  const app = useAppStore();

  /** Page `index` → video page. Confirms first when photos / decorations would be removed. */
  function convertToVideo(index: number): boolean {
    const pg = project.pages[index];
    if (!pg) return false;
    if (pg.locked) { app.toast(`Page ${index + 1} is locked — unlock it first.`, 'error', 3000); return false; }
    const { photos, decorations } = conversionLosses(pg);
    const spanned = pg.images.some((im) => im.spanId);
    if (photos || decorations) {
      const what = [photos ? `${photos} photo${photos > 1 ? 's' : ''} go back to Unused` : '', decorations ? `${decorations} sticker/pattern/shape${decorations > 1 ? 's are' : ' is'} removed` : '',
        spanned ? 'a photo across the spread is split: its half on the facing page stays as an ordinary photo' : '']
        .filter(Boolean).join('; ');
      // eslint-disable-next-line no-alert
      if (!window.confirm(`Turn page ${index + 1} into a video page?\n\n${what}. Texts stay. You can undo this.`)) return false;
    }
    if (!project.convertToVideoPage(index)) return false;
    editor.selectObject(null);
    editor.setPage(index);
    editor.requestRender();
    app.toast(`Page ${index + 1} is now a video page — add a video to it.`, 'success', 2500);
    return true;
  }

  function convertToPhoto(index: number): boolean {
    const pg = project.pages[index];
    if (!isVideoPage(pg)) return false;
    if (pg.locked) { app.toast(`Page ${index + 1} is locked — unlock it first.`, 'error', 3000); return false; }
    if (!project.convertToPhotoPage(index)) return false;
    editor.selectObject(null);
    editor.requestRender();
    app.toast(`Page ${index + 1} is a photo page again (the video file stays in the album folder).`, 'success', 3000);
    return true;
  }

  /** Choose a video (any folder) for video page `index`. */
  async function chooseVideo(index: number): Promise<boolean> {
    const folder = project.meta?.sourceFolder;
    if (!folder || busy.value) return false;
    if (!isVideoPage(project.pages[index])) return false;
    busy.value = 'pick';
    try {
      const r = await window.pebble.pickVideo(folder);
      if (!r) return false;
      if (!r.ok || !r.video) { app.toast(r.error || 'Could not add this video.', 'error', 5000); return false; }
      const pageId = project.pages[index]?.id;
      const now = project.pages.findIndex((p) => p.id === pageId);
      if (now < 0) return false;
      // A new video keeps the page's look colour / Fit-Fill; its parts, rotation and stabilized copy start fresh.
      const old = project.pages[now]?.video;
      project.setPageVideo(now, { ...r.video, ...(old?.background ? { background: old.background } : {}), ...(old?.fit ? { fit: old.fit } : {}) });
      editor.requestRender();
      playability[playKey(folder, r.video.file)] = r.needsConvert ? 'error' : 'unknown';
      if (r.needsConvert) app.toast('This video’s format may not play here — use “Convert to MP4” in the Video panel.', 'info', 6000);
      return true;
    } catch (e) {
      app.toast(`Could not add the video: ${cleanError(e)}`, 'error', 5000);
      return false;
    } finally { busy.value = ''; }
  }

  function removeVideo(index: number): void {
    if (!project.pages[index]?.video) return;
    project.setPageVideo(index, null);
    editor.requestRender();
    app.toast('Video removed from the page (the file stays in the album folder).', 'info', 2500);
  }

  /** Re-encode the page's video to H.264/AAC MP4 and use the result. */
  async function convertToMp4(index: number): Promise<boolean> {
    const folder = project.meta?.sourceFolder;
    const v = project.pages[index]?.video;
    if (!folder || !v || busy.value) return false;
    const pageId = project.pages[index].id;
    busy.value = 'convert'; convertPct.value = 0;
    const off = window.pebble.onVideoConvertProgress((p) => { if (p.file === v.file) convertPct.value = p.pct; });
    try {
      const r = await window.pebble.convertVideo(folder, v.file);
      if (!r.ok || !r.video) { app.toast(r.error || 'Could not convert the video.', 'error', 6000); return false; }
      const now = project.pages.findIndex((p) => p.id === pageId);
      if (now < 0) return false;
      playability[playKey(folder, r.video.file)] = 'unknown';
      // Same content, same timing: keep its parts, look and stabilized copy.
      const { file: _f, width: _w, height: _h, durationSec: _d, poster: _p, hasAudio: _a, ...keep } = v;
      project.setPageVideo(now, { ...r.video, ...keep });
      editor.requestRender();
      app.toast(`Converted to MP4: ${r.video.file}`, 'success', 3500);
      return true;
    } catch (e) {
      app.toast(`Could not convert: ${cleanError(e)}`, 'error', 6000);
      return false;
    } finally { off(); busy.value = ''; }
  }

  /**
   * Stabilize ON for part `scope` (null = every part): makes the stabilized copy first when the
   * video has none (2 ffmpeg passes, progress in `stab`), then ONE undo step sets the copy + the
   * parts. Cancel / failure change nothing. OFF: the parts play the original again (the copy stays).
   */
  async function stabilize(index: number, scope: number | null, on: boolean): Promise<boolean> {
    const folder = project.meta?.sourceFolder;
    const pg = project.pages[index]; const v = pg?.video;
    if (!folder || !pg || !v || pg.locked) return false;
    const pageId = pg.id; const file = v.file;
    const cutsNow = videoCuts(v);
    const region = scope === null ? null : cutsNow[scope] ? { from: cutsNow[scope].from, to: cutsNow[scope].to, i: scope } : null;
    const flag = (list: VideoCut[], val: boolean): VideoCut[] => {
      // The same part as when asked (by its index, else by its region), or all.
      let target: number | null = null;
      if (region) {
        target = list[region.i]?.from === region.from && list[region.i]?.to === region.to ? region.i : list.findIndex((c) => c.from === region.from && c.to === region.to);
        if (target < 0) return list;
      }
      return patchParts(list, target, (c) => ({ ...c, stabilize: val }));
    };
    const where = scope === null ? '' : ` (part ${scope + 1})`;
    if (!on) return project.editPageVideo(index, `Stabilize off${where}`, (d) => { d.cuts = flag(videoCuts(d), false); return true; });
    if (v.stabFile) {
      const ok = project.editPageVideo(index, `Stabilize${where}`, (d) => { d.cuts = flag(videoCuts(d), true); return true; });
      editor.requestRender();
      return ok;
    }
    if (busy.value) return false;
    busy.value = 'stabilize'; stab.value = { pageId, pct: 0 };
    const off = window.pebble.onVideoStabilizeProgress((p) => { if (p.file === file && stab.value?.pageId === pageId) stab.value = { pageId, pct: p.pct }; });
    try {
      const r = await window.pebble.stabilizeVideo(folder, file);
      if (r.cancelled) { app.toast('Stabilize cancelled — nothing changed.', 'info', 2500); return false; }
      if (!r.ok || !r.stabFile) { app.toast(`Could not stabilize: ${r.error || 'unknown error'}`, 'error', 6000); return false; }
      const now = project.pages.findIndex((p) => p.id === pageId);
      if (now < 0 || project.pages[now].video?.file !== file) return false; // page / video changed meanwhile
      if (project.pages[now].locked) { app.toast('The page was locked meanwhile — nothing changed.', 'info', 3000); return false; }
      const stabFile = r.stabFile;
      const ok = project.editPageVideo(now, `Stabilize${where}`, (d) => { d.stabFile = stabFile; d.cuts = flag(videoCuts(d), true); return true; });
      editor.requestRender();
      if (ok) app.toast('Stabilized (gently — a small zoom).', 'success', 2500);
      return ok;
    } catch (e) {
      app.toast(`Could not stabilize: ${cleanError(e)}`, 'error', 6000);
      return false;
    } finally { off(); busy.value = ''; stab.value = null; }
  }
  /** Stop the running stabilization (nothing changes on the page). */
  function cancelStabilize(index: number): void {
    const folder = project.meta?.sourceFolder; const v = project.pages[index]?.video;
    if (folder && v) void window.pebble.cancelStabilize(folder, v.file);
  }

  /** Add a text block to video page `index` (white with a soft shadow, for the black page), selected. */
  function addText(index: number): void {
    const pg = project.pages[index]; const m = project.meta;
    if (!pg || !m || pg.locked || !isVideoPage(pg)) return;
    const n = pg.textBlocks.length;
    const tb: TextBlock = {
      id: uuid(), content: 'Your text', type: 'custom',
      position: { x: m.albumWidth * 0.1, y: m.albumHeight * (0.82 - Math.min(0.5, n * 0.1)), width: m.albumWidth * 0.8, height: Math.round(m.albumHeight * 0.08), rotation: 0 },
      style: {
        fontFamily: project.theme?.fonts.display ?? 'Playfair Display', fontSize: Math.round(m.albumHeight * 0.045),
        fontWeight: 'normal', fontStyle: 'normal', color: '#ffffff', align: 'center',
        letterSpacing: 0, lineHeight: 1.25, textTransform: 'none', opacity: 1,
        textShadow: { offsetX: 0, offsetY: 2, blur: 8, spread: 0, color: 'rgba(0,0,0,0.6)', opacity: 0.6 },
      },
      zIndex: 300 + n, visible: true, locked: false,
    };
    pg.textBlocks.push(tb);
    editor.selectObject(tb.id, 'text');
    editor.propertiesOpen = true;
    project.markDirty();
    editor.requestRender();
  }

  return { busy, convertPct, stab, convertToVideo, convertToPhoto, chooseVideo, removeVideo, convertToMp4, stabilize, cancelStabilize, addText };
}
