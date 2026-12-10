'use strict';

// Scoped to the player page's tab panel: pages visited earlier (Home, artist
// pages) stay in the DOM and contain the same renderers, ahead of it in order.
const SEL = {
  title:    '.title.style-scope.ytmusic-player-bar',
  byline:   '.byline.style-scope.ytmusic-player-bar',
  shelf:    '#tab-renderer ytmusic-description-shelf-renderer',
  tabs:     'tp-yt-paper-tab',
  tabContents: '#tab-renderer ytmusic-section-list-renderer #contents',
};

const CONTAINER_ID = 'ytsl-container';
const STORAGE_KEY  = 'ytsl-v1';
const SOURCE_TIMEOUT_MS = 10000;

const DEFAULTS = { sync: true, followAlong: false, romanize: false };
let modes = { ...DEFAULTS };

function applyModes() {
  if (modes.sync) {
    if (sync.title) {
      ensureWordsLoaded();
      renderCurrentState();
    }
  } else {
    removeInjected();
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[STORAGE_KEY]) return;
  modes = { ...DEFAULTS, ...(changes[STORAGE_KEY].newValue || {}) };
  applyModes();
});

// Retries a fetch attempt once on a genuine network-layer failure (not our
// own timeout, not a song-change abort); these sources can be transiently flaky.
async function withRetry(attempt) {
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    await new Promise(res => setTimeout(res, 1200));
    return await attempt();
  }
}

function withTimeout(signal) {
  return AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]);
}

// duration is accepted for call-site parity with fetchKuGou but unused:
// LRCLib's /api/get treats track_name/artist_name/album_name/duration as an
// exact signature match with no fallback, and we don't reliably know the
// album title, so passing a possibly-imprecise duration risks turning a
// working fuzzy match into a 404 instead of improving it.
async function fetchLRCLib(title, artist, duration, signal) {
  return withRetry(async () => {
    const q = new URLSearchParams({ track_name: title, artist_name: artist });
    const r = await fetch(`https://lrclib.net/api/get?${q}`, { signal: withTimeout(signal) });
    if (!r.ok) return { synced: null, plain: null };
    const d = await r.json();
    return { synced: d.syncedLyrics || null, plain: d.plainLyrics || null };
  });
}

const PROXY_BASE = 'https://ytm-lyrics-proxy.jisnukalita.workers.dev';

// LRCLib matches title and artist fields exactly, so an upload whose
// "A - B" order was guessed wrong needs the other order tried too.
async function lookupLRCLib(title, artist, duration, signal, query) {
  const result = await fetchLRCLib(title, artist, duration, signal);
  if (result.synced || result.plain || !query.swappable) return result;
  return fetchLRCLib(artist, title, duration, signal);
}

// KuGou's API blocks requests made directly from a browser tab (TLS/header
// fingerprinting), so this goes through our own Cloudflare Worker, which
// makes the same lookup server-side where that fingerprinting doesn't apply.
// duration (seconds) lets the worker pick the closest-duration candidate
// among KuGou's search results instead of blindly taking the first one.
async function fetchKuGou(title, artist, duration, signal) {
  return withRetry(async () => {
    const params = { title, artist };
    if (duration) params.duration = String(duration);
    const q = new URLSearchParams(params);
    const r = await fetch(`${PROXY_BASE}/lyrics?${q}`, { signal: withTimeout(signal) });
    if (!r.ok) return { synced: null, plain: null };
    const d = await r.json();
    return { synced: d.synced || null, plain: null };
  });
}

// Word-level timing and KuGou's romaji only exist in its KRC format, so this
// is fetched separately and only when Follow Along or romanization is on.
async function fetchWords(title, artist, duration, signal) {
  try {
    const params = { title, artist };
    if (duration) params.duration = String(duration);
    const q = new URLSearchParams(params);
    const r = await withRetry(() => fetch(`${PROXY_BASE}/words?${q}`, { signal: withTimeout(signal) }));
    if (!r.ok) return null;
    const d = await r.json();
    return d.lines || null;
  } catch (e) {
    if (e.name !== 'AbortError') console.warn('[ytsl] words failed:', e);
    return null;
  }
}

// Runs every source at once; the first one back with synced lyrics wins and
// the rest get cancelled. Falls back to whichever plain text arrives if none
// of them have a synced match.
async function raceSources(query, duration, signal) {
  const raceCtrl = new AbortController();
  const linked = AbortSignal.any([signal, raceCtrl.signal]);
  const sources = [['lrclib', lookupLRCLib], ['kugou', fetchKuGou]];
  const start = performance.now();

  return new Promise(resolve => {
    let bestPlain = null, bestPlainSource = '';
    let remaining = sources.length;
    let settled = false;

    sources.forEach(([name, source]) => {
      source(query.title, query.artist, duration, linked, query)
        .catch(e => {
          if (e.name !== 'AbortError') console.warn(`[ytsl] ${name} failed:`, e);
          return { synced: null, plain: null };
        })
        .then(result => {
          const ms = Math.round(performance.now() - start);
          console.debug(`[ytsl] ${name} (${ms}ms):`, result.synced ? 'synced' : result.plain ? 'plain only' : 'no match');
          remaining--;
          if (settled) return;
          if (result.synced) {
            settled = true;
            raceCtrl.abort();
            console.debug(`[ytsl] winner: ${name}`);
            resolve({ ...result, source: name });
            return;
          }
          if (!bestPlain && result.plain) { bestPlain = result.plain; bestPlainSource = name; }
          if (remaining === 0) {
            settled = true;
            resolve({ synced: null, plain: bestPlain, source: bestPlainSource });
          }
        });
    });
  });
}

// Some sources (KuGou in particular) stitch production credits into the LRC
// as regular timed lines rather than metadata tags; filter those out too.
// Chinese tags are included since KuGou stitches them in even on non-Chinese
// (e.g. Korean) tracks.
const CREDIT_LINE_RE = new RegExp(
  '^(?:' +
    '(?:lyrics?|composed?|arranged?|written|produced?)\\s+by\\s*[:：]' +
    '|(?:作詞|作词|作曲|編曲|编曲|製作人|制作人|出品人|混音|母帶|母带|監製|监制|演唱|製作|制作|詞|词|曲)\\s*[:：]' +
  ')',
  'i'
);

const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

// Some sources store lyric text HTML-escaped rather than as plain text.
function decodeHtmlEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    const key = entity.toLowerCase();
    return key in HTML_ENTITIES ? HTML_ENTITIES[key] : match;
  });
}

function parseLRC(lrc, title, artist) {
  const metaRe = /^\[(?:ar|ti|al|by|offset|length|re|ve):/i;
  const timeRe = /\[(\d{2}):(\d{2}[.,]\d{2,3})\]/g;
  const out = [];
  for (const raw of lrc.split('\n')) {
    const line = raw.trim();
    if (!line || metaRe.test(line)) continue;
    const times = [];
    let m;
    timeRe.lastIndex = 0;
    while ((m = timeRe.exec(line)) !== null)
      times.push(parseInt(m[1]) * 60 + parseFloat(m[2].replace(',', '.')));
    if (!times.length) continue;
    // LRCLib uploads of group songs often prefix lines with "{Member}" tags.
    const text = decodeHtmlEntities(line.replace(/\[[\d:.,]+\]/g, '').trim()).replace(/^\{[^}]*\}\s*/, '');
    if (isJunkLine(text, title, artist)) continue;
    for (const t of times) out.push({ time: t, text });
  }
  return stripCreditRuns(out.sort((a, b) => a.time - b.time), title, artist);
}

