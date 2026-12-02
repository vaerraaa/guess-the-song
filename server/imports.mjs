// Playlist import: turns a playlist link into a list of { title, artist, itunesId?, store? }.
// The browser then matches each track to an iTunes preview.
//   Deezer       public API, no key needed.
//   Spotify      the public embed player page: first 100 songs, each with its own 30s preview, so no
//                matching is needed. With SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET set, the official
//                API adds songs past 100 (up to 300); those are matched on Apple.
//   Apple Music  the public playlist page. Each song carries its Apple id, so previews match exactly.
// YouTube has no public playlist access — the page offers "paste a track list" instead.

import { SPOTIFY_PREVIEW_URL } from '../js/core/customQuiz.js';

export class ImportError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const MAX_TRACKS = 300;

export function detectService(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    throw new ImportError('bad_url', 'That doesn’t look like a link. Copy the playlist’s share link and paste it here.');
  }
  const host = url.hostname.replace(/^www\./, '');
  if (host === 'deezer.com' || host.endsWith('.deezer.com') || host === 'deezer.page.link' || host === 'link.deezer.com') {
    return { service: 'deezer', url };
  }
  if (host === 'open.spotify.com') return { service: 'spotify', url };
  if (host === 'music.apple.com') return { service: 'apple', url };
  if (host.endsWith('youtube.com') || host === 'youtu.be') return { service: 'youtube', url };
  return { service: 'unknown', url };
}

async function fetchJson(url, options) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  } catch {
    throw new ImportError('network', 'Couldn’t reach the music service. Try again in a moment.', 502);
  }
  if (!res.ok) throw new ImportError('upstream', `The music service answered with an error (${res.status}).`, 502);
  return res.json();
}

async function fetchPage(url, notFoundMessage) {
  let res;
  try {
    res = await fetch(url, { headers: { 'Accept-Language': 'en' }, signal: AbortSignal.timeout(12000) });
  } catch {
    throw new ImportError('network', 'Couldn’t reach the music service. Try again in a moment.', 502);
  }
  if (res.status === 404) throw new ImportError('not_found', notFoundMessage, 404);
  if (!res.ok) throw new ImportError('upstream', `The music service answered with an error (${res.status}).`, 502);
  return res.text();
}

/** JSON inside <script id="…">…</script>, or null. */
function scriptJson(html, id) {
  const re = new RegExp(`<script[^>]*\\bid="?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?[^>]*>([\\s\\S]*?)</script>`);
  const raw = html.match(re)?.[1];
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function importDeezer(url) {
  let target = url;
  // Short share links redirect to the real playlist URL.
  if (!/\/playlist\/\d+/.test(url.pathname)) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      target = new URL(res.url);
    } catch {
      throw new ImportError('network', 'Couldn’t open that Deezer link.', 502);
    }
  }
  const id = target.pathname.match(/\/playlist\/(\d+)/)?.[1];
  if (!id) throw new ImportError('bad_url', 'That Deezer link isn’t a playlist. Open the playlist and use Share → Copy link.');

  const meta = await fetchJson(`https://api.deezer.com/playlist/${id}`);
  if (meta.error) throw new ImportError('not_found', 'Deezer couldn’t find that playlist. Make sure it’s public.', 404);
  const tracks = [];
  let next = `https://api.deezer.com/playlist/${id}/tracks?limit=100`;
  while (next && tracks.length < MAX_TRACKS) {
    const page = await fetchJson(next);
    for (const t of page.data ?? []) tracks.push({ title: t.title_short || t.title, artist: t.artist?.name ?? '' });
    next = page.next;
  }
  return { title: meta.title ?? 'Deezer playlist', tracks };
}

