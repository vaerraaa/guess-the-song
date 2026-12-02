// Playlist import parsing (no network: page snippets shaped like the real Spotify/Apple pages).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ImportError, detectService, importPlaylist, parseApplePlaylist, parseSpotifyEmbed } from '../server/imports.mjs';
import { matchTracks } from '../js/core/trackMatching.js';

test('detects Spotify, Apple Music and Deezer links', () => {
  assert.equal(detectService('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x').service, 'spotify');
  assert.equal(detectService('https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb').service, 'apple');
  assert.equal(detectService('https://www.deezer.com/en/playlist/3155776842').service, 'deezer');
  assert.throws(() => detectService('not a link'), ImportError);
});

test('reads a Spotify playlist from its embed page', () => {
  const data = {
    props: { pageProps: { state: { data: { entity: {
      name: 'Road Trip',
      trackList: [
        { uri: 'spotify:track:0VjIjW4GlUZAMYd2vXMi3b', title: 'Blinding Lights', subtitle: 'The Weeknd', audioPreview: { url: 'https://p.scdn.co/mp3-preview/aaf6fc2f4516963243325a71453dd8582cb4dacf' } },
        { uri: 'spotify:track:5PjdY0CKGZdEuoNab3yDmX', title: 'Stay', subtitle: 'The Kid LAROI, Justin Bieber', audioPreview: { url: 'https://evil.example/stay.mp3' } },
        { title: '', subtitle: 'Nobody' },
      ],
    } } } } },
  };
  const html = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></html>`;
  assert.deepEqual(parseSpotifyEmbed(html), {
    title: 'Road Trip',
    tracks: [
      // Comes with its own preview, so it needs no matching on Apple.
      { title: 'Blinding Lights', artist: 'The Weeknd', spotifyId: '0VjIjW4GlUZAMYd2vXMi3b', previewUrl: 'https://p.scdn.co/mp3-preview/aaf6fc2f4516963243325a71453dd8582cb4dacf' },
      // A preview from anywhere but Spotify's preview host is ignored; this one gets matched as before.
      { title: 'Stay', artist: 'The Kid LAROI' },
    ],
  });
  assert.throws(() => parseSpotifyEmbed('<html>nothing here</html>'), (err) => err.code === 'not_found');
});

test('reads an Apple Music playlist page, keeping each song’s Apple id', () => {
  const song = (title, artistName, id) => ({ title, artistName, contentDescriptor: { kind: 'song', identifiers: { storeAdamID: id } } });
  const server = { data: [{ data: { sections: [
    { items: [{ title: 'Header', artistName: 'Curator', contentDescriptor: { kind: 'playlist' } }] },
    { items: [song('Levitating', 'Dua Lipa', '1538003843'), song('Kesariya', 'Arijit Singh', '1630216046'), song('Levitating', 'Dua Lipa', '1538003843')] },
  ] } }] };
  const html = `<script id=schema:music-playlist type="application/ld+json">{"name":"Party &amp; Chill"}</script>
    <script type="application/json" id="serialized-server-data">${JSON.stringify(server)}</script>`;
  assert.deepEqual(parseApplePlaylist(html, 'IN'), {
    title: 'Party & Chill',
    tracks: [
      { title: 'Levitating', artist: 'Dua Lipa', itunesId: 1538003843, store: 'IN' },
      { title: 'Kesariya', artist: 'Arijit Singh', itunesId: 1630216046, store: 'IN' },
    ],
  });
});

test('Apple Music library links explain how to share instead', async () => {
  await assert.rejects(importPlaylist('https://music.apple.com/library/playlist/p.abc123'), (err) => err.code === 'private');
  await assert.rejects(importPlaylist('https://music.apple.com/us/album/x/123'), (err) => err.code === 'bad_url');
});

test('when Apple rate-limits, matching pauses and retries instead of giving up on songs', async (t) => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (calls <= 2) return new Response('', { status: 403 });
    const term = new URL(url).searchParams.get('term');
    return new Response(JSON.stringify({ results: [{ kind: 'song', trackId: term.length, trackName: term.replace(/ A$/, ''), artistName: 'A', previewUrl: 'https://p/x.m4a' }] }), { status: 200 });
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waits = [];
  try {
    const run = matchTracks([{ title: 'One', artist: 'A' }, { title: 'Three', artist: 'A' }], {
      concurrency: 1,
      onProgress: (p) => p.waiting && waits.push(calls),
    });
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(20000);
    }
    const { tracks, unmatched } = await run;
    assert.deepEqual(tracks.map((x) => x.title), ['One', 'Three']);
    assert.equal(unmatched.length, 0);
    assert.equal(waits.length, 2); // paused twice, then carried on
  } finally {
    t.mock.timers.reset();
    globalThis.fetch = realFetch;
  }
});

test('songs with a known Apple id are matched by one batch lookup, not a search each', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const ids = new URL(url).searchParams.get('id')?.split(',').map(Number) ?? [];
    const results = ids.filter((id) => id !== 3).map((id) => ({ kind: 'song', trackId: id, trackName: `Song ${id}`, artistName: 'A', previewUrl: `https://p/${id}.m4a` }));
    return new Response(JSON.stringify({ results }), { status: 200 });
  };
  try {
    const items = [1, 2, 3].map((id) => ({ title: `Song ${id}`, artist: 'A', itunesId: id, store: 'IN' }));
    const { tracks, unmatched } = await matchTracks(items);
    assert.deepEqual(tracks.map((t) => [t.itunesId, t.store]), [[1, 'IN'], [2, 'IN']]);
    assert.ok(calls[0].includes('/lookup') && calls[0].includes('country=IN'));
    // The one missing from the lookup falls back to a normal search (which finds nothing here).
    assert.equal(unmatched.length, 1);
    assert.ok(calls.slice(1).every((u) => u.includes('/search')));
  } finally {
    globalThis.fetch = realFetch;
  }
});