// KuGou wraps the lyrics in a block of "Label：value" credit lines with
// open-ended labels ("Engineered for Mix", "Sessions", "Original Publisher"),
// so they're matched by shape instead of keyword. The block can also hold a
// stray non-credit line (a "Title - Artist" header), so its edge is the last
// credit before the first run of LYRIC_RUN real lyric lines rather than the
// first non-credit line. A mid-song lyric containing a colon is left alone.
const CREDIT_SHAPE_RE = /^[^:：]{1,40}[:：]/;
const LYRIC_RUN = 3;

// A "Title - Artist" header whose sides the source wrote differently from YTM
// (ロクデナシ for Rokudenashi, 아이유 for IU). One matching side is enough
// here because only the zones before and after the lyrics are stripped.
function isHeaderLine(text, title, artist) {
  const parts = text.split(/\s+[-\u2013\u2014]\s+/);
  return parts.length >= 2 &&
    parts.some(part => (title && wordOverlapMatch(part, title)) || (artist && wordOverlapMatch(part, artist)));
}

function stripCreditRuns(entries, title = '', artist = '') {
  const isCredit = i => {
    const text = entryText(entries[i]).trim();
    return CREDIT_SHAPE_RE.test(text) || isHeaderLine(text, title, artist);
  };
  const content = entries.map((_, i) => i).filter(i => entryText(entries[i]).trim());
  const isLyricRunAt = k => k + LYRIC_RUN <= content.length &&
    content.slice(k, k + LYRIC_RUN).every(i => !isCredit(i));

  const firstRun = content.findIndex((_, k) => isLyricRunAt(k));
  if (firstRun < 0) return entries;
  const lastRun = content.findLastIndex((_, k) => isLyricRunAt(k));
  const lyricsStart = content[firstRun];
  const lyricsEnd = content[lastRun + LYRIC_RUN - 1];

  const headEnd = content.filter(i => i < lyricsStart && isCredit(i)).at(-1) ?? -1;
  const tailStart = content.find(i => i > lyricsEnd && isCredit(i)) ?? Infinity;
  const isBlank = i => !entryText(entries[i]).trim();
  return entries.filter((_, i) => isBlank(i) || (i > headEnd && i < tailStart));
}

// A source's credit metadata for the artist doesn't always match YTM's
// byline exactly (e.g. "Sasha Sloan" vs "Sasha Alex Sloan"), so this checks
// word overlap rather than requiring an exact string match. Splitting on any
// punctuation also lines up "HUNTR/X/EJAE" with "HUNTR/X, EJAE" and
// "宋雨琦 (YUQI)" with "YUQI".
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;

// Words to compare lines by. Chinese and Japanese aren't space-separated, so
// a whole line would be one "word" that matches only an identical line; their
// text is compared as overlapping character pairs instead, after folding
// traditional characters to simplified (YTM 瞬間 vs LRCLib 瞬间).
function matchTokens(text) {
  const tokens = new Set();
  for (const word of foldToSimplified(text.toLowerCase()).split(/[^\p{L}\p{N}'’]+/u)) {
    if (!word) continue;
    for (const run of word.match(CJK_RUN_RE) || []) {
      const chars = [...run];
      if (chars.length === 1) tokens.add(run);
      for (let i = 0; i + 1 < chars.length; i++) tokens.add(chars[i] + chars[i + 1]);
    }
    for (const rest of word.split(CJK_RUN_RE)) if (rest) tokens.add(rest);
  }
  return tokens;
}

function wordOverlapMatch(a, b) {
  const wa = matchTokens(a), wb = matchTokens(b);
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  if (!small.size) return false;
  let hits = 0;
  for (const w of small) if (big.has(w)) hits++;
  return hits / small.size >= 0.5;
}

function isSelfReferenceLine(text, title, artist) {
  const parts = text.trim().split(/\s*[-\u2013\u2014]\s*/);
  if (parts.length !== 2) return false;
  const [a, b] = parts;
  return (wordOverlapMatch(a, title) && wordOverlapMatch(b, artist)) ||
         (wordOverlapMatch(a, artist) && wordOverlapMatch(b, title));
}

// Uploaded videos (lyric videos, fan subs) put the uploader's channel in the
// byline where a song has its artist, and pack artist, title and decoration
// into the title: "CUPID - FIFTY-FIFTY (twin.ver) - Lyrics+Vietsub".
const VIDEO_JUNK_RE = /\b(?:lyrics?|vietsub|engsub|sub(?:s|bed|titles?)?|color\s*coded|m\/?v|official|music\s+video|video|audio|visuali[sz]er|han|rom|eng|karaoke)\b|가사|歌词/gi;
const BRACKETED_RE = /\s*[([【][^)\]】]*[)\]】]/g;
const isJunkOnly = s => !s.replace(VIDEO_JUNK_RE, '').replace(/[^\p{L}\p{N}]/gu, '');
const isUploadByline = byline => /\bviews?\b/i.test(byline);

// Returns what to search the sources with. For uploads whose halves can't be
// told apart by the channel name, "Artist - Title" is assumed and swappable
// marks that the reverse order is worth a second try.
function lookupQuery(title, byline) {
  const bylineArtist = byline.split('•')[0].trim();
  const cleanTitle = title.replace(BRACKETED_RE, m => isJunkOnly(m) ? '' : m).trim();
  if (!isUploadByline(byline)) return { title: cleanTitle, artist: bylineArtist, swappable: false };

  const parts = cleanTitle.split(/\s+[-\u2013\u2014|]\s+/).filter(p => p.trim() && !isJunkOnly(p));
  if (parts.length !== 2) return { title: parts.join(' - ') || cleanTitle, artist: bylineArtist, swappable: false };
  const [first, second] = parts.map(p => p.replace(BRACKETED_RE, '').trim());
  if (wordOverlapMatch(second, bylineArtist)) return { title: first, artist: second, swappable: false };
  if (wordOverlapMatch(first, bylineArtist)) return { title: second, artist: first, swappable: false };
  return { title: second, artist: first, swappable: true };
}

// KuGou's "instrumental, no lyrics" placeholder (see worker.js's identical
// NO_LYRICS_RE / isRealLyrics: the worker rejects it at the source so it
// can't falsely "win" the source race and block a real source; this is a
// client-side backstop in case it ever slips through some other path).
const NO_LYRICS_RE = /纯音乐[，,]?\s*请欣赏/;

// Shared first-pass cleanup for any source's per-line text, regardless of
// whether it came from LRC (sync.lines) or KRC (sync.words); both formats
// can carry the same credit tags and self-declared "Title - Artist" lines.
function isJunkLine(text, title, artist) {
  return CREDIT_LINE_RE.test(text) || NO_LYRICS_RE.test(text) || isSelfReferenceLine(text, title, artist);
}