let spotifyToken = null;
async function spotifyAccessToken() {
  const { SPOTIFY_CLIENT_ID: id, SPOTIFY_CLIENT_SECRET: secret } = process.env;
  if (!id || !secret) {
    throw new ImportError('not_configured', 'Spotify import isn’t set up on this server yet. Paste the track list instead.', 501);
  }
  if (spotifyToken && spotifyToken.expiresAt > Date.now() + 60000) return spotifyToken.value;
  const data = await fetchJson('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  spotifyToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return spotifyToken.value;
}

async function importSpotify(url) {
  const id = url.pathname.match(/\/playlist\/([A-Za-z0-9]+)/)?.[1];
  if (!id) throw new ImportError('bad_url', 'That Spotify link isn’t a playlist. Open the playlist and use Share → Copy link to playlist.');
  // The embed page carries a 30s preview for each song, so these need no Apple matching at all.
  const html = await fetchPage(`https://open.spotify.com/embed/playlist/${id}`, 'Spotify couldn’t find that playlist. Make sure it’s public.');
  const embed = parseSpotifyEmbed(html);
  if (!spotifyEnabled() || embed.tracks.length < 100) return embed;
  try {
    // With developer keys, the official API lists past the embed's first 100 songs (it gives no previews,
    // so those extra songs are matched on Apple as before).
    const api = await importSpotifyApi(id);
    const previews = new Map(embed.tracks.map((t) => [t.spotifyId, t.previewUrl]));
    return { title: api.title, tracks: api.tracks.map((t) => (previews.get(t.spotifyId) ? { ...t, previewUrl: previews.get(t.spotifyId) } : t)) };
  } catch {
    return embed; // Spotify's API refuses some playlists (e.g. its own editorial ones) for new apps.
  }
}

/** Track list from Spotify's embed player page (first 100 songs), with each song's preview. */
export function parseSpotifyEmbed(html) {
  const entity = scriptJson(html, '__NEXT_DATA__')?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new ImportError('not_found', 'Spotify couldn’t find that playlist. Make sure it’s public.', 404);
  const tracks = (entity.trackList ?? [])
    .filter((t) => t?.title)
    .map((t) => {
      const track = { title: t.title, artist: String(t.subtitle ?? '').split(',')[0].trim() };
      const spotifyId = String(t.uri ?? '').match(/^spotify:track:([A-Za-z0-9]{10,40})$/)?.[1];
      const previewUrl = t.audioPreview?.url;
      if (spotifyId && SPOTIFY_PREVIEW_URL.test(previewUrl ?? '')) Object.assign(track, { spotifyId, previewUrl });
      return track;
    });
  return { title: entity.name || entity.title || 'Spotify playlist', tracks };
}

async function importSpotifyApi(id) {
  const token = await spotifyAccessToken();
  const headers = { Authorization: `Bearer ${token}` };
  const meta = await fetchJson(`https://api.spotify.com/v1/playlists/${id}?fields=name`, { headers });
  const tracks = [];
  let next = `https://api.spotify.com/v1/playlists/${id}/tracks?fields=next,items(track(id,name,artists(name)))&limit=100`;
  while (next && tracks.length < MAX_TRACKS) {
    const page = await fetchJson(next, { headers });
    for (const item of page.items ?? []) {
      if (item.track?.name) tracks.push({ title: item.track.name, artist: item.track.artists?.[0]?.name ?? '', spotifyId: item.track.id ?? undefined });
    }
    next = page.next;
  }
  return { title: meta.name ?? 'Spotify playlist', tracks };
}

async function importApple(url) {
  const [storefront, kind] = url.pathname.split('/').filter(Boolean);
  if (kind === 'library' || url.pathname.includes('/library/')) {
    throw new ImportError('private', 'That’s a link to your own library, which only you can see. In Apple Music, open the playlist, choose Share Playlist → Copy Link (it must be public).');
  }
  if (!/^[a-z]{2}$/.test(storefront ?? '') || kind !== 'playlist' || !/\/pl\.[\w-]+/.test(url.pathname)) {
    throw new ImportError('bad_url', 'That Apple Music link isn’t a playlist. Open the playlist and use Share → Copy Link.');
  }
  const html = await fetchPage(`https://music.apple.com${url.pathname}`, 'Apple Music couldn’t find that playlist. Make sure it’s shared publicly.');
  return parseApplePlaylist(html, storefront.toUpperCase());
}

/** Track list from a public music.apple.com playlist page. */
export function parseApplePlaylist(html, store = 'US') {
  const tracks = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || tracks.length >= MAX_TRACKS) return;
    const appleId = node.contentDescriptor?.identifiers?.storeAdamID;
    if (typeof node.title === 'string' && typeof node.artistName === 'string' && node.contentDescriptor?.kind === 'song') {
      const key = appleId ?? `${node.title}|${node.artistName}`;
      if (!seen.has(key)) {
        seen.add(key);
        tracks.push({ title: node.title, artist: node.artistName, ...(/^\d+$/.test(appleId ?? '') ? { itunesId: Number(appleId), store } : {}) });
      }
      return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(scriptJson(html, 'serialized-server-data'));
  const title = scriptJson(html, 'schema:music-playlist')?.name ?? html.match(/<meta property="og:title" content="([^"]*)"/)?.[1] ?? 'Apple Music playlist';
  if (tracks.length === 0 && !html.includes('serialized-server-data')) {
    throw new ImportError('not_found', 'Apple Music couldn’t find that playlist. Make sure it’s shared publicly.', 404);
  }
  return { title: decodeEntities(title), tracks };
}

function decodeEntities(text) {
  return String(text).replace(/&(amp|quot|#39|apos|lt|gt);/g, (_, e) => ({ amp: '&', quot: '"', '#39': "'", apos: "'", lt: '<', gt: '>' })[e]);
}

export async function importPlaylist(link) {
  const { service, url } = detectService(String(link).trim());
  let result;
  if (service === 'deezer') result = await importDeezer(url);
  else if (service === 'spotify') result = await importSpotify(url);
  else if (service === 'apple') result = await importApple(url);
  else if (service === 'youtube') {
    throw new ImportError('unsupported', 'YouTube doesn’t offer public playlist access. Copy the song names and use “Paste a list” instead.', 422);
  } else {
    throw new ImportError('unsupported', 'Paste a Spotify, Apple Music or Deezer playlist link. For anything else, use “Paste a list”.', 422);
  }
  result.tracks = result.tracks.filter((t) => t.title).slice(0, MAX_TRACKS);
  if (result.tracks.length === 0) throw new ImportError('empty', 'That playlist has no tracks we can read.', 404);
  return { service, ...result };
}

export function spotifyEnabled() {
  return Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET);
}
