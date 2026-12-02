// Custom quizzes: validation and conversion to the song shape the game engine uses.
// Shared by the browser and the server.
//
// A quiz song is identified by its Apple id (itunesId, preview looked up on iTunes) or, for songs
// imported from Spotify, by its Spotify id plus the 30s preview Spotify gave us (previewUrl).

export const QUIZ_LIMITS = { minTracks: 4, maxTracks: 200, titleMax: 60 };

/** The only preview links a quiz may carry: Spotify's own preview files. */
export const SPOTIFY_PREVIEW_URL = /^https:\/\/p\.scdn\.co\/mp3-preview\/[A-Za-z0-9]{10,64}(\?[\w=&.-]{0,200})?$/;

const clip = (value, max) => String(value ?? '').trim().slice(0, max);

/** Stable key for a quiz track ("it:123" / "sp:abc"), or null if it has no usable id. */
export function trackKey(t) {
  const itunesId = Number(t?.itunesId);
  if (Number.isSafeInteger(itunesId) && itunesId > 0) return `it:${itunesId}`;
  if (/^[A-Za-z0-9]{10,40}$/.test(t?.spotifyId ?? '') && SPOTIFY_PREVIEW_URL.test(t?.previewUrl ?? '')) return `sp:${t.spotifyId}`;
  return null;
}

/** Clean untrusted quiz input. Returns { quiz } or { error }. */
export function sanitizeQuiz(input) {
  if (!input || typeof input !== 'object') return { error: 'Quiz data is missing.' };
  const title = clip(input.title, QUIZ_LIMITS.titleMax) || 'Untitled quiz';
  const seen = new Set();
  const tracks = [];
  for (const t of Array.isArray(input.tracks) ? input.tracks : []) {
    const key = trackKey(t);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const year = Number(t.year);
    const common = {
      title: clip(t.title, 150),
      artist: clip(t.artist, 150),
      album: clip(t.album, 150),
      artwork: /^https:\/\/[a-z0-9.-]+\.mzstatic\.com\//.test(t.artwork ?? '') ? clip(t.artwork, 300) : '',
      genre: clip(t.genre, 40),
      year: Number.isInteger(year) && year > 1900 && year < 2100 ? year : undefined,
    };
    tracks.push(
      key.startsWith('it:')
        ? { itunesId: Number(t.itunesId), ...common, store: /^[A-Z]{2}$/.test(t.store ?? '') ? t.store : 'US' }
        : { spotifyId: t.spotifyId, previewUrl: t.previewUrl, ...common },
    );
    if (tracks.length >= QUIZ_LIMITS.maxTracks) break;
  }
  if (tracks.some((t) => !t.title || !t.artist)) return { error: 'Every song needs a title and an artist.' };
  if (tracks.length < QUIZ_LIMITS.minTracks) return { error: `A quiz needs at least ${QUIZ_LIMITS.minTracks} songs.` };
  return { quiz: { title, tracks } };
}

/** Turn quiz tracks into game songs. */
export function quizToSongs(quiz) {
  return quiz.tracks.map((t) => ({
    ...(t.itunesId
      ? { id: `it${t.itunesId}`, itunesId: t.itunesId, store: t.store ?? 'US' }
      : { id: `sp${t.spotifyId}`, spotifyId: t.spotifyId, previewUrl: t.previewUrl }),
    title: t.title,
    artist: t.artist,
    album: t.album,
    artwork: t.artwork,
    genre: t.genre || 'Custom',
    year: t.year ?? 2000,
    difficulty: 'Medium',
    tags: [],
  }));
}