// YTM's own Lyrics shelf (LyricFind, plain text, no credits/self-declared
// names) is a clean reference. Reading it lets us drop synced-source lines
// the regex/self-reference checks above don't catch, without ever altering
// wording ourselves.
function getReferenceLines(shelf) {
  if (!shelf) return null;
  let best = '';
  shelf.querySelectorAll('yt-formatted-string.description').forEach(el => {
    const t = el.textContent || '';
    if (t.length > best.length) best = t;
  });
  const lines = best.split('\n').map(l => l.trim()).filter(Boolean);
  return lines.length ? lines : null;
}

// Share of letters outside the Latin script (Hangul, Kana, Han, Cyrillic...).
function nonLatinRatio(text) {
  const letters = text.match(/\p{L}/gu) || [];
  if (!letters.length) return 0;
  return letters.filter(c => !/\p{Script=Latin}/u.test(c)).length / letters.length;
}

// A romanized upload of a Korean/Japanese song shares almost no words with
// YTM's native-script lyrics, which would otherwise read as "wrong song".
function isScriptMismatch(entries, referenceLines) {
  return nonLatinRatio(referenceLines.join(' ')) > 0.3 &&
         nonLatinRatio(entries.map(entryText).join(' ')) < 0.05;
}

const LETTER_SCRIPTS = [
  ['latin', /\p{Script=Latin}/u],
  ['han', /\p{Script=Han}/u],
  ['kana', /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
  ['hangul', /\p{Script=Hangul}/u],
  ['cyrillic', /\p{Script=Cyrillic}/u],
];

// Share of letters per script, e.g. { han: 0.9, latin: 0.1 }.
function scriptShares(text) {
  const letters = text.match(/\p{L}/gu) || [];
  const shares = {};
  for (const letter of letters) {
    const script = LETTER_SCRIPTS.find(([, re]) => re.test(letter))?.[0] ?? 'other';
    shares[script] = (shares[script] || 0) + 1 / letters.length;
  }
  return shares;
}

// Lyrics mostly in a script the song barely uses are a translation: KuGou
// serves user-uploaded Chinese translations for some foreign songs. Latin
// lyrics for a non-Latin song are a romanization, handled by isScriptMismatch.
function isTranslation(entries, referenceLines) {
  const ours = Object.entries(scriptShares(entries.map(entryText).join(' ')));
  if (!ours.length) return false;
  const [mainScript, mainShare] = ours.sort((a, b) => b[1] - a[1])[0];
  const referenceShare = scriptShares(referenceLines.join(' '))[mainScript] || 0;
  return mainScript !== 'latin' && mainShare > 0.5 && referenceShare < 0.05;
}

const RTL_LETTER_RE = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

// Arabic or Hebrew lyrics read right to left; set per line so ♪ markers and
// short lines align with the rest of the song.
function isRightToLeft(text) {
  const letters = text.match(/\p{L}/gu) || [];
  return letters.length > 0 && letters.filter(c => RTL_LETTER_RE.test(c)).length / letters.length > 0.5;
}

function discardSyncedLyrics() {
  sync.lines = [];
  sync.hasSynced = false;
  sync.words = null;
  sync.plain = '';
}

function entryText(entry) {
  // KRC word tokens carry their own spacing; CJK syllables have none between them.
  return entry.text ?? entry.words.map(w => w.text).join('');
}

// Finds where real lyric content starts/ends by locating the first and last
// entries that match a reference line, and trims to that range. Credit
// lines and self-declared names live before/after the real content, not
// scattered through the middle, so this only needs to find the boundary
// rather than judging every single line (which risks false-dropping a
// legitimate line that's just phrased/broken differently than the source).
// `score` is the match density inside that range: if it's low, the boundary
// itself is unreliable, likely the wrong song's lyrics entirely.
function matchReferenceRange(entries, referenceLines, { quiet = false } = {}) {
  const rows = entries.map(entry => {
    const text = entryText(entry).trim();
    if (!text) return { matched: null, matchedRef: null };
    const ref = referenceLines.find(r => wordOverlapMatch(text, r));
    return { matched: !!ref, matchedRef: ref || null };
  });

  const hitIdx = [];
  rows.forEach((r, i) => { if (r.matched) hitIdx.push(i); });
  const start = hitIdx.length ? hitIdx[0] : -1;
  const end = hitIdx.length ? hitIdx[hitIdx.length - 1] : -1;
  const scored = start >= 0 ? rows.slice(start, end + 1).filter(r => r.matched !== null) : [];
  const score = scored.length ? scored.filter(r => r.matched).length / scored.length : 0;
  const confident = start >= 0 && score >= 0.8;

  if (!quiet) logMatchDetail(entries, rows, referenceLines, start, end, score, confident);

  if (start < 0) return { entries, confident: false, score: 0 };
  return { entries: entries.slice(start, end + 1), confident, score };
}

// Side-by-side view of every candidate line against whichever reference
// line it matched (or didn't), plus timestamps. Lets you eyeball whether a
// miss is a real mismatch or just a phrasing/line-break difference, and
// whether credit lines cluster at suspiciously early/late timestamps.
function logMatchDetail(entries, rows, referenceLines, start, end, score, confident) {
  console.debug(`[ytsl] reference match: range ${start}-${end} of ${entries.length}, score ${(score * 100).toFixed(0)}%, confident=${confident}`);
  console.groupCollapsed('[ytsl] reference match detail');
  console.table(entries.map((entry, i) => ({
    '#': i,
    time: typeof entry.time === 'number' ? entry.time.toFixed(1) : '',
    inRange: i >= start && i <= end ? '✓' : '',
    matched: rows[i].matched === null ? '-' : (rows[i].matched ? '✓' : '✗'),
    text: entryText(entry),
    matchedRef: rows[i].matchedRef || '',
  })));
  console.debug('[ytsl] YTM reference lines:', referenceLines);
  console.groupEnd();
}

const sync = {
  title: '', artist: '',
  query: { title: '', artist: '', swappable: false },
  lines: [], hasSynced: false, plain: '', source: '', verifiedBy: '',
  words: null, wordsFor: '',
  currentIdx: -1, hasScrolled: false, injectedFor: '', injectedMode: '', injectedView: '',
  refFilteredFor: '', refCheckStartedAt: 0, refScoredText: '', staleRefText: '',
  fetchCtrl: null, pending: false,
};

// How long to give YTM's own native shelf to catch up to a song change
// before trusting a low reference-match score as a real mismatch rather
// than the reference itself just being stale from the previous song.
const REF_CHECK_GRACE_MS = 4000;

// Below this, the source matched a different song. In between it's the right
// song with different line breaks, translations or ad-libs than LyricFind:
// keep it untrimmed rather than throwing away working synced lyrics.
const WRONG_SONG_SCORE = 0.3;

const currentReferenceText = () => (getReferenceLines(document.querySelector(SEL.shelf)) || []).join('\n');

// Word timing from the cache, or from the worker (then cached).
async function loadWords(title, artist, duration, signal) {
  const cached = await readCachedLyrics(title, artist, duration);
  if (cached?.words) return cached.words;
  const words = await fetchWords(title, artist, duration, signal);
  if (words) writeCachedLyrics(title, artist, duration, { words });
  return words;
}

function ensureWordsLoaded() {
  if ((!modes.followAlong && !modes.romanize) || !sync.title || sync.wordsFor === sync.title) return;
  const title = sync.title;
  sync.wordsFor = title;
  const { title: queryTitle, artist: queryArtist } = sync.query;
  loadWords(queryTitle, queryArtist, getDuration(), sync.fetchCtrl?.signal ?? new AbortController().signal).then(words => {
    if (sync.title !== title) return;
    // KRC data never goes through parseLRC's cleanup, so it needs the same
    // credit-line/self-reference filtering applied here instead.
    let filtered = words ? stripCreditRuns(words.filter(entry => !isJunkLine(entryText(entry), queryTitle, queryArtist)), queryTitle, queryArtist) : null;
    if (filtered && filtered.length && !isDurationPlausible(filtered, getDuration())) {
      console.debug('[ytsl] word-timed lyrics duration mismatch, discarding');
      filtered = null;
    }
    sync.words = filtered;
    renderCurrentState();
  });
}

// When follow-along is on and word-level data exists for this song, that
// becomes the source of truth for rendering instead of the line-only sync.
function activeLineSource() {
  return (modes.followAlong && sync.words && sync.words.length) ? sync.words : sync.lines;
}

// Sources only sometimes mark instrumental breaks with an empty timed line.
// Where they don't, a ♪ line is added so the highlight leaves the last sung
// line during an intro, a long break or an outro.
const MIN_BREAK_S = 6;
const MAX_ESTIMATED_LINE_S = 8;
const SECONDS_PER_SUNG_UNIT = 0.4;
const KRC_LINE_MATCH_S = 0.5;

const isBreakLine = entry => !entryText(entry).trim();

// When a line stops being sung: KRC gives real line durations (also usable
// for LRC lines when the word data is loaded); otherwise estimate from the
// number of syllables (CJK characters) or words.
function lineEnd(entry) {
  if (entry.duration) return entry.time + entry.duration;
  const krcLine = sync.words?.find(k => Math.abs(k.time - entry.time) <= KRC_LINE_MATCH_S);
  if (krcLine?.duration) return krcLine.time + krcLine.duration;
  const text = entryText(entry);
  const cjkChars = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) || []).length;
  const latinWords = (text.match(/[\p{Script=Latin}\d']+/gu) || []).length;
  return entry.time + Math.min(MAX_ESTIMATED_LINE_S, 1.5 + (cjkChars + latinWords) * SECONDS_PER_SUNG_UNIT);
}

const breakLine = time => ({ time, text: '', words: [] });

function withInstrumentalBreaks(source, songDuration) {
  if (!source.length) return source;
  const out = [];
  if (source[0].time >= MIN_BREAK_S && !isBreakLine(source[0])) out.push(breakLine(0));
  source.forEach((entry, i) => {
    out.push(entry);
    if (isBreakLine(entry)) return;
    const end = lineEnd(entry);
    const next = source[i + 1];
    const resumesAt = next ? next.time : songDuration;
    if (resumesAt && resumesAt - end >= MIN_BREAK_S && !(next && isBreakLine(next))) out.push(breakLine(end));
  });
  return out;
}

// The rendered list and the highlight loop must index the same array, so the
// version with breaks is built once and reused until one of its inputs (the
// lines, the KRC durations, the song length) changes.
let displayedInputs = {};
let displayed = [];

function displayedLines() {
  const inputs = { source: activeLineSource(), words: sync.words, duration: Math.round(getDuration() || 0) };
  const changed = Object.keys(inputs).some(key => inputs[key] !== displayedInputs[key]);
  if (changed) {
    displayedInputs = inputs;
    displayed = withInstrumentalBreaks(inputs.source, inputs.duration);
  }
  return displayed;
}

const getTitle  = () => document.querySelector(SEL.title)?.textContent?.trim() ?? '';
const getByline = () => document.querySelector(SEL.byline)?.textContent?.trim() ?? '';
const getArtist = () => getByline().split('•')[0].trim();

// YTM plays a queue through one MSE timeline: after an auto-advance
// <video>.currentTime keeps counting from the previous song, .duration can
// report the next song early, and setting currentTime seeks into the previous
// song's buffered audio. page-bridge.js runs in the page's own world and
// relays YTM's per-song player API; DOM events dispatch synchronously across
// worlds, so each query is answered before dispatchEvent returns.
function queryPlayer() {
  document.dispatchEvent(new CustomEvent('ytsl:query'));
  const { ytslTime, ytslDuration } = document.documentElement.dataset;
  return { time: parseFloat(ytslTime), duration: parseFloat(ytslDuration) };
}

const getPlayerTime = () => {
  const { time } = queryPlayer();
  return Number.isFinite(time) ? time : null;
};

const getDuration = () => {
  const { duration } = queryPlayer();
  return Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null;
};

const seekPlayer = seconds => document.dispatchEvent(new CustomEvent('ytsl:seek', { detail: seconds }));

// A short alternate version (radio edit, demo, clean edit) can share nearly
// identical wording with the real track (passing the text-based reference
// check fine) while its timestamps are compressed into a much shorter
// runtime. That makes playback blow past the last fetched line
// early, pinning the highlight to the last line for the rest of the song.
// Reject that here rather than relying on wording alone to catch it.
// KuGou candidates already get duration-checked at search time (worker.js),
// but that only picks the closest match, not a guaranteed exact one, and
// LRCLib gets no duration verification at all (see fetchLRCLib), so this
// applies uniformly regardless of source.
function isDurationPlausible(entries, videoDuration) {
  if (!videoDuration || !entries.length) return true;
  const lastTime = entries[entries.length - 1].time;
  return lastTime >= videoDuration * 0.6;
}

function removeInjected() {
  document.getElementById(CONTAINER_ID)?.remove();

  const shelf = document.querySelector(SEL.shelf);
  if (shelf) shelf.style.display = '';

  document.querySelectorAll('[data-ytsl-hidden]').forEach(el => {
    el.style.display = '';
    delete el.dataset.ytslHidden;
  });

  sync.injectedFor  = '';
  sync.injectedMode = '';
  sync.injectedView = '';
  sync.currentIdx   = -1;
}

// The player page stays in the DOM while collapsed, so "Lyrics tab selected"
// can read as active with the page hidden. The URL isn't a reliable signal
// either: expanding the player mutates the DOM before the URL becomes /watch,
// and playing from search can open it while the URL still says /search.
// The layout's own state attribute changes exactly when the page opens.
const PLAYER_OPEN_STATES = new Set(['PLAYER_PAGE_OPEN', 'FULLSCREEN']);
const playerLayout = () => document.querySelector('ytmusic-app-layout');

function isPlayerPageOpen() {
  const state = playerLayout()?.getAttribute('player-ui-state');
  return state ? PLAYER_OPEN_STATES.has(state) : location.pathname === '/watch';
}

function watchPlayerState() {
  const layout = playerLayout();
  if (!layout) return;
  new MutationObserver(() => {
    if (isPlayerPageOpen()) renderCurrentState();
    else removeInjected();
  }).observe(layout, { attributes: true, attributeFilter: ['player-ui-state'] });
}

function isLyricsTabActive() {
  const tabs = [...document.querySelectorAll(SEL.tabs)];
  const lyricsTab = tabs.find(t => t.textContent.trim() === 'Lyrics');
  if (!lyricsTab) return false;
  // YTM marks the active tab with both a class and an aria attribute
  return lyricsTab.classList.contains('iron-selected') ||
         lyricsTab.getAttribute('aria-selected') === 'true';
}

// ytmusic-description-shelf-renderer isn't unique to the Lyrics tab: YTM
// reuses it for e.g. an artist page's "About" shelf. During SPA navigation
// the player page can lag the DOM swap, so isPlayerPageOpen() alone isn't
// enough to stop SEL.shelf from matching that unrelated shelf. A "Lyrics"
// tab existing at all (regardless of selected state) is a much harder
// signal: browse/artist pages never render this tab strip.
function lyricsTabExists() {
  return [...document.querySelectorAll(SEL.tabs)].some(t => t.textContent.trim() === 'Lyrics');
}

function getFallbackMount() {
  return document.querySelector(SEL.tabContents);
}

function _mountWrap(wrap) {
  const shelf = document.querySelector(SEL.shelf);
  if (shelf) {
    shelf.style.display = 'none';
    shelf.insertAdjacentElement('afterend', wrap);
    return true;
  }
  if (isLyricsTabActive()) {
    const mount = getFallbackMount();
    if (mount) {
      [...mount.children].forEach(el => {
        el.dataset.ytslHidden = '1';
        el.style.display = 'none';
      });
      mount.appendChild(wrap);
      return true;
    }
  }
  return false;
}

// Only step in once synced lyrics are ready, or once a lookup has settled
// with nothing usable; otherwise leave YTM's own shelf/spinner showing.
function renderCurrentState() {
  if (!modes.sync) return;
  if (sync.hasSynced && sync.lines.length) {
    inject();
    return;
  }
  if (sync.pending) return;
  if (document.querySelector(SEL.shelf)) return;
  if (isLyricsTabActive()) inject();
}

// KuGou's KRC lines and LRCLib's lines rarely share exact timestamps.
const ROMAJI_MATCH_S = 0.5;

const tidyRomaji = text => text.replace(/\s+/g, ' ');

function hasRomanizableScript(source) {
  return source.some(line => scriptOf(entryText(line)) !== null);
}

// Pinyin needs a dictionary (about 300 KB to download, 850 KB stored). It is
// downloaded once, after the user agrees, and kept in extension storage.
const PINYIN_KEY = 'ytsl-pinyin-v1';
const PINYIN_URL = `${PROXY_BASE}/pinyin-v1.json`;
const PINYIN_DOWNLOAD_KB = 300;
const pinyin = { state: 'unknown', dictionary: null, declinedFor: '' };

// After the extension is updated or reloaded, the copy of this script still
// running in an open tab is cut off: every chrome.* call throws "Extension
// context invalidated". Lyrics keep working (plain fetches), so settings and
// the dictionary fall back to this page's memory until it is refreshed.
const extensionAlive = () => Boolean(chrome.runtime?.id);

function loadStoredPinyin() {
  if (pinyin.state !== 'unknown') return;
  if (!extensionAlive()) {
    pinyin.state = 'missing';
    return;
  }
  pinyin.state = 'loading';
  chrome.storage.local.get(PINYIN_KEY)
    .then(result => result[PINYIN_KEY] || null, () => null)
    .then(dictionary => {
      pinyin.dictionary = dictionary;
      pinyin.state = dictionary ? 'ready' : 'missing';
      renderCurrentState();
    });
}

async function downloadPinyin() {
  pinyin.state = 'downloading';
  renderCurrentState();
  try {
    const r = await fetch(PINYIN_URL);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    pinyin.dictionary = await r.json();
    pinyin.state = 'ready';
    if (extensionAlive()) {
      await chrome.storage.local.set({ [PINYIN_KEY]: pinyin.dictionary })
        .catch(e => console.warn('[ytsl] pinyin dictionary not saved, kept for this page:', e));
    }
  } catch (e) {
    console.warn('[ytsl] pinyin download failed:', e);
    pinyin.state = 'failed';
  }
  renderCurrentState();
}

// A Japanese song has kanji-only lines too; those must not get pinyin.
const isChineseSong = source => source.some(l => scriptOf(entryText(l)) === 'zh') && !source.some(l => KANA_RE.test(entryText(l)));

// Offline romanization of one line, one piece per code point, or null.
function localPieces(text, chineseSong) {
  const script = scriptOf(text);
  if (script === 'ko') return { from: 'local', pieces: koreanPieces(text) };
  if (script === 'zh' && chineseSong && pinyin.state === 'ready') return { from: 'pinyin', pieces: pinyinPieces(text, pinyin.dictionary) };
  return null;
}

// Romanized segments for one rendered line, each with the time it is sung
// (null in line mode). KuGou's own romaji wins when it has some for this
// line (real romaji for Japanese); Korean and Chinese fall back to offline
// romanization, regrouped per KRC word so it can follow along too.
function romanizedSegments(line, isWordLine, chineseSong) {
  const text = entryText(line);
  if (!text.trim() || scriptOf(text) === null) return null;

  if (isWordLine) {
    if (line.words.some(w => w.romaji)) {
      return { from: 'kugou', segments: line.words.map(w => ({ t: line.time + w.offset, text: tidyRomaji(w.romaji ?? '') })) };
    }
    const local = localPieces(text, chineseSong);
    if (!local) return null;
    let at = 0;
    const segments = line.words.map(w => {
      const length = [...w.text].length;
      const segmentText = tidyRomaji(local.pieces.slice(at, at + length).join(''));
      at += length;
      return { t: line.time + w.offset, text: segmentText };
    });
    return { from: local.from, segments };
  }

  const kugouLine = sync.words?.find(k => Math.abs(k.time - line.time) <= ROMAJI_MATCH_S && k.words.some(w => w.romaji));
  if (kugouLine && scriptOf(text) === 'ja') {
    return { from: 'kugou', segments: [{ t: null, text: tidyRomaji(kugouLine.words.map(w => w.romaji ?? '').join('')).trim() }] };
  }
  const local = localPieces(text, chineseSong);
  return local ? { from: local.from, segments: [{ t: null, text: tidyRomaji(local.pieces.join('')).trim() }] } : null;
}

function pinyinPrompt() {
  const box = document.createElement('div');
  box.className = 'ytsl-pinyin-prompt';
  const note = document.createElement('span');
  const failed = pinyin.state === 'failed';
  note.textContent = pinyin.state === 'downloading' ? 'Downloading the pinyin dictionary...'
    : failed ? 'The pinyin dictionary could not be downloaded.'
    : `Pinyin needs a one-time download of about ${PINYIN_DOWNLOAD_KB} KB, kept on this computer.`;
  box.appendChild(note);
  if (pinyin.state === 'downloading') return box;

  const actions = document.createElement('div');
  const download = document.createElement('button');
  download.textContent = failed ? 'Try again' : 'Download';
  download.addEventListener('click', e => { e.stopPropagation(); downloadPinyin(); });
  const later = document.createElement('button');
  later.textContent = 'Not now';
  later.addEventListener('click', e => {
    e.stopPropagation();
    pinyin.declinedFor = sync.title;
    sync.injectedView = '';
    renderCurrentState();
  });
  actions.append(download, later);
  box.appendChild(actions);
  return box;
}

function appendRomanization(lineEl, romanized) {
  const roma = document.createElement('div');
  roma.className = 'ytsl-roma';
  romanized.segments.forEach(segment => {
    const span = document.createElement('span');
    if (segment.t !== null) {
      span.className = 'ytsl-word';
      span.dataset.t = segment.t;
    }
    span.textContent = segment.text;
    roma.appendChild(span);
  });
  lineEl.appendChild(roma);
}

// Material Symbols "translate" icon (Apache-2.0), matching YTM's own icon set.
const TRANSLATE_ICON_PATH = 'M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z';

function romanizationToggle() {
  const bar = document.createElement('div');
  bar.className = 'ytsl-toolbar';
  const button = document.createElement('button');
  button.className = 'ytsl-roma-toggle';
  button.classList.toggle('ytsl-on', modes.romanize);
  button.setAttribute('aria-pressed', String(modes.romanize));
  button.title = modes.romanize ? 'Hide romanization' : 'Show romanization';
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${TRANSLATE_ICON_PATH}"/></svg>`;
  button.addEventListener('click', e => {
    e.stopPropagation();
    const next = { ...modes, romanize: !modes.romanize };
    if (extensionAlive()) {
      chrome.storage.local.set({ [STORAGE_KEY]: next });
      return;
    }
    modes = next;
    applyModes();
  });
  bar.appendChild(button);
  return bar;
}

function inject() {
  if (!modes.sync) return;
  if (!isPlayerPageOpen()) return;
  if (!lyricsTabExists()) return;
  const shelf = document.querySelector(SEL.shelf);
  if (!shelf && !isLyricsTabActive()) return;

  let justFiltered = false;
  const refLines = sync.refFilteredFor !== sync.title ? getReferenceLines(shelf) : null;
  const refText = refLines ? refLines.join('\n') : '';
  // YTM's shelf keeps the previous song's lyrics until its own fetch lands
  // (or forever, if it has none for this song); scoring against that is
  // meaningless and used to discard correct lyrics at 0%.
  const refIsFresh = refText !== sync.staleRefText;
  if (refLines && refIsFresh && refLines.length >= 2 && sync.hasSynced && sync.lines.length) {
    if (!sync.refCheckStartedAt) {
      sync.refCheckStartedAt = performance.now();
      // The shelf observer only reruns this on DOM changes, which can be
      // minutes apart on a quiet page; without this the verdict on a wrong
      // song waited for the user's next click and looked caused by it.
      const title = sync.title;
      setTimeout(() => { if (sync.title === title) renderCurrentState(); }, REF_CHECK_GRACE_MS + 100);
    }
    const graceExpired = performance.now() - sync.refCheckStartedAt > REF_CHECK_GRACE_MS;
    if (isScriptMismatch(sync.lines, refLines)) {
      console.debug('[ytsl] synced lyrics are romanized, looking for a native-script version');
      sync.refFilteredFor = sync.title;
      replaceWithNativeScript(sync.title, sync.artist);
    } else if (isTranslation(sync.lines, refLines)) {
      console.debug('[ytsl] synced lyrics are a translation, discarding');
      sync.refFilteredFor = sync.title;
      rejectSyncedLyrics(refLines, shelf);
      justFiltered = true;
    // The shelf observer calls this on every DOM mutation while the check is
    // pending, so only rescore when the shelf changed or the grace ran out.
    } else if (refText !== sync.refScoredText || graceExpired) {
      sync.refScoredText = refText;
      const linesResult = matchReferenceRange(sync.lines, refLines);
      if (linesResult.confident) {
        sync.lines = linesResult.entries;
        sync.verifiedBy = referenceAttribution(shelf);
        if (sync.words && sync.words.length) {
          const wordsResult = matchReferenceRange(sync.words, refLines);
          sync.words = wordsResult.confident ? wordsResult.entries : null;
        }
        sync.refFilteredFor = sync.title;
        justFiltered = true;
      } else if (graceExpired) {
        sync.refFilteredFor = sync.title;
        if (linesResult.score < WRONG_SONG_SCORE) {
          console.debug(`[ytsl] reference match score ${Math.round(linesResult.score * 100)}% after grace period, discarding`);
          rejectSyncedLyrics(refLines, shelf);
          justFiltered = true;
        }
      }
    }
  }

  const hasLines = sync.hasSynced && sync.lines.length;
  if (!hasLines && shelf) {
    // Reached only via the discard-after-low-confidence path above (every
    // other call site into inject() already requires hasLines to be true).
    // A native shelf exists to defer to, so leave it as the source of
    // truth instead of covering it with our own "no lyrics found" message.
    removeInjected();
    return;
  }

  const source = hasLines ? displayedLines() : null;
  // The mode also covers placeholder states so synced lines arriving later
  // replace a "no lyrics" or static view mounted for the same title.
  const mode = !hasLines ? (sync.plain ? 'plain' : 'empty') : (activeLineSource() === sync.words ? 'words' : 'lines');
  // Romaji arrives with the word data, so its arrival needs a re-render too.
  const chineseSong = hasLines && modes.romanize && isChineseSong(source);
  if (chineseSong) loadStoredPinyin();
  const view = `${mode}|${modes.romanize}|${modes.romanize && !!sync.words}|${source ? source.length : 0}|${chineseSong && pinyin.state}|${pinyin.declinedFor === sync.title}`;
  if (!justFiltered && sync.injectedFor === sync.title && sync.injectedView === view && document.getElementById(CONTAINER_ID)) return;

  const firstMountForSong = sync.injectedFor !== sync.title;
  removeInjected();

  const wrap = document.createElement('div');
  wrap.id = CONTAINER_ID;
  let romajiFrom = null;

  if (hasLines && hasRomanizableScript(source)) wrap.appendChild(romanizationToggle());
  const askForPinyin = chineseSong && ['missing', 'downloading', 'failed'].includes(pinyin.state) && pinyin.declinedFor !== sync.title;
  if (askForPinyin) wrap.appendChild(pinyinPrompt());

  const lyricsText = hasLines ? source.map(entryText).join(' ') : sync.plain || '';
  const lineDirection = isRightToLeft(lyricsText) ? 'rtl' : 'ltr';

  if (hasLines) {
    source.forEach((line, i) => {
      const d = document.createElement('div');
      d.className = 'ytsl-line ytsl-future';
      d.dir = lineDirection;
      d.dataset.i = i;
      d.dataset.t = line.time;
      if (mode === 'words' && line.words.length) {
        line.words.forEach(w => {
          const span = document.createElement('span');
          span.className   = 'ytsl-word';
          span.dataset.t    = line.time + w.offset;
          span.textContent  = w.text;
          d.appendChild(span);
        });
      } else {
        const text = mode === 'words' ? '' : line.text;
        d.textContent = text || '♪';
        if (!text) d.classList.add('ytsl-instrumental');
      }
      const romanized = modes.romanize ? romanizedSegments(line, mode === 'words' && line.words.length > 0, chineseSong) : null;
      if (romanized) {
        appendRomanization(d, romanized);
        if (romanized.from === 'kugou') romajiFrom = 'Romanization: KuGou';
        if (romanized.from === 'pinyin') romajiFrom = 'Pinyin: CC-CEDICT, Unicode Unihan';
      }
      d.addEventListener('click', () => seekPlayer(line.time));
      wrap.appendChild(d);
    });
  } else if (sync.plain) {
    const note = document.createElement('div');
    note.className   = 'ytsl-status';
    note.textContent = 'No timestamped lyrics, showing static';
    wrap.appendChild(note);
    sync.plain.split('\n').forEach(line => {
      const d = document.createElement('div');
      d.className   = 'ytsl-line ytsl-future';
      d.dir         = lineDirection;
      d.textContent = line;
      wrap.appendChild(d);
    });
  } else {
    const d = document.createElement('div');
    d.className   = 'ytsl-status';
    d.textContent = 'No lyrics found for this track.';
    wrap.appendChild(d);
  }

  const credits = [creditsText(mode), romajiFrom].filter(Boolean).join(' · ');
  if (credits) {
    const d = document.createElement('div');
    d.className   = 'ytsl-credits';
    d.textContent = credits;
    wrap.appendChild(d);
  }

  if (!_mountWrap(wrap)) return;
  // The lyrics pane keeps the previous song's scroll offset, which would show
  // the new song's last lines until its first line activates and scrolls up.
  if (firstMountForSong) scrollParentOf(wrap)?.scrollTo({ top: 0 });
  sync.injectedFor  = sync.title;
  sync.injectedMode = mode;
  sync.injectedView = view;
  sync.currentIdx   = -1;
  sync.hasScrolled  = false;
  startHighlight();
}

function scrollParentOf(el) {
  for (let e = el.parentElement; e; e = e.parentElement) {
    const { overflowY } = getComputedStyle(e);
    if (overflowY === 'auto' || overflowY === 'scroll') return e;
  }
  return null;
}

// LRCLib (the usual race winner) sometimes only has a romanized upload,
// while KuGou carries the original script. Keeps the romanized lines if
// KuGou has nothing better.
const RECOVERY_DURATION_TOLERANCE_S = 15;

const wordEntriesAsLines = entries => entries.map(entry => ({ ...entry, text: entryText(entry) }));

// The lyrics YTM's lyrics rejected may only be one source's pick: LRCLib has
// mislabeled uploads of another song under YOASOBI's アイドル, while KuGou's
// word-synced lyrics for it are right. Keep those words if they match, and
// otherwise search every candidate for one that does.
function rejectSyncedLyrics(refLines, shelf) {
  const wordsResult = sync.words?.length ? matchReferenceRange(sync.words, refLines) : null;
  if (wordsResult?.confident && isDurationPlausible(wordsResult.entries, getDuration())) {
    console.debug('[ytsl] keeping KuGou word-synced lyrics, which match');
    writeCachedLyrics(sync.query.title, sync.query.artist, getDuration(), { synced: null, plain: null });
    sync.words = wordsResult.entries;
    sync.lines = wordEntriesAsLines(wordsResult.entries);
    sync.source = 'kugou';
    sync.verifiedBy = referenceAttribution(shelf);
    return;
  }
  const rejectedSource = sync.source;
  evictCachedLyrics(sync.query.title, sync.query.artist);
  discardSyncedLyrics();
  recoverFromReference(sync.title, sync.artist, refLines, rejectedSource);
}

async function searchLRCLib(title, artist, duration, signal) {
  const q = new URLSearchParams({ track_name: title, artist_name: artist });
  const r = await fetch(`https://lrclib.net/api/search?${q}`, { signal: withTimeout(signal) });
  if (!r.ok) return [];
  return (await r.json())
    .filter(item => item.syncedLyrics && (!duration || Math.abs(item.duration - duration) <= RECOVERY_DURATION_TOLERANCE_S))
    .map(item => ({ source: 'lrclib', raw: item.syncedLyrics, lines: parseLRC(item.syncedLyrics, title, artist) }));
}

async function kugouCandidates(title, artist, duration, signal) {
  const { synced } = await fetchKuGou(title, artist, duration, signal);
  return synced ? [{ source: 'kugou', raw: synced, lines: parseLRC(synced, title, artist) }] : [];
}

// Highest-scoring candidate that confidently matches YTM's lyrics, trimmed
// to the matched range, or null.
function bestReferenceMatch(candidates, refLines, duration) {
  let best = null;
  for (const candidate of candidates) {
    if (!candidate.lines.length || !isDurationPlausible(candidate.lines, duration)) continue;
    const result = matchReferenceRange(candidate.lines, refLines, { quiet: true });
    if (result.confident && (!best || result.score > best.score)) {
      best = { source: candidate.source, raw: candidate.raw, lines: result.entries, score: result.score };
    }
  }
  return best;
}

async function recoverFromReference(title, artist, refLines, rejectedSource) {
  const query = sync.query, duration = getDuration(), signal = sync.fetchCtrl.signal;
  const searches = [searchLRCLib(query.title, query.artist, duration, signal)];
  if (rejectedSource !== 'kugou') searches.push(kugouCandidates(query.title, query.artist, duration, signal));
  const candidates = (await Promise.all(searches.map(search => search.catch(() => [])))).flat();
  if (sync.title !== title || sync.artist !== artist) return;
  const best = bestReferenceMatch(candidates, refLines, duration);
  if (!best) {
    console.debug(`[ytsl] none of ${candidates.length} other candidates match YTM's lyrics`);
    return;
  }
  console.debug(`[ytsl] switched to ${best.source} lyrics matching YTM's at ${Math.round(best.score * 100)}%`);
  writeCachedLyrics(query.title, query.artist, duration, { synced: best.raw, plain: null, source: best.source });
  sync.lines = best.lines;
  sync.hasSynced = true;
  sync.source = best.source;
  sync.verifiedBy = referenceAttribution(document.querySelector(SEL.shelf));
  removeInjected();
  renderCurrentState();
}

async function replaceWithNativeScript(title, artist) {
  if (sync.source === 'kugou') return;
  const query = sync.query;
  const { synced } = await fetchKuGou(query.title, query.artist, getDuration(), sync.fetchCtrl.signal)
    .catch(() => ({ synced: null }));
  if (!synced || sync.title !== title || sync.artist !== artist) return;
  const lines = parseLRC(synced, query.title, query.artist);
  const native = lines.length && nonLatinRatio(lines.map(entryText).join(' ')) >= 0.3;
  if (!native || !isDurationPlausible(lines, getDuration())) return;
  console.debug('[ytsl] switched to KuGou native-script lyrics');
  writeCachedLyrics(query.title, query.artist, getDuration(), { synced, plain: null, source: 'kugou' });
  sync.lines = lines;
  sync.source = 'kugou';
  sync.refFilteredFor = '';
  sync.refCheckStartedAt = 0;
  sync.refScoredText = '';
  removeInjected();
  renderCurrentState();
}

const SOURCE_NAMES = { lrclib: 'LRCLib', kugou: 'KuGou' };

// YTM's shelf ends with its own provider credit, e.g. "Source: LyricFind".
function referenceAttribution(shelf) {
  const provider = shelf?.querySelector('.footer')?.textContent.replace(/^\s*Source:\s*/i, '').trim();
  return provider ? `YouTube Music (${provider})` : 'YouTube Music';
}

function creditsText(mode) {
  const parts = [];
  const sourceName = SOURCE_NAMES[sync.source];
  if (mode === 'words') parts.push('Word-synced lyrics: KuGou');
  else if (mode === 'lines' && sourceName) parts.push(`Synced lyrics: ${sourceName}`);
  else if (mode === 'plain' && sourceName) parts.push(`Lyrics: ${sourceName}`);
  if (sync.verifiedBy && mode !== 'plain') parts.push(`Checked against ${sync.verifiedBy}`);
  return parts.join(' · ');
}

let rafId = null;

function startHighlight() {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(tick);
}

function tick() {
  rafId = null;
  const wrap = document.getElementById(CONTAINER_ID);
  if (!wrap || !sync.hasSynced || !sync.lines.length) return;
  if (sync.injectedFor !== sync.title) return;

  const t = getPlayerTime();
  if (t === null) { rafId = requestAnimationFrame(tick); return; }

  const source = displayedLines();
  let lo = 0, hi = source.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (source[mid].time <= t) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }

  if (idx !== sync.currentIdx) {
    sync.currentIdx = idx;
    const els = wrap.querySelectorAll('.ytsl-line');
    els.forEach((el, i) => {
      el.classList.toggle('ytsl-past',   i < idx);
      el.classList.toggle('ytsl-active', i === idx);
      el.classList.toggle('ytsl-future', i > idx);
    });
    if (idx >= 0 && els[idx]) {
      // Jump straight to the line on (re)mount; smooth-scrolling from the
      // top there reads as the lyrics racing down the list.
      els[idx].scrollIntoView({ behavior: sync.hasScrolled ? 'smooth' : 'instant', block: 'center' });
      sync.hasScrolled = true;
    }
  }

  if (sync.injectedMode === 'words' && idx >= 0) {
    const words = wrap.querySelectorAll('.ytsl-line')[idx]?.querySelectorAll('.ytsl-word');
    words?.forEach(w => w.classList.toggle('ytsl-word-sung', parseFloat(w.dataset.t) <= t));
  }

  rafId = requestAnimationFrame(tick);
}

async function onSongChange() {
  const title  = getTitle();
  const artist = getArtist();
  if (!title || (title === sync.title && artist === sync.artist)) return;

  sync.fetchCtrl?.abort();
  sync.fetchCtrl = new AbortController();
  sync.title = title; sync.artist = artist;
  sync.query = lookupQuery(title, getByline());
  sync.lines = []; sync.plain = ''; sync.hasSynced = false;
  sync.source = ''; sync.verifiedBy = '';
  sync.words = null;
  sync.refFilteredFor = '';
  sync.refCheckStartedAt = 0;
  sync.refScoredText = '';
  sync.staleRefText = currentReferenceText();
  sync.pending = true;
  removeInjected();

  ensureWordsLoaded();

  try {
    const query = sync.query;
    const cached = await readCachedLyrics(query.title, query.artist, getDuration());
    const fromCache = Boolean(cached?.synced || cached?.plain);
    const { synced, plain, source } = fromCache ? cached : await raceSources(query, getDuration(), sync.fetchCtrl.signal);
    // raceSources resolves empty instead of rejecting when aborted, so a
    // superseded call must stop here rather than clobber the newer song's state.
    if (sync.title !== title || sync.artist !== artist) return;
    sync.source = source;
    if (synced) {
      sync.lines = parseLRC(synced, query.title, query.artist);
      if (sync.lines.length && !isDurationPlausible(sync.lines, getDuration())) {
        console.debug('[ytsl] synced lyrics duration mismatch, discarding');
        sync.lines = [];
      }
      sync.hasSynced = sync.lines.length > 0;
    }
    sync.plain = plain ? decodeHtmlEntities(plain) : '';
    if (fromCache) {
      console.debug(`[ytsl] lyrics from cache (${source})`);
    } else if (sync.hasSynced || plain) {
      writeCachedLyrics(query.title, query.artist, getDuration(), { synced: sync.hasSynced ? synced : null, plain: plain || null, source });
    }
  } catch (e) {
    if (e.name === 'AbortError') return;
    console.warn('[ytsl] fetch error:', e);
  }

  sync.pending = false;
  renderCurrentState();
}

let lyricsTabDebounce = null;

function watchForShelf() {
  new MutationObserver(() => {
    // watchTitle()'s observer is bound to one specific title DOM node
    // captured at boot. If YTM ever replaces that node instead of mutating
    // its text in place (e.g. during queue auto-advance), that observer
    // goes silently dead and onSongChange() stops firing. This body-wide
    // observer doesn't depend on node identity, so re-checking here on
    // every mutation catches song changes that observer misses.
    onSongChange();

    if (sync.injectedFor && !isPlayerPageOpen()) {
      removeInjected();
      return;
    }
    if (!modes.sync || !sync.title) return;
    // Keeps retrying until YTM's shelf has this song's lyrics to verify against.
    const refCheckPending = sync.refFilteredFor !== sync.title;
    if (sync.injectedFor === sync.title && !refCheckPending) return;
    if (!sync.hasSynced || !sync.lines.length) return;
    if (!document.querySelector(SEL.shelf)) return;
    inject();
  }).observe(document.body, { childList: true, subtree: true });

  document.addEventListener('click', e => {
    const tab = e.target.closest(SEL.tabs);
    if (!tab || tab.textContent.trim() !== 'Lyrics') return;
    clearTimeout(lyricsTabDebounce);
    // wait for the tab switch to settle before checking what's mounted
    lyricsTabDebounce = setTimeout(() => {
      if (sync.injectedFor === sync.title) return;
      renderCurrentState();
    }, 400);
  }, true);
}

function watchTitle(el) {
  new MutationObserver(() => onSongChange())
    .observe(el, { childList: true, subtree: true, characterData: true });
}

function boot() {
  watchForShelf();

  const tryTitle = () => {
    const el = document.querySelector(SEL.title);
    if (!el) return false;
    watchTitle(el);
    watchPlayerState();
    onSongChange();
    return true;
  };

  if (!tryTitle()) {
    const obs = new MutationObserver(() => { if (tryTitle()) obs.disconnect(); });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  // Belt-and-suspenders against MutationObserver misses during SPA
  // transitions: auto-advance/next-click song changes have been observed
  // to leave stale lyrics up indefinitely (until a full page reload) even
  // with the body-wide observer catch-all in watchForShelf(), meaning
  // whatever DOM mutation actually signals "song changed" here isn't
  // reliably one either observer catches. Polling doesn't need to know
  // which mutation that is: onSongChange() already no-ops immediately
  // when title/artist haven't changed, so this is cheap insurance.
  setInterval(onSongChange, 1000);
}

chrome.storage.local.get(STORAGE_KEY).then(result => {
  modes = { ...DEFAULTS, ...(result[STORAGE_KEY] || {}) };
  applyModes();
  boot();
});

sweepLyricsCache().then(removed => {
  if (removed) console.debug(`[ytsl] removed ${removed} lyrics unplayed for 30 days`);
});
