'use strict';

// Lyrics of songs played in the last 30 days, kept in extension storage so a
// replay needs no network. Each play resets a song's clock. The cache starts
// over with every extension version, so parser and worker fixes reach songs
// that were cached before them. Everything here is best effort: a storage
// failure reads as a miss and never breaks the lyrics.

const LYRICS_CACHE_PREFIX = 'ytsl-lyrics:';
const LYRICS_CACHE_INDEX = 'ytsl-lyrics-index';
const LYRICS_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LYRICS_CACHE_DURATION_TOLERANCE_S = 3;

// JSON, not a separator character: Chrome cuts storage keys off at a NUL.
const lyricsCacheKey = (title, artist) => LYRICS_CACHE_PREFIX + JSON.stringify([title, artist]);

// Read-modify-write of an entry or the index must not interleave: the lyrics
// and the word timing for one song arrive at about the same time.
let lyricsCacheQueue = Promise.resolve();
function queueCacheWork(work) {
  const run = lyricsCacheQueue.then(work, work);
  lyricsCacheQueue = run.catch(() => {});
  return run;
}

async function readCacheEntry(key) {
  const entry = (await chrome.storage.local.get(key))[key];
  return entry && entry.version === chrome.runtime.getManifest().version ? entry : null;
}

function cacheMissReason(entry, duration) {
  if (!entry) return 'not cached';
  if (entry.version !== chrome.runtime.getManifest().version) return `cached by version ${entry.version}`;
  return `cached at ${entry.duration}s, playing ${duration}s`;
}

async function touchCacheIndex(key, playedAt) {
  const index = (await chrome.storage.local.get(LYRICS_CACHE_INDEX))[LYRICS_CACHE_INDEX] || {};
  index[key] = playedAt;
  await chrome.storage.local.set({ [LYRICS_CACHE_INDEX]: index });
}

const durationMatches = (entry, duration) => !entry.duration || !duration ||
  Math.abs(entry.duration - duration) <= LYRICS_CACHE_DURATION_TOLERANCE_S;

// The cached entry for a song, or null. A hit resets the song's 30-day clock.
function readCachedLyrics(title, artist, duration, now = Date.now()) {
  const key = lyricsCacheKey(title, artist);
  return queueCacheWork(async () => {
    const stored = (await chrome.storage.local.get(key))[key];
    const entry = stored?.version === chrome.runtime.getManifest().version ? stored : null;
    if (!entry || !durationMatches(entry, duration)) {
      console.debug(`[ytsl] lyrics cache miss for "${title}" / "${artist}": ${cacheMissReason(stored, duration)}`);
      return null;
    }
    await chrome.storage.local.set({ [key]: { ...entry, lastPlayed: now } });
    await touchCacheIndex(key, now);
    return entry;
  }).catch(e => {
    console.debug('[ytsl] lyrics cache read failed:', e);
    return null;
  });
}

// Merges fields (synced, plain, source, words) into the song's entry.
function writeCachedLyrics(title, artist, duration, fields, now = Date.now()) {
  const key = lyricsCacheKey(title, artist);
  return queueCacheWork(async () => {
    const existing = await readCacheEntry(key);
    const base = existing && durationMatches(existing, duration) ? existing : {};
    const version = chrome.runtime.getManifest().version;
    await chrome.storage.local.set({ [key]: { ...base, ...fields, version, duration: duration || base.duration || 0, lastPlayed: now } });
    await touchCacheIndex(key, now);
  }).catch(e => console.debug('[ytsl] lyrics cache write failed:', e));
}

function evictCachedLyrics(title, artist) {
  const key = lyricsCacheKey(title, artist);
  return queueCacheWork(async () => {
    await chrome.storage.local.remove(key);
    const index = (await chrome.storage.local.get(LYRICS_CACHE_INDEX))[LYRICS_CACHE_INDEX] || {};
    delete index[key];
    await chrome.storage.local.set({ [LYRICS_CACHE_INDEX]: index });
  }).catch(e => console.debug('[ytsl] lyrics cache evict failed:', e));
}

// Deletes songs not played for 30 days. Runs once per page load.
function sweepLyricsCache(now = Date.now()) {
  return queueCacheWork(async () => {
    const index = (await chrome.storage.local.get(LYRICS_CACHE_INDEX))[LYRICS_CACHE_INDEX] || {};
    const expired = Object.keys(index).filter(key => now - index[key] > LYRICS_CACHE_TTL_MS);
    if (!expired.length) return 0;
    await chrome.storage.local.remove(expired);
    for (const key of expired) delete index[key];
    await chrome.storage.local.set({ [LYRICS_CACHE_INDEX]: index });
    return expired.length;
  }).catch(e => {
    console.debug('[ytsl] lyrics cache sweep failed:', e);
    return 0;
  });
}
