// Turns loose song lists (pasted text or imported playlists) into iTunes tracks with previews.
import { ItunesError, findTrack, lookupTracks, toTrack } from './itunes.js';

const SEPARATORS = [' - ', ' – ', ' — ', '\t', ' by '];

/**
 * Parse one-song-per-line text. Accepts "Title - Artist", "Artist - Title", "Title by Artist",
 * tab-separated exports and numbered lists. Order is ambiguous, so both readings are kept.
 */
export function parseTrackList(text) {
  const items = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/^\s*(\d+[.)]\s*|[-*•]\s+)/, '').trim();
    if (!line) continue;
    const sep = SEPARATORS.find((s) => line.includes(s));
    if (sep) {
      const [a, ...rest] = line.split(sep);
      const b = rest.join(sep);
      items.push({ line, title: a.trim(), artist: b.trim(), swappable: sep !== ' by ' });
    } else {
      items.push({ line, title: line, artist: '', swappable: false });
    }
  }
  return items.slice(0, 300);
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });

async function matchOne(item, politely) {
  const attempts = [{ title: item.title, artist: item.artist }];
  if (item.swappable) attempts.push({ title: item.artist, artist: item.title });
  for (const want of attempts) {
    if (!want.title) continue;
    const r = await politely(() => findTrack(want, { countries: ['US', 'IN'] }));
    if (r) return { ...toTrack(r), store: r.country === 'IND' ? 'IN' : 'US' };
  }
  return null;
}

/**
 * Match items one after another (gentle on Apple's rate limit), pausing and retrying when limited.
 * onProgress({ done, total, matched, unmatched, waiting })
 */
export async function matchTracks(items, { onProgress, signal, concurrency = 2 } = {}) {
  const matched = [];
  const unmatched = [];
  let done = 0;
  let waiting = false;
  const queue = items.map((item, index) => ({ item, index }));
  const report = () => onProgress?.({ done, total: items.length, matched: matched.length, unmatched: unmatched.length, waiting });

  // When Apple says "slow down", every worker pauses together, and each pause in a row is longer
  // (20s, 40s, 60s…): retrying too soon only keeps the block going.
  let cooldown = null;
  let strikes = 0;
  async function politely(request) {
    for (let tries = 0; ; tries++) {
      if (cooldown) await cooldown;
      try {
        const result = await request();
        strikes = 0;
        return result;
      } catch (err) {
        if (!(err instanceof ItunesError && err.code === 'RATE_LIMITED') || tries >= 6) throw err;
        if (!cooldown) {
          strikes += 1;
          waiting = true;
          report();
          cooldown = sleep(Math.min(20000 * strikes, 60000), signal).finally(() => {
            cooldown = null;
            waiting = false;
          });
        }
        await cooldown;
      }
    }
  }

  // Items that already know their Apple id (Apple Music playlists): a few batch lookups instead of one search each.
  const byStore = new Map();
  for (const entry of queue) {
    if (!entry.item.itunesId) continue;
    const store = /^[A-Z]{2}$/.test(entry.item.store ?? '') ? entry.item.store : 'US';
    if (!byStore.has(store)) byStore.set(store, []);
    byStore.get(store).push(entry);
  }
  for (const [store, entries] of byStore) {
    if (signal?.aborted) break;
    let found = null;
    try {
      found = await politely(() => lookupTracks(entries.map((e) => e.item.itunesId), { country: store }));
    } catch (err) {
      if (err.name === 'AbortError') break;
    }
    if (!found) continue; // fall back to searching for these one by one
    for (const entry of entries) {
      const r = found.get(entry.item.itunesId);
      if (!r) continue;
      matched.push({ index: entry.index, track: { ...toTrack(r), store } });
      queue.splice(queue.indexOf(entry), 1);
      done += 1;
    }
    report();
  }

  async function worker() {
    while (queue.length) {
      if (signal?.aborted) return;
      const { item, index } = queue.shift();
      try {
        const track = await matchOne(item, politely);
        if (track) matched.push({ index, track });
        else unmatched.push(item);
      } catch (err) {
        if (err.name === 'AbortError') return;
        unmatched.push(item);
      }
      done += 1;
      report();
    }
  }

  report();
  await Promise.all(Array.from({ length: concurrency }, worker));
  matched.sort((a, b) => a.index - b.index);
  return { tracks: matched.map((m) => m.track), unmatched };
}
