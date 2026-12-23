/**
 * playlistMigration.ts — when an album is open in the editor and still has the old looping
 * "Background" playlist (meta.slideshowMusic: set up before the Audio tab, or written by the MCP
 * server's update_album), convert it ONCE into Audio-tab clips (engine/playlistClips.ts), so
 * nothing the user set up goes silent. One undo step; a short info toast.
 * Not while the AI agent is editing the album (it reruns when the album reloads after it).
 * The clips go into the lanes' free gaps (engine/playlistClips.ts). Tracks that can't be decoded
 * are skipped, and a warning toast names what could not be converted. The playlist is deleted
 * only when at least one clip was placed; otherwise it stays (not retried this session).
 */
import { watch } from 'vue';
import { v4 as uuid } from 'uuid';
import type { PebbleProject } from '@shared/pebble.types';
import { useProjectStore } from '@/stores/projectStore';
import { useAgentStore } from '@/stores/agentStore';
import { useAppStore } from '@/stores/appStore';
import { trackDuration } from '@/engine/videoMix';
import { showSlots, showTotal } from '@/engine/showClock';
import { playlistToClips, type PlaylistTrack } from '@/engine/playlistClips';

/** Projects already tried in this session (an undo brings the playlist back: don't redo it). */
const tried = new WeakSet<object>();

const baseName = (p: string) => p.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || p;

const fmtSec = (n: number) => (n >= 60 ? `${Math.floor(n / 60)}:${String(Math.round(n % 60)).padStart(2, '0')}` : `${Math.round(n)} s`);

async function convert(p: PebbleProject): Promise<void> {
  const project = useProjectStore();
  const app = useAppStore();
  const paths = [...(p.meta.slideshowMusic ?? [])];
  if (!paths.length) return;
  let names = new Map<string, string>();
  try { names = new Map((await window.pebble.listMusic()).map((t) => [t.path, t.name])); } catch { /* names from the paths */ }
  let ctx: AudioContext | null = null;
  const tracks: PlaylistTrack[] = [];
  const unreadable: string[] = [];
  try {
    ctx = new AudioContext();
    for (const path of paths) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const dur = await trackDuration(ctx, path);
        tracks.push({ path, name: names.get(path) ?? baseName(path), dur });
      } catch { unreadable.push(names.get(path) ?? baseName(path)); }
    }
  } catch (e) {
    console.warn('[playlistMigration] audio', e);
  } finally {
    void ctx?.close().catch(() => {});
  }
  // Another album opened, or the agent took over, while decoding.
  if (project.project !== p || useAgentStore().locked) { tried.delete(p); return; }
  const total = showTotal(showSlots(p.pages, p.meta));
  const res = playlistToClips(p.meta.audioClips ?? [], tracks, total, () => uuid());
  if (!res.clips.length) {
    // Nothing placed: the playlist stays in the album (it is not played) — say why.
    const why = res.reason === 'no-tracks'
      ? `none of its ${paths.length} track${paths.length === 1 ? '' : 's'} could be read (${unreadable.slice(0, 3).join(', ')}${unreadable.length > 3 ? '…' : ''})`
      : res.reason === 'too-short' ? 'the show is too short'
      : 'every audio lane is full for the whole show — free some room in the Audio tab and reopen the album';
    app.toast(`Background music could not be moved into the Audio tab: ${why}.`, 'warning', 9000);
    return;
  }
  if (!project.adoptPlaylistClips(p, res.clips)) return;
  const problems: string[] = [];
  if (unreadable.length) problems.push(`${unreadable.length} track${unreadable.length === 1 ? '' : 's'} could not be read (${unreadable.slice(0, 3).join(', ')}${unreadable.length > 3 ? '…' : ''})`);
  if (res.covered < total - 1) problems.push(`${fmtSec(total - res.covered)} of the show had no free lane`);
  if (problems.length) app.toast(`Background music moved into the Audio tab as clips — ${problems.join('; ')}.`, 'warning', 9000);
  else app.toast('Background music moved into the Audio tab as clips', 'info', 4500);
}

/** Watch the open album (call once from the editor view's setup). */
export function usePlaylistMigration(): void {
  const project = useProjectStore();
  const agent = useAgentStore();
  watch(
    () => [project.project, project.meta?.slideshowMusic?.length ?? 0, agent.locked] as const,
    ([p, n, locked]) => {
      if (!p || !n || locked || tried.has(p)) return;
      tried.add(p);
      void convert(p as PebbleProject);
    },
    { immediate: true },
  );
}
