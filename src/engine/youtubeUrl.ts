/**
 * youtubeUrl.ts — validate a pasted YouTube link and reduce it to ONE video.
 * -----------------------------------------------------------------------------
 * Pure (no DOM, no Node APIs beyond the global URL), shared by the renderer
 * (instant feedback in the "From YouTube link…" modal) and the main process
 * (the authoritative check before yt-dlp runs; electron/ipc/youtubeAudio.ipc.ts).
 *
 * Only https links on youtube.com / www. / m. / music.youtube.com and youtu.be
 * are accepted. The result is a CANONICAL url rebuilt from the 11-character
 * video id (`https://www.youtube.com/watch?v=<id>`), so nothing the user typed
 * (playlist ids, extra query parameters, odd characters) ever reaches yt-dlp.
 * Playlist-only links are refused; a watch link that also carries `list=` keeps
 * just the single video.
 */

const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const SHORT_HOST = 'youtu.be';
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export type YouTubeUrlCheck =
  | { ok: true; videoId: string; url: string }
  | { ok: false; error: string };

const BAD = 'Paste a YouTube video link, like https://www.youtube.com/watch?v=… or https://youtu.be/…';

export function checkYouTubeUrl(raw: unknown): YouTubeUrlCheck {
  if (typeof raw !== 'string') return { ok: false, error: BAD };
  const s = raw.trim();
  if (!s) return { ok: false, error: BAD };
  if (s.length > 2048) return { ok: false, error: 'That link is too long.' };
  // Whitespace / control characters inside the link: refuse rather than guess.
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return { ok: false, error: BAD };
  if (!/^https:\/\//i.test(s)) {
    return { ok: false, error: /^http:\/\//i.test(s) ? 'Use the https:// link.' : BAD };
  }
  let u: URL;
  try { u = new URL(s); } catch { return { ok: false, error: BAD }; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return { ok: false, error: BAD };
  const host = u.hostname.toLowerCase();

  let id: string | null = null;
  if (host === SHORT_HOST) {
    id = u.pathname.split('/')[1] ?? null;
  } else if (HOSTS.has(host)) {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch' && parts.length === 1) id = u.searchParams.get('v');
    else if (['shorts', 'live', 'embed', 'v'].includes(parts[0] ?? '') && parts.length >= 2) id = parts[1];
    else if (parts[0] === 'playlist') {
      return { ok: false, error: 'That is a playlist link. Open one video and paste its link instead.' };
    }
  } else {
    return { ok: false, error: 'Only YouTube links work here (youtube.com or youtu.be).' };
  }
  if (!id || !VIDEO_ID.test(id)) return { ok: false, error: 'That link does not point to a single YouTube video.' };
  return { ok: true, videoId: id, url: `https://www.youtube.com/watch?v=${id}` };
}
